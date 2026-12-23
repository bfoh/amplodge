/**
 * What the guest is asked for, what is recorded, and what is reported, followed
 * through the real check-in, extension, check-out, group and invoice code.
 */
import { bookingEngine } from '@/services/booking-engine'
import { bookingChargesService } from '@/services/booking-charges-service'
import { stayExtensionService } from '@/services/stay-extension-service'
import { outstandingBalance, amountPaidOf } from '@/services/booking-payment-service'
import { createBookingGroup, updateGroupMeta, removeGroupMember, getGroupMembers } from '@/lib/booking-groups'
import { createGroupInvoiceData, createInvoiceData } from '@/services/invoice-service'
import { calculateCompanyPeriodRevenue, getAllStaffReportsForWeek, loadRevenueData } from '@/services/revenue-service'
import { analyticsService } from '@/services/analytics-service'
import { executeTool } from '@/services/staff-assistant-tools'
import { parsePaymentEvents } from '@/lib/payment-events'
import { useCheckIn } from '@/hooks/use-check-in'
import { useCheckOut } from '@/hooks/use-check-out'
import { db, __reset } from './fake-db'
import { freezeClock } from './clock'

freezeClock()
const WS = '2026-08-17', WE = '2026-08-23'
const A = { id: 'staff-a', email: 'a@amp.com', user_metadata: { full_name: 'Annor Ivy' } }
const B = { id: 'staff-b', email: 'b@amp.com', user_metadata: { full_name: 'Daniella Akesse' } }

let failures = 0
const out: string[] = []
const check = (label: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  out.push(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `\n        got  ${JSON.stringify(got)}  want ${JSON.stringify(want)}`}`)
}
const r2 = (n: number) => Math.round(n * 100) / 100

async function seed() {
  __reset()
  ;(globalThis as any).__TEST_USER__ = A
  await db.staff.create({ id: 'sa', userId: A.id, name: 'Annor Ivy', email: A.email, role: 'staff' })
  await db.staff.create({ id: 'sb', userId: B.id, name: 'Daniella Akesse', email: B.email, role: 'staff' })
  for (const [id, num] of [['r1', '201'], ['r2', '202'], ['r3', '203']]) {
    await db.properties.create({ id, roomNumber: num, status: 'available', basePrice: 350, price: 350 })
  }
}
const input = (room: string, amount: number, paid = 0): any => ({
  guest: { fullName: `Guest ${room}`, email: `g${room}@x.com`, phone: '024' }, roomType: 'Standard', roomNumber: room,
  dates: { checkIn: '2026-08-22T12:00:00', checkOut: '2026-08-23T12:00:00' }, numGuests: 1, amount, status: 'confirmed',
  source: 'reception', paymentMethod: 'cash', amountPaid: paid, paymentStatus: paid ? 'part' : 'pending',
  createdBy: A.id, createdByName: 'Annor Ivy',
})
const stored = (id: string) => db.bookings.get(id)
const company = async () => calculateCompanyPeriodRevenue(WS, WE, await loadRevenueData())
/** The Reservations list gives rows without notes; the hooks must cope with that. */
const listRow = (b: any) => ({ ...b, special_requests: '', specialRequests: '', amountPaid: 0 })
const roomOf = (b: any) => ({ id: b.roomId, roomNumber: '201', status: 'available' })

/** Every report, asked about the same week, must give the same figure. */
async function agree(label: string, want: number) {
  const [c, hr, analytics] = await Promise.all([
    company(), getAllStaffReportsForWeek(WS),
    analyticsService.getRevenueAnalytics(new Date('2026-08-17T00:00:00'), new Date('2026-08-23T23:59:59')),
  ])
  check(`${label}: hotel, HR and analytics agree`,
    [r2(c.grandRevenue), r2(hr.reports.reduce((s, r) => s + r.totalRevenue, 0)), r2(analytics.totalRevenue)], [want, want, want])
}

async function singleStay() {
  await seed()
  await bookingEngine.createBooking(input('201', 350))
  let b: any = (await db.bookings.list({}))[0]
  await useCheckIn().checkIn({
    booking: listRow(b), room: roomOf(b), guest: { id: b.guestId, name: 'G', email: 'g@x.com' },
    paymentMethod: 'cash', checkInAmount: 350, user: A,
  } as any)
  b = await stored(b.id)
  check('paid at check-in: nothing left to pay', outstandingBalance(b), 0)

  // An extension: its nights are a charge, its payment a running total.
  await db.bookingCharges.create({ bookingId: b.id, description: 'Extra night', category: 'room_extension', quantity: 1, unitPrice: 350, amount: 350, createdBy: A.id })
  await (stayExtensionService as any).recordExtensionPayment(b.id, 350)
  await bookingChargesService.addCharge({ bookingId: b.id, description: 'Charger', category: 'other', quantity: 1, unitPrice: 40, createdBy: B.id } as any)
  b = await stored(b.id)
  const charges = await bookingChargesService.getChargesForBooking(b.id)
  check('only the charger is still owed', outstandingBalance(b, charges.reduce((s, c) => s + c.amount, 0)), 40)

  // No amount given: the hook works the balance out from a row with no notes.
  await useCheckOut().checkOut({ booking: listRow(b), room: roomOf(b), guest: { id: b.guestId, name: 'G', email: 'g@x.com' }, user: B } as any)
  b = await stored(b.id)
  check('check-out records 40, and keeps the 350 from check-in',
    parsePaymentEvents(b.specialRequests).map((e) => [e.stage, e.amount]), [['checkin', 350], ['checkout', 40]])
  check('everything paid is on the booking', amountPaidOf(b), 740)
  const c = await company()
  check('the staff split is right', c.byStaff.map((s) => [s.staffId, s.grandRevenue]).sort(), [['staff-a', 700], ['staff-b', 40]])
  await agree('single stay', 740)
  const invoice = await createInvoiceData({ ...b, guest: { name: 'G' } }, { roomNumber: '201', roomType: 'Standard' })
  check('the invoice bills the same 740', invoice.charges.total, 740)
  const top = (await analyticsService.getGuestAnalytics()).topGuests[0]
  check('the top-guest list credits everything paid', top?.totalRevenue, 740)
  const guest = await db.guests.get(b.guestId)
  check('the stored guest total counts the stay once', [Number(guest.totalRevenue), Number(guest.totalStays)], [350, 1])
}

async function group() {
  await seed()
  await createBookingGroup(
    [{ bookingData: input('201', 600) }, { bookingData: input('202', 400) }] as any,
    { fullName: 'Boss', email: 'boss@x.com', phone: '024' } as any,
    [{ description: 'Breakfast', amount: 50 }] as any,
    { type: 'fixed', value: 100, amount: 100 } as any,
    { confirmation: 'none' } as any,
  )
  const groupId = JSON.parse((await db.bookings.list({}))[0].specialRequests.match(/GROUP_DATA:(.*?) -->/)[1]).groupId
  const owed = async () => (await getGroupMembers(groupId)).map((m: any) => outstandingBalance(m))
  const sum = (xs: number[]) => r2(xs.reduce((s, x) => s + x, 0))
  const billed = async () => (await createGroupInvoiceData((await getGroupMembers(groupId)).map((m: any) => ({ ...m, guest: { name: 'G' }, room: { roomNumber: '201' } })), {})).summary.balanceDue
  check('group: the rooms owe the discounted total', sum(await owed()), 950)
  check('group: the invoice says the same', await billed(), 950)

  await updateGroupMeta(groupId, { discount: { type: 'percentage', value: 10, amount: 105 } as any })
  check('group: a changed discount reaches every room', [sum(await owed()), await billed()], [945, 945])

  // A discount for one room, at the desk.
  const [first] = await getGroupMembers(groupId)
  await db.bookings.update(first.id, { discountAmount: 45, finalAmount: Number(first.totalPrice) - 45 })
  check("group: one room's own discount comes off the invoice too", [sum(await owed()), await billed()], [900, 900])

  for (const m of await getGroupMembers(groupId)) {
    await db.bookings.update(m.id, { status: 'checked-in', checkInBy: A.id })
    await useCheckOut().checkOut({ booking: listRow(m), room: roomOf(m), guest: { id: m.guestId, name: 'G', email: 'g@x.com' }, user: B } as any)
  }
  check('group: all settled', [sum(await owed()), await billed()], [0, 0])
  await agree('group', 900)

  const answer: any = await executeTool('getHotelRevenue', { period: 'thisWeek' }, { role: 'admin' } as any)
  if (answer.ok) check('the assistant gives the same figure', /900\.00/.test(answer.humanSummary), true)
  else check('the assistant answers', answer, 'ok')
}

async function removal() {
  await seed()
  await createBookingGroup(
    [{ bookingData: input('201', 600) }, { bookingData: input('202', 400) }] as any,
    { fullName: 'Boss', email: 'boss@x.com', phone: '024' } as any, [] as any,
    { type: 'percentage', value: 10, amount: 100 } as any, { confirmation: 'none' } as any,
  )
  const all = await db.bookings.list({})
  const gone = all.find((b: any) => Number(b.totalPrice) === 600), kept = all.find((b: any) => Number(b.totalPrice) === 400)
  await removeGroupMember(gone.id)
  check('removing a room leaves 10% off the other, not all of it', outstandingBalance(await stored(kept.id)), 360)
}

/** A failed read must fail the report, not show a smaller total. */
async function failedRead() {
  await seed()
  const g: any = globalThis
  g.__FAIL_TABLE__ = 'bookingCharges'
  let failed = false
  try { await loadRevenueData() } catch { failed = true } finally { delete g.__FAIL_TABLE__ }
  check('an unreadable table fails the report', failed, true)
}

for (const run of [singleStay, group, removal, failedRead]) {
  try { await run() } catch (e: any) { failures++; out.push(`FAIL  ${run.name} threw: ${e?.stack?.slice(0, 400)}`) }
}
console.log(out.join('\n'))
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
