/**
 * The rules behind the payment buttons: nothing is recorded that staff did not
 * choose, and what is recorded adds up to the pesewa.
 */
import { deskPayment, NO_PAYMENT_YET, paymentProblem, resolveRows, splitAcrossRooms } from '@/lib/payment-rows'
import { bookingPaymentProblem } from '@/components/PaymentRows'
import { allocateByWeight, toCents } from '@/lib/money'

let failures = 0
const check = (label: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`)
}
const stops = (label: string, problem: string | null) => check(label, !!problem, true)

stops('a new booking cannot be saved until staff say if it is paid', bookingPaymentProblem('', NO_PAYMENT_YET(), 350))
stops('paid in full still needs a method', bookingPaymentProblem('full', NO_PAYMENT_YET(), 350))
check('not yet needs nothing more', bookingPaymentProblem('later', NO_PAYMENT_YET(), 350), null)
stops('a check-out with a balance cannot be confirmed untouched', paymentProblem('desk', NO_PAYMENT_YET(), 40.35))
check('one with nothing due can', paymentProblem('desk', NO_PAYMENT_YET(), 0), null)
check('one tap records the exact balance', deskPayment([{ method: 'mobile_money' }], 40.35), { amount: 40.35, method: 'mobile_money' })
check('not paid now records nothing', [paymentProblem('desk', [{ method: 'not_paid' }], 40.35), deskPayment([{ method: 'not_paid' }], 40.35)], [null, { amount: 0, method: 'not_paid' }])
check('a bigger note is change, not revenue', deskPayment([{ method: 'cash', amount: 100 }], 40.35).amount, 40.35)
check('two methods: the second is the rest', deskPayment([{ method: 'cash', amount: 100.1 }, { method: 'card' }], 350.35),
  { amount: 350.35, method: 'card', splits: [{ method: 'cash', amount: 100.1 }, { method: 'card', amount: 250.25 }] })
stops('both methods must be chosen', paymentProblem('desk', [{ method: 'cash', amount: 100 }, { method: '' }], 350))
stops('two amounts above the balance are refused', paymentProblem('desk', [{ method: 'cash', amount: 300 }, { method: 'card', amount: 100 }], 350))
check('full is always the full price', resolveRows('full', [{ method: 'cash', amount: 5 }], 350), [{ method: 'cash', amount: 350 }])
stops('full in two methods must add up', paymentProblem('full', [{ method: 'cash', amount: 100 }, { method: 'card', amount: 200 }], 350))
stops('a part payment needs an amount', paymentProblem('part', [{ method: 'cash' }], 350))
stops('and cannot be more than the price', paymentProblem('part', [{ method: 'cash', amount: 400 }], 350))

let bad = 0
for (let n = 0; n < 3000; n++) {
  const prices = Array.from({ length: 1 + (n % 6) }, () => toCents(50 + Math.random() * 900))
  const splits = ['cash', 'mobile_money', 'card'].slice(0, 1 + (n % 3)).map((method) => ({ method, amount: toCents(Math.random() * 700 + 0.01) }))
  const perRoom = allocateByWeight(prices, toCents(splits.reduce((s, x) => s + x.amount, 0)))
  const rooms = splitAcrossRooms(splits, perRoom)
  rooms.forEach((r, i) => { if (toCents(r.reduce((s, x) => s + x.amount, 0)) !== perRoom[i]) bad++ })
  for (const x of splits) if (toCents(rooms.flat().filter((r) => r.method === x.method).reduce((s, r) => s + r.amount, 0)) !== x.amount) bad++
}
check('several rooms: every room and every method exact, 3000 times', bad, 0)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
