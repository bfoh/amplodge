import { useState } from 'react'
import { Loader2, Send } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  COUNTED, countDifference, countHint, countMatches, parseCounted, recordedForCount, writeCount, type CashCount,
} from '@/lib/cash-count'
import { fetchBookingsForStaffWeek, submitWeekReport, type WeeklyRevenueReport } from '@/services/revenue-service'

const money = (n: number) => `GHS ${n.toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const verdict = (d: number) => (d === 0 ? 'Matches' : `${money(Math.abs(d))} ${d < 0 ? 'short' : 'over'}`)
const tone = (d: number) => (d === 0 ? 'text-emerald-700' : d < 0 ? 'text-red-700' : 'text-amber-800')

/** One line for a list of reports. */
export function CashCountPill({ count }: { count: CashCount }) {
  const d = countDifference(count)
  const off = COUNTED.filter((m) => d[m.method] !== 0)
  return (
    <span className={cn(
      'inline-flex w-fit rounded-full px-2 py-0.5 text-xs font-medium ring-1',
      off.length === 0 ? 'bg-emerald-50 text-emerald-700 ring-emerald-200'
        : off.some((m) => d[m.method] < 0) ? 'bg-red-50 text-red-700 ring-red-200' : 'bg-amber-50 text-amber-800 ring-amber-200'
    )}>
      {off.length === 0 ? 'Count matches' : off.map((m) => `${m.label} ${verdict(d[m.method])}`).join(' · ')}
    </span>
  )
}

/** Counted against recorded, for staff and for the person reviewing. */
export function CashCountResult({ count, now }: {
  count: CashCount
  /** What the records say today, to show if they were changed after the count. */
  now?: Record<string, number>
}) {
  const d = countDifference(count)
  const hint = countHint(count, money)
  const today = now && recordedForCount(now)
  const changed = today ? COUNTED.filter((m) => today[m.method] !== count.recorded[m.method]) : []
  return (
    <div className="rounded-xl border bg-card p-4 text-sm">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Money counted</p>
      <div className="space-y-3">
        {COUNTED.map((m) => (
          <div key={m.method}>
            <p className="flex justify-between gap-3 font-medium">
              <span>{m.label}</span><span className={tone(d[m.method])}>{verdict(d[m.method])}</span>
            </p>
            <p className="text-xs text-muted-foreground">Counted {money(count.counted[m.method])} · App {money(count.recorded[m.method])}</p>
          </div>
        ))}
      </div>
      {hint && <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-amber-900">{hint}</p>}
      {changed.length > 0 && (
        <p className="mt-3 rounded-md bg-muted px-3 py-2">
          Records changed after this count: {changed.map((m) => `${m.label} is now ${money(today![m.method])}`).join(', ')}.
        </p>
      )}
    </div>
  )
}

/** Count first, then see what the app has. The app's figures stay hidden until the count is in. */
export function SubmitWeekDialog({ report, staffId, weekOver, onClose, onSubmitted }: {
  report: WeeklyRevenueReport
  staffId: string
  weekOver: boolean
  onClose: () => void
  onSubmitted: (report: WeeklyRevenueReport) => void
}) {
  const [typed, setTyped] = useState({ cash: '', mobile_money: '' })
  const [count, setCount] = useState<CashCount | null>(null)
  const [notes, setNotes] = useState('')
  const [busy, setBusy] = useState(false)
  const cash = parseCounted(typed.cash)
  const momo = parseCounted(typed.mobile_money)
  const explained = !count || countMatches(count) || notes.trim().length > 0

  const compare = async () => {
    const live = await fetchBookingsForStaffWeek(staffId, report.weekStart, report.weekEnd)
    return {
      total: live.grandRevenue,
      count: { counted: { cash: cash!, mobile_money: momo! }, recorded: recordedForCount(live.collectedByMethod) },
    }
  }

  const check = async () => {
    setBusy(true)
    try {
      setCount((await compare()).count)
    } catch {
      toast.error('Could not load your week. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    setBusy(true)
    try {
      // A payment recorded while this was open changes the answer they agreed to.
      const { count: latest, total } = await compare()
      if (JSON.stringify(latest) !== JSON.stringify(count)) {
        setCount(latest)
        toast.info('Your records just changed. Check the new result, then submit.')
        return
      }
      const stored = writeCount(notes, latest)
      await submitWeekReport(report.id, stored, total)
      toast.success('Weekly report submitted')
      onSubmitted({ ...report, status: 'submitted', notes: stored, totalRevenue: total, submittedAt: new Date().toISOString() })
    } catch {
      toast.error('The report was not submitted. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{count ? 'Check your count' : 'Count your money'}</DialogTitle>
          <DialogDescription>{report.weekStart} to {report.weekEnd}</DialogDescription>
        </DialogHeader>

        {!count ? (
          <form id="cash-count" className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (cash !== null && momo !== null) void check() }}>
            <p className="text-sm text-muted-foreground">
              Count what you took this week, including money you already handed in. Leave out change you started with.
              Type 0 if there was none.
            </p>
            {COUNTED.map((m) => (
              <label key={m.method} className="block space-y-1.5 text-sm font-medium">
                <span>{m.method === 'cash' ? 'Cash you counted' : 'MoMo you received'}</span>
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  name={m.method}
                  placeholder="0.00"
                  value={typed[m.method]}
                  onChange={(e) => setTyped((t) => ({ ...t, [m.method]: e.target.value }))}
                  disabled={busy}
                  className="h-11 w-full rounded-md border bg-white px-3 text-base font-normal"
                />
              </label>
            ))}
            {!weekOver && (
              <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
                This week is not over. Submit after your last shift, because money you take later will not be in this count.
              </p>
            )}
          </form>
        ) : (
          <div className="space-y-4">
            <CashCountResult count={count} />
            <label className="block space-y-1.5 text-sm font-medium">
              <span>{countMatches(count) ? 'Notes (optional)' : 'What happened?'}</span>
              <Textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={countMatches(count) ? '' : 'Say what you think caused the difference, or that you do not know'}
                rows={3}
                disabled={busy}
              />
            </label>
            <p className="text-xs text-muted-foreground">Your manager will see your count, the difference and this note.</p>
          </div>
        )}

        <DialogFooter className="gap-2">
          {count ? (
            <>
              <Button variant="outline" onClick={() => setCount(null)} disabled={busy}>Count again</Button>
              <Button onClick={submit} disabled={busy || !explained} className="gap-2">
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />} Submit report
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
              <Button type="submit" form="cash-count" disabled={busy || cash === null || momo === null} className="gap-2">
                {busy && <Loader2 className="h-4 w-4 animate-spin" />} Check my count
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
