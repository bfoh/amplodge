/**
 * Beddilo Connect: AMP Lodge's listing on Beddilo (gh-hostels.com), kept in
 * step with this system through Beddilo's Connect API.
 *
 *  - Calendar: for each room type listed on Beddilo, the rooms free each night
 *    for the next year and the nightly price, worked out exactly as the website
 *    does (_lib/room-catalog.js). Each run reads back the calendar Beddilo holds
 *    and sends only the nights that differ, so anything that moved it (Beddilo
 *    takes a room for a booking and gives one back on a cancellation, on its
 *    own) is put right within five minutes.
 *  - Bookings: a confirmed Beddilo booking is booked into a free room of the
 *    matching type here (source 'beddilo'), then acknowledged on Beddilo with
 *    the room. If no room is free it is left unacknowledged, and Beddilo alerts
 *    the owner by SMS and email to sort it out by hand.
 *  - Cancellations go both ways: a booking cancelled on Beddilo is cancelled
 *    here; a Beddilo booking cancelled (or deleted) here is cancelled on Beddilo.
 *
 * Room types are matched by name: a Beddilo room type goes with the AMP room
 * type whose name is the Beddilo type's code (set on Beddilo under Settings →
 * Integrations), or else the same name. Types with no match aren't touched.
 *
 * Money: Beddilo counts pesewas, this system cedis. Dates are Ghana time (GMT).
 * Developer guide: https://gh-hostels.com/developers/connect
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { ACTIVE_BOOKING_STATUSES, busyRoomIds, ensureRoomMirror, freeRooms, loadCatalog, typePrice } from './room-catalog.js'

export const DEFAULT_API = 'https://gh-hostels.com/api/connect/v1'
/** Nights sent ahead, from today. */
export const HORIZON_DAYS = 365
const MAX_UPDATES = 100
const MAX_NIGHTS = 5000
/** Beddilo statuses that are a stay to book here. */
const BOOKABLE = ['confirmed', 'checked_in']
/** Outcomes left out of a run's report: nothing was done. */
const QUIET = new Set(['waiting', 'already', 'not_here'])
/** Beddilo statuses that still hold a room on Beddilo but aren't booked here yet. */
const HOLDING = ['pending_payment', 'pending_confirmation', 'confirmed', 'checked_in']

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
const day = (v) => String(v ?? '').slice(0, 10)

export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

/** Today in Ghana (GMT, no daylight saving). */
export const today = (now = new Date()) => now.toISOString().slice(0, 10)

// ---------------------------------------------------------------------------
// Configuration and the API
// ---------------------------------------------------------------------------

/** The connection's settings, or null when no API key is set (the connection is off). */
export function beddiloConfig(env = process.env) {
  const key = env.BEDDILO_API_KEY
  if (!key) return null
  return {
    key,
    base: (env.BEDDILO_API_URL || DEFAULT_API).replace(/\/+$/, ''),
    webhookSecret: env.BEDDILO_WEBHOOK_SECRET || null,
  }
}

export class BeddiloError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function beddiloApi(config, fetchImpl = globalThis.fetch) {
  async function call(method, path, body) {
    const res = await fetchImpl(`${config.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.key}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    let json = null
    try {
      json = await res.json()
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      throw new BeddiloError(res.status, json?.error?.code ?? 'http_error', json?.error?.message ?? `Beddilo answered ${res.status}`)
    }
    return json?.data
  }
  const ref = (r) => encodeURIComponent(r)
  return {
    property: () => call('GET', '/property'),
    booking: (r) => call('GET', `/bookings/${ref(r)}`),
    bookings: (query) => call('GET', `/bookings?${new URLSearchParams(query)}`),
    acknowledge: (r, externalRef) => call('POST', `/bookings/${ref(r)}/acknowledge`, { external_ref: externalRef }),
    cancel: (r, reason) => call('POST', `/bookings/${ref(r)}/cancel`, { reason }),
    putAvailability: (updates) => call('PUT', '/availability', { updates }),
    availability: (query) => call('GET', `/availability?${new URLSearchParams(query)}`),
  }
}

/** True when `header` is `sha256=<hex HMAC-SHA256 of the raw body>` with the endpoint's secret. */
export function verifySignature(rawBody, header, secret) {
  if (!secret || !header || typeof rawBody !== 'string') return false
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`)
  const given = Buffer.from(String(header).trim())
  return expected.length === given.length && timingSafeEqual(expected, given)
}

// ---------------------------------------------------------------------------
// Room types
// ---------------------------------------------------------------------------

/**
 * Each active Beddilo room type with the AMP catalogue entry it stands for:
 * the AMP type named like the Beddilo type's code, or else like its name.
 */
export function matchRoomTypes(beddiloTypes, catalog) {
  const pairs = []
  for (const t of beddiloTypes || []) {
    if (t.active === false) continue
    const byName = (name) => (name ? catalog.find((e) => norm(e.type.name) === norm(name)) : undefined)
    const entry = byName(t.code) ?? byName(t.name)
    if (entry) pairs.push({ beddilo: t, entry })
  }
  return pairs
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

/**
 * Rooms free and price for each night from `start`, per Beddilo room type id:
 * `{ [typeId]: ["units|pesewas", …] }`. A room is taken on a night an active
 * booking covers (check-in night up to, not including, check-out), as the
 * overlap constraint has it; rooms under maintenance are never free (as on the
 * website). `held` are Beddilo bookings holding a room there that aren't
 * booked here yet: `{ typeId, check_in, check_out }`.
 */
export function buildCalendar(pairs, bookings, held, start, days = HORIZON_DAYS) {
  const calendar = {}
  for (const { beddilo, entry } of pairs) {
    const sellable = entry.rooms.filter((r) => norm(r.status) !== 'maintenance')
    const ids = new Set(sellable.map((r) => r.id))
    const mine = bookings.filter((b) => ids.has(b.room_id))
    const holds = held.filter((h) => h.typeId === beddilo.id)
    const rate = typePrice(entry.type)
    const price = rate === null ? '' : String(Math.round(rate * 100))
    const nights = []
    for (let i = 0; i < days; i++) {
      const night = addDays(start, i)
      const taken = new Set(mine.filter((b) => day(b.check_in) <= night && night < day(b.check_out)).map((b) => b.room_id))
      const holding = holds.filter((h) => h.check_in <= night && night < h.check_out).length
      nights.push(`${Math.max(0, sellable.length - taken.size - holding)}|${price}`)
    }
    calendar[beddilo.id] = nights
  }
  return calendar
}

/**
 * The PUT /availability updates that bring Beddilo from `previous` (the
 * calendar it holds, `{ start, nights }` in the same form, or null) to
 * `nights` from `start`: only nights that differ, in ranges of equal value.
 */
export function calendarUpdates(nights, start, previous) {
  const updates = []
  const offset = previous ? daysBetween(previous.start, start) : 0
  for (const [typeId, values] of Object.entries(nights)) {
    const old = previous?.nights?.[typeId]
    const unchanged = (i) => old !== undefined && old[i + offset] === values[i]
    let i = 0
    while (i < values.length) {
      if (unchanged(i)) {
        i++
        continue
      }
      let j = i
      while (j + 1 < values.length && values[j + 1] === values[i] && !unchanged(j + 1)) j++
      const [units, price] = values[i].split('|')
      updates.push({
        room_type: typeId,
        from: addDays(start, i),
        to: addDays(start, j),
        units_available: Number(units),
        price: price === '' ? null : Number(price),
      })
      i = j + 1
    }
  }
  return updates
}

/** Updates split into requests Beddilo accepts: at most 100 updates and 5,000 nights each. */
export function chunkUpdates(updates) {
  const chunks = []
  let current = []
  let nights = 0
  for (const u of updates) {
    const n = daysBetween(u.from, u.to) + 1
    if (current.length && (current.length >= MAX_UPDATES || nights + n > MAX_NIGHTS)) {
      chunks.push(current)
      current = []
      nights = 0
    }
    current.push(u)
    nights += n
  }
  if (current.length) chunks.push(current)
  return chunks
}

// ---------------------------------------------------------------------------
// State kept between runs
// ---------------------------------------------------------------------------

async function readState(supabase, key) {
  const { data, error } = await supabase.from('beddilo_state').select('value').eq('key', key).maybeSingle()
  if (error) throw error
  return data?.value ?? null
}

async function writeState(supabase, key, value) {
  const { error } = await supabase.from('beddilo_state').upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: 'key' })
  if (error) throw error
}

// ---------------------------------------------------------------------------
// Bookings
// ---------------------------------------------------------------------------

async function systemUserId(supabase) {
  const email = process.env.VITE_ADMIN_EMAIL || process.env.ADMIN_EMAIL
  if (!email) return null
  const { data } = await supabase.from('staff').select('user_id').eq('email', email).limit(1).maybeSingle()
  return data?.user_id ?? null
}

async function findOrCreateGuest(supabase, g) {
  const name = [g.first_name, g.last_name].filter(Boolean).join(' ').trim() || 'Beddilo guest'
  const email = g.email ? String(g.email).trim() : null
  const phone = g.phone ? String(g.phone).trim() : null
  for (const [column, value] of [['email', email], ['phone', phone]]) {
    if (!value) continue
    const { data, error } = await supabase.from('guests').select('id').eq(column, value).limit(1).maybeSingle()
    if (error) throw error
    if (data) return data.id
  }
  const { data, error } = await supabase.from('guests').insert({ name, email, phone }).select('id').single()
  if (error) throw error
  return data.id
}

async function saveLink(supabase, b, bookingId) {
  const { error } = await supabase.from('beddilo_links').upsert(
    { beddilo_booking_id: b.id, reference: b.reference, booking_id: bookingId, beddilo_status: b.status, updated_at: new Date().toISOString() },
    { onConflict: 'beddilo_booking_id' },
  )
  if (error) throw error
}

async function acknowledge(api, b, room) {
  if (b.acknowledged) return
  await api.acknowledge(b.reference, room ? `AMP Lodge room ${room}` : 'AMP Lodge')
}

/**
 * Books a Beddilo booking (as the Connect API shows it) into this system and
 * acknowledges it. Safe to call again for the same booking.
 * Returns { outcome: 'booked' | 'already' | 'waiting' | 'unknown_type' | 'no_room', room? }.
 */
export async function importBooking(supabase, api, pairs, b) {
  if (!BOOKABLE.includes(b.status)) return { outcome: 'waiting' }

  const { data: link, error: linkError } = await supabase
    .from('beddilo_links')
    .select('booking_id')
    .eq('beddilo_booking_id', b.id)
    .maybeSingle()
  if (linkError) throw linkError
  const { data: existing, error: existingError } = await supabase
    .from('bookings')
    .select('id, room_id, rooms(room_number)')
    .eq('client_request_id', b.id)
    .limit(1)
    .maybeSingle()
  if (existingError) throw existingError
  if (link || existing) {
    if (!link) await saveLink(supabase, b, existing.id)
    const room = existing?.rooms?.room_number ?? null
    await acknowledge(api, b, room)
    return { outcome: 'already', room }
  }

  const pair = pairs.find((p) => p.beddilo.id === b.room_type?.id)
  if (!pair) return { outcome: 'unknown_type' }
  const { entry } = pair

  const checkIn = day(b.check_in)
  const checkOut = day(b.check_out)
  const busy = await busyRoomIds(supabase, checkIn, checkOut, entry.rooms.map((r) => r.id))
  const candidates = freeRooms(entry, busy)
  if (candidates.length === 0) return { outcome: 'no_room' }

  const guestId = await findOrCreateGuest(supabase, b.guest || {})
  const userId = await systemUserId(supabase)
  const cedis = (pesewas) => Math.round(Number(pesewas || 0)) / 100
  const notes = [
    `[Beddilo ${b.reference}]`,
    b.amounts?.paid ? `Paid on Beddilo: GH₵${cedis(b.amounts.paid)}.` : 'Pays at the lodge.',
    b.amounts?.discount ? `Discount GH₵${cedis(b.amounts.discount)}${b.discount_reason ? ` (${b.discount_reason})` : ''}.` : '',
    b.notes || '',
  ].filter(Boolean).join(' ')

  for (const room of candidates) {
    try {
      await ensureRoomMirror(supabase, room, entry.type)
    } catch (err) {
      console.error(`[beddilo] room ${room.room_number} can't take bookings; trying the next`, err)
      continue
    }
    const { data, error } = await supabase
      .from('bookings')
      .insert({
        guest_id: guestId,
        user_id: userId,
        room_id: room.id,
        check_in: checkIn,
        check_out: checkOut,
        status: 'confirmed',
        total_price: cedis(b.amounts?.final ?? b.amounts?.total),
        num_guests: 1,
        special_requests: notes,
        source: 'beddilo',
        created_by_name: 'Beddilo',
        client_request_id: b.id,
        created_at: new Date().toISOString(),
      })
      .select('id')
      .single()
    if (!error) {
      await saveLink(supabase, b, data.id)
      await acknowledge(api, b, room.room_number)
      return { outcome: 'booked', room: room.room_number }
    }
    // 23P01: this room was taken meanwhile; try the next. 23505 on
    // client_request_id: another run booked it meanwhile.
    if (error.code === '23505') return importBooking(supabase, api, pairs, b)
    if (error.code !== '23P01') throw error
  }
  return { outcome: 'no_room' }
}

/** A booking cancelled on Beddilo: cancel it here too, unless the guest has arrived. */
export async function cancelHere(supabase, b) {
  const { data: link, error } = await supabase
    .from('beddilo_links')
    .select('booking_id, beddilo_status')
    .eq('beddilo_booking_id', b.id)
    .maybeSingle()
  if (error) throw error
  if (!link) return { outcome: 'not_here' }
  await supabase
    .from('beddilo_links')
    .update({ beddilo_status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('beddilo_booking_id', b.id)
  if (!link.booking_id) return { outcome: 'not_here' }
  const { data: booking } = await supabase.from('bookings').select('id, status').eq('id', link.booking_id).maybeSingle()
  if (!booking) return { outcome: 'not_here' }
  if (booking.status === 'cancelled') return { outcome: 'already' }
  if (!['reserved', 'confirmed'].includes(booking.status)) return { outcome: 'kept', status: booking.status }
  const { error: updateError } = await supabase
    .from('bookings')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', booking.id)
  if (updateError) throw updateError
  return { outcome: 'cancelled' }
}

/** Beddilo bookings cancelled or deleted here: cancel them on Beddilo. */
export async function sendCancellations(supabase, api) {
  const { data: links, error } = await supabase
    .from('beddilo_links')
    .select('beddilo_booking_id, reference, booking_id, beddilo_status')
    .is('cancel_sent_at', null)
    .neq('beddilo_status', 'cancelled')
  if (error) throw error
  if (!links?.length) return []
  const ids = links.map((l) => l.booking_id).filter(Boolean)
  const { data: rows, error: rowsError } = ids.length
    ? await supabase.from('bookings').select('id, status').in('id', ids)
    : { data: [], error: null }
  if (rowsError) throw rowsError
  const status = new Map((rows || []).map((r) => [r.id, r.status]))
  const sent = []
  for (const link of links) {
    const here = link.booking_id ? status.get(link.booking_id) : undefined
    if (here !== undefined && here !== 'cancelled') continue
    const reason = here === 'cancelled' ? 'Cancelled at AMP Lodge' : 'Removed from AMP Lodge’s bookings'
    try {
      await api.cancel(link.reference, reason)
    } catch (err) {
      // A stay that has started or ended on Beddilo can't be cancelled; stop trying.
      if (!(err instanceof BeddiloError && err.code === 'cannot_cancel')) throw err
    }
    await supabase
      .from('beddilo_links')
      .update({ cancel_sent_at: new Date().toISOString(), beddilo_status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('beddilo_booking_id', link.beddilo_booking_id)
    sent.push(link.reference)
  }
  return sent
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/** What every run needs: the property's room types matched to the catalogue. */
export async function connect(supabase, api) {
  const [property, catalog] = await Promise.all([api.property(), loadCatalog(supabase)])
  return { property, pairs: matchRoomTypes(property?.room_types, catalog) }
}

/** Beddilo bookings waiting to be acknowledged (online ones; at most 100). */
async function unacknowledged(api) {
  const data = await api.bookings({ acknowledged: 'false', limit: '100' })
  return data?.bookings ?? []
}

/**
 * The calendar Beddilo holds for the matched room types over the horizon,
 * in buildCalendar's form ("units|pesewas"; a night it doesn't have is missing).
 */
export async function heldCalendar(api, pairs, start, days = HORIZON_DAYS) {
  if (!pairs.length) return { start, nights: {} }
  const data = await api.availability({ from: start, to: addDays(start, days - 1) })
  const wanted = new Set(pairs.map((p) => p.beddilo.id))
  const nights = {}
  for (const entry of data || []) {
    const id = entry?.room_type?.id
    if (!wanted.has(id)) continue
    const row = new Array(days)
    for (const d of entry.days || []) {
      const i = daysBetween(start, day(d.stay_date))
      if (i < 0 || i >= days) continue
      row[i] = `${d.units_available ?? ''}|${d.price ?? ''}`
    }
    nights[id] = row
  }
  return { start, nights }
}

/** Sends the nights where Beddilo's calendar differs from this system's. */
export async function pushCalendar(supabase, api, pairs, { now = new Date(), waiting } = {}) {
  const start = today(now)
  const end = addDays(start, HORIZON_DAYS)
  const linked = new Set()
  const pending = (waiting ?? (await unacknowledged(api))).filter((b) => HOLDING.includes(b.status))
  if (pending.length) {
    const { data } = await supabase.from('bookings').select('client_request_id').in('client_request_id', pending.map((b) => b.id))
    for (const r of data || []) linked.add(r.client_request_id)
  }
  const held = pending
    .filter((b) => !linked.has(b.id) && b.room_type?.id)
    .map((b) => ({ typeId: b.room_type.id, check_in: day(b.check_in), check_out: day(b.check_out) }))

  const roomIds = pairs.flatMap((p) => p.entry.rooms.map((r) => r.id))
  let bookings = []
  if (roomIds.length) {
    const { data, error } = await supabase
      .from('bookings')
      .select('room_id, check_in, check_out')
      .in('status', ACTIVE_BOOKING_STATUSES)
      .in('room_id', roomIds)
      .lt('check_in', end)
      .gt('check_out', start)
    if (error) throw error
    bookings = data || []
  }

  const nights = buildCalendar(pairs, bookings, held, start)
  const updates = calendarUpdates(nights, start, await heldCalendar(api, pairs, start))
  for (const chunk of chunkUpdates(updates)) await api.putAvailability(chunk)
  return { nights_sent: updates.reduce((n, u) => n + daysBetween(u.from, u.to) + 1, 0), updates: updates.length }
}

/** Handles one Beddilo booking as it now stands: book it, cancel it, or wait. */
export async function applyBooking(supabase, api, pairs, b) {
  if (b.status === 'cancelled') return cancelHere(supabase, b)
  return importBooking(supabase, api, pairs, b)
}

/**
 * The scheduled run: takes in changed and unacknowledged Beddilo bookings,
 * sends cancellations made here, then sends the calendar.
 */
export async function sync(supabase, api, { now = new Date() } = {}) {
  const report = { bookings: [], cancellations_sent: [], calendar: null, errors: [] }
  const { pairs } = await connect(supabase, api)
  report.room_types = pairs.map((p) => `${p.beddilo.name} → ${p.entry.type.name} (${p.entry.rooms.length} rooms)`)

  const step = async (name, fn) => {
    try {
      return await fn()
    } catch (err) {
      console.error(`[beddilo] ${name} failed`, err)
      report.errors.push(`${name}: ${err?.message ?? err}`)
      return undefined
    }
  }

  // 1. Bookings changed since the last run (cancellations above all).
  await step('changes', async () => {
    let cursor = (await readState(supabase, 'cursor'))?.updated_since ?? null
    if (!cursor) {
      await writeState(supabase, 'cursor', { updated_since: now.toISOString() })
      return
    }
    for (let page = 0; page < 10; page++) {
      const data = await api.bookings({ updated_since: cursor, limit: '100' })
      for (const b of data?.bookings ?? []) {
        const result = await step(`booking ${b.reference}`, () => applyBooking(supabase, api, pairs, b))
        if (result && !QUIET.has(result.outcome)) report.bookings.push({ reference: b.reference, ...result })
        cursor = b.updated_at
      }
      await writeState(supabase, 'cursor', { updated_since: cursor })
      if (!data?.next_updated_since) break
    }
  })

  // 2. Anything still waiting to be acknowledged.
  const waiting = await step('waiting', async () => {
    const list = await unacknowledged(api)
    for (const b of list) {
      if (report.bookings.some((r) => r.reference === b.reference)) continue
      const result = await step(`booking ${b.reference}`, () => importBooking(supabase, api, pairs, b))
      if (result && !QUIET.has(result.outcome)) report.bookings.push({ reference: b.reference, ...result })
    }
    return list
  })

  // 3. Cancellations made here.
  report.cancellations_sent = (await step('cancellations', () => sendCancellations(supabase, api))) ?? []

  // 4. The calendar.
  report.calendar = (await step('calendar', () => pushCalendar(supabase, api, pairs, { now, waiting }))) ?? null
  return report
}
