import { allocateByWeight, toCents } from './money'

/**
 * What staff enter when a guest pays: one row per method.
 *
 * Nothing is ever chosen for them. A default that is usually right is recorded
 * whenever nobody looks, and that is money against the wrong name or method.
 */
export interface PaymentRow {
  /** '' until staff choose; 'not_paid' when nothing was handed over. */
  method: string
  /** Left out: whatever is still due after the other rows. */
  amount?: number
}

/**
 * full: the rows must add up to what is due.
 * part: a deposit; every amount is typed.
 * desk: check-in and check-out, where the balance is expected but less may be paid.
 */
export type PaymentMode = 'full' | 'part' | 'desk'

export const NO_PAYMENT_YET = (): PaymentRow[] => [{ method: '' }]
const METHODS = ['cash', 'mobile_money', 'card']

export const nothingPaid = (rows: PaymentRow[]) => rows.length === 1 && rows[0].method === 'not_paid'

/** The rows with every amount worked out. */
export function resolveRows(mode: PaymentMode, rows: PaymentRow[], due: number): Array<{ method: string; amount: number }> {
  if (nothingPaid(rows)) return []
  if (mode === 'full' && rows.length === 1) return [{ method: rows[0].method, amount: toCents(due) }]
  // A guest handing over a bigger note gets change; only what is due is kept.
  if (mode === 'desk' && rows.length === 1) {
    return [{ method: rows[0].method, amount: toCents(Math.min(due, Math.max(0, rows[0].amount ?? due))) }]
  }
  let rest = mode === 'part' ? 0 : Math.max(0, toCents(due - rows.reduce((s, r) => s + (r.amount || 0), 0)))
  return rows.map((r) => {
    if (r.amount !== undefined) return { method: r.method, amount: toCents(Math.max(0, r.amount)) }
    const amount = rest
    rest = 0
    return { method: r.method, amount }
  })
}

/** Why these rows cannot be saved yet, in words for staff; null when they can. */
export function paymentProblem(mode: PaymentMode, rows: PaymentRow[], due: number): string | null {
  if (mode !== 'part' && due <= 0) return null
  if (nothingPaid(rows)) return null
  const resolved = resolveRows(mode, rows, due)
  if (resolved.some((r) => !METHODS.includes(r.method) && (r.amount > 0 || resolved.length === 1))) {
    return mode === 'desk' ? 'Tap how the guest paid, or "Not paid now".' : 'Tap how the guest paid.'
  }
  const total = toCents(resolved.reduce((s, r) => s + r.amount, 0))
  if (total <= 0) return 'Enter the amount the guest paid.'
  const over = toCents(total - due)
  if (over > 0 && due > 0) return `That is ${over.toFixed(2)} more than is due. Record only what you keep.`
  if (mode === 'full' && over < 0) return `That is ${(-over).toFixed(2)} short of the full price. If that is all they paid, choose Part.`
  return null
}

export interface DeskPayment {
  amount: number
  method: string
  splits?: Array<{ method: string; amount: number }>
}

/** Rows as one payment: the total, the main method, and the split when there is one. */
export function deskPayment(rows: PaymentRow[], due: number): DeskPayment {
  const paid = resolveRows('desk', rows, due).filter((r) => r.amount > 0)
  if (due <= 0 || paid.length === 0) return { amount: 0, method: 'not_paid' }
  return {
    amount: toCents(paid.reduce((s, r) => s + r.amount, 0)),
    method: mainMethod(paid),
    ...(paid.length > 1 ? { splits: paid } : {}),
  }
}

export const mainMethod = (rows: Array<{ method: string; amount: number }>): string =>
  rows.length === 0 ? '' : rows.reduce((a, b) => (b.amount > a.amount ? b : a)).method

/**
 * One payment for several rooms, by method for each room. Every room's part and
 * every method's total come out exact; rounding each room on its own could move
 * a pesewa from cash to MoMo.
 */
export function splitAcrossRooms(
  splits: Array<{ method: string; amount: number }>,
  perRoom: number[]
): Array<Array<{ method: string; amount: number }>> {
  const left = splits.map((s) => toCents(s.amount))
  return perRoom.map((amount, room) => {
    const last = room === perRoom.length - 1
    const parts = last ? [...left] : allocateByWeight(left, amount)
    parts.forEach((p, i) => { left[i] = toCents(left[i] - p) })
    return parts.map((p, i) => ({ method: splits[i].method, amount: p })).filter((p) => p.amount > 0)
  })
}
