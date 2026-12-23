/**
 * Payment Events — per-stage revenue attribution
 *
 * Each time a guest makes a payment (at reservation, check-in, or check-out)
 * a PaymentEvent is appended to the booking's specialRequests field as a
 * machine-readable comment:
 *
 *   <!-- PAYMENT_EVENTS:[{"stage":"booking","amount":200,...},{"stage":"checkin",...}] -->
 *
 * This requires no DB schema change and is backward-compatible with existing
 * bookings (which will fall back to legacy amountPaid-based attribution).
 */

import { allocateByWeight, toCents } from './money'

export interface PaymentEvent {
  stage: 'booking' | 'checkin' | 'checkout'
  amount: number                                         // amount collected at this stage
  staffId: string
  staffName: string
  method: string                                         // primary method
  splits?: Array<{ method: string; amount: number }>    // multi-method detail
  paidAt: string                                         // ISO timestamp
}

/** Parse all PaymentEvents from a booking's specialRequests string. */
export function parsePaymentEvents(specialRequests: string | undefined | null): PaymentEvent[] {
  if (!specialRequests) return []
  const match = specialRequests.match(/<!-- PAYMENT_EVENTS:(.*?) -->/)
  if (!match?.[1]) return []
  try {
    const parsed = JSON.parse(match[1])
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Append (or replace) a PaymentEvent for the given stage in a specialRequests string.
 * If an event for that stage already exists it is replaced.
 * Returns the updated specialRequests string.
 */
export function appendPaymentEvent(
  specialRequests: string | undefined | null,
  event: PaymentEvent
): string {
  const existing = parsePaymentEvents(specialRequests)
  // Replace if same stage already recorded (idempotent)
  const updated = [...existing.filter((e) => e.stage !== event.stage), event]
  const comment = `<!-- PAYMENT_EVENTS:${JSON.stringify(updated)} -->`
  // Strip the old PAYMENT_EVENTS comment, then append the new one
  const base = (specialRequests || '').replace(/<!-- PAYMENT_EVENTS:.*? -->/, '').trim()
  return base ? `${base}\n\n${comment}` : comment
}

/**
 * Build a booking-stage PaymentEvent from OnsiteBookingPage values.
 * Returns null when nothing was paid at booking (paymentType === 'pending').
 */
export function buildBookingPaymentEvent(opts: {
  paymentType: 'full' | 'part' | 'pending'
  amount: number
  staffId: string
  staffName: string
  method: string
  splits?: Array<{ method: string; amount: number }>
}): PaymentEvent | null {
  if (opts.paymentType === 'pending' || opts.amount <= 0) return null
  return {
    stage: 'booking',
    amount: opts.amount,
    staffId: opts.staffId,
    staffName: opts.staffName,
    method: opts.method,
    splits: opts.splits,
    paidAt: new Date().toISOString(),
  }
}

/**
 * Build a check-in stage PaymentEvent.
 * Returns null when nothing was collected at check-in.
 */
export function buildCheckInPaymentEvent(opts: {
  amount: number
  staffId: string
  staffName: string
  method: string
  splits?: Array<{ method: string; amount: number }>
}): PaymentEvent | null {
  if (opts.amount <= 0) return null
  return {
    stage: 'checkin',
    amount: opts.amount,
    staffId: opts.staffId,
    staffName: opts.staffName,
    method: opts.method,
    splits: opts.splits,
    paidAt: new Date().toISOString(),
  }
}

/**
 * Build a check-out stage PaymentEvent.
 * Returns null when nothing was collected at check-out.
 */
export function buildCheckOutPaymentEvent(opts: {
  amount: number
  staffId: string
  staffName: string
  method: string
  splits?: Array<{ method: string; amount: number }>
}): PaymentEvent | null {
  if (opts.amount <= 0) return null
  return {
    stage: 'checkout',
    amount: opts.amount,
    staffId: opts.staffId,
    staffName: opts.staffName,
    method: opts.method,
    splits: opts.splits,
    paidAt: new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// What a booking, or a set of them, has actually collected
// ---------------------------------------------------------------------------

/** Parsed GROUP_DATA metadata, or null when the booking is not a group member. */
export function parseGroupData(
  specialRequests: string | undefined | null
): { groupId?: string; groupReference?: string; isPrimaryBooking?: boolean } | null {
  const match = (specialRequests || '').match(/<!-- GROUP_DATA:(.*?) -->/)
  if (!match?.[1]) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

/** The running total a booking's PAYMENT_DATA comment records, or 0. */
export function parseAmountPaid(specialRequests: string | undefined | null): number {
  const match = (specialRequests || '').match(/<!-- PAYMENT_DATA:(.*?) -->/)
  if (!match?.[1]) return 0
  try {
    return Number(JSON.parse(match[1]).amountPaid) || 0
  } catch {
    return 0
  }
}

/**
 * Everything collected on a booking so far, from its notes.
 *
 * The events and PAYMENT_DATA can each hold money the other lacks: an extension
 * is only in PAYMENT_DATA, and check-ins before December 2026 are only in the
 * events. The larger is what was collected, except that a PAYMENT_DATA figure
 * not marked perRoom may be a whole group's, so there the events decide.
 */
export function paidSoFar(specialRequests: string | undefined | null): number {
  const stored = parseAmountPaid(specialRequests)
  const events = parsePaymentEvents(specialRequests)
  if (events.length === 0) return stored
  const eventsTotal = Math.round(events.reduce((s, e) => s + (Number(e.amount) || 0), 0) * 100) / 100
  const perRoom = /<!-- PAYMENT_DATA:[^>]*"perRoom":true/.test(specialRequests || '')
  return perRoom ? Math.max(stored, eventsTotal) : eventsTotal
}

/** The notes with their PAYMENT_DATA total set to this room's own paid figure. */
export function setAmountPaid(
  specialRequests: string | undefined | null,
  amountPaid: number,
  roomPrice: number
): string {
  const notes = specialRequests || ''
  const match = notes.match(/<!-- PAYMENT_DATA:(.*?) -->/)
  let previous: any = {}
  if (match?.[1]) {
    try { previous = JSON.parse(match[1]) } catch { /* replaced below */ }
  }
  const paid = Math.max(0, Math.round(amountPaid * 100) / 100)
  const paymentStatus = paid <= 0 ? 'pending' : roomPrice > 0 && paid >= roomPrice ? 'full' : 'part'
  const comment = `<!-- PAYMENT_DATA:${JSON.stringify({ ...previous, amountPaid: paid, paymentStatus, perRoom: true })} -->`
  return match ? notes.replace(match[0], () => comment) : `${notes}\n\n${comment}`.trim()
}

/**
 * Record a payment in a booking's notes: the event and the running total
 * together. Writing only the event left a guest who paid at check-in being
 * asked for the same money again at check-out.
 *
 * Recording a stage again replaces it, so a retry cannot count twice.
 */
export function recordPaymentInNotes(
  specialRequests: string | undefined | null,
  event: PaymentEvent,
  roomPrice: number
): string {
  const replaced = parsePaymentEvents(specialRequests)
    .filter((e) => e.stage === event.stage)
    .reduce((s, e) => s + (Number(e.amount) || 0), 0)
  const paid = paidSoFar(specialRequests) - replaced + (Number(event.amount) || 0)
  return setAmountPaid(appendPaymentEvent(specialRequests, event), paid, roomPrice)
}

/**
 * The last line of defence for a booking's notes, applied to every write.
 *
 * special_requests is one text column holding the payments, guest snapshot and
 * group link, and is always rewritten whole. A caller starting from a stale or
 * blank copy erases all of it, which check-out used to do. No feature removes one of these records on purpose, so anything
 * stored that the new text lacks is put back.
 */
export function keepBookingRecords(
  stored: string | undefined | null,
  next: string | undefined | null
): { notes: string; restored: string[] } {
  let notes = next || ''
  const restored: string[] = []
  const records = new Map<string, string>()
  for (const m of (stored || '').matchAll(/<!-- ([A-Z][A-Z_]*):[\s\S]*?-->/g)) records.set(m[1], m[0])

  for (const [name, comment] of records) {
    if (notes.includes(`<!-- ${name}:`)) continue
    notes = `${notes}\n\n${comment}`.trim()
    restored.push(name)
  }

  const events = parsePaymentEvents(notes)
  const lost = parsePaymentEvents(stored).filter((e) => !events.some((n) => n.stage === e.stage))
  if (lost.length > 0) {
    const all = [...lost, ...events]
    notes = notes.replace(/<!-- PAYMENT_EVENTS:.*? -->/, () => `<!-- PAYMENT_EVENTS:${JSON.stringify(all)} -->`)
    const total = Math.round(all.reduce((s, e) => s + (Number(e.amount) || 0), 0) * 100) / 100
    notes = notes.replace(/<!-- PAYMENT_DATA:(.*?) -->/, (whole, json) => {
      try {
        const data = JSON.parse(json)
        return Number(data.amountPaid) >= total ? whole : `<!-- PAYMENT_DATA:${JSON.stringify({ ...data, amountPaid: total })} -->`
      } catch { return whole }
    })
    restored.push(...lost.map((e) => `${e.stage} payment`))
  }
  return { notes, restored }
}

/**
 * What a booking's own GROUP_DATA adds to (group charges) or takes off (group
 * discount) its room price.
 *
 * Reception can put breakfast or a discount on a whole reservation. Those are
 * stored on the primary room only, while the money is shared over every room,
 * so each room carries its share: `discountShare` / `chargesShare`. Older rows
 * have only the totals; the primary's share follows from the stored subtotal.
 */
export function groupShareOf(
  specialRequests: string | undefined | null,
  roomPrice: number
): { discount: number; charges: number } {
  const data: any = parseGroupData(specialRequests)
  if (!data) return { discount: 0, charges: 0 }
  const cents = (n: any) => Math.round((Number(n) || 0) * 100) / 100
  if (data.discountShare != null || data.chargesShare != null) {
    return { discount: cents(data.discountShare), charges: cents(data.chargesShare) }
  }
  const { discount, charges } = groupTotalsOf(data)
  if (!discount && !charges) return { discount: 0, charges: 0 }
  if (!data.groupId) return { discount, charges }
  const weight = Number(data.subtotal) > 0 ? Math.min(1, roomPrice / Number(data.subtotal)) : 0
  const share = cents(charges * weight)
  const net = cents((Number(data.subtotal) - discount + charges) * weight)
  return weight > 0 ? { discount: cents(roomPrice + share - net), charges: share } : { discount: 0, charges: 0 }
}

/**
 * Each room's share of a reservation's discount and extra charges.
 *
 * Divided from the net total, exactly as the payment itself is, so a group
 * that paid in full owes nothing on any room — not even a stray pesewa.
 */
export function shareGroupTotals(
  prices: number[],
  totals: { discount: number; charges: number }
): Array<{ discount: number; charges: number }> {
  const rooms = prices.reduce((s, p) => s + p, 0)
  const nets = allocateByWeight(prices, Math.max(0, rooms - totals.discount + totals.charges))
  const charges = allocateByWeight(prices, totals.charges)
  return prices.map((p, i) => ({ discount: toCents(p + charges[i] - nets[i]), charges: charges[i] }))
}

/** The whole reservation's discount and extra charges, from a parsed GROUP_DATA. */
export function groupTotalsOf(data: any): { discount: number; charges: number } {
  return {
    discount: Math.max(0, Number(data?.discount?.amount) || 0),
    charges: (Array.isArray(data?.additionalCharges) ? data.additionalCharges : [])
      .reduce((s: number, c: any) => s + (Number(c?.amount) || 0), 0),
  }
}

/** Rooms booked in one sitting land within seconds of each other; days apart means a separate payment. */
const GROUP_BATCH_GAP_MS = 30 * 60 * 1000

export interface LegacyGroupBatch {
  /** What the batch paid, in total. */
  amount: number
  /** The batch's combined room price, for apportioning that amount. */
  subtotal: number
  /** Identifies the batch, so a figure shared by its rooms is counted once. */
  key: string
}

/**
 * Find group-member bookings whose stored PAYMENT_DATA.amountPaid is really a
 * whole batch's payment stamped onto every room booked in that sitting.
 *
 * Before 2026-08-21 the booking form wrote the batch-wide figure onto each
 * room, so a 5-room batch that paid GHS 1,000 stored "1000" five times. Rooms
 * added to the same group on a later day are a separate payment and must not
 * be pooled with it — hence batches, not groups, are the unit here.
 *
 * A stored amount that appears on only one room of a group is left alone: it
 * is already that room's own figure. Rows carrying PAYMENT_EVENTS are skipped
 * entirely — those hold a real per-room share and need no reconstruction.
 */
export function buildLegacyGroupBatches(bookings: any[]): Map<string, LegacyGroupBatch> {
  // groupId + stored amount → the member rows carrying it
  const candidates = new Map<string, Array<{ id: string; price: number; at: number }>>()

  for (const b of bookings) {
    const specialReq = b.special_requests || b.specialRequests || ''
    const gid = parseGroupData(specialReq)?.groupId
    if (!gid) continue
    if (parsePaymentEvents(specialReq).some((e) => e.stage === 'booking')) continue

    const pdMatch = (specialReq as string).match(/<!-- PAYMENT_DATA:(.*?) -->/)
    if (!pdMatch?.[1]) continue
    let amount = 0
    try {
      const pd = JSON.parse(pdMatch[1])
      // `perRoom` rows state outright that the figure is this room's own —
      // no reconstruction, and no risk of re-splitting an already-correct
      // amount that happens to match its neighbours (equal-priced rooms in
      // one sitting hold equal shares, which is indistinguishable from a
      // duplicated stamp by inspection alone).
      if (pd.perRoom === true) continue
      amount = Number(pd.amountPaid) || 0
    } catch { continue }
    if (amount <= 0) continue

    const key = `${gid}|${amount}`
    if (!candidates.has(key)) candidates.set(key, [])
    candidates.get(key)!.push({
      id: b.id,
      price: Number(b.totalPrice ?? b.total_price ?? 0) || 0,
      at: new Date(b.createdAt || b.created_at || 0).getTime() || 0,
    })
  }

  const batches = new Map<string, LegacyGroupBatch>()

  for (const [key, rows] of candidates.entries()) {
    const amount = Number(key.split('|')[1])
    rows.sort((a, b) => a.at - b.at)

    // Chain rows into sittings: consecutive rows closer than the gap belong together.
    let current: typeof rows = []
    const flush = () => {
      if (current.length > 1) {
        const subtotal = current.reduce((s, r) => s + r.price, 0)
        const batchKey = `${key}|${current[0].id}`
        for (const r of current) batches.set(r.id, { amount, subtotal, key: batchKey })
      }
      current = []
    }
    for (const row of rows) {
      const prev = current[current.length - 1]
      if (prev && row.at - prev.at > GROUP_BATCH_GAP_MS) flush()
      current.push(row)
    }
    flush()
  }

  return batches
}

/**
 * How much money a set of bookings has actually taken in, counted once.
 *
 * Three records of a payment exist and they do not agree on what a figure
 * means, so they are read in order of how much they can be trusted:
 *
 *   1. PAYMENT_EVENTS — one entry per stage, always this room's own share.
 *      Money for a stay extension is only in the running total, so a larger
 *      total marked `perRoom` wins over them (see paidSoFar).
 *   2. A legacy batch stamp — one payment written onto every room booked in
 *      that sitting. Counted once for the batch, not once per room, or a
 *      group's deposit multiplies by the number of rooms that share it.
 *   3. PAYMENT_DATA.amountPaid — this room's own running total, which is what
 *      the flag `perRoom` on newer rows asserts outright.
 *
 * Rows that carry no comment at all (the reservations list view returns the
 * extracted figure instead of the blob) fall back to `amountPaid` on the row.
 */
export function totalCollected(bookings: any[]): number {
  const batches = buildLegacyGroupBatches(bookings)
  const countedBatches = new Set<string>()
  let total = 0

  for (const b of bookings) {
    const specialReq = b.special_requests || b.specialRequests || ''

    const events = parsePaymentEvents(specialReq)
    if (events.length > 0) {
      total += paidSoFar(specialReq)
      continue
    }

    const batch = batches.get(b.id)
    if (batch) {
      if (!countedBatches.has(batch.key)) {
        countedBatches.add(batch.key)
        total += batch.amount
      }
      continue
    }

    total += specialReq ? parseAmountPaid(specialReq) : Number(b.amountPaid ?? b.amount_paid ?? 0) || 0
  }

  return Math.round(total * 100) / 100
}

export interface MethodTotal { method: string; amount: number }

/**
 * Aggregate per-method amounts across all recorded payment events.
 * Splits-aware: an event with splits contributes each split separately.
 * Methods are returned in payment order (booking → checkin → checkout),
 * with amounts merged per method.
 */
export function aggregateMethodTotals(events: PaymentEvent[]): MethodTotal[] {
  const stageOrder: Record<string, number> = { booking: 0, checkin: 1, checkout: 2 }
  const totals = new Map<string, number>()
  const sorted = [...events].sort(
    (a, b) => (stageOrder[a.stage] ?? 3) - (stageOrder[b.stage] ?? 3)
  )
  for (const e of sorted) {
    const parts = e.splits && e.splits.length > 0
      ? e.splits
      : [{ method: e.method, amount: e.amount }]
    for (const p of parts) {
      if (!p.method || !(Number(p.amount) > 0)) continue
      totals.set(p.method, (totals.get(p.method) || 0) + Number(p.amount))
    }
  }
  return [...totals.entries()].map(([method, amount]) => ({ method, amount }))
}

/** Short display name for a payment method key. */
export function displayMethodName(method: string): string {
  const s = (method || '').trim().toLowerCase()
  if (!s) return ''
  if (s === 'cash') return 'Cash'
  if (s === 'mobile_money' || s === 'mobile money' || s.includes('momo') || s.includes('mobile')) return 'Momo'
  if (s.includes('card') || s.includes('credit') || s.includes('debit')) return 'Card'
  if (s === 'not_paid' || s === 'not paid') return 'Not Paid'
  return method.charAt(0).toUpperCase() + method.slice(1)
}

/**
 * Human label describing every method the guest actually paid with, in
 * payment order — e.g. "Cash", or "Momo + Cash" when a part payment at
 * booking was completed with a different method at check-in.
 * Returns '' when no payment events are recorded (caller falls back to the
 * booking's paymentMethod column).
 */
export function formatMethodsLabel(events: PaymentEvent[]): string {
  return aggregateMethodTotals(events)
    .map((t) => displayMethodName(t.method))
    .filter(Boolean)
    .join(' + ')
}

export interface RoomRevenueShare {
  /** Who took it. Both blank when nothing on the booking says. */
  staffId: string
  staffName: string
  amount: number
  /** The same amount by method; empty when no method was ever recorded. */
  byMethod: Record<string, number>
  /** When the money was taken; blank for money with no payment event behind it. */
  paidAt: string
}

/**
 * Names saved when the app did not know who was signed in. They identify
 * nobody, so the money goes to whoever is on record as handling the booking.
 */
export const PLACEHOLDER_NAMES = new Set(['staff', 'system', 'unknown', 'guest', 'online', 'admin', 'user'])

export interface RoomRevenueInput {
  events: PaymentEvent[]
  /** What the room is worth, after any discount. */
  price: number
  status?: string
  createdBy?: string
  checkInBy?: string
  checkOutBy?: string
  /** Method for money that no event names one for. */
  fallbackMethod?: string
  /** For bookings with no events: what their notes say was paid. */
  legacyPaid?: number
  legacyStatus?: 'full' | 'part' | 'pending'
  /** Extras on the booking. A check-out payment covers these too, and they are counted on their own. */
  chargesTotal?: number
  /** Check-out has recorded what was collected since then, so a gap is money nobody took. */
  balanceRecorded?: boolean
  /**
   * The booking's earlier payments were erased when it was checked out (fixed
   * December 2026). The day it was booked. The balance check-out asked for
   * still shows how much had been paid before: the rest of the bill.
   */
  erasedSince?: string
}

/**
 * Split a booking's room revenue into who took it, how and when.
 *
 * Every report adds up these shares, so they are the one place the rules live:
 *  - Money counts when it is collected. A guest still in the house who owes a
 *    balance has not earned the hotel that balance yet.
 *  - Stays that ended before check-out recorded payments are taken as settled,
 *    and credited to whoever handled the departure. Since then a balance not
 *    recorded was not collected, and is against nobody's name.
 *  - The shares never add up to more than the room is worth. A check-out
 *    payment that also covered extras counts only its room part here; anything
 *    else over the price (a discount given after paying) reduces every payment
 *    in proportion.
 */
export function allocateRoomRevenue(input: RoomRevenueInput): RoomRevenueShare[] {
  const price = toCents(Math.max(0, input.price))
  const createdBy = input.createdBy || ''
  const settledBy = input.checkOutBy || input.checkInBy || createdBy
  const shares: RoomRevenueShare[] = []
  const add = (
    staffId: string, staffName: string, amount: number, paidAt: string,
    parts?: Array<{ method: string; amount: number }>
  ) => {
    if (!(amount > 0)) return
    const usable = (parts || []).filter((p) => p.method && Number(p.amount) > 0)
    const byMethod: Record<string, number> = {}
    if (usable.length > 0) {
      allocateByWeight(usable.map((p) => Number(p.amount)), amount).forEach((v, i) => {
        if (v > 0) byMethod[usable[i].method] = toCents((byMethod[usable[i].method] || 0) + v)
      })
    } else if (input.fallbackMethod) {
      byMethod[input.fallbackMethod] = amount
    }
    shares.push({ staffId, staffName, amount, byMethod, paidAt })
  }

  const settled = input.status === 'checked-out'
  const events = input.events.filter((e) => e && Number(e.amount) > 0)

  if (input.events.length === 0) {
    const status = input.legacyStatus || 'pending'
    const atBooking = status === 'full' ? price
      : status === 'part' ? Math.min(price, toCents(input.legacyPaid || 0))
        : 0
    add(createdBy, '', atBooking, '')
    if (settled && !input.balanceRecorded) add(settledBy, '', toCents(price - atBooking), '')
    return shares
  }

  let amounts = events.map((e) => toCents(Number(e.amount)))
  if (input.erasedSince && settled) {
    // Check-out only ever asked for what was left, extras first.
    amounts = amounts.map((a) => Math.min(price, Math.max(0, toCents(a - Math.max(0, input.chargesTotal || 0)))))
    const before = toCents(price - amounts.reduce((s, a) => s + a, 0))
    add(createdBy || settledBy, '', before, input.erasedSince)
  }
  const sum = () => toCents(amounts.reduce((s, a) => s + a, 0))
  const extras = Math.max(0, toCents(input.chargesTotal || 0))
  if (sum() > price && extras > 0) {
    const i = events.findIndex((e) => e.stage === 'checkout')
    if (i >= 0) amounts[i] = toCents(amounts[i] - Math.min(amounts[i], extras, sum() - price))
  }
  if (sum() > price) amounts = allocateByWeight(amounts, price)

  events.forEach((e, i) => {
    const known = !!(e.staffId || (e.staffName && !PLACEHOLDER_NAMES.has(e.staffName.trim().toLowerCase())))
    const owner = known ? e.staffId || ''
      : e.stage === 'booking' ? createdBy
        : e.stage === 'checkin' ? input.checkInBy || createdBy
          : settledBy
    const parts = e.splits && e.splits.length > 0 ? e.splits : [{ method: e.method, amount: Number(e.amount) }]
    add(owner, known ? e.staffName || '' : '', amounts[i], e.paidAt || '', parts)
  })
  if (settled && !input.balanceRecorded && !input.erasedSince) add(settledBy, '', toCents(price - sum()), '')
  return shares
}

/** One staff member's part of a booking's room revenue. See allocateRoomRevenue for the rules. */
export function computeStaffAttributedRevenue(
  events: PaymentEvent[],
  staffId: string,
  effectivePrice: number,
  createdBy: string,
  checkOutBy?: string,
  checkInBy?: string,
  amountPaidAtBooking?: number,
  paymentStatus?: 'full' | 'part' | 'pending',
  dateRange?: { from: Date; to: Date },
  bookingStatus?: string
): number {
  return toCents(allocateRoomRevenue({
    events, price: effectivePrice, status: bookingStatus, createdBy, checkInBy, checkOutBy,
    legacyPaid: amountPaidAtBooking, legacyStatus: paymentStatus,
  })
    .filter((s) => s.staffId === staffId)
    .filter((s) => !dateRange || !s.paidAt || (new Date(s.paidAt) >= dateRange.from && new Date(s.paidAt) <= dateRange.to))
    .reduce((sum, s) => sum + s.amount, 0))
}

/** The same figure split by the method it was collected with. */
export function computeStaffAttributedByMethod(
  events: PaymentEvent[],
  staffId: string,
  effectivePrice: number,
  createdBy: string,
  fallbackMethod: string,
  checkOutBy?: string,
  checkInBy?: string,
  amountPaidAtBooking?: number,
  paymentStatus?: 'full' | 'part' | 'pending',
  bookingStatus?: string
): Record<string, number> {
  const totals: Record<string, number> = {}
  for (const share of allocateRoomRevenue({
    events, price: effectivePrice, status: bookingStatus, createdBy, checkInBy, checkOutBy, fallbackMethod,
    legacyPaid: amountPaidAtBooking, legacyStatus: paymentStatus,
  })) {
    if (share.staffId !== staffId) continue
    for (const [m, v] of Object.entries(share.byMethod)) totals[m] = toCents((totals[m] || 0) + v)
  }
  return totals
}
