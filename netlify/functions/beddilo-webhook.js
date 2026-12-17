/**
 * Beddilo's webhook: a booking made, confirmed, paid or cancelled on Beddilo.
 * Add on Beddilo under Settings → Webhooks:
 *   URL     https://amplodge.org/.netlify/functions/beddilo-webhook
 *   Events  booking.created, booking.confirmed, booking.cancelled, payment.received
 * and set its secret as BEDDILO_WEBHOOK_SECRET on Netlify.
 *
 * The delivery is only a nudge: the booking is fetched from Beddilo as it now
 * stands and handled like the scheduled run would (_lib/beddilo.js), so a
 * repeat, a late or an out-of-order delivery does no harm. If it fails, Beddilo
 * delivers again and beddilo-sync picks it up within five minutes anyway.
 */
import { createClient } from '@supabase/supabase-js'
import { applyBooking, beddiloApi, beddiloConfig, connect, pushCalendar, verifySignature } from './_lib/beddilo.js'

const reply = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const BOOKING_EVENTS = new Set(['booking.created', 'booking.confirmed', 'booking.cancelled', 'payment.received'])

export const handler = async (event) => {
  if (event.httpMethod !== 'POST') return reply(405, { error: 'Method Not Allowed' })

  const config = beddiloConfig()
  if (!config || !config.webhookSecret) return reply(503, { error: 'Beddilo connection is not set up' })

  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || ''
  const signature = event.headers?.['x-beddilo-signature'] || event.headers?.['X-Beddilo-Signature']
  if (!verifySignature(raw, signature, config.webhookSecret)) return reply(401, { error: 'Bad signature' })

  let payload
  try {
    payload = JSON.parse(raw)
  } catch {
    return reply(400, { error: 'Not JSON' })
  }
  if (!BOOKING_EVENTS.has(payload?.event) || !payload?.data?.booking_id) return reply(200, { ignored: payload?.event ?? null })

  try {
    const supabase = createClient(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const api = beddiloApi(config)
    const { pairs } = await connect(supabase, api)
    const booking = await api.booking(payload.data.booking_id)
    const result = await applyBooking(supabase, api, pairs, booking)
    console.log(`[beddilo-webhook] ${payload.event} ${booking.reference}: ${result.outcome}`)
    // The rooms free changed (or a hold began): send the calendar now, not in five minutes.
    try {
      await pushCalendar(supabase, api, pairs)
    } catch (err) {
      console.error('[beddilo-webhook] calendar not sent; beddilo-sync will retry', err)
    }
    return reply(200, { reference: booking.reference, ...result })
  } catch (err) {
    console.error('[beddilo-webhook] failed', err)
    return reply(500, { error: 'Could not handle the booking yet' })
  }
}
