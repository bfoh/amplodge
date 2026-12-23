/**
 * The real database wrapper, over a stubbed network.
 *
 * The other suites use an in-memory database, which throws when a read fails.
 * The real one used to answer "no rows" instead, so a report could show a
 * smaller total that looked genuine. It is also where a booking's payments are
 * protected, and only here can that be seen working on an actual write.
 */
const calls: Array<{ method: string; url: URL; body: any }> = []
let reply: (c: { method: string; url: URL; body: any }) => { status?: number; body: any }
;(globalThis as any).fetch = async (input: any, init: any = {}) => {
  const c = { method: init.method || 'GET', url: new URL(String(input?.url || input)), body: init.body ? JSON.parse(init.body) : null }
  calls.push(c)
  const r = reply(c)
  return new Response(JSON.stringify(r.body), { status: r.status || 200, headers: { 'Content-Type': 'application/json' } })
}

let failures = 0
const check = (label: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (!ok) failures++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`)
}
const fails = async (p: Promise<unknown>) => { try { await p; return false } catch { return true } }

;(async () => {
  const { db } = await import('@/lib/db')
  const { loadRevenueData, getOrCreateWeekReport } = await import('@/services/revenue-service')
  const broken = { status: 400, body: { message: 'permission denied', code: '42501' } }

  for (const table of ['bookings', 'booking_charges', 'standalone_sales', 'staff', 'guests', 'properties']) {
    reply = (c) => c.url.pathname.endsWith(`/${table}`) ? broken : { body: [] }
    check(`${table} unreadable: the revenue report fails`, await fails(loadRevenueData()), true)
  }
  calls.length = 0
  reply = (c) => c.url.pathname.endsWith('/hr_weekly_revenue') ? broken : { body: [] }
  check('saved reports unreadable: the weekly report fails',
    await fails(getOrCreateWeekReport('a', 'A', { weekStart: '2026-08-17', weekEnd: '2026-08-23', label: '' })), true)
  check('and nothing is written', calls.filter((c) => c.method !== 'GET').length, 0)

  // Pages come back in a fixed order, so none is repeated or skipped.
  calls.length = 0
  const rows = Array.from({ length: 1500 }, (_, i) => ({ id: String(i) }))
  reply = (c) => {
    const from = Number(c.url.searchParams.get('offset') || 0)
    return { body: rows.slice(from, from + Number(c.url.searchParams.get('limit'))) }
  }
  check('every page is read', (await db.bookings.listAll({ strict: true })).length, 1500)
  check('in id order', calls.every((c) => c.url.searchParams.get('order') === 'id.asc'), true)

  // The payment guard, on a real write.
  const paid = '<!-- PAYMENT_EVENTS:[{"stage":"booking","amount":200}] -->'
  calls.length = 0
  reply = (c) => ({ body: c.method === 'GET' ? { special_requests: paid } : { id: 'b1' } })
  await db.bookings.update('b1', { specialRequests: 'Late arrival' })
  const sent = calls.find((c) => c.method === 'PATCH')?.body.special_requests
  check('a write without the payments puts them back', sent.includes(paid) && sent.includes('Late arrival'), true)
  calls.length = 0
  reply = (c) => c.method === 'GET' ? broken : { body: { id: 'b1' } }
  check('stored notes unreadable: the write is refused', await fails(db.bookings.update('b1', { specialRequests: 'x' })), true)
  check('and nothing reaches the booking', calls.some((c) => c.method === 'PATCH'), false)

  console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
  process.exit(failures === 0 ? 0 : 1)
})()
