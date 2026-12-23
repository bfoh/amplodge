import { toCents } from './money'

/** What a person had in hand for the week, next to what the app had recorded then. */
export interface CashCount {
  counted: { cash: number; mobile_money: number }
  recorded: { cash: number; mobile_money: number; unknown: number }
}

export const COUNTED = [
  { method: 'cash', label: 'Cash' },
  { method: 'mobile_money', label: 'MoMo' },
] as const

const TAG = /<!-- CASH_COUNT:(\{[^<>]*\}) -->/

export const recordedForCount = (byMethod: Record<string, number>): CashCount['recorded'] => ({
  cash: toCents(byMethod.cash || 0),
  mobile_money: toCents(byMethod.mobile_money || 0),
  unknown: toCents(byMethod.unknown || 0),
})

/** What staff typed, or null while it is blank or not an amount. Nothing in hand is typed as 0. */
export function parseCounted(text: string): number | null {
  const clean = text.replace(/[,\s]/g, '')
  return /^(\d+\.?\d*|\.\d+)$/.test(clean) ? toCents(Number(clean)) : null
}

/** Counted less recorded: below zero is short, above is over. */
export const countDifference = (c: CashCount) => {
  const cash = toCents(c.counted.cash - c.recorded.cash)
  const mobile_money = toCents(c.counted.mobile_money - c.recorded.mobile_money)
  return { cash, mobile_money, total: toCents(cash + mobile_money) }
}

export const countMatches = (c: CashCount) => {
  const d = countDifference(c)
  return d.cash === 0 && d.mobile_money === 0
}

/** The likely reason for a difference, for staff to check. */
export function countHint(c: CashCount, money: (n: number) => string): string | null {
  const d = countDifference(c)
  if (d.cash === 0 && d.mobile_money === 0) return null
  if (d.total === 0) {
    const [from, to] = d.cash < 0 ? ['Cash', 'MoMo'] : ['MoMo', 'Cash']
    return `The total is right. ${money(Math.abs(d.cash))} was probably ${to} but recorded as ${from}.`
  }
  if (c.recorded.unknown > 0) return `${money(c.recorded.unknown)} was recorded without saying if it was cash or MoMo. That may be part of the difference.`
  return d.total > 0
    ? 'There is more in hand than the app shows. Check for a sale or payment that was not recorded.'
    : 'There is less in hand than the app shows. Check for a wrong amount, or a payment recorded but never received.'
}

/** The count travels inside the report's notes, the way payments do on a booking. */
export function writeCount(notes: string, count: CashCount): string {
  const own = notes.replace(/<!--|-->/g, '').trim()
  return `${own}${own ? '\n\n' : ''}<!-- CASH_COUNT:${JSON.stringify(count)} -->`
}

export function readCount(stored: string | null | undefined): { notes: string; count: CashCount | null } {
  const text = stored || ''
  const found = text.match(TAG)
  if (!found) return { notes: text, count: null }
  const notes = text.replace(TAG, '').trim()
  try {
    const c = JSON.parse(found[1])
    const n = (v: unknown) => toCents(Number(v) || 0)
    return {
      notes,
      count: {
        counted: { cash: n(c.counted.cash), mobile_money: n(c.counted.mobile_money) },
        recorded: { cash: n(c.recorded.cash), mobile_money: n(c.recorded.mobile_money), unknown: n(c.recorded.unknown) },
      },
    }
  } catch {
    return { notes, count: null }
  }
}
