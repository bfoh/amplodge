/**
 * Keeps AMP Lodge's listing on Beddilo in step, every five minutes
 * (netlify.toml): takes in Beddilo bookings, sends cancellations made here, and
 * sends the rooms free and prices for the next year. See _lib/beddilo.js.
 *
 * Off until BEDDILO_API_KEY is set on Netlify. To run it now, use "Run now"
 * on the function in Netlify's dashboard; its report is in the function log.
 */
import { createClient } from '@supabase/supabase-js'
import { beddiloApi, beddiloConfig, sync } from './_lib/beddilo.js'
import { handleCors, jsonResponse, requireAdmin } from './_lib/auth.js'

/**
 * True for Netlify's scheduler. It sends a JSON body with `next_run` (no
 * special header), and Netlify refuses to run a scheduled function from a URL
 * on the live site, so only the scheduler (or `netlify functions:invoke` /
 * the dashboard's "Run now") gets here without a sign-in.
 */
function fromScheduler(event) {
  if (event.headers?.['x-netlify-cron'] || event.headers?.['X-Netlify-Cron']) return true
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || ''
    return typeof JSON.parse(raw)?.next_run === 'string'
  } catch {
    return false
  }
}

export const handler = async (event) => {
  const cors = handleCors(event)
  if (cors) return cors
  if (!fromScheduler(event)) {
    try {
      await requireAdmin(event)
    } catch (e) {
      return jsonResponse(e.status || 401, e.body || { error: 'Unauthorized' })
    }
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
