const LABELS: Record<string, string> = {
  cash: '💵 Cash',
  mobile_money: '📱 Mobile Money',
  card: '💳 Card',
  not_paid: '⏳ Marked not paid',
  unknown: '❔ Method not recorded',
}

/** Everything one person took in the week, rooms, extras and sales together, by method. */
export function CollectedByMethod({ byMethod, total, format }: {
  byMethod: Record<string, number>
  total: number
  format: (amount: number) => string
}) {
  const order = Object.keys(LABELS)
  const rows = Object.entries(byMethod).filter(([, v]) => v !== 0)
    .sort(([a], [b]) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99))
  if (rows.length === 0) return null
  return (
    <div className="rounded-xl border bg-card p-4 shadow-sm">
      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Money to account for</p>
      <p className="text-xs text-muted-foreground mb-3">Rooms, extras and sales together</p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {rows.map(([method, amount]) => (
          <div key={method} className="rounded-lg bg-muted/30 px-3 py-2">
            <p className="text-[11px] text-muted-foreground">{LABELS[method] || method}</p>
            <p className="text-base font-bold">{format(amount)}</p>
          </div>
        ))}
      </div>
      <p className="mt-3 flex justify-between border-t pt-2 text-sm font-medium">
        <span>Total</span><span>{format(total)}</span>
      </p>
    </div>
  )
}
