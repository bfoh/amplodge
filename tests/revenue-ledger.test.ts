/**
 * Every pesewa taken appears in exactly one week, on exactly one person.
 *
 * The reports used to work each week out separately, so a charge could count
 * in the week the stay began and again in the week it was added, and a balance
 * in every week a payment touched. Fixed cases pin each of those; the
 * randomised part then checks the property itself over many made-up hotels:
 * summing the weeks gives the whole, and summing the staff gives the hotel.
 */
import {
  ALL_TIME, bookingWorths, calculateCompanyPeriodRevenue, calculateStaffWeekResultInternal,
  hotelDay, revenueByGuest, revenueEntries, roomRates, uncollectedBalances,
} from '@/services/revenue-service'
import { shareGroupTotals } from '@/lib/payment-events'
import { addExtensionPayment, chargesOwed, chargesPaid } from '@/lib/charge-payments'

let failures = 0
const check = (label: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`)
}
const r2 = (n: number) => Math.round(n * 100) / 100

const W1 = ['2026-08-10', '2026-08-16'], W2 = ['2026-08-17', '2026-08-23'], W3 = ['2026-08-24', '2026-08-30']
const staffRows = [
  { id: 'row-a', userId: 'auth-a', name: 'Ama', email: 'a@x.com' },
  { id: 'row-b', userId: 'auth-b', name: 'Kofi', email: 'b@x.com' },
]
const ev = (stage: string, amount: number, staffId: string, day: string, method = 'cash') =>
  ({ stage, amount, staffId, staffName: '', method, paidAt: `${day}T10:00:00.000Z` })
const events = (...list: any[]) => `<!-- PAYMENT_EVENTS:${JSON.stringify(list)} -->`
const groupNote = (data: any) => `<!-- GROUP_DATA:${JSON.stringify(data)} -->`
const stay = (o: any) => ({
  id: 'b1', roomId: 'r1', guestId: 'g1', status: 'checked-out', totalPrice: 500, createdBy: 'auth-a',
  checkIn: '2026-08-15T12:00:00Z', checkOut: '2026-08-19T12:00:00Z', createdAt: '2026-08-14T09:00:00Z', ...o,
})
const hotel = (o: any = {}) => ({
  bookings: [], properties: [{ id: 'r1', roomNumber: '101' }, { id: 'r2', roomNumber: '102' }],
  guests: [{ id: 'g1', name: 'G', email: 'g@x.com' }], chargesRaw: [], staffRows, standaloneSales: [], ...o,
}) as any
const total = (id: string, w: string[], h: any) => calculateStaffWeekResultInternal(id, w[0], w[1], h).grandRevenue
const company = (w: string[], h: any) => calculateCompanyPeriodRevenue(w[0], w[1], h)

// ── One stay across two weeks ──
{
  const h = hotel({
    bookings: [stay({ special_requests: events(ev('booking', 200, 'auth-a', '2026-08-14'), ev('checkout', 340, 'auth-b', '2026-08-19', 'card')) })],
    // Added in the second week, recorded under the staff ROW id.
    chargesRaw: [{ id: 'c1', bookingId: 'b1', amount: 40, category: 'minibar', createdBy: 'row-b', createdAt: '2026-08-18T20:00:00Z', paymentMethod: 'card' }],
  })
  check('deposit counts in the week it was paid', total('auth-a', W1, h), 200)
  check('and not again the week after', total('auth-a', W2, h), 0)
  check('check-out money and the charge count once, in their own week', total('auth-b', W2, h), 340)
  check('nothing of either in the week the stay began', total('auth-b', W1, h), 0)
  check('the charge is not counted as room money too', calculateStaffWeekResultInternal('auth-b', W2[0], W2[1], h).totalRevenue, 300)
  check('hotel total is what the guest paid', r2(company(W1, h).grandRevenue + company(W2, h).grandRevenue), 540)
  check('payment methods follow the week',
    calculateStaffWeekResultInternal('auth-b', W2[0], W2[1], h).bookings.map((b) => b.attributedByMethod), [{ card: 300 }])
  check('guest is credited with everything paid', revenueByGuest(h).get('g1'), 540)
}
// ── A balance nobody recorded ──
{
  const h = hotel({ bookings: [stay({ checkOutBy: 'auth-b', special_requests: events(ev('booking', 200, 'auth-a', '2026-08-14')) })] })
  check('an unrecorded balance is credited once', r2(total('auth-b', W1, h) + total('auth-b', W2, h) + total('auth-b', W3, h)), 300)
}
// ── A deposit and its stay in different weeks ──
{
  const h = hotel({ bookings: [stay({
    status: 'confirmed', checkIn: '2026-08-28T12:00:00Z', checkOut: '2026-08-29T12:00:00Z', createdAt: '2026-08-12T09:00:00Z',
    special_requests: events(ev('booking', 200, 'auth-a', '2026-08-18')) })] })
  check('a deposit counts once, on the day it was paid', [W1, W2, W3].map((w) => total('auth-a', w, h)), [0, 200, 0])
}
// ── Cancelled, free, unassigned ──
{
  const h = hotel({
    bookings: [
      stay({ status: 'cancelled', special_requests: events(ev('booking', 200, 'auth-a', '2026-08-18')) }),
      stay({ id: 'free', roomId: 'r2', totalPrice: 0, checkOutBy: 'auth-b', checkIn: '2026-08-18T12:00:00Z' }),
    ],
    chargesRaw: [{ id: 'c1', bookingId: 'b1', amount: 40, createdBy: 'auth-a', createdAt: '2026-08-18T20:00:00Z' }],
    standaloneSales: [{ id: 's1', amount: 25, staffId: '', saleDate: '2026-08-18' }],
  })
  check('a cancelled booking and its extras earn nothing', total('auth-a', W2, h), 0)
  check('a free stay is listed for one person only',
    ['auth-a', 'auth-b'].map((id) => calculateStaffWeekResultInternal(id, W2[0], W2[1], h).bookingCount), [0, 1])
  check('money naming nobody is still in the total', [company(W2, h).unassignedRevenue, company(W2, h).grandRevenue], [25, 25])
}
{
  const h = hotel({
    bookings: [stay({ special_requests: events({ ...ev('booking', 500, '', '2026-08-18'), staffName: 'Staff' }) })],
    standaloneSales: [{ id: 's1', amount: 25, staffId: '', staffName: 'Staff', saleDate: '2026-08-18' }],
  })
  check('"Staff" is not a person: the money goes to who made the booking',
    company(W2, h).byStaff.map((s) => [s.staffId, s.grandRevenue]), [['auth-a', 500]])
  check('and a sale by "Staff" is unassigned', company(W2, h).unassignedRevenue, 25)
}
// ── Two staff on one booking is one booking ──
{
  const h = hotel({ bookings: [stay({ special_requests: events(ev('booking', 200, 'auth-a', '2026-08-18'), ev('checkout', 300, 'auth-b', '2026-08-19')) })] })
  check('a booking two people handled counts once', company(W2, h).bookingCount, 1)
}
// ── Paid 500, then given 100 off ──
{
  const h = hotel({ bookings: [stay({ discountAmount: 100, finalAmount: 400, special_requests: events(ev('booking', 500, 'auth-a', '2026-08-18')) })] })
  check('revenue never exceeds what the room is worth', company(W2, h).grandRevenue, 400)
}
// ── Group discount and breakfast ──
{
  const totals = { discount: { type: 'fixed', value: 100, amount: 100 }, additionalCharges: [{ description: 'Breakfast', amount: 50 }] }
  const old = hotel({ bookings: [
    stay({ id: 'p', totalPrice: 600, createdAt: '2026-08-18T09:00:00Z', checkIn: '2026-08-18T12:00:00Z', special_requests: groupNote({ groupId: 'G', isPrimaryBooking: true, subtotal: 1000, ...totals }) }),
    stay({ id: 'm', roomId: 'r2', totalPrice: 400, createdAt: '2026-08-18T09:00:05Z', checkIn: '2026-08-18T12:00:00Z', special_requests: groupNote({ groupId: 'G' }) }),
  ] })
  check('a group is worth rooms - discount + charges', r2([...bookingWorths(old).values()].reduce((a, b) => a + b, 0)), 950)
  check('and that is what the hotel reports', company(W2, old).grandRevenue, 950)
}
// Two shapes found in the hotel's own records. A recorded payment decides.
{
  const paid = (amount: number) => `<!-- PAYMENT_DATA:${JSON.stringify({ amountPaid: amount, paymentStatus: 'full', perRoom: true })} -->`
  const base = { createdAt: '2026-08-18T09:00:00Z', checkIn: '2026-08-18T12:00:00Z' }
  const disc = (n: number, subtotal: number) => ({ groupId: 'G', isPrimaryBooking: true, subtotal, discount: { type: 'fixed', value: n, amount: n } })
  // 6 rooms at 700 and one at 2400, 200 off, the 200 also entered on the big room.
  const twice = hotel({ bookings: [
    ...Array.from({ length: 6 }, (_, i) => stay({ ...base, id: `s${i}`, roomId: `s${i}`, totalPrice: 700,
      special_requests: groupNote(i ? { groupId: 'G' } : disc(200, 6600)) + paid(700) + events(ev('booking', 700, 'auth-a', '2026-08-18')) })),
    stay({ ...base, id: 'big', roomId: 'big', totalPrice: 2400, discountAmount: 200, finalAmount: 2200,
      special_requests: groupNote({ groupId: 'G' }) + paid(2200) + events(ev('booking', 2200, 'auth-a', '2026-08-18')) }),
  ] })
  check('one discount entered in two places comes off once', company(W2, twice).grandRevenue, 6400)
  // Discounted before one room left the group.
  const shrunk = hotel({ bookings: [
    stay({ ...base, id: 'p', totalPrice: 9600, special_requests: groupNote(disc(2000, 12400)) + paid(9076.36) }),
    stay({ ...base, id: 'm', roomId: 'r2', totalPrice: 1400, special_requests: groupNote({ groupId: 'G' }) + paid(1323.64) }),
  ] })
  check('a group reports what was recorded as paid', company(W2, shrunk).grandRevenue, 10400)
  const unpaid = hotel({ bookings: [stay({ ...base, id: 'p', totalPrice: 1400, special_requests: groupNote(disc(400, 2800)) })] })
  check('with no record, a room keeps only its own part of the discount', company(W2, unpaid).grandRevenue, 1200)
}
{
  const shares = shareGroupTotals([333.33, 333.33, 333.34], { discount: 100, charges: 33.35 })
  check('group shares add back up exactly', [r2(shares.reduce((s, x) => s + x.discount, 0)), r2(shares.reduce((s, x) => s + x.charges, 0))], [100, 33.35])
}
// ── Days and rates ──
check('a timestamp near midnight belongs to the hotel day', [hotelDay('2026-08-23T23:59:59Z'), hotelDay('2026-08-24T01:30:00+02:00'), hotelDay('2026-08-23')], ['2026-08-23', '2026-08-23', '2026-08-23'])
{
  const h = hotel({ bookings: [stay({ totalPrice: 800, checkIn: '2026-08-10T12:00:00Z', checkOut: '2026-08-14T12:00:00Z' })] })
  check('ADR is per night sold; RevPAR per room per night', roomRates(W1[0], W1[1], h), { adr: 200, revPAR: r2(800 / 14), nightsSold: 4 })
  check('only the nights inside the period count', roomRates('2026-08-12', '2026-08-13', h), { adr: 200, revPAR: 100, nightsSold: 2 })
}

// ── The property itself, over random hotels ──
{
  let seed = 20261223
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rnd() * xs.length)]
  const cents = (max: number) => Math.round(rnd() * max * 100) / 100
  const weeks = Array.from({ length: 12 }, (_, i) => {
    const d = (n: number) => new Date(Date.UTC(2026, 6, 6 + i * 7 + n)).toISOString().slice(0, 10)
    return [d(0), d(6)]
  })
  // Everything is dated inside the twelve weeks, so they must hold all of it.
  const day = () => new Date(Date.UTC(2026, 6, 8 + Math.floor(rnd() * 70))).toISOString().slice(0, 10)
  const who = () => pick(['auth-a', 'auth-b', 'row-a', 'row-b', 'ghost-1', ''])
  const method = () => pick(['cash', 'mobile_money', 'card', ''])
  const bad: Record<string, number> = { weeks: 0, staff: 0, kinds: 0, worth: 0, methods: 0, charges: 0 }
  for (let run = 0; run < 150; run++) {
    const bookings: any[] = [], chargesRaw: any[] = [], standaloneSales: any[] = []
    for (let i = 0; i < 12; i++) {
      const start = day()
      const list = ['booking', 'checkin', 'checkout'].filter(() => rnd() < 0.5).map((s) => ev(s, cents(400), who(), day(), method()))
      const status = pick(['confirmed', 'checked-in', 'checked-out', 'checked-out', 'cancelled'])
      bookings.push(stay({
        id: `b${i}`, roomId: `r${i}`, status, totalPrice: cents(900), createdBy: who(), checkInBy: who(), checkOutBy: who(),
        checkIn: `${start}T12:00:00Z`, createdAt: `${day()}T08:00:00Z`, paymentMethod: method(),
        ...(rnd() < 0.3 ? { discountAmount: 20 } : {}),
        special_requests: list.length ? events(...list) : rnd() < 0.5 ? `<!-- PAYMENT_DATA:${JSON.stringify({ amountPaid: cents(500), paymentStatus: 'part', perRoom: true })} -->` : '',
      }))
      if (rnd() < 0.6) chargesRaw.push({ id: `c${i}`, bookingId: `b${i}`, amount: cents(90), category: 'food', createdBy: who(), createdAt: `${day()}T21:00:00Z`, paymentMethod: method() })
      if (rnd() < 0.4) standaloneSales.push({ id: `s${i}`, amount: cents(60), staffId: who(), saleDate: day(), paymentMethod: method() })
    }
    const h = hotel({ bookings, chargesRaw, standaloneSales })
    const whole = calculateCompanyPeriodRevenue(ALL_TIME.from, ALL_TIME.to, h)
    const byWeek = weeks.map((w) => company(w, h))
    if (r2(byWeek.reduce((s, c) => s + c.grandRevenue, 0)) !== r2(whole.grandRevenue)) bad.weeks++
    for (const c of [whole, ...byWeek]) {
      if (r2(c.byStaff.reduce((s, x) => s + x.grandRevenue, 0) + c.unassignedRevenue) !== r2(c.grandRevenue)) bad.staff++
    }
    for (const id of ['auth-a', 'auth-b', 'ghost-1']) for (const w of weeks) {
      const r = calculateStaffWeekResultInternal(id, w[0], w[1], h)
      if (r2(r.bookings.reduce((s, b) => s + b.staffAttributedRevenue, 0)) !== r.totalRevenue
        || r2(r.totalRevenue + r.additionalRevenue + r.standaloneSalesRevenue) !== r.grandRevenue) bad.kinds++
    }
    const all = revenueEntries(ALL_TIME.from, ALL_TIME.to, h)
    const worths = bookingWorths(h)
    for (const b of bookings) {
      const taken = r2(all.filter((e) => e.kind === 'room' && e.bookingId === b.id).reduce((s, e) => s + e.amount, 0))
      const worth = worths.get(b.id)!
      if (taken > worth || (b.status === 'checked-out' && taken !== worth) || (b.status === 'cancelled' && taken !== 0)) bad.worth++
    }
    for (const e of all) {
      const split = Object.values(e.byMethod)
      if (split.length && r2(split.reduce((s, v) => s + v, 0)) !== r2(e.amount)) bad.methods++
    }
    const live = chargesRaw.filter((c) => bookings.find((b) => b.id === c.bookingId).status !== 'cancelled')
    if (r2(live.reduce((s, c) => s + c.amount, 0)) !== r2(all.filter((e) => e.kind === 'charge').reduce((s, e) => s + e.amount, 0))) bad.charges++
  }
  check('random: the weeks add up to the whole', bad.weeks, 0)
  check('random: staff + unassigned = hotel', bad.staff, 0)
  check('random: rows and kinds add up to each report', bad.kinds, 0)
  check('random: a finished stay earns exactly its worth, never more', bad.worth, 0)
  check('random: payment methods add up to the money', bad.methods, 0)
  check('random: every live charge counts exactly once', bad.charges, 0)
}

// ── What is against a name is what that person was handed ──
{
  const W = ['2026-10-05', '2026-10-11']
  const snap = '<!-- GUEST_SNAPSHOT:{"name":"G"} -->'
  const oct = (o: any) => stay({ checkIn: '2026-10-05T12:00:00Z', checkOut: '2026-10-08T12:00:00Z', createdAt: '2026-10-05T09:00:00Z', checkOutBy: 'auth-b', ...o })
  const extra = (o: any) => ({ id: 'c1', bookingId: 'b1', amount: 40.35, category: 'minibar', createdBy: 'row-a', createdAt: '2026-10-06T10:00:00Z', description: 'Water', ...o })
  const held = (id: string, h: any) => calculateStaffWeekResultInternal(id, W[0], W[1], h).collectedByMethod
  const owing = (h: any) => uncollectedBalances(W[0], W[1], h).map((u) => u.amount)
  const paidRoom = ev('booking', 500, 'auth-a', '2026-10-05')

  let h = hotel({ bookings: [oct({ special_requests: snap + events(paidRoom, ev('checkout', 40.35, 'auth-b', '2026-10-08', 'mobile_money')) })], chargesRaw: [extra({ paymentMethod: 'pay_later' })] })
  check('a pay-later extra is with whoever collected it', [held('auth-a', h), held('auth-b', h)], [{ cash: 500 }, { mobile_money: 40.35 }])
  h = hotel({ bookings: [oct({ special_requests: snap + events(paidRoom) })], chargesRaw: [extra({ paymentMethod: 'pay_later' })] })
  check('an extra nobody collected is on nobody', [held('auth-a', h), held('auth-b', h), owing(h)], [{ cash: 500 }, {}, [40.35]])
  h = hotel({ bookings: [oct({ special_requests: snap + events(paidRoom) })], chargesRaw: [extra({ paymentMethod: 'cash' })] })
  check('an extra paid when added stays with who added it', [held('auth-a', h), held('auth-b', h), owing(h)], [{ cash: 540.35 }, {}, []])
  check('and check-out does not ask for it again', [chargesOwed(h.chargesRaw), chargesPaid(h.chargesRaw)], [0, 40.35])

  h = hotel({ bookings: [oct({ special_requests: snap + events(ev('booking', 200, 'auth-a', '2026-10-05'), ev('checkout', 250.5, 'auth-b', '2026-10-08')) })] })
  check('a short payment at check-out is not made up by staff', [held('auth-a', h), held('auth-b', h), owing(h)], [{ cash: 200 }, { cash: 250.5 }, [49.5]])

  const nights = extra({ amount: 300, category: 'room_extension', description: 'Stay Extension (1 night)', paymentMethod: 'mobile_money' })
  const part = addExtensionPayment(snap + events(paidRoom), { chargeId: 'c1', amount: 100, splits: [{ method: 'mobile_money', amount: 100 }], staffId: 'auth-a', paidAt: '2026-10-06T10:00:00Z' })
  h = hotel({ bookings: [oct({ status: 'checked-in', special_requests: part })], chargesRaw: [nights] })
  check('a part-paid extension counts only what was paid', held('auth-a', h), { cash: 500, mobile_money: 100 })
  h = hotel({ bookings: [oct({ special_requests: part.replace(events(paidRoom), events(paidRoom, ev('checkout', 200, 'auth-b', '2026-10-08'))) })], chargesRaw: [nights] })
  check('and the rest is with whoever took it at check-out', [held('auth-a', h), held('auth-b', h), owing(h)], [{ cash: 500, mobile_money: 100 }, { cash: 200 }, []])
  h = hotel({ bookings: [oct({ status: 'checked-in', special_requests: snap + events(paidRoom) })], chargesRaw: [{ ...nights, paymentMethod: 'pay_later' }] })
  check('an unpaid extension is on nobody yet', held('auth-a', h), { cash: 500 })

  // Before the fix, check-out wiped the first payment and kept only its own.
  h = hotel({ bookings: [oct({ special_requests: events(ev('checkout', 40.35, 'auth-b', '2026-10-08')) })], chargesRaw: [extra({ paymentMethod: 'pay_later' })] })
  check('an erased room payment goes back to who booked it', [total('auth-a', W, h), total('auth-b', W, h)], [500, 40.35])
  // Stays from before check-out recorded money are taken as settled, extras too.
  h = hotel({ bookings: [stay({ checkOutBy: 'auth-b', special_requests: events(ev('booking', 500, 'auth-a', '2026-08-15')) })], chargesRaw: [extra({ paymentMethod: 'pay_later', createdAt: '2026-08-18T10:00:00Z' })] })
  check('an older pay-later extra is not lost', revenueEntries(ALL_TIME.from, ALL_TIME.to, h).filter((e) => e.kind === 'charge').map((e) => [e.owner, e.amount]), [['auth-b', 40.35]])
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
