import { Plus, X } from 'lucide-react'
import { cn, formatCurrencySync, getCurrencySymbol } from '@/lib/utils'
import { NO_PAYMENT_YET, nothingPaid, paymentProblem, resolveRows, type PaymentMode, type PaymentRow } from '@/lib/payment-rows'

const PAID = [
  { value: 'cash', icon: '💵', label: 'Cash', on: 'border-emerald-600 bg-emerald-50 text-emerald-900' },
  { value: 'mobile_money', icon: '📱', label: 'MoMo', on: 'border-blue-600 bg-blue-50 text-blue-900' },
  { value: 'card', icon: '💳', label: 'Card', on: 'border-violet-600 bg-violet-50 text-violet-900' },
]
const UNPAID_ON = 'border-amber-600 bg-amber-50 text-amber-900'
const NAMES: Record<string, string> = { cash: 'Cash', mobile_money: 'MoMo', card: 'Card' }

/** Big buttons, none chosen in advance, so a payment method is always a decision. */
export function PaymentMethodPicker({ value, onChange, unpaid, disabled, label = 'How the guest paid' }: {
  value: string
  onChange: (method: string) => void
  /** Adds a choice for money not taken now. */
  unpaid?: { value: string; label: string }
  disabled?: boolean
  label?: string
}) {
  const options = unpaid ? [...PAID, { ...unpaid, icon: '⏳', on: UNPAID_ON }] : PAID
  return (
    <div role="group" aria-label={label} className={cn('grid w-full gap-2', unpaid ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3')}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          data-method={o.value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={cn(
            'min-h-11 rounded-lg border-2 px-2 py-2 text-sm font-semibold transition-colors disabled:opacity-50',
            value === o.value ? o.on : 'border-gray-200 bg-white text-gray-700 hover:border-gray-400'
          )}
        >
          <span aria-hidden="true">{o.icon}</span> {o.label}
        </button>
      ))}
    </div>
  )
}

interface PaymentRowsProps {
  mode: PaymentMode
  rows: PaymentRow[]
  onChange: (rows: PaymentRow[]) => void
  due: number
  currency: string
  disabled?: boolean
}

/** How a payment was made: a method, an amount, and a second method if there was one. */
export function PaymentRows({ mode, rows, onChange, due, currency, disabled }: PaymentRowsProps) {
  if (mode !== 'part' && due <= 0) return null
  const money = (n: number) => formatCurrencySync(n, currency)
  const resolved = resolveRows(mode, rows, due)
  const none = nothingPaid(rows)
  const total = resolved.reduce((s, r) => s + r.amount, 0)
  const problem = paymentProblem(mode, rows, due)
  const change = mode === 'desk' && rows.length === 1 && !none ? (rows[0].amount ?? 0) - due : 0
  const set = (i: number, patch: Partial<PaymentRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const choose = (i: number, method: string) => {
    if (method === 'not_paid') return onChange([{ method }])
    if (none) return onChange([{ method }])
    set(i, { method })
  }

  return (
    <div className="space-y-3">
      {rows.map((row, i) => (
        <div key={i} className={cn('space-y-2', rows.length > 1 && 'rounded-lg border p-2')}>
          <PaymentMethodPicker
            value={row.method}
            onChange={(m) => choose(i, m)}
            unpaid={mode === 'desk' && rows.length === 1 ? { value: 'not_paid', label: 'Not paid now' } : undefined}
            disabled={disabled}
          />
          {!none && !(mode === 'full' && rows.length === 1) && (
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">{getCurrencySymbol(currency)}</span>
              <input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.01"
                aria-label="Amount the guest paid"
                className="h-10 w-full min-w-0 flex-1 rounded-md border bg-white px-3 text-sm"
                placeholder="0.00"
                value={row.amount ?? (mode === 'part' ? '' : resolved[i]?.amount || '')}
                onChange={(e) => set(i, { amount: e.target.value === '' ? 0 : Math.max(0, parseFloat(e.target.value) || 0) })}
                onFocus={(e) => e.target.select()}
                disabled={disabled}
              />
              {rows.length > 1 && (
                <button
                  type="button"
                  aria-label="Remove this payment"
                  disabled={disabled}
                  onClick={() => onChange(rows.length === 2 && mode !== 'part'
                    ? [{ method: rows[1 - i].method }]
                    : rows.filter((_, j) => j !== i))}
                  className="shrink-0 rounded p-2 text-destructive hover:bg-destructive/10"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          )}
        </div>
      ))}

      {!none && rows.length < 3 && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onChange(rows.length === 1 && mode !== 'part'
            // Type the first amount; the second fills in with the rest.
            ? [{ method: rows[0].method, amount: 0 }, { method: '' }]
            : [...rows, { method: '' }])}
          className="flex items-center gap-1.5 text-xs text-primary hover:underline"
        >
          <Plus className="h-3.5 w-3.5" /> Paid in two ways? Add another
        </button>
      )}

      <div aria-live="polite" className="space-y-1 text-sm">
        {change > 0 && <p className="font-medium text-amber-800">Give {money(change)} change. {money(due)} will be recorded.</p>}
        {none ? (
          <p className="rounded-md bg-amber-50 px-3 py-2 font-medium text-amber-900">{money(due)} stays owing. Nothing goes against your name.</p>
        ) : problem ? (
          <p className="rounded-md bg-amber-50 px-3 py-2 font-medium text-amber-900">{problem}</p>
        ) : (
          <p className="rounded-md bg-emerald-50 px-3 py-2 font-medium text-emerald-900">
            Against your name: {resolved.filter((r) => r.amount > 0).map((r) => `${money(r.amount)} ${NAMES[r.method]}`).join(' + ')}
            {due - total > 0.004 && <span className="block text-amber-800">{money(due - total)} stays owing.</span>}
          </p>
        )}
      </div>
    </div>
  )
}

/** '' until staff say whether the guest has paid. */
export type BookingPaymentType = '' | 'full' | 'part' | 'later'

export function bookingPaymentProblem(type: string, rows: PaymentRow[], due: number): string | null {
  if (type === '') return 'Has the guest paid? Choose Full, Part or Not yet.'
  return type === 'full' || type === 'part' ? paymentProblem(type, rows, due) : null
}

/** Whether a new booking is paid for, and how. Starts unanswered. */
export function BookingPaymentFields({ type, rows, due, currency, onChange, disabled }: {
  type: BookingPaymentType
  rows: PaymentRow[]
  due: number
  currency: string
  onChange: (type: BookingPaymentType, rows: PaymentRow[]) => void
  disabled?: boolean
}) {
  const options = [
    { value: 'full' as const, label: 'Paid in full', on: 'border-emerald-600 bg-emerald-50 text-emerald-900' },
    { value: 'part' as const, label: 'Paid part', on: 'border-blue-600 bg-blue-50 text-blue-900' },
    { value: 'later' as const, label: 'Not yet', on: UNPAID_ON },
  ]
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">Has the guest paid?</p>
      <div role="group" aria-label="Has the guest paid?" className="grid grid-cols-3 gap-2">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={type === o.value}
            disabled={disabled}
            onClick={() => { if (type !== o.value) onChange(o.value, NO_PAYMENT_YET().map((r) => ({ ...r, method: rows.length === 1 && rows[0].method !== 'not_paid' ? rows[0].method : '' }))) }}
            className={cn(
              'min-h-11 rounded-lg border-2 px-2 py-2 text-sm font-semibold transition-colors',
              type === o.value ? o.on : 'border-gray-200 bg-white text-gray-700 hover:border-gray-400'
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
      {(type === 'full' || type === 'part') && (
        <PaymentRows mode={type} rows={rows} due={due} currency={currency} disabled={disabled} onChange={(r) => onChange(type, r)} />
      )}
      {type === 'later' && due > 0 && (
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm font-medium text-amber-900">{formatCurrencySync(due, currency)} stays owing.</p>
      )}
    </div>
  )
}
