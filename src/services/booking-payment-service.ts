/**
 * Recording money collected against a booking after it was created.
 *
 * A booking's payments live in two places on the row: PAYMENT_EVENTS (one entry
 * per stage, carrying who collected it and how) and PAYMENT_DATA.amountPaid
 * (the running total check-out subtracts from the bill). Anything that takes
 * money mid-stay has to write both, or the money is invisible: staff revenue
 * reports read the events, and the balance owed reads amountPaid.
 *
 * Check-out used to write neither — it showed the outstanding balance, took the
 * cash, and recorded nothing. Revenue reporting papered over that by crediting
 * any uncovered balance to the check-out staff, which quietly turned unpaid
 * stays into revenue too.
 */

import { db } from '@/lib/db'
import { toCents } from '@/lib/money'
import {
  groupShareOf,
  parsePaymentEvents,
  paidSoFar,
  recordPaymentInNotes,
  type PaymentEvent,
} from '@/lib/payment-events'

export interface RecordPaymentOptions {
  bookingId: string
  stage: PaymentEvent['stage']
  amount: number
  method: string
  splits?: Array<{ method: string; amount: number }>
  staffId: string
  staffName: string
}

/**
 * What the booking itself is worth: the room price after any discount, plus its
 * share of charges and discounts put on the whole reservation at booking time.
 */
export function effectiveRoomPrice(booking: any): number {
  const gross = Number(booking?.totalPrice ?? booking?.total_price ?? 0) || 0
  const share = groupShareOf(booking?.special_requests || booking?.specialRequests, gross)
  return Math.max(0, toCents(roomPriceAfterDiscount(booking) + share.charges - share.discount))
}

/** The room price less the discount recorded on the booking itself. */
export function roomPriceAfterDiscount(booking: any): number {
  const gross = Number(booking?.totalPrice ?? booking?.total_price ?? 0) || 0
  const discount = Number(booking?.discountAmount ?? booking?.discount_amount ?? 0) || 0
  if (discount <= 0) return gross
  const stored = booking?.finalAmount ?? booking?.final_amount
  if (stored != null && stored !== '') return Math.max(0, Number(stored))
  return Math.max(0, gross - discount)
}

/**
 * Record money collected against a booking: appends the stage's PaymentEvent
 * and brings PAYMENT_DATA.amountPaid up to match.
 *
 * Re-recording the same stage replaces that stage's event rather than adding a
 * second one, so a retried check-out cannot double-count.
 */
export async function recordBookingPayment(opts: RecordPaymentOptions): Promise<void> {
  const amount = Math.round((Number(opts.amount) || 0) * 100) / 100
  if (amount <= 0) return

  // Always read the stored row. special_requests is rewritten whole below, and
  // the rows pages hold may not carry it (the Reservations list blanks it), so
  // writing from a caller's copy would erase earlier payments, the guest
  // snapshot and the group link.
  const booking: any = await db.bookings.get(opts.bookingId)
  if (!booking) throw new Error(`recordBookingPayment: booking ${opts.bookingId} not found`)

  const specialReq: string = booking.special_requests || booking.specialRequests || ''

  const event: PaymentEvent = {
    stage: opts.stage,
    amount,
    staffId: opts.staffId || '',
    staffName: opts.staffName || '',
    method: opts.method || '',
    ...(opts.splits && opts.splits.length > 1 ? { splits: opts.splits } : {}),
    paidAt: new Date().toISOString(),
  }

  const updated = recordPaymentInNotes(specialReq, event, effectiveRoomPrice(booking))
  await db.bookings.update(opts.bookingId, { specialRequests: updated })
}

/**
 * What is still owed on a booking: its room price plus charges, less what has
 * already been paid. Used to prefill the amount collected at check-out.
 */
export function outstandingBalance(booking: any, chargesTotal: number = 0): number {
  const paid = amountPaidOf(booking)
  const owed = effectiveRoomPrice(booking) + (Number(chargesTotal) || 0) - paid
  return Math.max(0, Math.round(owed * 100) / 100)
}

/** What the guest has paid on a booking so far: from its notes where they hold payments, else the row's own figure. */
export function amountPaidOf(booking: any): number {
  const specialReq: string = booking?.special_requests || booking?.specialRequests || ''
  if (parsePaymentEvents(specialReq).length > 0) return paidSoFar(specialReq)
  return Number(booking?.amountPaid ?? 0) || paidSoFar(specialReq)
}
