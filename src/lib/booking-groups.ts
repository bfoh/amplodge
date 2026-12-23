/**
 * Group booking service — single source of truth for "which bookings belong
 * to group X" and the group's shared metadata (billing contact, additional
 * charges, discount, invoice number).
 *
 * Backed by the `booking_groups` table + `bookings.group_id` FK column
 * (migration 20260801120000_booking_groups.sql). Every write here is
 * defensive against that migration not having run yet on the target
 * database — column/table lookups that hit a missing-column (42703) or
 * missing-relation (42P01) Postgres error fall back to parsing the legacy
 * `<!-- GROUP_DATA:{...} -->` comment that booking-engine.ts still writes
 * into `specialRequests` for backward compatibility. This means: deploy
 * this code and the migration independently, in either order, without an
 * outage window.
 *
 * All business logic that touches individual bookings (guest resolution,
 * room resolution, overlap checks, payment events, notifications) stays in
 * booking-engine.ts — this module only owns group-level bookkeeping and
 * calls into bookingEngine for the actual booking rows.
 */

import { groupTotalsOf, shareGroupTotals } from '@/lib/payment-events'
import { toCents } from '@/lib/money'
import { db, auth } from '@/lib/db'
import { bookingEngine, type LocalBooking } from '@/services/booking-engine'
import type { BookingGroup, BillingContact, AdditionalCharge, GroupDiscount } from '@/types'

// ---------------------------------------------------------------------------
// Postgres error helpers
// ---------------------------------------------------------------------------

const UNDEFINED_COLUMN = '42703'
const UNDEFINED_TABLE = '42P01'

function isMissingSchema(err: any): boolean {
  const code = err?.code
  return code === UNDEFINED_COLUMN || code === UNDEFINED_TABLE
}

// ---------------------------------------------------------------------------
// Legacy GROUP_DATA fallback (pre-migration groups, or migration not yet applied)
// ---------------------------------------------------------------------------

function parseGroupData(booking: any): any | null {
  const specialReq = booking?.special_requests || booking?.specialRequests || ''
  const match = specialReq.match(/<!-- GROUP_DATA:(.*?) -->/)
  if (!match?.[1]) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

/**
 * Find a group's rooms by the GROUP_DATA comment (legacy path).
 *
 * This used to fetch the first 500 bookings and filter them in the browser.
 * Past 500 bookings that returns whichever members happen to fall inside the
 * window — a six-room group showed one room, because the other five sat
 * outside it and nothing said so. The comment is matched in the database
 * instead, so the query returns the group's rooms and only those, however
 * large the table gets.
 *
 * The `ilike` narrows to rows mentioning the id anywhere; the parse below is
 * what actually decides membership, so a coincidental mention elsewhere in
 * the text cannot add a room to the group.
 */
async function legacyGetGroupMembers(groupId: string): Promise<any[]> {
  if (!groupId) return []
  const candidates = await db.bookings.list({
    where: { specialRequests: { ilike: `%${groupId}%` } },
  })
  return (candidates as any[]).filter((b) => parseGroupData(b)?.groupId === groupId)
}

function pickPrimary(members: any[]): any | undefined {
  const marked = members.find((m) => parseGroupData(m)?.isPrimaryBooking === true || m.isPrimaryBooking === true)
  if (marked) return marked
  // Deterministic fallback: earliest check-in, tie-break lowest room number.
  return [...members].sort((a, b) => {
    const checkInCmp = String(a.checkIn || '').localeCompare(String(b.checkIn || ''))
    if (checkInCmp !== 0) return checkInCmp
    return String(a.roomNumber || '').localeCompare(String(b.roomNumber || ''), undefined, { numeric: true })
  })[0]
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * All booking rows belonging to a group, newest-first is not guaranteed — sort
 * by checkIn if order matters.
 *
 * Both routes to membership are read and merged, because a single group can
 * use both: rooms booked before the group_id column existed carry only the
 * GROUP_DATA comment, and a room added to that same group afterwards is
 * tagged with the column. Trusting the column alone whenever it returns
 * anything would show that one new room and hide the rest.
 */
export async function getGroupMembers(groupId: string): Promise<any[]> {
  if (!groupId) return []

  let tagged: any[] = []
  try {
    tagged = await db.bookings.list({ where: { groupId } })
  } catch (err) {
    if (!isMissingSchema(err)) throw err
    // Column not deployed yet — the comment is the only record of membership.
  }

  const commented = await legacyGetGroupMembers(groupId)

  const byId = new Map<string, any>()
  for (const row of [...tagged, ...commented]) {
    if (row?.id) byId.set(row.id, row)
  }
  return [...byId.values()]
}

/** Group-level metadata: billing contact, charges, discount, invoice number, status. */
export async function getGroupMeta(groupId: string): Promise<BookingGroup | null> {
  try {
    const row = await db.bookingGroups.get(groupId)
    if (row) return row as BookingGroup
  } catch (err) {
    if (!isMissingSchema(err)) throw err
  }

  // Fall back to synthesizing meta from the primary member's GROUP_DATA comment.
  const members = await getGroupMembers(groupId)
  if (members.length === 0) return null
  const primary = pickPrimary(members)
  const data = parseGroupData(primary) || {}
  return {
    id: groupId,
    groupReference: data.groupReference || primary.groupReference || '',
    billingContact: data.billingContact,
    additionalCharges: data.additionalCharges || [],
    discount: data.discount,
    primaryBookingId: primary.id,
    invoiceNumber: undefined,
    status: 'active',
    createdAt: primary.createdAt || '',
    updatedAt: primary.updatedAt || primary.createdAt || '',
  }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** Best-effort: set bookings.group_id for a booking. No-op (silently) if the column doesn't exist yet. */
async function tagBookingWithGroupId(bookingId: string, groupId: string): Promise<void> {
  try {
    await db.bookings.update(bookingId, { groupId })
  } catch (err) {
    if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to tag booking with group_id:', err)
  }
}

/** Best-effort: create the booking_groups row. Returns its id, or null if the table doesn't exist yet. */
async function createGroupRow(
  groupReference: string,
  billingContact: BillingContact | undefined,
  additionalCharges: AdditionalCharge[],
  discount: GroupDiscount | undefined,
  staff: { id?: string; name?: string }
): Promise<string | null> {
  try {
    const row = await db.bookingGroups.create({
      groupReference,
      billingContact,
      additionalCharges,
      discount,
      status: 'active',
      createdBy: staff.id,
      createdByName: staff.name,
    })
    return row.id
  } catch (err) {
    if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to create booking_groups row:', err)
    return null
  }
}

/**
 * Send one confirmation for a whole group, with the group invoice attached.
 *
 * The rooms are already committed when this runs, so every step is
 * best-effort: a failed PDF still leaves the guest with an email, and a failed
 * email still leaves the guest with a booking.
 *
 * The rows are re-read rather than assembled from what createBooking returned,
 * because the invoice needs the payment metadata the engine wrote into
 * special_requests — that is where the deposit is recorded, and the deposit is
 * the whole reason this email exists.
 */
async function sendGroupConfirmation(
  groupId: string,
  created: LocalBooking[],
  billingContact: BillingContact
): Promise<void> {
  const [{ createGroupInvoiceData, generateGroupInvoicePDF, blobToBase64 }, { sendGroupBookingConfirmation }, { requestBookingConfirmation }] =
    await Promise.all([
      import('@/services/invoice-service'),
      import('@/services/notifications'),
      import('@/services/email-service'),
    ])

  // A signed-out guest cannot send mail through send-email — it takes a
  // recipient and a body from its caller and is staff-only, so every online
  // confirmation was refused with a 401. Their booking is confirmed by the
  // server instead, from the rows themselves.
  const session = await auth.me().catch(() => null)

  const rows = await getGroupMembers(groupId).catch(() => [] as any[])
  const rowById = new Map(rows.map((r: any) => [r.id, r]))

  const forInvoice = created.map((b) => {
    const id = b.remoteId || b._id
    const row: any = rowById.get(id) || {}
    return {
      id,
      guestId: row.guestId || row.guest_id,
      guest: { name: b.guest.fullName, email: b.guest.email, phone: b.guest.phone },
      room: { roomNumber: b.roomNumber, roomType: b.roomType },
      checkIn: b.dates.checkIn,
      checkOut: b.dates.checkOut,
      totalPrice: b.amount,
      createdAt: row.createdAt || row.created_at || b.createdAt,
      // Carries GROUP_DATA and the payment record the invoice reads.
      special_requests: row.special_requests || row.specialRequests || '',
    }
  })

  // Group-level charges and the discount are read by the invoice from the
  // primary room's GROUP_DATA comment, which the rows above carry.
  const data = await createGroupInvoiceData(forInvoice as any, billingContact)

  let invoicePdfBase64 = ''
  try {
    const blob = await generateGroupInvoicePDF(data)
    const base64 = await blobToBase64(blob)
    invoicePdfBase64 = base64.includes(',') ? base64.split(',')[1] : base64
  } catch (err) {
    console.error('[booking-groups] Group invoice PDF failed; sending the email without it:', err)
  }

  if (!session) {
    const sent = await requestBookingConfirmation({
      bookingIds: created.map((b) => b.remoteId || b._id),
      invoicePdfBase64: invoicePdfBase64 || undefined,
    })
    if (!sent) console.error('[booking-groups] The guest was not sent a confirmation')
    return
  }

  const attachments = invoicePdfBase64
    ? [{ filename: `Group-Invoice-${data.groupReference}.pdf`, content: invoicePdfBase64, contentType: 'application/pdf' }]
    : undefined
  await sendGroupBookingConfirmation(data, attachments)
}

export interface CreateBookingGroupOptions {
  /**
   * Who tells the guest the booking happened.
   *
   * 'per-room' (default) — the booking engine sends one confirmation per
   *   room, as it always has. Reception's own flow sends its group summary on
   *   top of that.
   * 'group' — the rooms send nothing individually and one confirmation for
   *   the whole reservation goes to the billing contact, carrying the group
   *   invoice. Four rooms booked online used to mean four emails, each
   *   showing a quarter of what was owed and none showing the deposit.
   */
  confirmation?: 'per-room' | 'group'
}

export interface CreateGroupRoomInput {
  bookingData: Omit<LocalBooking, '_id' | 'createdAt' | 'updatedAt' | 'synced' | 'groupId' | 'groupReference' | 'isPrimaryBooking'>
}

/**
 * Create a new group booking: one booking_groups row (if the migration has
 * landed) + one bookings row per room, sequentially (guest-creation races
 * are avoided by not parallelizing, matching the existing single-booking
 * engine's approach). On a mid-loop failure, rolls back everything created
 * in this call — closing the "partial group, no rollback" gap in the
 * previous implementation.
 */
export async function createBookingGroup(
  rooms: CreateGroupRoomInput[],
  billingContact: BillingContact,
  additionalCharges: AdditionalCharge[] = [],
  discount: GroupDiscount | undefined = undefined,
  options: CreateBookingGroupOptions = {}
): Promise<LocalBooking[]> {
  if (rooms.length === 0) throw new Error('At least one room is required to create a group booking')

  const currentUser = await auth.me().catch(() => null)
  const staffName = (currentUser as any)?.user_metadata?.full_name || currentUser?.email || 'Staff'
  const shortRef = Math.random().toString(36).substring(2, 6).toUpperCase()
  const groupReference = `GRP-${new Date().getFullYear()}-${shortRef}`

  const groupRowId = await createGroupRow(groupReference, billingContact, additionalCharges, discount, {
    id: currentUser?.id,
    name: staffName,
  })
  // groupId is used both for the real FK column (when available) and for the
  // legacy GROUP_DATA comment — keeping them identical means a group created
  // before/after the migration lands is still addressable by one id either way.
  const groupId = groupRowId || crypto.randomUUID()

  // A discount or charge on the whole reservation is stored on the primary
  // room, so each room also carries its own share: without it, check-out asks
  // for the discount back and the reports lose the extra charges.
  const totals = groupTotalsOf({ additionalCharges, discount })
  const shares = totals.discount || totals.charges
    ? shareGroupTotals(rooms.map((r) => Number(r.bookingData.amount) || 0), totals)
    : null

  const created: LocalBooking[] = []
  try {
    for (let i = 0; i < rooms.length; i++) {
      const bookingWithGroup = {
        ...rooms[i].bookingData,
        groupId,
        groupReference,
        isPrimaryBooking: i === 0,
        billingContact,
        suppressConfirmationEmail: options.confirmation === 'group',
        ...(i === 0 ? { additionalCharges, discount } : {}),
        ...(shares ? { discountShare: shares[i].discount, chargesShare: shares[i].charges } : {}),
      }
      const booking = await bookingEngine.createBooking(bookingWithGroup as any)
      created.push(booking)
      await tagBookingWithGroupId(booking.remoteId || booking._id, groupId)
      if (i === 0 && groupRowId) {
        try {
          await db.bookingGroups.update(groupRowId, { primaryBookingId: booking.remoteId || booking._id })
        } catch (err) {
          if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to set primary_booking_id:', err)
        }
      }
    }

    if (options.confirmation === 'group') {
      // Fire-and-forget: the rooms are booked and committed by now, and a mail
      // server or a PDF must never be able to undo that.
      sendGroupConfirmation(groupId, created, billingContact)
        .catch((err) => console.error('[booking-groups] Group confirmation failed:', err))
    }

    return created
  } catch (error) {
    console.error('[booking-groups] Group creation failed mid-way — rolling back', created.length, 'already-created bookings')
    for (const b of created) {
      try {
        await db.bookings.delete(b.remoteId || b._id)
      } catch (cleanupErr) {
        console.error('[booking-groups] Rollback delete failed for', b.remoteId || b._id, cleanupErr)
      }
    }
    if (groupRowId) {
      try {
        await db.bookingGroups.delete(groupRowId)
      } catch (cleanupErr) {
        console.error('[booking-groups] Rollback of booking_groups row failed:', cleanupErr)
      }
    }
    throw error
  }
}

/** Add a room to an existing group. Delegates guest/room/payment logic to bookingEngine.addToGroup. */
export async function addGroupMember(
  groupId: string,
  bookingData: Omit<LocalBooking, '_id' | 'createdAt' | 'updatedAt' | 'synced'>
): Promise<LocalBooking> {
  const booking = await bookingEngine.addToGroup(groupId, bookingData)
  await tagBookingWithGroupId(booking.remoteId || booking._id, groupId)
  return booking
}

export interface RemoveGroupMemberResult {
  groupClosed: boolean
  remainingCount: number
  newPrimaryId?: string
}

/**
 * Remove one room from a group. If it's the last remaining room, the whole
 * group is closed (the booking is cancelled, not hard-deleted, and the
 * booking_groups row is marked cancelled) instead of throwing the old
 * dead-end "delete the entire group instead" error with no button to do so.
 */
export async function removeGroupMember(bookingId: string): Promise<RemoveGroupMemberResult> {
  const booking = await db.bookings.get(bookingId)
  if (!booking) throw new Error(`Booking not found: ${bookingId}`)
  if (booking.status === 'checked-in') {
    throw new Error('Cannot remove a room that is currently checked in. Please check out the guest first.')
  }

  const groupId = booking.groupId || parseGroupData(booking)?.groupId
  if (!groupId) throw new Error('This booking is not part of a group')

  const members = await getGroupMembers(groupId)
  const isLastMember = members.length <= 1

  if (isLastMember) {
    await bookingEngine.updateBookingStatus(bookingId, 'cancelled')
    try {
      const groupRow = await db.bookingGroups.get(groupId).catch(() => null)
      if (groupRow) await db.bookingGroups.update(groupId, { status: 'cancelled' })
    } catch (err) {
      if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to mark group_groups row cancelled:', err)
    }
    return { groupClosed: true, remainingCount: 0 }
  }

  const result = await bookingEngine.removeFromGroup(bookingId)
  // The discount now belongs to the rooms that are left.
  await shareGroupBilling(groupId).catch((err) => console.error('[booking-groups] Could not re-share the group discount:', err))
  if (result.newPrimaryId) {
    try {
      const groupRow = await db.bookingGroups.get(groupId).catch(() => null)
      if (groupRow) await db.bookingGroups.update(groupId, { primaryBookingId: result.newPrimaryId })
    } catch (err) {
      if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to mirror new primary_booking_id:', err)
    }
  }
  return { groupClosed: false, remainingCount: result.remainingCount, newPrimaryId: result.newPrimaryId }
}

/**
 * Cancel every room in a group. Blocked if any member is already checked in
 * (matches the per-member guard — check those out individually first).
 */
export async function cancelGroup(groupId: string): Promise<void> {
  const members = await getGroupMembers(groupId)
  if (members.length === 0) throw new Error('Group not found or has no rooms')

  const checkedIn = members.filter((m) => m.status === 'checked-in')
  if (checkedIn.length > 0) {
    throw new Error(
      `Cannot cancel: ${checkedIn.length} room${checkedIn.length > 1 ? 's are' : ' is'} currently checked in. Check out first.`
    )
  }

  for (const member of members) {
    if (member.status === 'cancelled' || member.status === 'checked-out') continue
    await bookingEngine.updateBookingStatus(member.id, 'cancelled')
  }

  try {
    const groupRow = await db.bookingGroups.get(groupId).catch(() => null)
    if (groupRow) await db.bookingGroups.update(groupId, { status: 'cancelled' })
  } catch (err) {
    if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to mark booking_groups row cancelled:', err)
  }
}

export interface UpdateGroupMetaInput {
  billingContact?: BillingContact
  additionalCharges?: AdditionalCharge[]
  discount?: GroupDiscount
}

/**
 * Update a group's shared billing info. Writes the booking_groups row (when
 * present) and always mirrors the change into the primary booking's
 * GROUP_DATA comment too, so anything still reading only the legacy comment
 * (invoice generation, revenue reporting) stays in sync.
 */
export async function updateGroupMeta(groupId: string, updates: UpdateGroupMetaInput): Promise<void> {
  try {
    const groupRow = await db.bookingGroups.get(groupId).catch(() => null)
    if (groupRow) await db.bookingGroups.update(groupId, updates)
  } catch (err) {
    if (!isMissingSchema(err)) console.warn('[booking-groups] Failed to update booking_groups row:', err)
  }
  await shareGroupBilling(groupId, updates)
}

/**
 * Store each room's share of the group's discount and extra charges. Call it
 * whenever a room's price, or which rooms are in the group, changes.
 */
export async function shareGroupBilling(groupId: string, updates: UpdateGroupMetaInput = {}): Promise<void> {
  const members = await getGroupMembers(groupId)
  const primary = pickPrimary(members)
  if (!primary) return

  const existingData = parseGroupData(primary) || {}
  const mergedData: any = {
    ...existingData,
    ...(updates.billingContact !== undefined ? { billingContact: updates.billingContact } : {}),
    ...(updates.additionalCharges !== undefined ? { additionalCharges: updates.additionalCharges } : {}),
    ...('discount' in updates ? { discount: updates.discount } : {}),
  }

  // Share the totals over the rooms still in the group, so the balance asked
  // at each room's check-out adds up to the group's invoice.
  const billed = members.filter((m) => m.status !== 'cancelled')
  const prices = billed.map((m) => Number(m.totalPrice) || 0)
  const before = groupTotalsOf(existingData)
  // "10% off" follows the rooms: worked out afresh, not kept from the day it was given.
  if (mergedData.discount?.type === 'percentage') {
    const base = prices.reduce((s, p) => s + p, 0) + groupTotalsOf(mergedData).charges
    mergedData.discount = { ...mergedData.discount, amount: toCents(base * (Number(mergedData.discount.value) || 0) / 100) }
  }
  const totals = groupTotalsOf(mergedData)
  const shares = new Map(shareGroupTotals(prices, totals).map((share, i) => [billed[i].id, share]))
  const hasShares = !!(before.discount || before.charges || totals.discount || totals.charges)
  if (hasShares) mergedData.subtotal = prices.reduce((s, p) => s + p, 0)

  if (!hasShares && Object.keys(updates).length === 0) return

  for (const member of members) {
    const isPrimary = member.id === primary.id
    if (!isPrimary && !hasShares) continue
    const share = shares.get(member.id) || { discount: 0, charges: 0 }
    const data = {
      ...(isPrimary ? mergedData : parseGroupData(member) || {}),
      ...(hasShares ? { discountShare: share.discount, chargesShare: share.charges } : {}),
    }
    const notes: string = member.special_requests || member.specialRequests || ''
    const rest = notes.replace(/<!-- GROUP_DATA:.*? -->/g, '').trim()
    await db.bookings.update(member.id, { specialRequests: `${rest}\n\n<!-- GROUP_DATA:${JSON.stringify(data)} -->` })
  }
}
