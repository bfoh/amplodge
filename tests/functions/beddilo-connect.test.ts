/**
 * Beddilo Connect: AMP Lodge's rooms, prices and bookings kept in step with
 * its listing on Beddilo.
 *
 * The real functions (_lib/beddilo.js, beddilo-sync.js, beddilo-webhook.js)
 * run against the in-memory database (it enforces the booking foreign key and
 * the overlap constraint) and a fake Beddilo that answers the Connect API as
 * the real one does: money in pesewas, date ranges with both ends included,
 * at most 100 updates and 5,000 nights a request, ack and cancel safe to repeat.
 */
import { createHmac } from 'node:crypto'
import { createClient, tables, uuidTables, writes } from './fake-supabase-js'
import {
  addDays, beddiloApi, buildCalendar, calendarUpdates, chunkUpdates, connect, importBooking, matchRoomTypes, pushCalendar, sync, today,
} from '../../netlify/functions/_lib/beddilo.js'
import { buildCatalog } from '../../netlify/functions/_lib/room-catalog.js'
import { handler as webhook } from '../../netlify/functions/beddilo-webhook.js'
import { handler as syncHandler } from '../../netlify/functions/beddilo-sync.js'

let failures = 0
const check = (label: string, got: any, want: any) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`)
}

// ---------------------------------------------------------------------------
// A fake Beddilo
// ---------------------------------------------------------------------------
/** Nights from today: the webhook works from the real date. */
const D = (n: number) => addDays(today(), n)

const BASE = 'https://beddilo.test/api/connect/v1'
const KEY = 'bdl_live_test'
const SECRET = 'whsec_test'

type Booking = Record<string, any>
const bed = {
  types: [
    { id: 'bt-std', code: null, name: 'Standard Room', active: true },
    { id: 'bt-fam', code: 'Family Room', name: 'Family', active: true }, // matched by its code
    { id: 'bt-royal', code: null, name: 'Royal Suite', active: true }, // nothing like it at AMP
  ],
  bookings: [] as Booking[],
  calendar: new Map<string, { units: number; price: number | null }>(),
  puts: [] as any[][],
  acks: [] as string[],
  cancels: [] as string[],
  reads: 0,
  clock: 0,
}
/** As Beddilo does on a cancellation: one room back on each night of the stay. */
function giveBack(b: Booking) {
  for (let d = b.check_in; d < b.check_out; d = addDays(d, 1)) {
    const night = bed.calendar.get(`${b.room_type.id}|${d}`)
    if (night) night.units += 1
  }
}
const stamp = () => new Date(Date.UTC(2030, 0, 1) + ++bed.clock * 1000).toISOString()
const json = (status: number, body: any) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const fail = (status: number, code: string, message: string) => json(status, { error: { code, message } })
const find = (ref: string) => bed.bookings.find((b) => b.id === ref || b.reference === ref)

async function fakeBeddilo(url: string, init: any = {}) {
  if (!url.startsWith(BASE)) throw new Error(`unexpected fetch ${url}`)
  if (init.headers?.Authorization !== `Bearer ${KEY}`) return fail(401, 'unauthorized', 'bad key')
  const u = new URL(url)
  const path = u.pathname.replace('/api/connect/v1', '')
  const method = init.method || 'GET'
  const body = init.body ? JSON.parse(init.body) : null
  let m
  if (method === 'GET' && path === '/property') return json(200, { data: { name: 'AMP Lodge', room_types: bed.types } })
  if (method === 'GET' && path === '/bookings') {
    const q = u.searchParams
    let list = [...bed.bookings].sort((a, b) => a.updated_at.localeCompare(b.updated_at))
    if (q.get('acknowledged') === 'false') list = list.filter((b) => !b.acknowledged)
    if (q.get('updated_since')) list = list.filter((b) => b.updated_at > q.get('updated_since')!)
    const limit = Number(q.get('limit') || 50)
    const page = list.slice(0, limit)
    return json(200, { data: { bookings: page, next_updated_since: page.length === limit ? page[page.length - 1].updated_at : null } })
  }
  if (method === 'GET' && (m = path.match(/^\/bookings\/([^/]+)$/))) {
    const b = find(decodeURIComponent(m[1]))
    return b ? json(200, { data: b }) : fail(404, 'booking_not_found', 'no booking')
  }
  if (method === 'POST' && (m = path.match(/^\/bookings\/([^/]+)\/acknowledge$/))) {
    const b = find(decodeURIComponent(m[1]))!
    if (b.acknowledged && b.external_ref !== body.external_ref) return fail(409, 'already_acknowledged', 'other ref')
    if (!b.acknowledged) { b.acknowledged = true; b.external_ref = body.external_ref; b.updated_at = stamp(); bed.acks.push(b.reference) }
    return json(200, { data: b })
  }
  if (method === 'POST' && (m = path.match(/^\/bookings\/([^/]+)\/cancel$/))) {
    const b = find(decodeURIComponent(m[1]))!
    if (!['pending_payment', 'pending_confirmation', 'confirmed', 'cancelled'].includes(b.status)) return fail(409, 'cannot_cancel', 'started')
    if (b.status !== 'cancelled') {
      b.status = 'cancelled'; b.cancellation_reason = body.reason; b.updated_at = stamp(); bed.cancels.push(b.reference)
      giveBack(b)
    }
    return json(200, { data: b })
  }
  if (method === 'GET' && path === '/availability') {
    const from = u.searchParams.get('from')!, to = u.searchParams.get('to')!
    let n = 0
    for (let d = from; d <= to; d = addDays(d, 1)) n++
    if (n > 400) return fail(400, 'invalid_query', 'at most 400 nights')
    bed.reads++
    return json(200, {
      data: bed.types.map((t) => {
        const days = []
        for (let d = from; d <= to; d = addDays(d, 1)) {
          const night = bed.calendar.get(`${t.id}|${d}`)
          if (night) days.push({ stay_date: d, units_available: night.units, price: night.price, closed: false, min_stay: null })
        }
        return { room_type: { id: t.id, code: t.code, name: t.name }, days }
      }),
    })
  }
  if (method === 'PUT' && path === '/availability') {
    const updates = body.updates
    let nights = 0
    for (const up of updates) {
      if (!bed.types.some((t) => t.id === up.room_type)) return fail(422, 'unknown_room_type', up.room_type)
      for (let d = up.from; d <= up.to; d = addDays(d, 1)) nights++
    }
    if (updates.length > 100 || nights > 5000) return fail(422, 'invalid_body', 'too big')
    for (const up of updates) {
      for (let d = up.from; d <= up.to; d = addDays(d, 1)) bed.calendar.set(`${up.room_type}|${d}`, { units: up.units_available, price: up.price })
    }
    bed.puts.push(updates)
    return json(200, { data: { updated: nights } })
  }
  return fail(404, 'not_found', `${method} ${path}`)
}
;(globalThis as any).fetch = fakeBeddilo

const api = beddiloApi({ key: KEY, base: BASE })
const bedNight = (typeId: string, d: string) => bed.calendar.get(`${typeId}|${d}`)

let refs = 0
function beddiloBooking(over: Partial<Booking> = {}): Booking {
  const n = ++refs
  const b = {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    reference: `BK-T${n}`,
    status: 'confirmed',
    source: 'website',
    room_type: { id: 'bt-std', code: null, name: 'Standard Room' },
    check_in: D(9),
    check_out: D(11),
    amounts: { currency: 'GHS', rate_per_unit: 35000, total: 70000, discount: 7000, final: 63000, paid: 0 },
    discount_reason: 'Early offer',
    payment_status: 'unpaid',
    guest: { first_name: 'Ama', last_name: 'Mensah', phone: '+233200000001', email: null },
    notes: null,
    acknowledged: false,
    external_ref: null,
    updated_at: stamp(),
    ...over,
  }
  bed.bookings.push(b)
  return b
}

// ---------------------------------------------------------------------------
// AMP Lodge's data
// ---------------------------------------------------------------------------
const type = (id: string, name: string, base_price: number, created_at = '2025-12-14T20:53:48Z') => ({ id, name, base_price, capacity: 2, max_occupancy: 2, description: '', created_at })
const room = (id: string, room_number: string, property_type_id: string, status = 'active') => ({ id, name: `Room ${room_number}`, room_number, property_type_id, status })

tables.room_types = [type('std', 'Standard Room', 350), type('std-dup', 'Standard Room', 100, '2026-06-05T00:00:00Z'), type('fam', 'Family Room', 700)]
tables.properties = [
  room('p101', '101', 'std'),
  room('p102', '102', 'std'),
  room('p103', '103', 'std', 'maintenance'), // never sold
  room('p108', '108', 'fam'),
]
tables.rooms = [
  { id: 'p101', room_number: '101', room_type_id: 'std', status: 'available' },
  { id: 'p108', room_number: '108', room_type_id: 'fam', status: 'available' },
] // 102 has no mirror yet: booking it must create one
uuidTables.add('bookings')
tables.bookings = []
tables.guests = [{ id: 'g-existing', name: 'Kofi Boateng', email: 'kofi@example.com', phone: '+233200000009' }]
tables.staff = []
tables.beddilo_links = []
tables.beddilo_state = []

const NOW = new Date()
const START = today(NOW)
const later = (ms: number) => new Date(NOW.getTime() + ms)

const sign = (raw: string) => `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`
const deliver = async (event: string, bookingId: string, signature?: string) => {
  const raw = JSON.stringify({ event, tenant_id: 't', timestamp: NOW.toISOString(), data: { booking_id: bookingId } })
  const res = await webhook({ httpMethod: 'POST', headers: { 'x-beddilo-signature': signature ?? sign(raw) }, body: raw, isBase64Encoded: false } as any)
  return { status: res.statusCode, body: JSON.parse(res.body) }
}
const ampBooking = (beddiloId: string) => tables.bookings.find((b) => b.client_request_id === beddiloId)

async function main() {
  // --- Room types
  const catalog = buildCatalog(tables.room_types, tables.properties)
  const pairs = matchRoomTypes(bed.types, catalog)
  check('Beddilo room types matched by name, or by code', pairs.map((p) => `${p.beddilo.id}=${p.entry.type.id}`), ['bt-std=std', 'bt-fam=fam'])

  // --- Calendar maths
  const cal = buildCalendar(pairs, [{ room_id: 'p101', check_in: D(1), check_out: D(3) }], [{ typeId: 'bt-std', check_in: D(2), check_out: D(3) }], START, 5)
  check('rooms free per night: 2 sellable, less bookings and holds; price in pesewas', cal['bt-std'], ['2|35000', '1|35000', '0|35000', '2|35000', '2|35000'])
  check('the first send covers every night, in ranges of equal value', calendarUpdates(cal, START, null).filter((u) => u.room_type === 'bt-std').map((u) => `${u.from}..${u.to}=${u.units_available}`), [`${D(0)}..${D(0)}=2`, `${D(1)}..${D(1)}=1`, `${D(2)}..${D(2)}=0`, `${D(3)}..${D(4)}=2`])
  const next = { 'bt-std': ['2|35000', '2|35000', '0|35000', '2|35000', '2|35000'] }
  check('a later send covers only the nights that changed', calendarUpdates(next, START, { start: START, nights: cal }), [{ room_type: 'bt-std', from: D(1), to: D(1), units_available: 2, price: 35000 }])
  const shifted = { 'bt-std': ['1|35000', '0|35000', '2|35000', '2|35000', '2|35000'] }
  check('a day later, the comparison lines up by date', calendarUpdates(shifted, addDays(START, 1), { start: START, nights: cal }).map((u) => `${u.from}..${u.to}`), [`${D(5)}..${D(5)}`])
  const many = Array.from({ length: 250 }, (_, i) => ({ room_type: 'bt-std', from: addDays(START, i), to: addDays(START, i), units_available: 1, price: 1 }))
  check('requests stay within 100 updates', chunkUpdates(many).map((c) => c.length), [100, 100, 50])
  const long = Array.from({ length: 16 }, () => ({ room_type: 'bt-std', from: START, to: addDays(START, 364), units_available: 1, price: 1 }))
  check('requests stay within 5,000 nights', chunkUpdates(long).map((c) => c.length), [13, 3])

  // --- First run: the whole calendar goes to Beddilo.
  tables.bookings.push({ id: 'amp-1', room_id: 'p101', check_in: D(4), check_out: D(6), status: 'confirmed' })
  tables.bookings.push({ id: 'amp-2', room_id: 'p102', check_in: D(4), check_out: D(5), status: 'checked-out' }) // over: frees the room
  const db = createClient() as any
  let report = await sync(db, api, { now: NOW })
  check('first run: no errors', report.errors, [])
  check('first run: a year of nights for both matched types', report.calendar, { nights_sent: 730, updates: 4 })
  check('Beddilo holds 2 Standard rooms free at GH₵350 on an empty night', bedNight('bt-std', D(0)), { units: 2, price: 35000 })
  check('…and 1 on a night room 101 is booked here', bedNight('bt-std', D(4)), { units: 1, price: 35000 })
  check('the Royal Suite (no match here) is left alone', [...bed.calendar.keys()].some((k) => k.startsWith('bt-royal')), false)
  check('the year ends the night before today + 365', [bedNight('bt-std', addDays(START, 364)) !== undefined, bedNight('bt-std', addDays(START, 365)) === undefined], [true, true])


  // --- Nothing changed: nothing sent.
  bed.puts = []
  report = await sync(db, api, { now: later(5 * 60_000) })
  check('nothing changed: nothing sent', [report.calendar, bed.puts.length], [{ nights_sent: 0, updates: 0 }, 0])

  // --- A booking made at the front desk: only its nights go.
  tables.bookings.push({ id: 'amp-3', room_id: 'p102', check_in: D(31), check_out: D(34), status: 'reserved' })
  report = await sync(db, api, { now: later(10 * 60_000) })
  check('a front-desk booking sends just its three nights', report.calendar, { nights_sent: 3, updates: 1 })
  check('…and Beddilo now has 1 free those nights', bedNight('bt-std', D(32)), { units: 1, price: 35000 })

  // --- A Beddilo booking (pay at the lodge) arrives by webhook.
  const b1 = beddiloBooking({ check_in: D(9), check_out: D(11) })
  let res = await deliver('booking.created', b1.id)
  check('webhook: booked here', [res.status, res.body.outcome, res.body.room], [200, 'booked', '101'])
  const a1 = ampBooking(b1.id)
  check('the AMP booking: confirmed, from Beddilo, final price in cedis', [a1?.status, a1?.source, a1?.total_price, a1?.room_id, a1?.check_in, a1?.check_out], ['confirmed', 'beddilo', 630, 'p101', D(9), D(11)])
  check('…with the Beddilo reference and how it is paid', a1?.special_requests, '[Beddilo BK-T1] Pays at the lodge. Discount GH₵70 (Early offer).')
  check('…for a new guest with the phone Beddilo has', tables.guests.find((g) => g.id === a1?.guest_id)?.name, 'Ama Mensah')
  check('acknowledged on Beddilo with the room', [b1.acknowledged, b1.external_ref], [true, 'AMP Lodge room 101'])
  check('the calendar went straight away: one Standard room left those nights', bedNight('bt-std', D(9)), { units: 1, price: 35000 })

  // --- The same booking again (a repeat delivery, then the scheduled run): booked once.
  res = await deliver('booking.confirmed', b1.id)
  check('a repeat delivery books nothing new', [res.body.outcome, tables.bookings.filter((b) => b.client_request_id === b1.id).length], ['already', 1])
  report = await sync(db, api, { now: later(15 * 60_000) })
  check('nor does the next run', [report.errors, tables.bookings.filter((b) => b.client_request_id === b1.id).length], [[], 1])

  // --- A second Beddilo booking, missed by the webhook: the run takes it in, in room 102 (mirror created).
  const b2 = beddiloBooking({ check_in: D(9), check_out: D(10), guest: { first_name: 'Kofi', last_name: 'Boateng', phone: null, email: 'kofi@example.com' } })
  report = await sync(db, api, { now: later(20 * 60_000) })
  check('a missed delivery is picked up by the run', report.bookings.map((r: any) => `${r.reference}:${r.outcome}:${r.room ?? ''}`), ['BK-T2:booked:102'])
  check('…for the guest already on file', ampBooking(b2.id)?.guest_id, 'g-existing')
  check('…and room 102 got its mirror row', tables.rooms.some((r) => r.id === 'p102'), true)
  check('…and Beddilo shows none left that night', bedNight('bt-std', D(9)), { units: 0, price: 35000 })

  // --- No room free here: not acknowledged, so Beddilo alerts the owner.
  const b3 = beddiloBooking({ check_in: D(9), check_out: D(10) })
  report = await sync(db, api, { now: later(25 * 60_000) })
  check('fully booked here: not booked, not acknowledged', [report.bookings.map((r: any) => r.outcome), b3.acknowledged, !!ampBooking(b3.id)], [['no_room'], false, false])

  // --- A room type with no match here: left for the owner.
  const b4 = beddiloBooking({ room_type: { id: 'bt-royal', code: null, name: 'Royal Suite' } })
  const { pairs: livePairs } = await connect(db, api)
  check('a room type not matched here: left unacknowledged', [(await importBooking(db, api, livePairs, b4)).outcome, b4.acknowledged], ['unknown_type', false])

  // --- Waiting for online payment: not booked here yet, but its room is held.
  const b5 = beddiloBooking({ status: 'pending_payment', check_in: D(61), check_out: D(63), room_type: { id: 'bt-fam', code: 'Family Room', name: 'Family' } })
  report = await sync(db, api, { now: later(30 * 60_000) })
  check('pending payment: not booked here yet', !!ampBooking(b5.id), false)
  check('…but its nights show no Family room free', bedNight('bt-fam', D(61)), { units: 0, price: 70000 })
  b5.status = 'confirmed'; b5.amounts = { ...b5.amounts, paid: 140000, final: 140000, discount: 0 }; b5.updated_at = stamp()
  res = await deliver('payment.received', b5.id)
  check('once paid: booked into room 108, marked paid', [res.body.outcome, res.body.room, ampBooking(b5.id)?.special_requests], ['booked', '108', '[Beddilo BK-T5] Paid on Beddilo: GH₵1400.'])
  check('…and the room stays held on Beddilo (now by the booking itself)', bedNight('bt-fam', D(61)), { units: 0, price: 70000 })

  // --- Cancelled on Beddilo: cancelled here, nothing sent back.
  b2.status = 'cancelled'; b2.updated_at = stamp()
  res = await deliver('booking.cancelled', b2.id)
  check('cancelled on Beddilo: cancelled here', [res.body.outcome, ampBooking(b2.id)?.status], ['cancelled', 'cancelled'])
  check('…its room still shows taken: BK-T3 is waiting for it', bedNight('bt-std', D(9)), { units: 0, price: 35000 })
  report = await sync(db, api, { now: later(35 * 60_000) })
  check('the next run books the waiting BK-T3 into the freed room', [report.bookings.map((r: any) => `${r.reference}:${r.outcome}:${r.room ?? ''}`), b3.acknowledged], [['BK-T3:booked:102', 'BK-T4:unknown_type:'], true])
  check('…and no cancellation is sent back', [report.cancellations_sent, bed.cancels], [[], []])

  // --- Cancelled here by staff: sent to Beddilo once.
  ampBooking(b1.id)!.status = 'cancelled'
  report = await sync(db, api, { now: later(40 * 60_000) })
  check('cancelled here: cancelled on Beddilo', [report.cancellations_sent, b1.status, b1.cancellation_reason], [['BK-T1'], 'cancelled', 'Cancelled at AMP Lodge'])
  // Beddilo gives the room back itself on the cancellation; the same run reads
  // its calendar back and puts the count right (found live on 2026-12-17: 8 of 7).
  check('…and its nights show the rooms really free here, not one too many', [bedNight('bt-std', D(9))?.units, bedNight('bt-std', D(10))?.units], [1, 2])
  report = await sync(db, api, { now: later(45 * 60_000) })
  check('…once', [report.cancellations_sent, bed.cancels], [[], ['BK-T1']])

  // --- Deleted here: also cancelled on Beddilo.
  const a5 = ampBooking(b5.id)!
  tables.bookings = tables.bookings.filter((b) => b !== a5)
  tables.beddilo_links.find((l) => l.beddilo_booking_id === b5.id)!.booking_id = null // on delete set null
  // As happened live: the calendar goes first (a webhook's push), showing the
  // room free again; then the run sends the cancellation, and Beddilo gives
  // the room back a second time on its own.
  await pushCalendar(db, api, livePairs)
  check('the freed Family room shows on Beddilo', bedNight('bt-fam', D(61))?.units, 1)
  report = await sync(db, api, { now: later(50 * 60_000) })
  check('deleted here: cancelled on Beddilo', [report.cancellations_sent, b5.status], [['BK-T5'], 'cancelled'])
  check('…with the Family room counted once', bedNight('bt-fam', D(61))?.units, 1)

  // --- A guest already checked in here: a Beddilo cancellation doesn't throw them out.
  const b6 = beddiloBooking({ check_in: D(19), check_out: D(21) })
  await deliver('booking.created', b6.id)
  ampBooking(b6.id)!.status = 'checked-in'
  b6.status = 'cancelled'; b6.updated_at = stamp()
  res = await deliver('booking.cancelled', b6.id)
  check('checked in here: kept, though cancelled on Beddilo', [res.body.outcome, ampBooking(b6.id)?.status], ['kept', 'checked-in'])

  // --- Whatever moved Beddilo's calendar, the next run puts it right, and only those nights.
  bed.calendar.get(`bt-std|${D(200)}`)!.units = 9
  bed.calendar.delete(`bt-fam|${D(300)}`)
  report = await sync(db, api, { now: later(60 * 60_000) })
  check('drift on Beddilo is put right: just the nights that differ', [report.calendar, bedNight('bt-std', D(200)), bedNight('bt-fam', D(300))], [{ nights_sent: 2, updates: 2 }, { units: 2, price: 35000 }, { units: 1, price: 70000 }])

  // --- The webhook refuses what Beddilo didn't sign.
  res = await deliver('booking.created', b6.id, 'sha256=0000')
  check('a delivery with a wrong signature is refused', res.status, 401)
  const enquiry = JSON.stringify({ event: 'enquiry.created', data: { enquiry_id: 'e1' } })
  const ignored = await webhook({ httpMethod: 'POST', headers: { 'x-beddilo-signature': sign(enquiry) }, body: enquiry } as any)
  check('other events are answered and ignored', [ignored.statusCode, JSON.parse(ignored.body).ignored], [200, 'enquiry.created'])

  // --- The scheduled function: off without a key, otherwise runs.
  // Netlify's scheduler sends { next_run } and no special header.
  const cron = { httpMethod: 'POST', headers: {}, body: JSON.stringify({ next_run: '2030-01-01T00:05:00.000Z' }) } as any
  delete process.env.BEDDILO_API_KEY
  check('no key: the scheduled run does nothing', JSON.parse((await syncHandler(cron)).body), { skipped: 'BEDDILO_API_KEY is not set' })
  process.env.BEDDILO_API_KEY = KEY
  const ran = await syncHandler(cron)
  check('with a key: it runs', [ran.statusCode, JSON.parse(ran.body).errors], [200, []])
  const anyone = await syncHandler({ httpMethod: 'POST', headers: {} } as any)
  check('nobody else can run it', anyone.statusCode, 401)
  const legacy = await syncHandler({ httpMethod: 'POST', headers: { 'x-netlify-cron': '1' } } as any)
  check('…and the x-netlify-cron header still works', legacy.statusCode, 200)

  // --- Nothing here was written outside the tables it should touch.
  const touched = [...new Set(writes.map((w) => w.table))].sort()
  check('tables written', touched, ['beddilo_links', 'beddilo_state', 'bookings', 'guests', 'rooms'])

  console.log(failures ? `FAILURE: ${failures} failed` : 'ALL PASS beddilo connect: calendar out, bookings in, cancellations both ways, signed webhook')
  process.exit(failures ? 1 : 0)
}

process.env.SUPABASE_URL = 'http://localhost'
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service'
process.env.BEDDILO_API_KEY = KEY
process.env.BEDDILO_API_URL = BASE
process.env.BEDDILO_WEBHOOK_SECRET = SECRET

main().catch((err) => {
  console.log('FAIL  crashed', err)
  console.log('FAILURE')
  process.exit(1)
})
