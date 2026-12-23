/**
 * What a person holds at the end of the week is what the app says they hold.
 *
 * Made-up weeks run through the real booking, check-in, extras, extension,
 * sale and check-out code. Every time money changes hands the test writes it in
 * its own tally, per person and per method, without looking at the app. At the
 * end the two must be the same to the pesewa, and whatever guests still owed
 * when they left must be on nobody.
 */
import { bookingEngine } from '@/services/booking-engine'
import { bookingChargesService } from '@/services/booking-charges-service'
import { standaloneSalesService } from '@/services/standalone-sales-service'
import { stayExtensionService } from '@/services/stay-extension-service'
import { outstandingBalance } from '@/services/booking-payment-service'
import { deskPayment, paymentProblem, type PaymentRow } from '@/lib/payment-rows'
import { appendPaymentEvent, buildBookingPaymentEvent } from '@/lib/payment-events'
import { chargesOwed } from '@/lib/charge-payments'
import { calculateCompanyPeriodRevenue, fetchBookingsForStaffWeek, loadRevenueData, uncollectedBalances } from '@/services/revenue-service'
import { useCheckIn } from '@/hooks/use-check-in'
import { useCheckOut } from '@/hooks/use-check-out'
import { db, __reset } from './fake-db'
import { freezeClock } from './clock'

freezeClock('2026-10-10T12:00:00.000Z')
const WS = '2026-10-05', WE = '2026-10-11'
const people = ['a', 'b', 'c'].map((k) => ({ id: `auth-${k}`, row: `row-${k}`, email: `${k}@x.com`, user_metadata: { full_name: `Staff ${k}` } }))

let seed = 7
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
const pick = <T,>(list: T[]): T => list[Math.floor(rnd() * list.length)]
const money = (max: number) => Math.round((rnd() * max + 0.01) * 100) / 100
const r2 = (n: number) => Math.round(n * 100) / 100
const METHODS = ['cash', 'mobile_money', 'card'] as const

let failures = 0
const fail = (label: string, got: any, want: any) => { failures++; console.log(`FAIL  ${label}  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`) }
const tidy = (o: Record<string, number>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, r2(v)]).filter(([, v]) => v !== 0).sort() as any)

/** What staff tap at the desk: one method, two that add up, a short payment, too much, or nothing. */
function tapped(due: number): PaymentRow[] {
  const [one, two] = rnd() < 0.5 ? ['cash', 'mobile_money'] : ['card', 'cash']
  const kind = rnd()
  if (kind < 0.35) return [{ method: one }]
  if (kind < 0.6 && due > 1) return [{ method: one, amount: money(due - 0.5) }, { method: two }]
  if (kind < 0.75) return [{ method: one, amount: Math.min(due, money(due)) }]
  if (kind < 0.85) return [{ method: one, amount: r2(due + 7.77) }]
  return [{ method: 'not_paid' }]
}

async function week(run: number) {
  __reset()
  for (const p of people) await db.staff.create({ id: p.row, userId: p.id, name: p.user_metadata.full_name, email: p.email, role: 'staff' })
  const hands: Record<string, Record<string, number>> = Object.fromEntries(people.map((p) => [p.id, {}]))
  const take = (p: any, method: string, amount: number) => { hands[p.id][method] = r2((hands[p.id][method] || 0) + amount) }
  const hand = (p: any, paid: { amount: number; method: string; splits?: any[] }) => {
    for (const x of paid.splits || [paid]) if (x.amount > 0) take(p, x.method, x.amount)
  }
  const act = (p: any) => { (globalThis as any).__TEST_USER__ = p; return p }
  let owed = 0

  for (let n = 1; n <= 5; n++) {
    const price = money(900) + 50, room = String(200 + n)
    await db.properties.create({ id: `r${n}`, roomNumber: room, status: 'available', basePrice: price, price })
    const booker = act(pick(people))
    const deposit = rnd() < 0.5 ? 0 : rnd() < 0.5 ? r2(price) : money(price - 1)
    const depositMethod = pick([...METHODS])
    const paymentType = deposit === 0 ? 'pending' as const : deposit === r2(price) ? 'full' as const : 'part' as const
    // As every booking screen does.
    const event = buildBookingPaymentEvent({ paymentType, amount: deposit, staffId: booker.id, staffName: booker.user_metadata.full_name, method: depositMethod })
    await bookingEngine.createBooking({
      specialRequests: event ? appendPaymentEvent('', event) : undefined,
      guest: { fullName: `Guest ${n}`, email: `g${n}@x.com`, phone: '024' }, roomType: 'Standard', roomNumber: room,
      dates: { checkIn: '2026-10-10T12:00:00', checkOut: '2026-10-11T12:00:00' }, numGuests: 1, amount: r2(price), status: 'confirmed',
      source: 'reception', paymentMethod: depositMethod, amountPaid: deposit,
      paymentStatus: paymentType, createdBy: booker.id, createdByName: booker.user_metadata.full_name,
    } as any)
    if (deposit) take(booker, depositMethod, deposit)
    let b: any = (await db.bookings.list({})).find((x: any) => x.roomId === `r${n}`)
    const roomRow = { id: `r${n}`, roomNumber: room, status: 'available' }
    const guest = { id: b.guestId, name: `Guest ${n}`, email: `g${n}@x.com` }

    const clerk = act(pick(people))
    const left = r2(price - deposit)
    const inRows = tapped(left)
    if (paymentProblem('desk', inRows, left)) fail(`week ${run}: check-in rows`, paymentProblem('desk', inRows, left), null)
    const atCheckIn = deskPayment(inRows, left)
    await useCheckIn().checkIn({ booking: b, room: roomRow, guest, paymentMethod: atCheckIn.method, paymentSplits: atCheckIn.splits, checkInAmount: atCheckIn.amount, user: clerk } as any)
    hand(clerk, atCheckIn)

    for (let k = Math.floor(rnd() * 4); k > 0; k--) {
      const seller = act(pick(people)), method = pick([...METHODS, 'pay_later'] as string[])
      const unitPrice = money(60), quantity = 1 + Math.floor(rnd() * 3)
      await bookingChargesService.addCharge({ bookingId: b.id, description: 'Drink', category: 'minibar', quantity, unitPrice, paymentMethod: method, createdBy: seller.row } as any)
      if (method !== 'pay_later') take(seller, method, r2(quantity * unitPrice))
    }

    if (rnd() < 0.6) {
      const extender = act(pick(people))
      const discount = rnd() < 0.3 ? money(20) : 0
      const cost = r2(r2(price) - discount)
      const kind = pick(['full', 'part', 'later'])
      const amount = kind === 'full' ? cost : kind === 'part' ? Math.min(cost, money(cost)) : 0
      const cash = kind === 'full' ? r2(amount / 3) : amount
      const splits = amount === 0 ? undefined
        : [{ method: 'cash', amount: cash }, { method: 'mobile_money', amount: r2(amount - cash) }].filter((s) => s.amount > 0)
      const done = await stayExtensionService.extendStay(b.id, '2026-10-12T12:00:00', undefined, extender.id, discount || undefined, '', splits)
      if (!done.success) return fail(`week ${run}: extension`, done, 'success')
      for (const s of splits || []) take(extender, s.method, s.amount)
    }

    if (rnd() < 0.8) {
      const leaver = act(pick(people))
      b = await db.bookings.get(b.id)
      const balance = outstandingBalance(b, chargesOwed(await bookingChargesService.getChargesForBooking(b.id)))
      const payment = deskPayment(tapped(balance), balance)
      await useCheckOut().checkOut({ booking: b, room: roomRow, guest, user: leaver, payment } as any)
      hand(leaver, payment)
      owed = r2(owed + balance - payment.amount)
    }
  }
  const seller = act(pick(people)), saleMethod = pick([...METHODS]), sale = money(80)
  await standaloneSalesService.addSale({ description: 'Coke', category: 'drinks', quantity: 1, unitPrice: sale, amount: sale, staffId: seller.id, staffName: seller.user_metadata.full_name, saleDate: '2026-10-10', paymentMethod: saleMethod, notes: '' } as any)
  take(seller, saleMethod, sale)

  for (const p of people) {
    const got = await fetchBookingsForStaffWeek(p.id, WS, WE)
    const want = tidy(hands[p.id])
    if (JSON.stringify(tidy(got.collectedByMethod)) !== JSON.stringify(want)) fail(`week ${run}: ${p.id} by method`, tidy(got.collectedByMethod), want)
    const total = r2(Object.values(want as Record<string, number>).reduce((s, v) => s + v, 0))
    if (got.grandRevenue !== total) fail(`week ${run}: ${p.id} total`, got.grandRevenue, total)
  }
  const shared = await loadRevenueData()
  const hotel = calculateCompanyPeriodRevenue(WS, WE, shared)
  const all = r2(Object.values(hands).flatMap((h) => Object.values(h)).reduce((s, v) => s + v, 0))
  if (hotel.grandRevenue !== all || hotel.unassignedRevenue !== 0) fail(`week ${run}: hotel`, [hotel.grandRevenue, hotel.unassignedRevenue], [all, 0])
  const open = r2(uncollectedBalances('2026-10-01', '2026-10-31', shared).reduce((s, u) => s + u.amount, 0))
  if (open !== owed) fail(`week ${run}: not collected`, open, owed)
}

const WEEKS = 200
for (let run = 1; run <= WEEKS; run++) {
  try { await week(run) } catch (e: any) { fail(`week ${run} threw`, e?.stack?.slice(0, 300), '') }
}
console.log(`${WEEKS} weeks of made-up stays, three people`)
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
