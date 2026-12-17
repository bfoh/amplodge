/**
 * Keeps AMP Lodge's listing on Beddilo in step, every five minutes
 * (netlify.toml): takes in Beddilo bookings, sends cancellations made here, and
 * sends the rooms free and prices for the next year. See _lib/beddilo.js.
 *
 * Off until BEDDILO_API_KEY is set on Netlify. An admin can also run it by
 * hand (POST with their sign-in token) to see the report.
 */
import { createClient } from '@supabase/supabase-js'
import { beddiloApi, beddiloConfig, sync } from './_lib/beddilo.js'
import { handleCors, jsonResponse, requireCron } from './_lib/auth.js'

export const handler = async (event) => {
  const cors = handleCors(event)
  if (cors) return cors
  try {
    await requireCron(event)
  } catch (e) {
    return jsonResponse(e.status || 401, e.body || { error: 'Unauthorized' })
  }

  const config = beddiloConfig()
  if (!config) return jsonResponse(200, { skipped: 'BEDDILO_API_KEY is not set' })

  try {
    const supabase = createClient(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
    })
    const report = await sync(supabase, beddiloApi(config))
    if (report.errors.length || report.bookings.length || report.cancellations_sent.length) console.log('[beddilo-sync]', JSON.stringify(report))
    return jsonResponse(report.errors.length ? 502 : 200, report)
  } catch (err) {
    console.error('[beddilo-sync] failed', err)
    return jsonResponse(502, { error: err?.message ?? 'Beddilo sync failed' })
  }
}
