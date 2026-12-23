/**
 * Weekly Revenue Service
 * Handles per-staff weekly revenue tracking based on bookings they created.
 * Week boundaries: Monday 00:00 → Sunday 23:59 (ISO week, weekStartsOn: 1)
 *
 * Grand revenue = room prices + booking charges + standalone sales.
 */

import { db } from '@/lib/db'
import { startOfWeek, endOfWeek, format, subWeeks, addDays, parseISO } from 'date-fns'
import { effectiveRoomPrice, roomPriceAfterDiscount } from './booking-payment-service'
import { allocateByWeight, toCents } from '@/lib/money'
import { splitAcrossRooms } from '@/lib/payment-rows'
import { isOnBill, parseExtensionPayments } from '@/lib/charge-payments'
import type { StandaloneSale } from '@/types'
import { CHARGE_CATEGORIES } from './booking-charges-service'
import { PLACEHOLDER_NAMES, parsePaymentEvents, paidSoFar, allocateRoomRevenue, aggregateMethodTotals, parseGroupData, groupTotalsOf, shareGroupTotals, buildLegacyGroupBatches, type PaymentEvent } from '@/lib/payment-events'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface WeeklyRevenueReport {
  id: string
  staffId: string       // Supabase auth user ID (matches booking.createdBy)
  staffName: string
  weekStart: string     // YYYY-MM-DD  (always a Monday)
  weekEnd: string       // YYYY-MM-DD  (always a Sunday)
  /** Grand revenue for the week: rooms + booking charges + standalone sales. */
  totalRevenue: number
  bookingCount: number
  bookingIds: string    // JSON-encoded string array of booking IDs
  status: 'draft' | 'submitted' | 'reviewed' | 'init'
  notes: string         // Staff's own notes on the week
  adminNotes: string    // Admin feedback
  reviewedBy: string    // Admin user ID
  reviewedAt: string
  submittedAt: string
  createdAt: string
  updatedAt: string
}

export interface WeekBounds {
  weekStart: string   // YYYY-MM-DD
  weekEnd: string     // YYYY-MM-DD
  label: string       // e.g. "Mar 17 – Mar 23, 2026"
}

export interface ChargeLineSummary {
  id: string
  description: string
  category: string
  quantity: number
  unitPrice: number
  amount: number
  paymentMethod: string   // 'cash' | 'mobile_money' | 'card' | ''
  createdAt: string
}

export interface BookingSummary {
  id: string
  guestName: string
  roomNumber: string
  checkIn: string
  checkOut: string
  totalPrice: number       // Original room price before any discount
  discountAmount: number   // Discount applied at check-in (0 if none)
  effectivePrice: number   // totalPrice - discountAmount (actual room revenue)
  /**
   * How much of effectivePrice is attributed to this staff member.
   * For legacy bookings (no PaymentEvents), equals effectivePrice for the creator, 0 for others.
   * For new bookings with PaymentEvents, equals the sum of events where event.staffId === this staff's ID.
   */
  staffAttributedRevenue: number
  isDeposit: boolean       // true for confirmed bookings where only deposit was collected
  depositAmount: number    // amount collected at booking time (0 for non-deposit rows)
  status: string
  createdAt: string
  createdBy: string        // staff who created/reserved the booking
  checkInBy: string        // staff who performed the check-in (may differ from creator)
  checkInByName: string
  checkOutBy: string       // staff who performed the check-out
  checkOutByName: string
  paymentMethod: string   // 'cash' | 'mobile_money' | 'card' | 'not_paid'
  paymentSplits?: Array<{ method: string; amount: number }>
  /**
   * staffAttributedRevenue broken out by the method it was collected with.
   * Values sum to staffAttributedRevenue. Payment-method breakdowns must use
   * this rather than re-deriving one from paymentSplits/paymentMethod, which
   * carry the booking's whole figure regardless of who collected it or what a
   * later discount reduced it to.
   */
  attributedByMethod: Record<string, number>
  additionalChargesTotal: number
  additionalCharges: ChargeLineSummary[]
  grandTotal: number       // effectivePrice + additionalChargesTotal
}

export interface StaffWeekResult {
  /** Everything taken, by method, across rooms, extras and sales. 'unknown' where none was recorded. */
  collectedByMethod: Record<string, number>
  bookings: BookingSummary[]
  totalRevenue: number          // room prices only
  additionalRevenue: number     // booking charges total (in-week bookings + orphan charges)
  standaloneSalesRevenue: number
  grandRevenue: number          // all three combined
  bookingCount: number
  standaloneSales: StandaloneSale[]
  chargesByCategory: Record<string, number>  // category key → total amount
  /**
   * Charges created THIS WEEK but attached to bookings whose check-in date
   * falls in a different/earlier week. These are shown separately so they
   * are not double-counted with any booking row, but ARE included in
   * additionalRevenue and grandRevenue totals.
   */
  orphanCharges: ChargeLineSummary[]
  orphanChargesTotal: number
}

/** Pre-fetched shared data for staff revenue calculations — avoid redundant DB calls. */
export interface StaffRevenueSharedData {
  bookings: any[]
  properties: any[]
  guests: any[]
  chargesRaw: any[]
  staffRows: any[]
  standaloneSales: any[]
}

// ─── Week Utilities ───────────────────────────────────────────────────────────

export function getWeekBounds(date: Date = new Date()): WeekBounds {
  const start = startOfWeek(date, { weekStartsOn: 1 })
  const end = endOfWeek(date, { weekStartsOn: 1 })
  return {
    weekStart: format(start, 'yyyy-MM-dd'),
    weekEnd: format(end, 'yyyy-MM-dd'),
    label: `${format(start, 'MMM d')} – ${format(end, 'MMM d, yyyy')}`,
  }
}

/** Returns the last `count` week bounds, newest first (index 0 = current week). */
export function getPastWeeksBounds(count: number): WeekBounds[] {
  return Array.from({ length: count }, (_, i) => getWeekBounds(subWeeks(new Date(), i)))
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Decode payment method stored in charge notes as <!-- CHARGE_PAY:method -->.
 * No separate DB column is used (schema-cache-safe pattern).
 */
function decodeChargePaymentMethod(rawNotes: string | undefined | null): string {
  if (!rawNotes) return ''
  const match = rawNotes.match(/<!-- CHARGE_PAY:(.*?) -->/)
  return match?.[1] || ''
}

/**
 * Extract paymentSplits from a raw DB booking's specialRequests field.
 * Splits are stored as <!-- PAYMENT_SPLITS:[...] --> since there is no DB column.
 */
function parsePaymentSplits(rawBooking: any): Array<{ method: string; amount: number }> | undefined {
  const specialReq = rawBooking.special_requests || rawBooking.specialRequests || ''
  if (!specialReq) return undefined
  const match = (specialReq as string).match(/<!-- PAYMENT_SPLITS:(.*?) -->/)
  if (!match?.[1]) return undefined
  try {
    const splits = JSON.parse(match[1])
    return Array.isArray(splits) && splits.length > 1 ? splits : undefined
  } catch {
    return undefined
  }
}

/**
 * Normalise payment method to canonical lowercase/underscore format.
 * Returns '' when no data is stored (so UI can show a dash instead of "Not Paid").
 * Only returns 'not_paid' when explicitly set to that value.
 */
function normalizePaymentMethod(raw: string): string {
  if (!raw || !raw.trim()) return ''           // no data stored → blank
  const s = raw.trim().toLowerCase()
  if (s === 'cash') return 'cash'
  if (s === 'mobile_money' || s === 'mobile money' || s.includes('mobile') || s.includes('momo')) return 'mobile_money'
  if (s === 'card' || s.includes('card') || s.includes('credit') || s.includes('debit')) return 'card'
  if (s === 'not_paid' || s === 'not paid') return 'not_paid'
  if (s === 'pay_later' || s === 'pay later') return 'pay_later'  // on folio, not collected until settled at checkout
  return ''                                    // unrecognised format → treat as no data
}

// ─── Booking Data ─────────────────────────────────────────────────────────────

/** Everything ever dated; pass these as a period to mean "all time". */
export const ALL_TIME = { from: '0000-01-01', to: '9999-12-31' }

/**
 * The hotel's calendar day for a stored date or timestamp, as YYYY-MM-DD.
 *
 * Ghana is UTC+0, so the UTC day IS the hotel's day. Using the viewer's own
 * clock put the same payment in different weeks depending on where the page
 * was opened.
 */
export function hotelDay(raw: unknown): string {
  const text = raw instanceof Date ? raw.toISOString() : String(raw ?? '').trim()
  if (!text) return ''
  if (/(Z|[+-]\d{2}(:?\d{2})?)$/.test(text) && text.length > 10) {
    const d = new Date(text)
    if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10)
  }
  return text.slice(0, 10)
}

/** One amount of money: which booking, who took it, on which day, how. */
export interface RevenueEntry {
  kind: 'room' | 'charge' | 'sale'
  /** The booking, or '' for a walk-in sale. */
  bookingId: string
  /** Canonical staff id; '' when the record names nobody. */
  owner: string
  day: string
  amount: number
  /** By method; empty when none was recorded. */
  byMethod: Record<string, number>
  category: string
  source: any
}

interface BookingFacts {
  row: any
  /** What the room is worth after discounts, with its share of group charges. */
  worth: number
  events: PaymentEvent[]
  fallbackMethod: string
}

interface RevenueIndex {
  identities: StaffIdentities
  bookings: BookingFacts[]
  worthById: Map<string, number>
  entries: RevenueEntry[]
  uncollected: UncollectedBalance[]
}

/** Check-out began recording what was collected on this day; earlier stays are taken as settled. */
const CHECKOUT_PAYMENTS_SINCE = '2026-08-23'

/** Left owing: nobody recorded taking this money, so it is on nobody's report. */
export interface UncollectedBalance {
  bookingId: string
  /** The day the guest left. */
  day: string
  amount: number
}

/** Balances of guests who left from `from` to `to` that nobody recorded collecting. */
export function uncollectedBalances(from: string, to: string, shared: StaffRevenueSharedData): UncollectedBalance[] {
  return indexRevenue(shared).uncollected.filter((u) => u.day >= from && u.day <= to)
}

const indexes = new WeakMap<StaffRevenueSharedData, RevenueIndex>()

/**
 * Turn the stored data into dated, owned amounts of money — once.
 *
 * Each amount appears exactly once, with one owner and one day, before any
 * report asks about any week or person. A report is then only a filter and a
 * sum, so no payment can be counted in two weeks or on two people, and the
 * staff figures always add up to the hotel's.
 */
function indexRevenue(shared: StaffRevenueSharedData): RevenueIndex {
  const cached = indexes.get(shared)
  if (cached) return cached

  const identities = collectStaffIdentities(shared)
  const { resolve } = identities
  const guestMap = new Map((shared.guests || []).map((g: any) => [g.id, g]))

  // The same stay entered twice: keep the row that got furthest.
  const priority: Record<string, number> = {
    'checked-out': 5, 'checked-in': 4, 'confirmed': 3, 'reserved': 2, 'cancelled': 1,
  }
  const rows: any[] = []
  const seen = new Map<string, number>()
  for (const b of (shared.bookings || [])) {
    const guest: any = guestMap.get(b.guestId || b.guest_id)
    const guestKey = (guest?.email || guest?.name || '').trim().toLowerCase()
    const day = (d: any) => String(d || '').split('T')[0]
    const key = `${b.roomId || b.room_id || ''}|${day(b.checkIn || b.check_in)}|${day(b.checkOut || b.check_out)}|${guestKey}`
    const at = seen.get(key)
    if (at === undefined) {
      seen.set(key, rows.length)
      rows.push(b)
    } else if ((priority[b.status] || 0) > (priority[rows[at].status] || 0)) {
      rows[at] = b
    }
  }

  const cancelled = new Set((shared.bookings || []).filter((b: any) => b.status === 'cancelled').map((b: any) => b.id))
  const chargesOf = new Map<string, any[]>()
  for (const c of (shared.chargesRaw || [])) {
    const id = c.bookingId || c.booking_id || ''
    chargesOf.set(id, [...(chargesOf.get(id) || []), c])
  }
  const uncollected: UncollectedBalance[] = []
  const extensionPayments = new Map((shared.bookings || [])
    .flatMap((b: any) => parseExtensionPayments(b.special_requests || b.specialRequests)).map((p) => [p.chargeId, p]))

  const groupShares = legacyGroupShares(shared.bookings || [])
  const batches = buildLegacyGroupBatches(rows)
  const entries: RevenueEntry[] = []
  const bookings: BookingFacts[] = []
  const worthById = new Map<string, number>()

  for (const b of rows) {
    const notes: string = b.special_requests || b.specialRequests || ''
    const events = parsePaymentEvents(notes).filter(Boolean)
    const share = groupShares.get(b.id)
    let worth = effectiveRoomPrice(b)
    if (share) {
      // Only an estimate, so a payment recorded for this room outranks it. It
      // was taken with the discount already off, and staff sometimes entered
      // the group's discount on a room as well: estimating took it off twice.
      const undiscounted = Math.max(0, toCents(roomPriceAfterDiscount(b) + share.charges))
      const ownRecord = events.length > 0 || /<!-- PAYMENT_DATA:[^>]*"perRoom":true/.test(notes)
      const recorded = ownRecord ? paidSoFar(notes) : 0
      worth = Math.max(0, toCents(undiscounted - share.discount), Math.min(undiscounted, recorded))
    }
    const splits = parsePaymentSplits(b)
    const fallbackMethod = normalizePaymentMethod(splits
      ? splits.reduce((a, x) => (x.amount > a.amount ? x : a), splits[0]).method
      : b.paymentMethod || b.payment_method || b.payment?.method || '')
    worthById.set(b.id, worth)
    bookings.push({ row: b, worth, events, fallbackMethod })

    // A cancelled booking earns nothing: its deposit is refunded.
    if (b.status === 'cancelled') continue
    const stayed = b.status === 'checked-in' || b.status === 'checked-out'
    if (events.length === 0 && !stayed && b.status !== 'confirmed') continue

    let legacyStatus: 'full' | 'part' | 'pending' = 'pending'
    let legacyPaid = 0
    if (events.length === 0) {
      try {
        const pd = JSON.parse(notes.match(/<!-- PAYMENT_DATA:(.*?) -->/)?.[1] || '{}')
        legacyStatus = pd.paymentStatus || b.paymentStatus || b.payment_status || 'pending'
        // A figure stamped on every room of a group is brought back to this
        // room's part; anything else is already its own.
        const batch = batches.get(b.id)
        legacyPaid = batch && batch.subtotal > 0
          ? toCents((worth / batch.subtotal) * batch.amount)
          : Number(pd.amountPaid) || Number(b.amountPaid ?? b.amount_paid ?? 0) || 0
        // The running total includes money taken for an extension, which counts
        // with that extension and not as payment for the room as well.
        const forExtensions = toCents(parseExtensionPayments(notes).reduce((s, p) => s + p.amount, 0))
        if (forExtensions > 0) {
          legacyPaid = Math.max(0, toCents(legacyPaid - forExtensions))
          legacyStatus = legacyPaid > 0 ? 'part' : 'pending'
        }
        if (legacyStatus === 'pending' && legacyPaid > 0) legacyStatus = 'part'
      } catch { /* an unreadable record counts as nothing recorded */ }
    }

    // Money with no payment record behind it has no date of its own: it goes
    // to the day the stay began, or for a deposit the day it was booked.
    const charges = chargesOf.get(b.id) || []
    const extrasTotal = toCents(charges.reduce((s, c) => s + (Number(c.amount) || 0), 0))
    const taken = toCents(events.reduce((s, e) => s + (Number(e.amount) || 0), 0))
    const leftOn = hotelDay(b.actualCheckOut || b.actual_check_out || b.checkOut || b.check_out)
    const balanceRecorded = leftOn > CHECKOUT_PAYMENTS_SINCE
    const erased = b.status === 'checked-out' && events.length > 0 && events.every((e) => e.stage === 'checkout')
      && !notes.includes('<!-- GUEST_SNAPSHOT:') && taken < worth && balanceRecorded

    // Extras on the bill belong to whoever collects them, not whoever added
    // them. A discount on the bill comes off them first, then off the room.
    const extensionPaid = new Map(parseExtensionPayments(notes).map((p) => [p.chargeId, p]))
    const onBill = charges.filter((c) => isOnBill(c) || extensionPaid.has(c.id))
      .map((c) => ({ c, due: toCents((Number(c.amount) || 0) - (extensionPaid.get(c.id)?.amount || 0)) }))
    const billExtras = toCents(onBill.reduce((s, x) => s + x.due, 0))
    const price = Math.max(0, toCents(worth + Math.min(0, billExtras)))
    const atDesk = events.find((e) => e.stage === 'checkout')
    // An older stay is taken as settled in full, its bill included.
    const settledBill = b.status === 'checked-out' && !balanceRecorded
    const billCollected = settledBill ? Math.max(0, billExtras) : atDesk
      ? Math.min(Math.max(0, billExtras), Number(atDesk.amount) || 0, erased ? Infinity : Math.max(0, toCents(taken - price)))
      : 0
    let roomPart: PaymentEvent | null = null
    if (billCollected > 0) {
      const owed = onBill.filter((x) => x.due > 0)
      const methods = (atDesk?.splits?.length ? atDesk.splits : [{ method: atDesk?.method || fallbackMethod, amount: 1 }])
        .map((m) => ({ method: normalizePaymentMethod(m.method), amount: Number(m.amount) || 0 }))
      const collector = resolve(atDesk?.staffId, atDesk?.staffName)
        || resolve(b.checkOutBy || b.check_out_by, b.checkOutByName || b.check_out_by_name)
        || resolve(b.checkInBy || b.check_in_by, b.checkInByName || b.check_in_by_name)
        || resolve(b.createdBy || b.created_by, b.createdByName || b.created_by_name)
      const perExtra = allocateByWeight(owed.map((x) => x.due), billCollected)
      const forRoom = toCents((Number(atDesk?.amount) || 0) - billCollected)
      const paid = toCents(methods.reduce((sum, m) => sum + m.amount, 0))
      // One payment for the room and the extras, cut up once, so each method
      // still adds up to what was handed over.
      const exact = !!atDesk?.splits?.length && !settledBill && !erased && forRoom >= 0 && paid === toCents(atDesk.amount)
      const cut = exact
        ? splitAcrossRooms(methods, [...perExtra, forRoom])
        : perExtra.map((amount) => allocateByWeight(methods.map((m) => m.amount), amount).map((v, k) => ({ method: methods[k].method, amount: v })))
      if (exact && atDesk) roomPart = { ...atDesk, amount: forRoom, splits: cut[perExtra.length] }
      perExtra.forEach((amount, i) => {
        const byMethod: Record<string, number> = {}
        for (const x of cut[i]) if (x.amount > 0 && x.method) byMethod[x.method] = toCents((byMethod[x.method] || 0) + x.amount)
        entries.push({
          kind: 'charge', bookingId: b.id, owner: collector, day: hotelDay(atDesk?.paidAt) || leftOn,
          amount, byMethod, category: owed[i].c.category || 'other', source: owed[i].c,
        })
      })
    }

    const undated = stayed ? hotelDay(b.checkIn || b.check_in) : hotelDay(b.createdAt || b.created_at)
    const shares = allocateRoomRevenue({
      events: events.map((e) => (roomPart && e === atDesk ? roomPart : e)).map((e) => ({
        ...e,
        method: normalizePaymentMethod(e.method),
        splits: e.splits?.map((x) => ({ method: normalizePaymentMethod(x.method), amount: Number(x.amount) || 0 })),
      })),
      price,
      status: b.status,
      createdBy: resolve(b.createdBy || b.created_by, b.createdByName || b.created_by_name),
      checkInBy: resolve(b.checkInBy || b.check_in_by, b.checkInByName || b.check_in_by_name),
      checkOutBy: resolve(b.checkOutBy || b.check_out_by, b.checkOutByName || b.check_out_by_name),
      fallbackMethod,
      legacyPaid,
      legacyStatus,
      chargesTotal: roomPart ? toCents(extrasTotal - billCollected) : extrasTotal,
      balanceRecorded,
      erasedSince: erased ? String(b.createdAt || b.created_at || '') : undefined,
    })
    if (b.status === 'checked-out' && balanceRecorded) {
      const amount = toCents(price - shares.reduce((s, x) => s + x.amount, 0) + Math.max(0, billExtras) - billCollected)
      if (amount > 0) uncollected.push({ bookingId: b.id, day: leftOn, amount })
    }
    for (const x of shares) {
      entries.push({
        kind: 'room', bookingId: b.id, owner: resolve(x.staffId, x.staffName),
        day: hotelDay(x.paidAt) || undated, amount: x.amount, byMethod: x.byMethod, category: 'room', source: b,
      })
    }
  }

  // An extra paid for when it was added counts then, for whoever added it.
  for (const c of (shared.chargesRaw || [])) {
    const bookingId = c.bookingId || c.booking_id || ''
    if (cancelled.has(bookingId)) continue
    const amount = Number(c.amount) || 0
    const payment = extensionPayments.get(c.id)
    if (payment) {
      const byMethod: Record<string, number> = {}
      for (const x of payment.splits) {
        const m = normalizePaymentMethod(x.method)
        if (m) byMethod[m] = toCents((byMethod[m] || 0) + (Number(x.amount) || 0))
      }
      entries.push({
        kind: 'charge', bookingId, owner: resolve(payment.staffId || c.createdBy || c.created_by, c.createdByName || c.created_by_name),
        day: hotelDay(payment.paidAt), amount: payment.amount, byMethod, category: c.category || 'other', source: c,
      })
      continue
    }
    if (isOnBill(c)) continue
    const method = chargeMethod(c)
    entries.push({
      kind: 'charge', bookingId, owner: resolve(c.createdBy || c.created_by, c.createdByName || c.created_by_name),
      day: hotelDay(c.createdAt || c.created_at), amount, byMethod: method ? { [method]: amount } : {},
      category: c.category || 'other', source: c,
    })
  }
  for (const sale of (shared.standaloneSales || []) as any[]) {
    const amount = Number(sale.amount) || 0
    const method = normalizePaymentMethod(sale.paymentMethod || sale.payment_method || '')
    entries.push({
      kind: 'sale', bookingId: '', owner: resolve(sale.staffId || sale.staff_id, sale.staffName || sale.staff_name),
      day: hotelDay(sale.saleDate || sale.sale_date || sale.createdAt || sale.created_at), amount,
      byMethod: method ? { [method]: amount } : {}, category: sale.category || 'other', source: sale,
    })
  }

  const index = { identities, bookings, worthById, entries, uncollected }
  indexes.set(shared, index)
  return index
}

/**
 * Group discounts and charges saved before each room carried its own share:
 * spread them over the rooms booked together with the primary one, which is
 * how the money was divided when it was taken.
 */
function legacyGroupShares(bookings: any[]): Map<string, { discount: number; charges: number }> {
  const groups = new Map<string, Array<{ row: any; data: any; at: number }>>()
  for (const row of bookings) {
    const data: any = parseGroupData(row.special_requests || row.specialRequests)
    if (!data?.groupId) continue
    if (!groups.has(data.groupId)) groups.set(data.groupId, [])
    groups.get(data.groupId)!.push({ row, data, at: new Date(row.createdAt || row.created_at || 0).getTime() || 0 })
  }
  const shares = new Map<string, { discount: number; charges: number }>()
  for (const members of groups.values()) {
    if (members.some((m) => m.data.discountShare != null || m.data.chargesShare != null)) continue
    const primary = members.find((m) => {
      const t = groupTotalsOf(m.data)
      return t.discount > 0 || t.charges > 0
    })
    if (!primary) continue
    const totals = groupTotalsOf(primary.data)
    const sitting = members.filter((m) => Math.abs(m.at - primary.at) <= 30 * 60 * 1000)
    const prices = sitting.map((m) => Number(m.row.totalPrice ?? m.row.total_price ?? 0) || 0)
    // Rooms since taken out of the group had their part of the discount too.
    const missing = Math.max(0, toCents((Number(primary.data.subtotal) || 0) - prices.reduce((s, p) => s + p, 0)))
    const split = shareGroupTotals([...prices, missing], totals)
    sitting.forEach((m, i) => shares.set(m.row.id, split[i]))
  }
  return shares
}

/** The method a charge was paid with: its own column, else the older note. */
function chargeMethod(c: any): string {
  return normalizePaymentMethod(c.paymentMethod || c.payment_method || decodeChargePaymentMethod(c.notes))
}

/** Every amount taken from `from` to `to` (YYYY-MM-DD, inclusive). */
export function revenueEntries(from: string, to: string, shared: StaffRevenueSharedData): RevenueEntry[] {
  return indexRevenue(shared).entries.filter((e) => e.day && e.day >= from && e.day <= to)
}

/** What each booking's room is worth after every discount, by booking id. */
export function bookingWorths(shared: StaffRevenueSharedData): Map<string, number> {
  return indexRevenue(shared).worthById
}

/** Everything each guest has been credited with paying, by guest id. */
export function revenueByGuest(shared: StaffRevenueSharedData): Map<string, number> {
  const guestOf = new Map((shared.bookings || []).map((b: any) => [b.id, b.guestId || b.guest_id || '']))
  const totals = new Map<string, number>()
  for (const e of indexRevenue(shared).entries) {
    const guest = guestOf.get(e.bookingId)
    if (guest) totals.set(guest, toCents((totals.get(guest) || 0) + e.amount))
  }
  return totals
}

/**
 * Average room rate and revenue per available room.
 *
 * Both are per night: room money (stay extensions included, since their nights
 * are) over nights sold, and the same money over every room-night the hotel
 * had to sell. Nights still to come are left out.
 */
export function roomRates(from: string, to: string, shared: StaffRevenueSharedData): { adr: number; revPAR: number; nightsSold: number } {
  const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86400000)
  const extensions = new Map<string, number>()
  for (const c of (shared.chargesRaw || [])) {
    if (c.category !== 'room_extension') continue
    const id = c.bookingId || c.booking_id || ''
    extensions.set(id, (extensions.get(id) || 0) + (Number(c.amount) || 0))
  }
  const stays = indexRevenue(shared).bookings
    .filter(({ row }) => row.status === 'checked-in' || row.status === 'checked-out')
    .map(({ row, worth }) => {
      const start = dayNumber(hotelDay(row.checkIn || row.check_in))
      const nights = Math.max(1, dayNumber(hotelDay(row.checkOut || row.check_out)) - start)
      return { start, nights, rate: (worth + (extensions.get(row.id) || 0)) / nights }
    })
    .filter((x) => Number.isFinite(x.start) && Number.isFinite(x.nights))
  if (stays.length === 0) return { adr: 0, revPAR: 0, nightsSold: 0 }

  const today = dayNumber(hotelDay(new Date()))
  const first = Math.max(from > '1970' ? dayNumber(from) : -Infinity, Math.min(...stays.map((x) => x.start)))
  const last = Math.min(to < '9999' ? dayNumber(to) : Infinity, today)
  let money = 0, nightsSold = 0
  for (const x of stays) {
    const nights = Math.max(0, Math.min(x.start + x.nights - 1, last) - Math.max(x.start, first) + 1)
    money += x.rate * nights
    nightsSold += nights
  }
  const rooms = new Set((shared.properties || []).map((p: any) => String(p.roomNumber || p.room_number || '').trim()).filter(Boolean)).size
  const available = rooms * Math.max(0, last - (from > '1970' ? dayNumber(from) : first) + 1)
  return {
    adr: nightsSold > 0 ? toCents(money / nightsSold) : 0,
    revPAR: available > 0 ? toCents(money / available) : 0,
    nightsSold,
  }
}

function summariseCharge(e: RevenueEntry): ChargeLineSummary {
  const c = e.source
  return {
    id: c.id,
    description: c.description || '',
    category: c.category || 'other',
    quantity: Number(c.quantity || 1),
    unitPrice: Number(c.unitPrice || c.unit_price || 0),
    // What this person took for it, which can be part of its price.
    amount: e.amount,
    paymentMethod: Object.keys(e.byMethod)[0] || chargeMethod(c),
    createdAt: c.createdAt || c.created_at || '',
  }
}

/** One staff member's takings over any run of days (YYYY-MM-DD, inclusive). */
export function calculateStaffWeekResultInternal(
  staffId: string,
  weekStart: string,
  weekEnd: string,
  shared: StaffRevenueSharedData
): StaffWeekResult {
  return resultForOwner(indexRevenue(shared).identities.resolve(staffId) || staffId, weekStart, weekEnd, shared)
}

/** As above for a canonical id; '' gives the money that names nobody. */
function resultForOwner(owner: string, from: string, to: string, shared: StaffRevenueSharedData): StaffWeekResult {
  const index = indexRevenue(shared)
  const mine = index.entries.filter((e) => e.owner === owner && e.day && e.day >= from && e.day <= to)
  const roomMap = new Map((shared.properties || []).map((r: any) => [r.id, r]))
  const guestMap = new Map((shared.guests || []).map((g: any) => [g.id, g]))

  const rooms = new Map<string, RevenueEntry[]>()
  const charges = new Map<string, RevenueEntry[]>()
  for (const e of mine) {
    if (e.kind === 'room') rooms.set(e.bookingId, [...(rooms.get(e.bookingId) || []), e])
    if (e.kind === 'charge') charges.set(e.bookingId, [...(charges.get(e.bookingId) || []), e])
  }

  const matched: BookingSummary[] = []
  for (const { row: b, worth, events, fallbackMethod } of index.bookings) {
    const taken = rooms.get(b.id) || []
    const createdBy = index.identities.resolve(b.createdBy || b.created_by, b.createdByName || b.created_by_name)
    const checkInBy = index.identities.resolve(b.checkInBy || b.check_in_by, b.checkInByName || b.check_in_by_name)
    const checkOutBy = index.identities.resolve(b.checkOutBy || b.check_out_by, b.checkOutByName || b.check_out_by_name)
    if (taken.length === 0) {
      // A stay given away free earns nothing but still belongs on one report:
      // that of whoever last handled it.
      const day = hotelDay(b.checkIn || b.check_in)
      const free = worth === 0 && (b.status === 'checked-in' || b.status === 'checked-out')
        && day >= from && day <= to && (checkOutBy || checkInBy || createdBy) === owner
      if (!free) continue
    }

    const notes: string = b.special_requests || b.specialRequests || ''
    const room: any = roomMap.get(b.roomId || b.room_id)
    const guest: any = guestMap.get(b.guestId || b.guest_id)
    let guestName = guest?.name || 'Guest'
    try { guestName = JSON.parse(notes.match(/<!-- GUEST_SNAPSHOT:(.*?) -->/)?.[1] || '{}').name || guestName } catch { /* keep */ }

    const attributedByMethod: Record<string, number> = {}
    for (const e of taken) {
      for (const [m, v] of Object.entries(e.byMethod)) attributedByMethod[m] = toCents((attributedByMethod[m] || 0) + v)
    }
    const isDeposit = b.status === 'confirmed'
    const depositAmount = isDeposit
      ? toCents(index.entries.filter((e) => e.kind === 'room' && e.bookingId === b.id).reduce((s, e) => s + e.amount, 0))
      : 0
    const reference = isDeposit ? parseGroupData(notes)?.groupReference : ''
    const roomNumber = room?.roomNumber || room?.room_number || '—'
    const additionalCharges = (charges.get(b.id) || []).map(summariseCharge)
    const additionalChargesTotal = toCents(additionalCharges.reduce((s, c) => s + c.amount, 0))
    const methods = aggregateMethodTotals(events)
      .map((t) => ({ method: normalizePaymentMethod(t.method), amount: t.amount }))
      .filter((t) => t.method)
    const primary = methods.length > 0 ? methods.reduce((a, x) => (x.amount > a.amount ? x : a)).method : ''

    matched.push({
      id: b.id,
      guestName,
      roomNumber: reference ? `${roomNumber} · ${reference}` : roomNumber,
      checkIn: b.checkIn || b.check_in,
      checkOut: b.checkOut || b.check_out,
      totalPrice: Number(b.totalPrice ?? b.total_price ?? 0) || 0,
      discountAmount: Math.max(0, toCents((Number(b.totalPrice ?? b.total_price ?? 0) || 0) - worth)),
      effectivePrice: worth,
      staffAttributedRevenue: toCents(taken.reduce((s, e) => s + e.amount, 0)),
      attributedByMethod,
      isDeposit,
      depositAmount,
      status: b.status,
      createdAt: b.createdAt || b.created_at || '',
      createdBy,
      checkInBy: isDeposit ? '' : checkInBy,
      checkInByName: isDeposit ? '' : b.checkInByName || b.check_in_by_name || '',
      checkOutBy: isDeposit ? '' : checkOutBy,
      checkOutByName: isDeposit ? '' : b.checkOutByName || b.check_out_by_name || '',
      paymentMethod: primary || fallbackMethod,
      paymentSplits: methods.length > 1 ? methods : parsePaymentSplits(b),
      additionalCharges,
      additionalChargesTotal,
      grandTotal: toCents((isDeposit ? depositAmount : worth) + additionalChargesTotal),
    })
  }

  // Extras this person added in the period to stays they took no room money on.
  const shown = new Set(matched.map((b) => b.id))
  const orphanCharges = [...charges.entries()].filter(([id]) => !shown.has(id)).flatMap(([, list]) => list.map(summariseCharge))
  const standaloneSales = mine.filter((e) => e.kind === 'sale').map((e) => e.source as StandaloneSale)

  const sumOf = (kind: RevenueEntry['kind']) => toCents(mine.reduce((s, e) => (e.kind === kind ? s + e.amount : s), 0))
  const totalRevenue = sumOf('room')
  const additionalRevenue = sumOf('charge')
  const standaloneSalesRevenue = sumOf('sale')
  const chargesByCategory: Record<string, number> = {}
  for (const e of mine) {
    if (e.kind === 'charge') chargesByCategory[e.category] = toCents((chargesByCategory[e.category] || 0) + e.amount)
  }

  // Rooms, extras and sales together: the cash line is what this person holds.
  const collectedByMethod: Record<string, number> = {}
  for (const e of mine) {
    let named = 0
    for (const [m, v] of Object.entries(e.byMethod)) {
      collectedByMethod[m] = toCents((collectedByMethod[m] || 0) + v)
      named += v
    }
    const rest = toCents(e.amount - named)
    if (rest !== 0) collectedByMethod.unknown = toCents((collectedByMethod.unknown || 0) + rest)
  }

  return {
    collectedByMethod, bookings: matched, totalRevenue, additionalRevenue, standaloneSalesRevenue,
    grandRevenue: toCents(totalRevenue + additionalRevenue + standaloneSalesRevenue),
    bookingCount: matched.length, standaloneSales, chargesByCategory,
    orphanCharges, orphanChargesTotal: toCents(orphanCharges.reduce((s, c) => s + c.amount, 0)),
  }
}

export interface CompanyBookingRow {
  id: string
  guestName: string
  roomNumber: string
  checkIn: string
  checkOut: string
  status: string
  isDeposit: boolean
  /** Revenue from this booking in the period, across everyone who collected it. */
  amount: number
  /** That amount split by the method it came in on. */
  byMethod: Record<string, number>
  /** Who collected it, in the order they appear. */
  collectedBy: string[]
}

export interface CompanyPeriodRevenue {
  roomRevenue: number
  additionalRevenue: number
  standaloneSalesRevenue: number
  /**
   * Money that records no staff at all.
   *
   * Per-staff figures cannot show this money — there is nobody to show it
   * against — but it is money the hotel took, so the company total must carry
   * it. Leaving it out meant the analytics page counted it while the revenue
   * reports did not.
   */
  unassignedRevenue: number
  grandRevenue: number
  bookingCount: number
  /** Per-staff detail, keyed by the canonical staff id, so a total can be explained. */
  byStaff: Array<{ staffId: string; staffName: string; grandRevenue: number }>
  /** One row per booking, merged across staff — what the breakdown tables show. */
  bookings: CompanyBookingRow[]
}

/**
 * Every staff identity that could hold revenue in this data, canonicalised.
 *
 * One person can appear as a staff-table id, an auth user id, or just a name on
 * a booking. They are collapsed to a single id so summing per staff cannot
 * count the same money twice under two spellings of the same person.
 */
interface StaffIdentities {
  people: Array<{ id: string; name: string }>
  /** The one id a person goes by, whichever of their ids or names a row carries; '' when it names nobody. */
  resolve: (id?: string | null, name?: string | null) => string
}

function collectStaffIdentities(shared: StaffRevenueSharedData): StaffIdentities {
  const canonicalOf = new Map<string, string>()
  const nameOf = new Map<string, string>()

  /**
   * How good a label this is for a person, so a better one can replace a worse
   * one. A person is named in several places and they do not agree: most
   * payment events stamp the account's email, the charge and the staff row
   * carry the name someone typed, and a booking often carries nothing at all.
   * Keeping whichever arrived first meant the reports could show a raw id for
   * somebody the data names three lines further down.
   */
  const nameRank = (candidate: string, canonical: string, fromStaffRecord = false): number => {
    const n = (candidate || '').trim()
    if (!n || n === canonical) return 0   // no name, or the id standing in for one
    if (n.includes('@')) return 1         // an email address — recognisable, but not a name
    if (!fromStaffRecord) return 2        // a name stamped on a booking or a payment event
    return 3                              // the name on the staff record, which an admin typed
  }
  const rankOfStored = new Map<string, number>()
  const rememberName = (canonical: string, candidate: string, fromStaffRecord = false) => {
    const name = (candidate || '').trim()
    const rank = nameRank(name, canonical, fromStaffRecord)
    if (rank === 0) return
    if (rank <= (rankOfStored.get(canonical) || 0)) return
    rankOfStored.set(canonical, rank)
    nameOf.set(canonical, name)
  }

  const sharedNames = new Set<string>()
  for (const s of (shared.staffRows || [])) {
    const rowId = s.id || ''
    const userId = s.userId || s.user_id || ''
    const canonical = userId || rowId
    if (!canonical) continue
    if (rowId) canonicalOf.set(rowId, canonical)
    if (userId) canonicalOf.set(userId, canonical)
    const name = (s.name || s.staffName || s.staff_name || '').trim()
    const email = (s.email || '').trim()
    const nameKey = name.toLowerCase()
    if (name) {
      // Two employees with one name: the name alone can no longer say which.
      const taken = canonicalOf.get(nameKey)
      if (taken && taken !== canonical) sharedNames.add(nameKey)
      canonicalOf.set(nameKey, canonical)
    }
    if (email) canonicalOf.set(email.toLowerCase(), canonical)
    rememberName(canonical, name, true)
    rememberName(canonical, email)
  }

  const add = (rawId: string, rawName: string) => {
    const id = (rawId || '').trim()
    const name = (rawName || '').trim()
    const key = name.toLowerCase()
    const nameIdentifies = !!name && !(id && (PLACEHOLDER_NAMES.has(key) || sharedNames.has(key)))
    if (!id && PLACEHOLDER_NAMES.has(key) && !canonicalOf.has(key)) return
    const canonical = canonicalOf.get(id) || (nameIdentifies && canonicalOf.get(key)) || id || name
    if (!canonical) return
    if (id) canonicalOf.set(id, canonical)
    // A colleague may already go by this name; the first to hold it keeps it.
    if (nameIdentifies && !canonicalOf.has(key)) canonicalOf.set(key, canonical)
    rememberName(canonical, name)
  }

  for (const b of (shared.bookings || [])) {
    add(b.createdBy || b.created_by || '', b.createdByName || b.created_by_name || '')
    add(b.checkInBy || b.check_in_by || '', b.checkInByName || b.check_in_by_name || '')
    add(b.checkOutBy || b.check_out_by || '', b.checkOutByName || b.check_out_by_name || '')
    for (const e of parsePaymentEvents(b.special_requests || b.specialRequests || '')) {
      add(e.staffId || '', e.staffName || '')
    }
  }
  // A charge records the staff ROW id while everything above records the auth
  // id, and the staff row that joined them is exactly what deleting an employee
  // removes. The charge carries both, so say so here: otherwise one person's
  // week is reported as two rows — their bookings under one label and their
  // charges under another. The name is what an older charge has instead.
  for (const c of (shared.chargesRaw || [])) {
    const rowId = (c.createdBy || c.created_by || '').trim()
    const authId = (c.createdByUserId || c.created_by_user_id || '').trim()
    const name = c.createdByName || c.created_by_name || ''
    if (authId) {
      add(authId, name)
      const canonical = canonicalOf.get(authId)
      if (canonical && rowId) canonicalOf.set(rowId, canonical)
      // created_by_name is copied from the staff record, so it carries that
      // record's authority even after the record itself is gone.
      if (canonical) rememberName(canonical, name, true)
    } else {
      add(rowId, name)
      const canonical = canonicalOf.get(rowId)
      if (canonical) rememberName(canonical, name, true)
    }
  }
  for (const sale of (shared.standaloneSales || [])) {
    add((sale as any).staffId || (sale as any).staff_id || '', (sale as any).staffName || (sale as any).staff_name || '')
  }

  const people = [...new Set(canonicalOf.values())]
    .map((canonical) => ({ id: canonical, name: nameOf.get(canonical) || canonical }))
  const resolve = (rawId?: string | null, rawName?: string | null): string => {
    const id = (rawId || '').trim()
    if (id) return canonicalOf.get(id) || id
    const name = (rawName || '').trim()
    const key = name.toLowerCase()
    return name ? canonicalOf.get(key) || (PLACEHOLDER_NAMES.has(key) ? '' : name) : ''
  }
  return { people, resolve }
}

/**
 * Company-wide revenue for any date range, on exactly the same rules as the
 * per-staff figures — because it IS the per-staff figures, summed.
 *
 * Analytics used to compute its own totals from a different set of rules, so
 * the number on the dashboard could not be reconciled with the number on
 * anyone's revenue report. Deriving both from one calculation removes the
 * question: the company total is what the staff totals add up to.
 */
export function calculateCompanyPeriodRevenue(
  from: string,
  to: string,
  shared: StaffRevenueSharedData
): CompanyPeriodRevenue {
  const totals: CompanyPeriodRevenue = {
    roomRevenue: 0, additionalRevenue: 0, standaloneSalesRevenue: 0,
    unassignedRevenue: 0, grandRevenue: 0, bookingCount: 0, byStaff: [], bookings: [],
  }
  const round = (n: number) => Math.round(n * 100) / 100
  const merged = new Map<string, CompanyBookingRow>()

  for (const staff of indexRevenue(shared).identities.people) {
    const r = resultForOwner(staff.id, from, to, shared)
    if (r.grandRevenue === 0 && r.bookingCount === 0) continue
    totals.roomRevenue += r.totalRevenue
    totals.additionalRevenue += r.additionalRevenue
    totals.standaloneSalesRevenue += r.standaloneSalesRevenue
    totals.grandRevenue += r.grandRevenue
    totals.byStaff.push({ staffId: staff.id, staffName: staff.name, grandRevenue: round(r.grandRevenue) })

    // A booking two people collected money on appears once, holding both shares.
    for (const b of r.bookings) {
      const row = merged.get(b.id) || {
        id: b.id, guestName: b.guestName, roomNumber: b.roomNumber,
        checkIn: b.checkIn, checkOut: b.checkOut, status: b.status,
        isDeposit: b.isDeposit, amount: 0, byMethod: {}, collectedBy: [],
      }
      row.amount = round(row.amount + b.staffAttributedRevenue)
      for (const [method, amount] of Object.entries(b.attributedByMethod || {})) {
        row.byMethod[method] = round((row.byMethod[method] || 0) + amount)
      }
      if (b.staffAttributedRevenue > 0 && !row.collectedBy.includes(staff.name)) row.collectedBy.push(staff.name)
      merged.set(b.id, row)
    }
  }
  totals.bookings = [...merged.values()].sort((a, b) => b.amount - a.amount)
  totals.bookingCount = merged.size

  // Money that names nobody: shown on its own, never dropped from the total.
  totals.unassignedRevenue = resultForOwner('', from, to, shared).grandRevenue
  totals.grandRevenue += totals.unassignedRevenue

  totals.roomRevenue = round(totals.roomRevenue)
  totals.additionalRevenue = round(totals.additionalRevenue)
  totals.standaloneSalesRevenue = round(totals.standaloneSalesRevenue)
  totals.unassignedRevenue = round(totals.unassignedRevenue)
  totals.grandRevenue = round(totals.grandRevenue)
  totals.byStaff.sort((a, b) => b.grandRevenue - a.grandRevenue)
  return totals
}

/**
 * Fetch all confirmed/checked-in/checked-out bookings created by a specific staff member
 * within a given week. Also fetches booking charges and standalone sales.
 */
export async function fetchBookingsForStaffWeek(
  staffId: string,
  weekStart: string,
  weekEnd: string
): Promise<StaffWeekResult> {
  return calculateStaffWeekResultInternal(staffId, weekStart, weekEnd, await loadRevenueData())
}

/**
 * Everything the revenue figures are worked out from.
 *
 * A read that fails must fail the report: treating it as "no charges" shows a
 * smaller total that looks just as real, and the weekly report would save it.
 */
export async function loadRevenueData(): Promise<StaffRevenueSharedData> {
  const [bookings, properties, guests, chargesRaw, staffRows, standaloneSales] = await Promise.all([
    db.bookings.listAll({ strict: true }),
    db.properties.listAll({ strict: true }),
    db.guests.listAll({ strict: true }),
    db.bookingCharges.listAll({ strict: true }),
    db.staff.listAll({ strict: true }),
    db.standaloneSales.listAll({ strict: true }),
  ])
  return { bookings, properties, guests, chargesRaw, staffRows, standaloneSales }
}

// ─── Report CRUD ──────────────────────────────────────────────────────────────

/**
 * Get or create a weekly revenue report for a staff member.
 * For draft reports (including the current week), always recalculates from
 * live bookings so the numbers stay up-to-date in real time.
 */
export async function getOrCreateWeekReport(
  staffId: string,
  staffName: string,
  week: WeekBounds
): Promise<WeeklyRevenueReport> {
  // Fetch all and filter client-side — wrapper's where-filter is unreliable for custom tables
  // A failed read stops here: taking it for "no report yet" would save a second one.
  const allRows = (await db.hr_weekly_revenue.listAll({ strict: true })) as WeeklyRevenueReport[]

  // Build a set of all IDs that identify this staff member (auth UUID + staff table row ID)
  // so we match existing reports regardless of which ID variant was used when saving.
  const staffIdSet = new Set<string>([staffId])
  try {
    const staffRows: any[] = await db.staff.listAll().catch(() => [])
    for (const s of staffRows) {
      const sid = s.id || ''
      const uid = s.userId || s.user_id || ''
      if (sid === staffId || uid === staffId) {
        if (sid) staffIdSet.add(sid)
        if (uid) staffIdSet.add(uid)
      }
    }
  } catch { /* ignore */ }

  const existing = allRows.find(
    (r) => {
      const sid = (r as any).staffId || (r as any).staff_id || ''
      const ws  = (r as any).weekStart || (r as any).week_start || ''
      return staffIdSet.has(sid) && ws === week.weekStart && r.status !== 'init'
    }
  )

  // Always recalculate from live bookings so counts/revenue stay accurate.
  // Persist the GRAND figure (rooms + charges + standalone sales): it is what
  // the report shows while it is a draft, and submitting freezes whatever was
  // stored here — storing rooms-only made a week's headline number drop the
  // moment staff submitted it.
  const { bookings, grandRevenue, bookingCount } = await fetchBookingsForStaffWeek(
    staffId,
    week.weekStart,
    week.weekEnd
  )
  const totalRevenue = grandRevenue
  const bookingIds = JSON.stringify(bookings.map((b) => b.id))
  const now = new Date().toISOString()

  if (existing) {
    const updated: WeeklyRevenueReport = {
      ...existing,
      staffName, // keep name fresh
      totalRevenue,
      bookingCount,
      bookingIds,
      updatedAt: now,
    }
    try {
      // Only the figures: writing the whole row back could undo a submission
      // made since it was read.
      await db.hr_weekly_revenue.update(existing.id, { staffName, totalRevenue, bookingCount, bookingIds, updatedAt: now })
    } catch (e) {
      console.warn('[getOrCreateWeekReport] update failed:', e)
    }
    return updated
  }

  const record: WeeklyRevenueReport = {
    id: `rev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    staffId,
    staffName,
    weekStart: week.weekStart,
    weekEnd: week.weekEnd,
    totalRevenue,
    bookingCount,
    bookingIds,
    status: 'draft',
    notes: '',
    adminNotes: '',
    reviewedBy: '',
    reviewedAt: '',
    submittedAt: '',
    createdAt: now,
    updatedAt: now,
  }
  try {
    await db.hr_weekly_revenue.create(record)
  } catch (e) {
    console.warn('[getOrCreateWeekReport] create failed (table may not exist yet):', e)
  }
  return record
}

/**
 * Staff submits their weekly report (locks it from further auto-recalculation).
 */
export async function submitWeekReport(reportId: string, notes: string, totalRevenue: number): Promise<void> {
  await db.hr_weekly_revenue.update(reportId, {
    status: 'submitted',
    notes,
    totalRevenue,
    submittedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
}

/**
 * Admin marks a report as reviewed with optional feedback notes.
 */
export async function reviewWeekReport(
  reportId: string,
  adminNotes: string,
  reviewedByName: string
): Promise<void> {
  await db.hr_weekly_revenue.update(reportId, {
    status: 'reviewed',
    adminNotes,
    reviewedBy: reviewedByName,
    reviewedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
}

export interface HRWeekData {
  /** Left owing by guests who checked out this week. */
  uncollected: number
  reports: WeeklyRevenueReport[]
  results: Record<string, StaffWeekResult>
}

/** Get all staff reports for a specific week (admin view). */
export async function getAllStaffReportsForWeek(weekStart: string): Promise<HRWeekData> {
  const weekEnd = format(addDays(parseISO(weekStart), 6), 'yyyy-MM-dd')
  const [rows, shared] = await Promise.all([db.hr_weekly_revenue.listAll({ strict: true }), loadRevenueData()])
  const { people, resolve } = indexRevenue(shared).identities

  // One saved report per person, the furthest along if there are several.
  const statusPriority: Record<string, number> = { reviewed: 3, submitted: 2, draft: 1 }
  const saved = new Map<string, WeeklyRevenueReport>()
  for (const r of (rows || []) as WeeklyRevenueReport[]) {
    if (((r as any).weekStart || (r as any).week_start || '') !== weekStart || r.status === 'init') continue
    const id = resolve((r as any).staffId || (r as any).staff_id)
    const existing = saved.get(id)
    if (!existing || (statusPriority[r.status] || 0) > (statusPriority[existing.status] || 0)) saved.set(id, r)
  }

  const now = new Date().toISOString()
  const reports: WeeklyRevenueReport[] = []
  const results: Record<string, StaffWeekResult> = {}
  const addLive = (staffId: string, staffName: string, live: StaffWeekResult) => {
    const id = `synthetic_${staffId || 'unassigned'}_${weekStart}`
    results[id] = live
    reports.push({
      id, staffId, staffName, weekStart, weekEnd,
      totalRevenue: live.grandRevenue, bookingCount: live.bookingCount, bookingIds: '[]',
      status: 'draft', notes: '', adminNotes: '', reviewedBy: '', reviewedAt: '', submittedAt: '',
      createdAt: now, updatedAt: now,
    })
  }

  for (const [id, r] of saved) {
    const live = resultForOwner(id, weekStart, weekEnd, shared)
    results[r.id] = live
    reports.push(r.status === 'draft' ? { ...r, totalRevenue: live.grandRevenue, bookingCount: live.bookingCount } : r)
  }
  // Everyone else who took money this week, whether on a room, an extra or a
  // sale. Looking only at bookings left out staff who had just sold drinks.
  for (const person of people) {
    if (saved.has(person.id)) continue
    const live = resultForOwner(person.id, weekStart, weekEnd, shared)
    if (live.grandRevenue === 0 && live.bookingCount === 0) continue
    addLive(person.id, person.name === person.id ? `Staff (${person.id.slice(0, 8)}…)` : person.name, live)
  }
  const nobody = resultForOwner('', weekStart, weekEnd, shared)
  if (nobody.grandRevenue !== 0) addLive('', 'Unassigned', nobody)

  const uncollected = toCents(uncollectedBalances(weekStart, weekEnd, shared).reduce((s, u) => s + u.amount, 0))
  return { reports: reports.sort((a, b) => b.totalRevenue - a.totalRevenue), results, uncollected }
}

/** Get a staff member's own report history, newest first. */
export async function getStaffAllReports(staffId: string): Promise<WeeklyRevenueReport[]> {
  try {
    const rows = await db.hr_weekly_revenue.listAll({ strict: true })
    return ((rows || []) as WeeklyRevenueReport[])
      .filter((r) => {
        const sid = (r as any).staffId || (r as any).staff_id || ''
        return sid === staffId && r.status !== 'init'
      })
      .sort((a, b) => {
        const wsA = (a as any).weekStart || (a as any).week_start || ''
        const wsB = (b as any).weekStart || (b as any).week_start || ''
        return wsB > wsA ? 1 : -1
      })
  } catch (e) {
    console.warn('[getStaffAllReports] failed:', e)
    return []
  }
}

// Re-export CHARGE_CATEGORIES for page-level convenience
export { CHARGE_CATEGORIES }
