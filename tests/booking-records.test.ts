/** A booking's notes hold its payments. No write may lose them, whatever the caller sends. */
import {
  keepBookingRecords, paidSoFar, parsePaymentEvents, recordPaymentInNotes, setAmountPaid, totalCollected,
} from '@/lib/payment-events'
import { amountPaidOf, effectiveRoomPrice, outstandingBalance } from '@/services/booking-payment-service'
import { buildEmail, collected } from '../netlify/functions/send-booking-confirmation.js'

let failures = 0
const check = (label: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`)
}
const pay = (stage: any, amount: number) => ({ stage, amount, staffId: 'a', staffName: 'A', method: 'cash', paidAt: '2026-08-18T10:00:00Z' }) as any
const snapshot = '<!-- GUEST_SNAPSHOT:{"name":"Efua"} -->'
const group = '<!-- GROUP_DATA:{"groupId":"G","groupReference":"GRP-1"} -->'
const stored = recordPaymentInNotes(`${snapshot}\n${group}\nLate arrival`, pay('booking', 200), 500)

// The original bug: a check-out writing from a copy with no notes.
{
  const { notes, restored } = keepBookingRecords(stored, recordPaymentInNotes('', pay('checkout', 300), 500))
  check('blank copy: both payments survive', parsePaymentEvents(notes).map((e) => [e.stage, e.amount]), [['booking', 200], ['checkout', 300]])
  check('blank copy: paid total is right', paidSoFar(notes), 500)
  check('blank copy: guest and group link survive', [notes.includes(snapshot), notes.includes(group)], [true, true])
  check('blank copy: the repair is reported', restored.length > 0, true)
}
check('emptying the notes keeps every record', paidSoFar(keepBookingRecords(stored, '').notes), 200)
check('a complete write is left exactly alone', keepBookingRecords(stored, `${stored} edited`), { notes: `${stored} edited`, restored: [] })
check('correcting a payment is allowed', paidSoFar(keepBookingRecords(stored, recordPaymentInNotes(stored, pay('booking', 150), 500)).notes), 150)
check('names with $ signs survive', keepBookingRecords('<!-- GUEST_SNAPSHOT:{"name":"A$&B"} -->', 'x').notes.includes('A$&B'), true)

// Balances at every step.
const at = (notes: string, charges = 0) => outstandingBalance({ totalPrice: 500, special_requests: notes }, charges)
check('after a deposit', at(stored), 300)
const checkedIn = recordPaymentInNotes(stored, pay('checkin', 300), 500)
check('paid at check-in is not asked for again', at(checkedIn), 0)
check('nor are extras hidden', at(checkedIn, 40), 40)
check('recording a stage twice counts once', paidSoFar(recordPaymentInNotes(checkedIn, pay('checkin', 300), 500)), 500)
const extended = setAmountPaid(checkedIn, paidSoFar(checkedIn) + 350, 500)
check('extension money is kept', at(extended, 350), 0)
check('and still there after check-out', paidSoFar(recordPaymentInNotes(extended, pay('checkout', 40), 500)), 890)
check('the stored notes beat a stale figure on the row', amountPaidOf({ amountPaid: 100, special_requests: checkedIn }), 500)
check('app and email agree on an extended stay',
  [totalCollected([{ id: 'x', special_requests: extended }]), collected([{ id: 'x', special_requests: extended }])], [850, 850])

// Group billing.
const share = '<!-- GROUP_DATA:{"groupId":"G","isPrimaryBooking":true,"discount":{"type":"fixed","value":100,"amount":100},"additionalCharges":[{"description":"Breakfast","amount":50}],"discountShare":60,"chargesShare":30} -->'
check("a room owes its share of the group's discount and charges", effectiveRoomPrice({ totalPrice: 600, special_requests: share }), 570)
check('with a check-in discount as well', effectiveRoomPrice({ totalPrice: 600, discountAmount: 70, finalAmount: 530, special_requests: share }), 500)
{
  const { text } = buildEmail([
    { id: '1', total_price: 600, special_requests: share }, { id: '2', total_price: 400, special_requests: group },
  ], new Map())
  check('the confirmation email totals the discounted price', /Total: [^\d]*950(\.00)?/.test(text), true)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
