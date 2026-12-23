import { toCents } from './money'

/** Extensions keep their payment in the booking's running total, not on the charge. */
const isExtension = (c: any) => /^Stay Extension/.test(c?.description || '')

/** Added to the guest's bill, for whoever checks them out to collect. */
export function isOnBill(c: any): boolean {
  return (c?.paymentMethod ?? c?.payment_method) === 'pay_later'
}

/**
 * An extra the guest paid for when it was added. Check-out must not ask for it
 * again, and the person who added it is the one holding the money.
 */
export function isPaidCharge(c: any): boolean {
  const method = c?.paymentMethod ?? c?.payment_method
  return Number(c?.amount) > 0 && !!method && !isOnBill(c) && !isExtension(c)
}

/** What a booking's extras add to the balance: everything not paid when it was added. */
export function chargesOwed(charges: any[]): number {
  return toCents(charges.reduce((s, c) => (isPaidCharge(c) ? s : s + (Number(c.amount) || 0)), 0))
}

export function chargesPaid(charges: any[]): number {
  return toCents(charges.reduce((s, c) => (isPaidCharge(c) ? s + Number(c.amount) : s), 0))
}

/** Money taken for one stay extension, kept in the booking's notes. */
export interface ExtensionPayment {
  chargeId: string
  amount: number
  splits: Array<{ method: string; amount: number }>
  staffId: string
  paidAt: string
}

export function parseExtensionPayments(notes: string | undefined | null): ExtensionPayment[] {
  try { return JSON.parse((notes || '').match(/<!-- EXTENSION_PAYMENTS:(.*?) -->/)?.[1] || '[]') } catch { return [] }
}

export function addExtensionPayment(notes: string, payment: ExtensionPayment): string {
  const all = [...parseExtensionPayments(notes).filter((p) => p.chargeId !== payment.chargeId), payment]
  const rest = notes.replace(/\s*<!-- EXTENSION_PAYMENTS:.*? -->/g, '')
  return `${rest}\n\n<!-- EXTENSION_PAYMENTS:${JSON.stringify(all)} -->`.trim()
}
