import { chargesPaid } from '@/lib/charge-payments'
import { hotelSettingsService } from './hotel-settings'
import { bookingChargesService } from './booking-charges-service'
import { BookingCharge } from '@/types'
import { sendTransactionalEmail } from '@/services/email-service'
import { formatCurrencySync } from '@/lib/utils'
import { totalCollected, groupShareOf, parseGroupData } from '@/lib/payment-events'
import { toCents } from '@/lib/money'
import { amountPaidOf, roomPriceAfterDiscount } from './booking-payment-service'

interface InvoiceData {
  invoiceNumber: string
  invoiceDate: string
  dueDate: string
  guest: {
    name: string
    email: string
    phone?: string
    address?: string
  }
  booking: {
    id: string
    roomNumber: string
    roomType: string
    checkIn: string
    checkOut: string
    nights: number
    numGuests: number
  }
  charges: {
    roomRate: number
    nights: number
    subtotal: number
    additionalCharges: BookingCharge[]
    additionalChargesTotal: number
    discount: { type: 'percentage' | 'fixed', value: number, amount: number } | undefined
    discountTotal: number
    // Ghana Tax Breakdown (back-calculated from Grand Total)
    salesTotal: number      // Base amount before taxes
    gfNhil: number          // GF/NHIL (5%)
    taxSubTotal: number     // Sales Total + GF/NHIL
    vat: number             // VAT (15%)
    tourismLevy: number     // Tourism Levy (1%)
    total: number           // Grand total
  }
  hotel: {
    name: string
    address: string
    phone: string
    email: string
    website: string
  }
}

interface BookingWithDetails {
  id: string
  guestId: string
  roomId: string
  checkIn: string
  checkOut: string
  status: string
  totalPrice: number
  numGuests: number
  specialRequests?: string
  actualCheckIn?: string
  actualCheckOut?: string
  createdAt: string
  amountPaid?: number
  paymentStatus?: 'full' | 'part' | 'pending'
  guest?: {
    name: string
    email: string
    phone?: string
    address?: string
  }
  room?: {
    roomNumber: string
    roomType?: string
  }
}

/**
 * Public invoice links require the booking's guest access token (?t=...) since
 * get-invoice-data was auth-gated. Fetches the token by booking id; falls back
 * to a tokenless URL (staff sessions can still open it with their JWT).
 */
/**
 * Load the PDF libraries before anyone asks for a document.
 *
 * jspdf and html2canvas are 572 KB between them and are imported on demand, so
 * the first invoice of the day pays for downloading and parsing them before any
 * work starts — on a slow connection that is the difference between a button
 * that responds and one that appears stuck. Called when a page that offers
 * invoices goes idle; the modules are cached from then on.
 *
 * Safe to call repeatedly: a dynamic import resolves from cache after the
 * first, and a failure here only means the download happens later as before.
 */
export function warmPdfLibraries(): void {
  const warm = () => {
    Promise.all([import('jspdf'), import('html2canvas')]).catch(() => {
      /* the invoice path will load them itself if this did not work */
    })
  }
  if (typeof window === 'undefined') return
  const idle = (window as any).requestIdleCallback
  if (typeof idle === 'function') idle(warm, { timeout: 4000 })
  else setTimeout(warm, 2000)
}

export async function buildGuestInvoiceUrl(
  bookingId: string,
  invoiceNumber?: string,
  extraParams?: string
): Promise<string> {
  let token = ''
  try {
    const { db } = await import('@/lib/db')
    const b: any = await db.bookings.get(bookingId)
    token = b?.guestToken || b?.guest_token || ''
  } catch {
    // Tokenless fallback below.
  }
  const base = `${window.location.origin}/invoice/${invoiceNumber || bookingId}?bookingId=${bookingId}`
  return `${base}${extraParams || ''}${token ? `&t=${token}` : ''}`
}

export async function createInvoiceData(
  booking: BookingWithDetails,
  roomDetails: any,
  options?: { additionalCharges?: BookingCharge[] }
): Promise<InvoiceData> {
  console.log('📊 [InvoiceData] Creating invoice data with real hotel information...')

  try {
    // Get real hotel settings from database
    const hotelSettings = await hotelSettingsService.getHotelSettings()

    // Fetch additional charges for this booking. When the caller already has the
    // charges (e.g. an onsite booking that is not yet persisted), use those and
    // skip the DB lookup that would otherwise return nothing.
    const notes: string = booking.specialRequests || (booking as any).special_requests || ''
    const share = groupShareOf(notes, Number(booking.totalPrice) || 0)
    let additionalCharges: BookingCharge[]
    if (options?.additionalCharges) {
      additionalCharges = options.additionalCharges
    } else {
      additionalCharges = [...await bookingChargesService.getChargesForBooking(booking.id)]
      // Extras put on the reservation when it was made are kept in its notes,
      // not with the charges, and were missing from the final invoice.
      if (share.charges > 0) {
        const reservation: any = parseGroupData(notes)
        const lines = reservation?.groupId
          ? [{ description: 'Share of group charges', amount: share.charges }]
          : reservation.additionalCharges
        for (const [i, line] of lines.entries()) {
          additionalCharges.push({
            id: `reservation-${i}`, bookingId: booking.id, description: line.description || 'Extra',
            category: 'other', quantity: 1, unitPrice: Number(line.amount) || 0, amount: Number(line.amount) || 0,
          } as BookingCharge)
        }
      }
    }
    const additionalChargesTotal = additionalCharges.reduce((sum, c) => sum + (c.amount || 0), 0)

    const invoiceNumber = `INV-${Date.now()}-${Math.random().toString(36).substring(2, 8).toUpperCase()}`
    const invoiceDate = new Date().toISOString()
    const dueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() // 30 days from now

    // Validate and parse dates safely. Bookings store dates in several shapes
    // depending on creation flow: top-level checkIn/checkOut, snake_case
    // check_in/check_out, or a nested `dates` object (which itself may be a
    // JSON string with camel- or snake-case keys). Try them all.
    const b: any = booking
    let datesObj: any = b.dates
    if (typeof datesObj === 'string') {
      try { datesObj = JSON.parse(datesObj) } catch { datesObj = undefined }
    }
    const firstValidDate = (...vals: any[]): Date | null => {
      for (const v of vals) {
        if (!v) continue
        const d = new Date(v)
        if (!isNaN(d.getTime())) return d
      }
      return null
    }
    const checkInDate = firstValidDate(b.checkIn, b.check_in, datesObj?.checkIn, datesObj?.check_in)
    const checkOutDate = firstValidDate(
      b.actualCheckOut, b.actual_check_out, b.checkOut, b.check_out, datesObj?.checkOut, datesObj?.check_out
    )

    // Check if dates are valid
    if (!checkInDate || !checkOutDate) {
      console.error('❌ [InvoiceData] Invalid/missing dates. Raw fields:', {
        id: b.id, checkIn: b.checkIn, check_in: b.check_in, checkOut: b.checkOut,
        check_out: b.check_out, actualCheckOut: b.actualCheckOut, dates: b.dates,
        keys: Object.keys(b)
      })
      throw new Error('Invalid date values in booking data')
    }

    // Normalize to midnight UTC for consistent night calculation
    const d1 = new Date(Date.UTC(checkInDate.getFullYear(), checkInDate.getMonth(), checkInDate.getDate()))
    const d2 = new Date(Date.UTC(checkOutDate.getFullYear(), checkOutDate.getMonth(), checkOutDate.getDate()))

    const nights = Math.max(1, Math.ceil((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24)))

    // Validate nights calculation
    if (nights < 0) {
      throw new Error('Check-out date cannot be before check-in date')
    }

    // Room price from booking (already tax inclusive)
    const roomTotal = Number(booking.totalPrice ?? b.total_price ?? 0) || 0

    // Two discounts can apply: one given on the reservation when it was made
    // (this room's share of it, for a group) and one given at check-in. The
    // bill takes off exactly what check-out takes off, so they always agree.
    const reservation: any = parseGroupData(notes)
    const atCheckIn = Math.max(0, roomTotal - roomPriceAfterDiscount(booking))
    const discountAmount = toCents(share.discount + atCheckIn)
    const discount: { type: 'percentage' | 'fixed', value: number, amount: number } | undefined = discountAmount <= 0
      ? undefined
      : reservation?.discount?.type === 'percentage' && atCheckIn === 0
        && Math.abs((roomTotal + additionalChargesTotal) * (reservation.discount.value / 100) - discountAmount) < 0.02
        ? { type: 'percentage', value: reservation.discount.value, amount: discountAmount }
        : { type: 'fixed', value: discountAmount, amount: discountAmount }

    // Grand total calculation
    // Grand Total = Room Total + Additional Charges - Discount
    const grandTotal = Math.max(0, roomTotal + additionalChargesTotal - discountAmount)

    // Calculate Tax Breakdown
    const taxBreakdown = calculateGhanaTaxBreakdown(grandTotal)

    // Room rate per night (Gross)
    const roomRate = roomTotal / nights

    console.log('✅ [InvoiceData] Invoice data created with charges:', {
      hotelName: hotelSettings.name,
      invoiceNumber,
      nights,
      roomTotal,
      additionalChargesTotal,
      discountAmount,
      grandTotal
    })

    return {
      invoiceNumber,
      invoiceDate,
      dueDate,
      guest: {
        name: booking.guest?.name || 'Guest',
        email: booking.guest?.email || '',
        phone: booking.guest?.phone,
        address: booking.guest?.address
      },
      booking: {
        id: booking.id,
        roomNumber: (() => {
          if (roomDetails?.roomNumber && roomDetails.roomNumber !== 'N/A') return roomDetails.roomNumber
          
          // Fallback to ROOM_SNAPSHOT in specialRequests
          if (booking.specialRequests) {
            const snapMatch = booking.specialRequests.match(/<!-- ROOM_SNAPSHOT:(.*?) -->/)
            if (snapMatch) {
              try {
                const snap = JSON.parse(snapMatch[1])
                if (snap.roomNumber) return snap.roomNumber
              } catch {}
            }
          }
          
          // Final fallback to booking object itself
          return (booking as any).roomNumber || 'N/A'
        })(),
        roomType: roomDetails?.roomType || 'Standard Room',
        checkIn: checkInDate.toISOString(),
        checkOut: checkOutDate.toISOString(),
        nights,
        numGuests: booking.numGuests
      },
      charges: {
        roomRate,
        nights,
        subtotal: roomTotal, // Use roomTotal as the base subtotal line item
        additionalCharges,
        additionalChargesTotal,
        discount,
        discountTotal: discountAmount,
        // Ghana Tax Breakdown
        salesTotal: taxBreakdown.salesTotal,
        gfNhil: taxBreakdown.gfNhil,
        taxSubTotal: taxBreakdown.subTotal,
        vat: taxBreakdown.vat,
        tourismLevy: taxBreakdown.tourismLevy,
        total: grandTotal
      },
      hotel: {
        name: hotelSettings.name,
        address: hotelSettings.address,
        phone: hotelSettings.phone,
        email: hotelSettings.email,
        website: hotelSettings.website
      }
    }
  } catch (error: any) {
    console.error('❌ [InvoiceData] Failed to create invoice data:', error)
    throw new Error(`Failed to create invoice data: ${error.message}`)
  }
}

export async function generateInvoiceHTML(invoiceData: InvoiceData): Promise<string> {
  try {
    console.log('📄 [InvoiceHTML] Generating invoice HTML...', {
      invoiceNumber: invoiceData.invoiceNumber,
      guestName: invoiceData.guest.name,
      total: invoiceData.charges.total
    })

    // Get currency for formatting
    const settings = await hotelSettingsService.getHotelSettings()
    const currency = settings.currency || 'GHS'

    const logoUrl = `${window.location.origin}/amp.png`
    const _discRow = invoiceData.charges.discountTotal > 0
      ? `<tr class="disc"><td>Discount${invoiceData.charges.discount?.type === 'percentage' ? ` (${invoiceData.charges.discount.value}%)` : ''}</td><td class="r">&#x2212;&nbsp;${formatCurrencySync(invoiceData.charges.discountTotal, currency)}</td></tr>`
      : ''
    const _addRows = invoiceData.charges.additionalCharges.map(ch =>
      `<tr><td>${ch.description}</td><td class="c">${ch.quantity}</td><td class="r">${formatCurrencySync(ch.unitPrice, currency)}</td><td class="r"><strong>${formatCurrencySync(ch.amount, currency)}</strong></td></tr>`
    ).join('')

    const htmlContent = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Invoice ${invoiceData.invoiceNumber}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Arial,sans-serif;font-size:11px;line-height:1.4;color:#1a1a1a;background:#fff}
.page{width:794px;padding:30px 44px 24px;background:#fff}
.hdr{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:12px;border-bottom:2.5px solid #1a1a1a;margin-bottom:18px}
.hdr-l{display:flex;align-items:center;gap:12px}
.logo{height:52px;width:auto;max-width:130px;object-fit:contain}
.hn{font-size:18px;font-weight:800;color:#1a1a1a;letter-spacing:-0.3px;margin-bottom:2px}
.hsub{font-size:9px;color:#666;line-height:1.6}
.hdr-r{text-align:right}
.ilbl{font-size:26px;font-weight:900;letter-spacing:4px;text-transform:uppercase;color:#1a1a1a;margin-bottom:6px}
.imeta p{font-size:10px;color:#555;margin:2px 0}
.imeta strong{color:#1a1a1a}
.irow{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:16px}
.ibox{padding:10px 12px;border:1px solid #eaeaea;border-top:2.5px solid #8B4513}
.ibox .lbl{font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:#8B4513;margin-bottom:5px;padding-bottom:3px;border-bottom:1px solid #f0e8e0}
.ibox .gn{font-size:13px;font-weight:700;color:#1a1a1a;margin-bottom:2px}
.ibox p{font-size:10px;color:#555;margin:1.5px 0}
.ibox strong{color:#1a1a1a}
table.cht{width:100%;border-collapse:collapse;margin-bottom:14px}
table.cht thead tr{border-top:1.5px solid #1a1a1a;border-bottom:1.5px solid #1a1a1a}
table.cht th{padding:5px 8px;text-align:left;font-size:8.5px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#888}
table.cht th.r,table.cht td.r{text-align:right}
table.cht th.c,table.cht td.c{text-align:center}
table.cht td{padding:7px 8px;border-bottom:1px solid #f4f4f4;font-size:10.5px;color:#1a1a1a}
table.cht tbody tr:last-child td{border-bottom:1.5px solid #eaeaea}
.btm{display:grid;grid-template-columns:1fr 220px;gap:14px;align-items:start;margin-bottom:16px}
.pbox{padding:10px 12px;border:1px solid #eaeaea;border-top:2.5px solid #8B4513}
.pbox .lbl{font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:#8B4513;margin-bottom:5px;padding-bottom:3px;border-bottom:1px solid #f0e8e0}
.pbox p{font-size:10px;color:#555;margin:2px 0}
table.tt{width:100%;border-collapse:collapse;font-size:10.5px}
table.tt td{padding:3.5px 0}
table.tt td.r{text-align:right}
table.tt .taxlbl td{font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#8B4513;padding-top:8px;padding-bottom:3px;border-bottom:1px solid #f0e8e0}
table.tt .stot td{font-weight:700;border-top:1px solid #ddd;border-bottom:1px solid #ddd;padding:4px 0}
table.tt .gtot td{font-size:13px;font-weight:800;border-top:2px solid #1a1a1a;padding-top:7px}
table.tt .disc td{color:#dc2626}
.footer{border-top:1px solid #eaeaea;padding-top:10px;display:flex;justify-content:space-between;align-items:flex-start}
.footer .ty{font-size:11px;font-weight:700;color:#8B4513;margin-bottom:3px}
.footer p{font-size:9px;color:#999;margin:1.5px 0}
.footer .rft{text-align:right}
@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style>
</head>
<body>
<div class="page">
<div class="hdr">
  <div class="hdr-l">
    <img class="logo" src="${logoUrl}" alt="" onerror="this.style.display='none'"/>
    <div>
      <div class="hn">${invoiceData.hotel.name}</div>
      <div class="hsub">${invoiceData.hotel.address}<br>Tel: ${invoiceData.hotel.phone} &nbsp;&middot;&nbsp; ${invoiceData.hotel.email}<br><span style="color:#bbb">TIN: 71786161-3</span></div>
    </div>
  </div>
  <div class="hdr-r">
    <div class="ilbl">Invoice</div>
    <div class="imeta">
      <p><strong>${invoiceData.invoiceNumber}</strong></p>
      <p>Date: ${new Date(invoiceData.invoiceDate).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
      <p>Due: ${new Date(invoiceData.dueDate).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
    </div>
  </div>
</div>
<div class="irow">
  <div class="ibox">
    <div class="lbl">Bill To</div>
    <div class="gn">${invoiceData.guest.name}</div>
    ${invoiceData.guest.email ? `<p>${invoiceData.guest.email}</p>` : ''}
    ${invoiceData.guest.phone ? `<p>${invoiceData.guest.phone}</p>` : ''}
    ${invoiceData.guest.address ? `<p>${invoiceData.guest.address}</p>` : ''}
  </div>
  <div class="ibox">
    <div class="lbl">Booking Details</div>
    <p><strong>Room:</strong> ${invoiceData.booking.roomNumber} &nbsp;&middot;&nbsp; ${invoiceData.booking.roomType}</p>
    <p><strong>Check-in:</strong> ${new Date(invoiceData.booking.checkIn).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
    <p><strong>Check-out:</strong> ${new Date(invoiceData.booking.checkOut).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
    <p><strong>Stay:</strong> ${invoiceData.booking.nights} night${invoiceData.booking.nights!==1?'s':''} &nbsp;&middot;&nbsp; ${invoiceData.booking.numGuests} guest${invoiceData.booking.numGuests!==1?'s':''}</p>
  </div>
</div>
<table class="cht">
  <thead><tr>
    <th>Description</th>
    <th class="c">Qty</th>
    <th class="r">Unit Price</th>
    <th class="r">Amount</th>
  </tr></thead>
  <tbody>
    <tr>
      <td>Room ${invoiceData.booking.roomNumber} &mdash; ${invoiceData.booking.roomType}</td>
      <td class="c">${invoiceData.charges.nights} night${invoiceData.charges.nights!==1?'s':''}</td>
      <td class="r">${formatCurrencySync(invoiceData.charges.roomRate, currency)}</td>
      <td class="r"><strong>${formatCurrencySync(invoiceData.charges.roomRate * invoiceData.charges.nights, currency)}</strong></td>
    </tr>
    ${_addRows}
  </tbody>
</table>
<div class="btm">
  <div class="pbox">
    <div class="lbl">Payment Information</div>
    <p>Accepted: <strong>Cash &nbsp;&middot;&nbsp; Mobile Money &nbsp;&middot;&nbsp; Bank Transfer</strong></p>
    <p style="margin-top:5px;color:#bbb;font-size:9px">Please retain this invoice for your records.</p>
  </div>
  <table class="tt">
    ${_discRow}
    <tr class="taxlbl"><td colspan="2">Tax Breakdown</td></tr>
    <tr><td>Sales Total</td><td class="r">${formatCurrencySync(invoiceData.charges.salesTotal, currency)}</td></tr>
    <tr><td>GF/NHIL (5%)</td><td class="r">${formatCurrencySync(invoiceData.charges.gfNhil, currency)}</td></tr>
    <tr class="stot"><td>Sub Total</td><td class="r">${formatCurrencySync(invoiceData.charges.taxSubTotal, currency)}</td></tr>
    <tr><td>VAT (15%)</td><td class="r">${formatCurrencySync(invoiceData.charges.vat, currency)}</td></tr>
    <tr><td>Tourism Levy (1%)</td><td class="r">${formatCurrencySync(invoiceData.charges.tourismLevy, currency)}</td></tr>
    <tr class="gtot"><td>Grand Total</td><td class="r">${formatCurrencySync(invoiceData.charges.total, currency)}</td></tr>
    <tr><td colspan="2" style="padding-top:6px;font-style:italic;color:#555;font-size:9px">This payment is not refundable</td></tr>
  </table>
</div>
<div class="footer">
  <div>
    <div class="ty">Thank you for choosing ${invoiceData.hotel.name}!</div>
    <p>${invoiceData.hotel.address}</p>
    <p>Tel: ${invoiceData.hotel.phone} &nbsp;&middot;&nbsp; ${invoiceData.hotel.email}</p>
  </div>
  <div class="rft">
    <p>TIN: 71786161-3</p>
    <p>Cash &nbsp;&middot;&nbsp; Mobile Money &nbsp;&middot;&nbsp; Bank Transfer</p>
  </div>
</div>
</div>
</body>
</html>`

    console.log('✅ [InvoiceHTML] HTML content generated successfully')
    return htmlContent

  } catch (error: any) {
    console.error('❌ [InvoiceHTML] Failed to generate HTML:', error)
    throw new Error(`Failed to generate invoice HTML: ${error.message}`)
  }
}

export interface ReceiptPayment {
  amountPaid: number
  balanceDue: number
}

/**
 * Generate an 80mm thermal-printer receipt (72mm printable width).
 * Used ONLY for the printed paper copy. Email/PDF keep the A4 template.
 * When `payment` is supplied, the receipt is a payment/deposit receipt and
 * shows Paid / Balance Due plus a PAID or DEPOSIT stamp.
 */
export async function generateReceipt80mmHTML(invoiceData: InvoiceData, payment?: ReceiptPayment): Promise<string> {
  const settings = await hotelSettingsService.getHotelSettings()
  const currency = settings.currency || 'GHS'
  const logoUrl = `${window.location.origin}/amp.png`
  const fmt = (n: number) => formatCurrencySync(n, currency)
  const d = (s: string) =>
    new Date(s).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })

  // Payment block: show Paid/Balance when payment info is provided; otherwise
  // fall back to a plain PAID stamp (full settlement).
  const paid = payment ? payment.amountPaid : invoiceData.charges.total
  const balanceDue = payment ? Math.max(0, payment.balanceDue) : 0
  const stamp = balanceDue <= 0 ? '*** PAID ***' : (paid > 0 ? '*** DEPOSIT ***' : '*** AMOUNT DUE ***')
  const noRefund = paid > 0 ? '<div class="norefund">This payment is not refundable</div>' : ''
  const paymentRows = payment
    ? `<tr><td>Paid</td><td class="r">${fmt(paid)}</td></tr><tr${balanceDue > 0 ? ' class="bal"' : ''}><td>Balance Due</td><td class="r">${fmt(balanceDue)}</td></tr>`
    : ''

  const roomLineTotal = invoiceData.charges.roomRate * invoiceData.charges.nights
  const addRows = invoiceData.charges.additionalCharges
    .map(ch => `<tr><td>${ch.description}${ch.quantity > 1 ? ` x${ch.quantity}` : ''}</td><td class="r">${fmt(ch.amount)}</td></tr>`)
    .join('')
  const discRow = invoiceData.charges.discountTotal > 0
    ? `<tr class="disc"><td>Discount</td><td class="r">-${fmt(invoiceData.charges.discountTotal)}</td></tr>`
    : ''

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Receipt ${invoiceData.invoiceNumber}</title>
<style>
@page{size:72mm auto;margin:0}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:72mm}
body{font-family:'Segoe UI',-apple-system,Arial,sans-serif;font-size:11px;line-height:1.35;color:#000;background:#fff}
.r{width:72mm;padding:4mm 3mm 6mm}
.ctr{text-align:center}
.logo{height:40px;width:auto;max-width:60mm;object-fit:contain;margin-bottom:3px;filter:grayscale(100%)}
.hn{font-size:15px;font-weight:800;letter-spacing:.3px}
.hsub{font-size:9px;color:#000;line-height:1.4;margin-top:2px}
.div{border-top:1px dashed #000;margin:6px 0}
.meta{font-size:10px}
.meta p{margin:1.5px 0}
table{width:100%;border-collapse:collapse;font-size:10.5px}
td{padding:2px 0;vertical-align:top}
td.r{text-align:right;white-space:nowrap;padding-left:6px}
.sec-lbl{font-size:8.5px;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin:2px 0}
.tot td{font-size:13px;font-weight:800;padding-top:4px}
.disc td{font-weight:600}
.bal td{font-weight:800}
.paid{text-align:center;font-size:13px;font-weight:800;letter-spacing:2px;margin:6px 0}
.norefund{text-align:center;font-size:9px;font-style:italic;margin-top:1px}
.ty{text-align:center;font-size:10px;font-weight:700;margin-top:2px}
.fsub{text-align:center;font-size:9px;color:#000;margin-top:2px}
@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style>
</head>
<body>
<div class="r">
  <div class="ctr">
    <img class="logo" src="${logoUrl}" alt="" onerror="this.style.display='none'"/>
    <div class="hn">${invoiceData.hotel.name}</div>
    <div class="hsub">${invoiceData.hotel.address}<br>Tel: ${invoiceData.hotel.phone}<br>TIN: 71786161-3</div>
  </div>
  <div class="div"></div>
  <div class="meta">
    <p><strong>RECEIPT</strong> &nbsp; ${invoiceData.invoiceNumber}</p>
    <p>Date: ${d(invoiceData.invoiceDate)}</p>
    <p>Guest: ${invoiceData.guest.name}</p>
    <p>Room: ${invoiceData.booking.roomNumber} (${invoiceData.booking.roomType})</p>
    <p>In ${d(invoiceData.booking.checkIn)} &rarr; Out ${d(invoiceData.booking.checkOut)}</p>
    <p>${invoiceData.booking.nights} night${invoiceData.booking.nights !== 1 ? 's' : ''} &middot; ${invoiceData.booking.numGuests} guest${invoiceData.booking.numGuests !== 1 ? 's' : ''}</p>
  </div>
  <div class="div"></div>
  <table>
    <tr><td>Room ${invoiceData.booking.roomNumber} x${invoiceData.charges.nights} @ ${fmt(invoiceData.charges.roomRate)}</td><td class="r">${fmt(roomLineTotal)}</td></tr>
    ${addRows}
    ${discRow}
  </table>
  <div class="div"></div>
  <div class="sec-lbl">Tax Breakdown</div>
  <table>
    <tr><td>Sales Total</td><td class="r">${fmt(invoiceData.charges.salesTotal)}</td></tr>
    <tr><td>GF/NHIL (5%)</td><td class="r">${fmt(invoiceData.charges.gfNhil)}</td></tr>
    <tr><td>VAT (15%)</td><td class="r">${fmt(invoiceData.charges.vat)}</td></tr>
    <tr><td>Tourism Levy (1%)</td><td class="r">${fmt(invoiceData.charges.tourismLevy)}</td></tr>
    <tr class="tot"><td>TOTAL</td><td class="r">${fmt(invoiceData.charges.total)}</td></tr>
    ${paymentRows}
  </table>
  <div class="paid">${stamp}</div>
  ${noRefund}
  <div class="div"></div>
  <div class="ty">Thank you for choosing ${invoiceData.hotel.name}!</div>
  <div class="fsub">${invoiceData.hotel.website || invoiceData.hotel.email}</div>
</div>
</body>
</html>`
}

/**
 * Open a print window with the 80mm receipt and trigger printing.
 * Mirrors printInvoice() but uses the thermal template. Throws if popup blocked.
 */
export async function printReceipt80mm(invoiceData: InvoiceData, payment?: ReceiptPayment): Promise<void> {
  const htmlContent = await generateReceipt80mmHTML(invoiceData, payment)
  const printWindow = window.open('', '_blank')
  if (!printWindow) {
    throw new Error('Could not open print window. Please allow pop-ups.')
  }
  printWindow.document.write(htmlContent)
  printWindow.document.close()
  // Small delay so styles render before the print dialog opens.
  setTimeout(() => printWindow.print(), 300)
}

/**
 * Build a GroupInvoiceData from raw onsite-booking form data (rooms not yet
 * persisted), so a group receipt can be printed at booking time without a DB
 * round-trip. Tax is back-calculated from the grand total, same as singles.
 */
export async function buildOnsiteGroupReceiptData(input: {
  rooms: { roomNumber: string; roomType: string; nights: number; subtotal: number; guestName?: string; checkIn: string; checkOut: string }[]
  additionalCharges: { description: string; amount: number }[]
  discount?: { type: 'percentage' | 'fixed'; value: number; amount: number }
  billingContact: { name: string; email?: string; phone?: string; address?: string }
  /** Taken at booking time, if anything was. */
  amountPaid?: number
}): Promise<GroupInvoiceData> {
  const hotelSettings = await hotelSettingsService.getHotelSettings()
  const roomSubtotal = input.rooms.reduce((s, r) => s + r.subtotal, 0)
  const additionalChargesTotal = input.additionalCharges.reduce((s, c) => s + (c.amount || 0), 0)
  const discountTotal = input.discount?.amount || 0
  const grandTotal = Math.max(0, roomSubtotal + additionalChargesTotal - discountTotal)
  const tax = calculateGhanaTaxBreakdown(grandTotal)

  return {
    invoiceNumber: `GRP-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`,
    invoiceDate: new Date().toISOString(),
    dueDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    groupReference: 'N/A',
    billingContact: {
      name: input.billingContact.name,
      email: input.billingContact.email || '',
      phone: input.billingContact.phone,
      address: input.billingContact.address
    },
    bookings: input.rooms.map((r, i) => ({
      id: `onsite-grp-${i}`,
      guestName: r.guestName || input.billingContact.name,
      roomNumber: r.roomNumber,
      roomType: r.roomType,
      checkIn: r.checkIn,
      checkOut: r.checkOut,
      nights: r.nights,
      roomRate: r.nights > 0 ? r.subtotal / r.nights : r.subtotal,
      subtotal: r.subtotal,
      additionalCharges: [],
      additionalChargesTotal: 0
    })),
    summary: {
      totalRooms: input.rooms.length,
      totalNights: input.rooms.reduce((s, r) => s + r.nights, 0),
      roomSubtotal,
      additionalCharges: input.additionalCharges,
      additionalChargesTotal,
      discount: input.discount,
      discountTotal,
      salesTotal: tax.salesTotal,
      gfNhil: tax.gfNhil,
      taxSubTotal: tax.subTotal,
      vat: tax.vat,
      tourismLevy: tax.tourismLevy,
      total: grandTotal,
      amountPaid: Math.min(Number(input.amountPaid) || 0, grandTotal),
      balanceDue: Math.max(0, grandTotal - (Number(input.amountPaid) || 0))
    },
    hotel: {
      name: hotelSettings.name,
      address: hotelSettings.address,
      phone: hotelSettings.phone,
      email: hotelSettings.email,
      website: hotelSettings.website
    }
  }
}

/**
 * Generate an 80mm group receipt (72mm). Lists each room as a line item then
 * the shared group charges, discount, tax and total. Optional payment block.
 */
export async function generateGroupReceipt80mmHTML(data: GroupInvoiceData, payment?: ReceiptPayment): Promise<string> {
  const settings = await hotelSettingsService.getHotelSettings()
  const currency = settings.currency || 'GHS'
  const logoUrl = `${window.location.origin}/amp.png`
  const fmt = (n: number) => formatCurrencySync(n, currency)
  const d = (s: string) =>
    new Date(s).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })

  // An explicit payment wins (the onsite flow knows what it just took). With
  // none given, the group's own recorded figures stand in, so a deposit shows
  // on the receipt whether or not the caller passed it.
  const recorded = data.summary.amountPaid > 0
    ? { amountPaid: data.summary.amountPaid, balanceDue: data.summary.balanceDue }
    : undefined
  const settlement = payment ?? recorded
  const paid = settlement ? settlement.amountPaid : data.summary.total
  const balanceDue = settlement ? Math.max(0, settlement.balanceDue) : 0
  const stamp = balanceDue <= 0 ? '*** PAID ***' : (paid > 0 ? '*** DEPOSIT ***' : '*** AMOUNT DUE ***')
  const noRefund = paid > 0 ? '<div class="norefund">This payment is not refundable</div>' : ''
  const paymentRows = settlement
    ? `<tr><td>Paid</td><td class="r">${fmt(paid)}</td></tr><tr${balanceDue > 0 ? ' class="bal"' : ''}><td>Balance Due</td><td class="r">${fmt(balanceDue)}</td></tr>`
    : ''

  const roomRows = data.bookings
    .map(b => `<tr><td>R${b.roomNumber} ${b.roomType} x${b.nights}</td><td class="r">${fmt(b.subtotal)}</td></tr>`)
    .join('')
  const chargeRows = (data.summary.additionalCharges || [])
    .map(c => `<tr><td>${c.description}</td><td class="r">${fmt(c.amount)}</td></tr>`)
    .join('')
  const discRow = data.summary.discountTotal > 0
    ? `<tr class="disc"><td>Discount</td><td class="r">-${fmt(data.summary.discountTotal)}</td></tr>`
    : ''

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Group Receipt ${data.invoiceNumber}</title>
<style>
@page{size:72mm auto;margin:0}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:72mm}
body{font-family:'Segoe UI',-apple-system,Arial,sans-serif;font-size:11px;line-height:1.35;color:#000;background:#fff}
.r{width:72mm;padding:4mm 3mm 6mm}
.ctr{text-align:center}
.logo{height:40px;width:auto;max-width:60mm;object-fit:contain;margin-bottom:3px;filter:grayscale(100%)}
.hn{font-size:15px;font-weight:800;letter-spacing:.3px}
.hsub{font-size:9px;color:#000;line-height:1.4;margin-top:2px}
.div{border-top:1px dashed #000;margin:6px 0}
.meta{font-size:10px}
.meta p{margin:1.5px 0}
table{width:100%;border-collapse:collapse;font-size:10.5px}
td{padding:2px 0;vertical-align:top}
td.r{text-align:right;white-space:nowrap;padding-left:6px}
.sec-lbl{font-size:8.5px;font-weight:700;text-transform:uppercase;letter-spacing:1px;margin:2px 0}
.tot td{font-size:13px;font-weight:800;padding-top:4px}
.disc td{font-weight:600}
.bal td{font-weight:800}
.paid{text-align:center;font-size:13px;font-weight:800;letter-spacing:2px;margin:6px 0}
.norefund{text-align:center;font-size:9px;font-style:italic;margin-top:1px}
.ty{text-align:center;font-size:10px;font-weight:700;margin-top:2px}
.fsub{text-align:center;font-size:9px;color:#000;margin-top:2px}
@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style>
</head>
<body>
<div class="r">
  <div class="ctr">
    <img class="logo" src="${logoUrl}" alt="" onerror="this.style.display='none'"/>
    <div class="hn">${data.hotel.name}</div>
    <div class="hsub">${data.hotel.address}<br>Tel: ${data.hotel.phone}<br>TIN: 71786161-3</div>
  </div>
  <div class="div"></div>
  <div class="meta">
    <p><strong>GROUP RECEIPT</strong> &nbsp; ${data.invoiceNumber}</p>
    <p>Date: ${d(data.invoiceDate)}</p>
    <p>Bill To: ${data.billingContact.name}</p>
    <p>${data.summary.totalRooms} room${data.summary.totalRooms !== 1 ? 's' : ''} &middot; ${data.summary.totalNights} room-night${data.summary.totalNights !== 1 ? 's' : ''}</p>
  </div>
  <div class="div"></div>
  <div class="sec-lbl">Rooms</div>
  <table>
    ${roomRows}
    ${chargeRows}
    ${discRow}
  </table>
  <div class="div"></div>
  <div class="sec-lbl">Tax Breakdown</div>
  <table>
    <tr><td>Sales Total</td><td class="r">${fmt(data.summary.salesTotal)}</td></tr>
    <tr><td>GF/NHIL (5%)</td><td class="r">${fmt(data.summary.gfNhil)}</td></tr>
    <tr><td>VAT (15%)</td><td class="r">${fmt(data.summary.vat)}</td></tr>
    <tr><td>Tourism Levy (1%)</td><td class="r">${fmt(data.summary.tourismLevy)}</td></tr>
    <tr class="tot"><td>TOTAL</td><td class="r">${fmt(data.summary.total)}</td></tr>
    ${paymentRows}
  </table>
  <div class="paid">${stamp}</div>
  ${noRefund}
  <div class="div"></div>
  <div class="ty">Thank you for choosing ${data.hotel.name}!</div>
  <div class="fsub">${data.hotel.website || data.hotel.email}</div>
</div>
</body>
</html>`
}

/**
 * Open a print window with the 80mm group receipt and trigger printing.
 * Throws if popup blocked.
 */
export async function printGroupReceipt80mm(data: GroupInvoiceData, payment?: ReceiptPayment): Promise<void> {
  const htmlContent = await generateGroupReceipt80mmHTML(data, payment)
  const printWindow = window.open('', '_blank')
  if (!printWindow) {
    throw new Error('Could not open print window. Please allow pop-ups.')
  }
  printWindow.document.write(htmlContent)
  printWindow.document.close()
  setTimeout(() => printWindow.print(), 300)
}

export async function generateInvoicePDF(invoiceData: InvoiceData): Promise<Blob> {
  try {
    console.log('📄 [InvoicePDF] Generating PDF...', {
      invoiceNumber: invoiceData.invoiceNumber,
      guestName: invoiceData.guest.name
    })

    // Generate HTML content
    const htmlContent = await generateInvoiceHTML(invoiceData)

    // Dynamic imports to keep these large libs out of the initial bundle
    const [jsPDF, html2canvas] = await Promise.all([
      import('jspdf').then(m => m.default),
      import('html2canvas').then(m => m.default)
    ])

    // Create a temporary element to render the HTML
    const element = document.createElement('div')
    element.innerHTML = htmlContent
    element.style.position = 'absolute'
    element.style.left = '-9999px'
    element.style.top = '0'
    document.body.appendChild(element)

    // Convert HTML to canvas
    const canvas = await html2canvas(element, {
      scale: 2,
      useCORS: true,
      allowTaint: true,
      backgroundColor: '#ffffff'
    })

    // Remove the temporary element
    document.body.removeChild(element)

    // Create PDF
    // Use JPEG with quality 0.95 to reduce file size while maintaining good quality
    // PNG can produce very large files (3-5MB+) which hits Netlify function payload limits (6MB)
    const imgData = canvas.toDataURL('image/jpeg', 0.95)
    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4'
    })

    const imgWidth = 210 // A4 width in mm
    const pageHeight = 295 // A4 height in mm
    const imgHeight = (canvas.height * imgWidth) / canvas.width
    let heightLeft = imgHeight

    let position = 0

    // Add image to PDF
    pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
    heightLeft -= pageHeight

    // Add new pages if needed
    while (heightLeft >= 0) {
      position = heightLeft - imgHeight
      pdf.addPage()
      pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
      heightLeft -= pageHeight
    }

    console.log('✅ [InvoicePDF] PDF generated successfully')
    return pdf.output('blob')

  } catch (error: any) {
    console.error('❌ [InvoicePDF] Failed to generate PDF:', error)
    throw new Error(`Failed to generate invoice PDF: ${error.message}`)
  }
}

export async function sendInvoiceEmail(invoiceData: InvoiceData, pdfBlob: Blob): Promise<{ success: boolean; error?: string }> {
  try {
    console.log('📧 [InvoiceEmail] Sending invoice email...', {
      invoiceNumber: invoiceData.invoiceNumber,
      guestEmail: invoiceData.guest.email,
      total: invoiceData.charges.total
    })

    // Get currency for formatting
    const { hotelSettingsService } = await import('@/services/hotel-settings')
    const { formatCurrencySync } = await import('@/lib/utils')
    const settings = await hotelSettingsService.getHotelSettings()
    const currency = settings.currency || 'GHS'

    // Convert PDF blob to base64 for email attachment
    const pdfBase64 = await blobToBase64(pdfBlob)
    const downloadUrl = await buildGuestInvoiceUrl(invoiceData.booking.id, invoiceData.invoiceNumber)

    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Your Invoice - AMP Lodge</title>
        <style>
          body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; background-color: #f4f4f4; }
          .container { max-width: 600px; margin: 0 auto; background-color: #ffffff; padding: 20px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
          .header { background: linear-gradient(135deg, #8B4513 0%, #7a3d11 100%); color: white; padding: 30px; text-align: center; border-radius: 8px 8px 0 0; margin: -20px -20px 30px -20px; }
          .header h1 { margin: 0; font-size: 28px; font-weight: bold; }
          .header p { margin: 10px 0 0 0; opacity: 0.9; font-size: 16px; }
          .invoice-summary { background: #F5F1E8; border: 2px solid #E5E1D8; border-radius: 8px; padding: 20px; margin: 20px 0; }
          .invoice-summary h2 { color: #8B4513; font-size: 20px; margin-bottom: 15px; }
          .summary-row { display: flex; justify-content: space-between; margin: 8px 0; padding: 5px 0; border-bottom: 1px solid #E5E1D8; }
          .summary-row:last-child { border-bottom: none; font-weight: bold; color: #8B4513; }
          .summary-label { color: #555; }
          .summary-value { color: #333; font-weight: 500; }
          .download-section { background: #F5F1E8; border: 1px solid #8B4513; padding: 20px; border-radius: 8px; margin: 20px 0; text-align: center; }
          .download-section h3 { color: #5c3616; margin: 0 0 15px 0; font-size: 18px; }
          .download-btn { background: #8B4513; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; margin: 10px; }
          .download-btn:hover { background: #7a3d11; }
          .footer { text-align: center; margin-top: 30px; padding-top: 20px; border-top: 1px solid #e9ecef; color: #6c757d; font-size: 14px; }
          .footer p { margin: 5px 0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <div style="display: flex; align-items: center; justify-content: center; margin-bottom: 10px;">
              <img src="/amp.png" alt="AMP LODGE" style="height: 30px; width: auto; max-width: 100px; margin-right: 10px;" />
              <h1 style="margin: 0;">Invoice Ready</h1>
            </div>
            <p>${invoiceData.hotel.name} Hotel Management System</p>
          </div>
          
          <p>Dear ${invoiceData.guest.name},</p>
          
          <p>Thank you for staying with ${invoiceData.hotel.name}! Your invoice for your recent stay is ready.</p>
          
          <div class="invoice-summary">
            <h2>Invoice Summary</h2>
            <div class="summary-row">
              <span class="summary-label">Invoice Number:</span>
              <span class="summary-value">${invoiceData.invoiceNumber}</span>
            </div>
            <div class="summary-row">
              <span class="summary-label">Room:</span>
              <span class="summary-value">${invoiceData.booking.roomNumber} (${invoiceData.booking.roomType})</span>
            </div>
            <div class="summary-row">
              <span class="summary-label">Check-in:</span>
              <span class="summary-value">${new Date(invoiceData.booking.checkIn).toLocaleDateString()}</span>
            </div>
            <div class="summary-row">
              <span class="summary-label">Check-out:</span>
              <span class="summary-value">${new Date(invoiceData.booking.checkOut).toLocaleDateString()}</span>
            </div>
            <div class="summary-row">
              <span class="summary-label">Nights:</span>
              <span class="summary-value">${invoiceData.booking.nights}</span>
            </div>
            <div class="summary-row">
              <span class="summary-label">Total Amount:</span>
              <span class="summary-value">${formatCurrencySync(invoiceData.charges.total, currency)}</span>
            </div>
            <div class="summary-row">
              <span style="font-style:italic;color:#555;font-size:13px;">This payment is not refundable</span>
            </div>
          </div>

          <div class="download-section">
            <h3>📄 Download Your Invoice</h3>
            <p>Your detailed invoice is available for download:</p>
            <a href="${downloadUrl}" class="download-btn">View & Download Invoice</a>
            <p style="margin-top: 15px; font-size: 14px; color: #666;">
              You can also print this invoice for your records.
            </p>
          </div>
          
          <p>If you have any questions about this invoice or need assistance, please don't hesitate to contact us.</p>
          
          <p>We hope you enjoyed your stay and look forward to welcoming you back to ${invoiceData.hotel.name} soon!</p>
          
          <div class="footer">
            <p><strong>${invoiceData.hotel.name} Hotel Management System</strong></p>
            <p>Phone: ${invoiceData.hotel.phone} | Email: ${invoiceData.hotel.email}</p>
            <p>Website: ${invoiceData.hotel.website}</p>
          </div>
        </div>
      </body>
      </html>
    `

    const textContent = `
INVOICE READY - ${invoiceData.hotel.name} Hotel Management System

Dear ${invoiceData.guest.name},

Thank you for staying with ${invoiceData.hotel.name}! Your invoice for your recent stay is ready.

INVOICE SUMMARY:
Invoice Number: ${invoiceData.invoiceNumber}
Room: ${invoiceData.booking.roomNumber} (${invoiceData.booking.roomType})
Check-in: ${new Date(invoiceData.booking.checkIn).toLocaleDateString()}
Check-out: ${new Date(invoiceData.booking.checkOut).toLocaleDateString()}
Nights: ${invoiceData.booking.nights}
Total Amount: ${formatCurrencySync(invoiceData.charges.total, currency)}

DOWNLOAD YOUR INVOICE:
Your detailed invoice is available for download at:
${downloadUrl}

You can also print this invoice for your records.

If you have any questions about this invoice or need assistance, please don't hesitate to contact us.

We hope you enjoyed your stay and look forward to welcoming you back to ${invoiceData.hotel.name} soon!

---
${invoiceData.hotel.name} Hotel Management System
Phone: ${invoiceData.hotel.phone} | Email: ${invoiceData.hotel.email}
Website: ${invoiceData.hotel.website}
    `

    const result = await sendTransactionalEmail({
      to: invoiceData.guest.email,
      subject: `Your Invoice - ${invoiceData.invoiceNumber} | ${invoiceData.hotel.name}`,
      html: htmlContent,
      text: textContent,
      attachments: [
        {
          filename: `invoice-${invoiceData.invoiceNumber}.pdf`,
          content: pdfBase64,
          contentType: 'application/pdf'
        }
      ]
    })

    if (result.success) {
      console.log('✅ [InvoiceEmail] Email sent successfully')
      return { success: true }
    }

    console.error('❌ [InvoiceEmail] Email send reported failure:', result.error)
    return { success: false, error: result.error }
  } catch (error: any) {
    console.error('❌ [InvoiceEmail] Failed to send email:', error)
    return { success: false, error: error.message }
  }
}

// Helper function to convert blob to base64
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onloadend = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}

// Staff functions for downloading/printing invoices
export async function downloadInvoicePDF(invoiceData: InvoiceData): Promise<void> {
  try {
    console.log('📥 [StaffDownload] Generating PDF for download...', {
      invoiceNumber: invoiceData.invoiceNumber,
      guestName: invoiceData.guest.name
    })

    const pdfBlob = await generateInvoicePDF(invoiceData)

    // Create download link
    const url = URL.createObjectURL(pdfBlob)
    const a = document.createElement('a')
    a.href = url
    a.download = `invoice-${invoiceData.invoiceNumber}.pdf`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)

    console.log('✅ [StaffDownload] PDF downloaded successfully')
  } catch (error: any) {
    console.error('❌ [StaffDownload] Failed to download PDF:', error)
    // Don't throw error if download actually worked
    if (error.message && error.message.includes('download')) {
      console.log('📥 [StaffDownload] Download may have succeeded despite error')
      return
    }
    throw new Error(`Failed to download invoice PDF: ${error.message}`)
  }
}

export async function printInvoice(invoiceData: InvoiceData): Promise<void> {
  try {
    console.log('🖨️ [StaffPrint] Generating invoice for printing...', {
      invoiceNumber: invoiceData.invoiceNumber,
      guestName: invoiceData.guest.name
    })

    // Print on the 80mm thermal template (the front desk uses an 80mm roll).
    // Email/PDF download still use the A4 generateInvoiceHTML elsewhere.
    const htmlContent = await generateReceipt80mmHTML(invoiceData)

    // Open print window
    const printWindow = window.open('', '_blank')
    if (printWindow) {
      printWindow.document.write(htmlContent)
      printWindow.document.close()
      setTimeout(() => printWindow.print(), 300)
    } else {
      throw new Error('Could not open print window. Please allow pop-ups.')
    }

    console.log('✅ [StaffPrint] Invoice printed successfully')
  } catch (error: any) {
    console.error('❌ [StaffPrint] Failed to print invoice:', error)
    throw new Error(`Failed to print invoice: ${error.message}`)
  }
}

/**
 * Print a pre-invoice using the same template as the downloaded pre-invoice PDF
 */
export async function printPreInvoice(preInvoiceData: PreInvoiceData): Promise<void> {
  try {
    console.log('🖨️ [StaffPrint] Generating pre-invoice for printing...', {
      invoiceNumber: preInvoiceData.invoiceNumber,
      guestName: preInvoiceData.guest.name,
      paymentStatus: preInvoiceData.paymentStatus
    })

    // Print on the 80mm thermal template. Pass the pre-invoice payment state
    // so the stamp reads AMOUNT DUE (nothing paid), DEPOSIT (part), or PAID.
    const paidSoFar = preInvoiceData.amountPaid || 0
    const htmlContent = await generateReceipt80mmHTML(preInvoiceData, {
      amountPaid: paidSoFar,
      balanceDue: preInvoiceData.charges.total - paidSoFar
    })

    // Open print window
    const printWindow = window.open('', '_blank')
    if (printWindow) {
      printWindow.document.write(htmlContent)
      printWindow.document.close()
      // Small delay so styles render before printing
      setTimeout(() => printWindow.print(), 300)
    } else {
      throw new Error('Could not open print window. Please allow pop-ups.')
    }

    console.log('✅ [StaffPrint] Pre-invoice printed successfully')
  } catch (error: any) {
    console.error('❌ [StaffPrint] Failed to print pre-invoice:', error)
    throw new Error(`Failed to print pre-invoice: ${error.message}`)
  }
}

// ===================== PRE-INVOICE FUNCTIONS =====================

export interface PreInvoiceData extends InvoiceData {
  status: 'pending' | 'paid' | 'partial'
  isPreInvoice: boolean
  amountPaid?: number
  paymentStatus?: 'full' | 'part' | 'pending'
}

/**
 * Create pre-invoice data for a confirmed booking (not yet paid)
 */
export async function createPreInvoiceData(booking: BookingWithDetails, roomDetails: any): Promise<PreInvoiceData> {
  console.log('📋 [PreInvoice] Creating pre-invoice data for booking:', booking.id)

  // Use the existing createInvoiceData function as base
  const invoiceData = await createInvoiceData(booking, roomDetails)

  // Extract payment tracking data from booking or specialRequests
  const amountPaid = toCents(amountPaidOf(booking) + chargesPaid(await bookingChargesService.getChargesForBooking(booking.id)))
  const paymentStatus: 'full' | 'part' | 'pending' = amountPaid <= 0 ? 'pending'
    : amountPaid >= invoiceData.charges.total ? 'full' : 'part'

  // Determine status
  const status = paymentStatus === 'full' ? 'paid' as const
    : paymentStatus === 'part' ? 'partial' as const
      : 'pending' as const

  // Add pre-invoice specific fields
  return {
    ...invoiceData,
    invoiceNumber: `PRE-${invoiceData.invoiceNumber}`,
    status,
    isPreInvoice: true,
    amountPaid,
    paymentStatus
  }
}

/**
 * Generate HTML for a pre-invoice (with PRE-INVOICE header and UNPAID status)
 */
export async function generatePreInvoiceHTML(preInvoiceData: PreInvoiceData): Promise<string> {
  try {
    console.log('📄 [PreInvoiceHTML] Generating pre-invoice HTML...', {
      invoiceNumber: preInvoiceData.invoiceNumber,
      guestName: preInvoiceData.guest.name
    })

    const settings = await hotelSettingsService.getHotelSettings()
    const currency = settings.currency || 'GHS'

    const logoUrl = `${window.location.origin}/amp.png`
    const statusColor = preInvoiceData.paymentStatus === 'full' ? '#16a34a' : preInvoiceData.paymentStatus === 'part' ? '#d97706' : '#c9542a'
    const statusText = preInvoiceData.paymentStatus === 'full' ? 'PAID IN FULL' : preInvoiceData.paymentStatus === 'part' ? 'PART PAID' : 'PAYMENT DUE'
    const remaining = Math.max(0, preInvoiceData.charges.total - (preInvoiceData.amountPaid || 0))
    const paymentContent = preInvoiceData.paymentStatus === 'full'
      ? `<p><strong style="color:#16a34a">&#10003; Fully paid.</strong> Thank you for your payment of <strong>${formatCurrencySync(preInvoiceData.charges.total, currency)}</strong>.</p><p style="margin-top:3px;font-style:italic;color:#555">This payment is not refundable</p>`
      : preInvoiceData.paymentStatus === 'part'
        ? `<p>Paid: <strong style="color:#16a34a">${formatCurrencySync(preInvoiceData.amountPaid || 0, currency)}</strong></p><p style="margin-top:3px">Balance: <strong style="color:#c9542a">${formatCurrencySync(remaining, currency)}</strong> due at check-in.</p><p style="margin-top:3px;font-style:italic;color:#555">This payment is not refundable</p><p style="margin-top:5px;color:#bbb;font-size:9px">Cash &middot; Mobile Money &middot; Bank Transfer</p>`
        : `<p>Full amount of <strong>${formatCurrencySync(preInvoiceData.charges.total, currency)}</strong> due at check-in.</p><p style="margin-top:5px;color:#bbb;font-size:9px">Cash &middot; Mobile Money &middot; Bank Transfer</p>`

    const discountRow = preInvoiceData.charges.discountTotal > 0
      ? `<tr class="disc"><td>Discount${preInvoiceData.charges.discount?.type === 'percentage' ? ` (${preInvoiceData.charges.discount.value}%)` : ''}</td><td class="r">&#x2212;&nbsp;${formatCurrencySync(preInvoiceData.charges.discountTotal, currency)}</td></tr>`
      : ''

    const additionalRows = preInvoiceData.charges.additionalCharges.map(ch =>
      `<tr><td>${ch.description}</td><td class="c">${ch.quantity}</td><td class="r">${formatCurrencySync(ch.unitPrice, currency)}</td><td class="r"><strong>${formatCurrencySync(ch.amount, currency)}</strong></td></tr>`
    ).join('')

    const htmlContent = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Pre-Invoice ${preInvoiceData.invoiceNumber}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Segoe UI',-apple-system,BlinkMacSystemFont,Arial,sans-serif;font-size:11px;line-height:1.4;color:#1a1a1a;background:#fff}
.page{width:794px;padding:0 0 24px;background:#fff}
.topbar{height:4px;width:100%}
.inner{padding:26px 44px 0}
.hdr{display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:12px;border-bottom:2.5px solid #1a1a1a;margin-bottom:18px}
.hdr-l{display:flex;align-items:center;gap:12px}
.logo{height:52px;width:auto;max-width:130px;object-fit:contain}
.hn{font-size:18px;font-weight:800;color:#1a1a1a;letter-spacing:-0.3px;margin-bottom:2px}
.hsub{font-size:9px;color:#666;line-height:1.6}
.hdr-r{text-align:right}
.ilbl{font-size:20px;font-weight:900;letter-spacing:3px;text-transform:uppercase;color:#1a1a1a;margin-bottom:6px}
.imeta p{font-size:10px;color:#555;margin:2px 0}
.imeta strong{color:#1a1a1a}
.badge{display:inline-block;padding:2px 10px;border-radius:20px;font-size:9px;font-weight:700;letter-spacing:1px;border:1.5px solid;margin-top:5px}
.irow{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:16px}
.ibox{padding:10px 12px;border:1px solid #eaeaea;border-top:2.5px solid #8B4513}
.ibox .lbl{font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;color:#8B4513;margin-bottom:5px;padding-bottom:3px;border-bottom:1px solid #f0e8e0}
.ibox .gn{font-size:13px;font-weight:700;color:#1a1a1a;margin-bottom:2px}
.ibox p{font-size:10px;color:#555;margin:1.5px 0}
.ibox strong{color:#1a1a1a}
table.cht{width:100%;border-collapse:collapse;margin-bottom:14px}
table.cht thead tr{border-top:1.5px solid #1a1a1a;border-bottom:1.5px solid #1a1a1a}
table.cht th{padding:5px 8px;text-align:left;font-size:8.5px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#888}
table.cht th.r,table.cht td.r{text-align:right}
table.cht th.c,table.cht td.c{text-align:center}
table.cht td{padding:7px 8px;border-bottom:1px solid #f4f4f4;font-size:10.5px;color:#1a1a1a}
table.cht tbody tr:last-child td{border-bottom:1.5px solid #eaeaea}
.btm{display:grid;grid-template-columns:1fr 220px;gap:14px;align-items:start;margin-bottom:16px}
.pbox{padding:10px 12px;border:1px solid #eaeaea}
.pbox .lbl{font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:5px;padding-bottom:3px;border-bottom:1px solid;display:block}
.pbox p{font-size:10px;color:#555;margin:2px 0}
table.tt{width:100%;border-collapse:collapse;font-size:10.5px}
table.tt td{padding:3.5px 0}
table.tt td.r{text-align:right}
table.tt .taxlbl td{font-size:8px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#8B4513;padding-top:8px;padding-bottom:3px;border-bottom:1px solid #f0e8e0}
table.tt .stot td{font-weight:700;border-top:1px solid #ddd;border-bottom:1px solid #ddd;padding:4px 0}
table.tt .gtot td{font-size:13px;font-weight:800;border-top:2px solid #1a1a1a;padding-top:7px}
table.tt .disc td{color:#dc2626}
.footer{border-top:1px solid #eaeaea;padding-top:10px;display:flex;justify-content:space-between;align-items:flex-start}
.footer .ty{font-size:11px;font-weight:700;color:#8B4513;margin-bottom:3px}
.footer p{font-size:9px;color:#999;margin:1.5px 0}
.footer .rft{text-align:right}
@media print{body{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style>
</head>
<body>
<div class="page">
<div class="topbar" style="background:${statusColor}"></div>
<div class="inner">
<div class="hdr">
  <div class="hdr-l">
    <img class="logo" src="${logoUrl}" alt="" onerror="this.style.display='none'"/>
    <div>
      <div class="hn">${preInvoiceData.hotel.name}</div>
      <div class="hsub">${preInvoiceData.hotel.address}<br>Tel: ${preInvoiceData.hotel.phone} &nbsp;&middot;&nbsp; ${preInvoiceData.hotel.email}<br><span style="color:#bbb">TIN: 71786161-3</span></div>
    </div>
  </div>
  <div class="hdr-r">
    <div class="ilbl">PRE-INVOICE</div>
    <div class="imeta">
      <p><strong>${preInvoiceData.invoiceNumber}</strong></p>
      <p>Date: ${new Date(preInvoiceData.invoiceDate).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
      <p>Due: At Check-in</p>
      <span class="badge" style="border-color:${statusColor};color:${statusColor}">${statusText}</span>
    </div>
  </div>
</div>
<div class="irow">
  <div class="ibox">
    <div class="lbl">Bill To</div>
    <div class="gn">${preInvoiceData.guest.name}</div>
    ${preInvoiceData.guest.email ? `<p>${preInvoiceData.guest.email}</p>` : ''}
    ${preInvoiceData.guest.phone ? `<p>${preInvoiceData.guest.phone}</p>` : ''}
    ${preInvoiceData.guest.address ? `<p>${preInvoiceData.guest.address}</p>` : ''}
  </div>
  <div class="ibox">
    <div class="lbl">Booking Details</div>
    <p><strong>Room:</strong> ${preInvoiceData.booking.roomNumber} &nbsp;&middot;&nbsp; ${preInvoiceData.booking.roomType}</p>
    <p><strong>Check-in:</strong> ${new Date(preInvoiceData.booking.checkIn).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
    <p><strong>Check-out:</strong> ${new Date(preInvoiceData.booking.checkOut).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}</p>
    <p><strong>Stay:</strong> ${preInvoiceData.booking.nights} night${preInvoiceData.booking.nights!==1?'s':''} &nbsp;&middot;&nbsp; ${preInvoiceData.booking.numGuests} guest${preInvoiceData.booking.numGuests!==1?'s':''}</p>
  </div>
</div>
<table class="cht">
  <thead><tr>
    <th>Description</th>
    <th class="c">Qty</th>
    <th class="r">Unit Price</th>
    <th class="r">Amount</th>
  </tr></thead>
  <tbody>
    <tr>
      <td>Room ${preInvoiceData.booking.roomNumber} &mdash; ${preInvoiceData.booking.roomType}</td>
      <td class="c">${preInvoiceData.charges.nights} night${preInvoiceData.charges.nights!==1?'s':''}</td>
      <td class="r">${formatCurrencySync(preInvoiceData.charges.roomRate, currency)}</td>
      <td class="r"><strong>${formatCurrencySync(preInvoiceData.charges.subtotal, currency)}</strong></td>
    </tr>
    ${additionalRows}
  </tbody>
</table>
<div class="btm">
  <div class="pbox" style="border-top:2.5px solid ${statusColor}">
    <span class="lbl" style="color:${statusColor};border-color:${statusColor}30">Payment Information</span>
    ${paymentContent}
  </div>
  <table class="tt">
    ${discountRow}
    <tr class="taxlbl"><td colspan="2">Tax Breakdown</td></tr>
    <tr><td>Sales Total</td><td class="r">${formatCurrencySync(preInvoiceData.charges.salesTotal, currency)}</td></tr>
    <tr><td>GF/NHIL (5%)</td><td class="r">${formatCurrencySync(preInvoiceData.charges.gfNhil, currency)}</td></tr>
    <tr class="stot"><td>Sub Total</td><td class="r">${formatCurrencySync(preInvoiceData.charges.taxSubTotal, currency)}</td></tr>
    <tr><td>VAT (15%)</td><td class="r">${formatCurrencySync(preInvoiceData.charges.vat, currency)}</td></tr>
    <tr><td>Tourism Levy (1%)</td><td class="r">${formatCurrencySync(preInvoiceData.charges.tourismLevy, currency)}</td></tr>
    <tr class="gtot"><td>Grand Total</td><td class="r">${formatCurrencySync(preInvoiceData.charges.total, currency)}</td></tr>
  </table>
</div>
<div class="footer">
  <div>
    <div class="ty">Thank you for choosing ${preInvoiceData.hotel.name}!</div>
    <p>${preInvoiceData.hotel.address}</p>
    <p>Tel: ${preInvoiceData.hotel.phone} &nbsp;&middot;&nbsp; ${preInvoiceData.hotel.email}</p>
  </div>
  <div class="rft">
    <p>TIN: 71786161-3</p>
    <p>Cash &nbsp;&middot;&nbsp; Mobile Money &nbsp;&middot;&nbsp; Bank Transfer</p>
  </div>
</div>
</div>
</div>
</body>
</html>`

    console.log('✅ [PreInvoiceHTML] Pre-invoice HTML generated successfully')
    return htmlContent
  } catch (error: any) {
    console.error('❌ [PreInvoiceHTML] Failed to generate pre-invoice HTML:', error)
    throw new Error(`Failed to generate pre-invoice HTML: ${error.message}`)
  }
}

/**
 * Generate and download pre-invoice PDF
 */
export async function downloadPreInvoicePDF(preInvoiceData: PreInvoiceData): Promise<void> {
  try {
    console.log('📥 [PreInvoicePDF] Generating pre-invoice PDF for download...', {
      invoiceNumber: preInvoiceData.invoiceNumber,
      guestName: preInvoiceData.guest.name
    })

    const htmlContent = await generatePreInvoiceHTML(preInvoiceData)

    // Dynamic imports to keep these large libs out of the initial bundle
    const [jsPDF, html2canvas] = await Promise.all([
      import('jspdf').then(m => m.default),
      import('html2canvas').then(m => m.default)
    ])

    // Create a temporary element to render the HTML
    const element = document.createElement('div')
    element.innerHTML = htmlContent
    element.style.position = 'absolute'
    element.style.left = '-9999px'
    element.style.top = '0'
    document.body.appendChild(element)

    // Convert HTML to canvas
    const canvas = await html2canvas(element, {
      scale: 2,
      useCORS: true,
      allowTaint: true,
      backgroundColor: '#ffffff'
    })

    // Remove the temporary element
    document.body.removeChild(element)

    // Create PDF
    const imgData = canvas.toDataURL('image/jpeg', 0.95)
    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4'
    })

    const imgWidth = 210
    const pageHeight = 295
    const imgHeight = (canvas.height * imgWidth) / canvas.width
    let heightLeft = imgHeight

    let position = 0
    pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
    heightLeft -= pageHeight

    while (heightLeft >= 0) {
      position = heightLeft - imgHeight
      pdf.addPage()
      pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
      heightLeft -= pageHeight
    }

    // Download the PDF
    pdf.save(`pre - invoice - ${preInvoiceData.invoiceNumber}.pdf`)

    console.log('✅ [PreInvoicePDF] Pre-invoice PDF downloaded successfully')
  } catch (error: any) {
    console.error('❌ [PreInvoicePDF] Failed to download pre-invoice PDF:', error)
    throw new Error(`Failed to download pre - invoice PDF: ${error.message} `)
  }
}

export async function generatePreInvoicePDF(preInvoiceData: PreInvoiceData): Promise<Blob> {
  try {
    console.log('📄 [PreInvoicePDF] Generating pre-invoice PDF blob...', {
      invoiceNumber: preInvoiceData.invoiceNumber,
      guestName: preInvoiceData.guest.name
    })

    const [jsPDF, html2canvas] = await Promise.all([
      import('jspdf').then(m => m.default),
      import('html2canvas').then(m => m.default)
    ])

    const htmlContent = await generatePreInvoiceHTML(preInvoiceData)

    const element = document.createElement('div')
    element.innerHTML = htmlContent
    element.style.position = 'absolute'
    element.style.left = '-9999px'
    element.style.top = '0'
    document.body.appendChild(element)

    const canvas = await html2canvas(element, {
      scale: 2,
      useCORS: true,
      allowTaint: true,
      backgroundColor: '#ffffff'
    })

    document.body.removeChild(element)

    const imgData = canvas.toDataURL('image/jpeg', 0.95)
    const pdf = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: 'a4'
    })

    const imgWidth = 210
    const pageHeight = 295
    const imgHeight = (canvas.height * imgWidth) / canvas.width
    let heightLeft = imgHeight
    let position = 0

    pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
    heightLeft -= pageHeight

    while (heightLeft >= 0) {
      position = heightLeft - imgHeight
      pdf.addPage()
      pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
      heightLeft -= pageHeight
    }

    console.log('✅ [PreInvoicePDF] Pre-invoice PDF blob generated successfully')
    return pdf.output('blob')
  } catch (error: any) {
    console.error('❌ [PreInvoicePDF] Failed to generate pre-invoice PDF blob:', error)
    throw new Error(`Failed to generate pre-invoice PDF: ${error.message}`)
  }
}

// ===================== GHANA TAX CALCULATION =====================
// Tax structure: GF/NHIL (5%), VAT (15%), Tourism Levy (1%)
// Grand Total remains unchanged - we back-calculate components for display

interface GhanaTaxBreakdown {
  salesTotal: number      // Base amount before all taxes
  gfNhil: number          // Get Fund / National Health Insurance Levy (5%)
  subTotal: number        // Sales Total + GF/NHIL
  vat: number             // Value Added Tax (15% of Sub Total)
  tourismLevy: number     // Tourism Development Levy (1% of Sales Total)
  grandTotal: number      // Final total (unchanged input)
}

/**
 * Back-calculate Ghana tax components from a Grand Total.
 * The Grand Total is what the customer pays and never changes.
 * Formula: Grand Total = Sales Total × (1 + 0.05) × (1 + 0.15) + Sales Total × 0.01
 *        = Sales Total × (1.05 × 1.15 + 0.01)
 *        = Sales Total × 1.2175
 */
function calculateGhanaTaxBreakdown(grandTotal: number): GhanaTaxBreakdown {
  // Combined tax multiplier: (1 + GF/NHIL) × (1 + VAT) + Tourism
  // = 1.05 × 1.15 + 0.01 = 1.2075 + 0.01 = 1.2175
  const taxMultiplier = 1.2175

  const rawSalesTotal = grandTotal / taxMultiplier
  const gfNhil = Math.round(rawSalesTotal * 0.05 * 100) / 100
  const vat = Math.round(rawSalesTotal * 1.05 * 0.15 * 100) / 100   // VAT on (sales + GF/NHIL)
  const tourismLevy = Math.round(rawSalesTotal * 0.01 * 100) / 100

  // Sales Total absorbs the rounding residual so the displayed components sum
  // EXACTLY to the grand total (Sales + GF/NHIL + VAT + Tourism = Grand, and
  // SubTotal + VAT + Tourism = Grand). Prevents penny drift on the invoice.
  const salesTotal = Math.round((grandTotal - gfNhil - vat - tourismLevy) * 100) / 100
  const subTotal = Math.round((salesTotal + gfNhil) * 100) / 100

  return {
    salesTotal,
    gfNhil,
    subTotal,
    vat,
    tourismLevy,
    grandTotal: grandTotal
  }
}

// ===================== GROUP INVOICE FUNCTIONS =====================

export interface GroupInvoiceData {
  invoiceNumber: string
  invoiceDate: string
  dueDate: string
  groupReference: string
  billingContact: {
    name: string
    email: string
    phone?: string
    address?: string
  }
  bookings: Array<{
    id: string
    guestName: string
    roomNumber: string
    roomType: string
    checkIn: string
    checkOut: string
    nights: number
    roomRate: number
    subtotal: number // This is total with tax for this line item
    additionalCharges: BookingCharge[]
    additionalChargesTotal: number
  }>
  summary: {
    totalRooms: number
    totalNights: number
    roomSubtotal: number // Room charges + per-room services (before group charges/discounts)
    additionalCharges?: { description: string, amount: number }[] // Charge details
    additionalChargesTotal: number
    discount: { type: 'percentage' | 'fixed', value: number, amount: number } | undefined
    discountTotal: number
    // Ghana Tax Breakdown (back-calculated from Grand Total)
    salesTotal: number      // Base amount before taxes
    gfNhil: number          // GF/NHIL (5%)
    taxSubTotal: number     // Sales Total + GF/NHIL
    vat: number             // VAT (15%)
    tourismLevy: number     // Tourism Levy (1%)
    total: number           // Grand total (unchanged)
    // What the group has already paid, and what is still owed. A group that
    // left a deposit was being billed the whole total with no sign of it.
    amountPaid: number
    balanceDue: number      // never negative: an overpayment shows as settled
  }
  hotel: {
    name: string
    address: string
    phone: string
    email: string
    website: string
  }
}

export async function createGroupInvoiceData(allRooms: BookingWithDetails[], billingContact: any): Promise<GroupInvoiceData> {
  // A cancelled room is not billed, unless the whole reservation was cancelled.
  const kept = allRooms.filter((b) => b.status !== 'cancelled')
  const bookings = kept.length > 0 ? kept : allRooms
  console.log('📊 [GroupInvoiceData] Creating group invoice data with real hotel information...')

  try {
    const hotelSettings = await hotelSettingsService.getHotelSettings()

    // Create new group invoice number if not exists, or reuse logic?
    // For now, generate a fresh one representing this aggregated view
    const invoiceNumber = `GRP-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`
    const invoiceDate = new Date().toISOString()
    const dueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()

    // Group reference from first booking
    let groupReference = 'N/A'
    if (bookings.length > 0 && (bookings[0] as any).groupReference) {
      groupReference = (bookings[0] as any).groupReference
    }

    // Extract group-level billing metadata (Charges & Discounts)
    // This is stored on the FIRST booking (primary booking)
    // Note: We check both isPrimaryBooking (from our metadata) and fall back to first booking
    const primaryBooking = allRooms.find(b => {
      // Check both camelCase (from our code) and snake_case (from DB)
      const specialReqField = (b as any).specialRequests || (b as any).special_requests
      if (!specialReqField) return false
      const match = specialReqField.match(/<!-- GROUP_DATA:(.*?) -->/)
      if (!match) return false
      try {
        const data = JSON.parse(match[1])
        return data.isPrimaryBooking === true
      } catch { return false }
    }) || bookings[0]

    let groupAdditionalCharges: { description: string, amount: number }[] = []
    let groupDiscount: { type: 'percentage' | 'fixed', value: number, amount: number } | undefined = undefined

    // Access special requests with fallback for snake_case (from Supabase)
    const specialReqContent = (primaryBooking as any).specialRequests || (primaryBooking as any).special_requests
    console.log('[GroupInvoice] Primary booking special requests length:', specialReqContent?.length || 0)

    if (primaryBooking && specialReqContent) {
      const match = specialReqContent.match(/<!-- GROUP_DATA:(.*?) -->/)
      if (match && match[1]) {
        try {
          const groupData = JSON.parse(match[1])
          console.log('[GroupInvoice] Parsed group data:', JSON.stringify(groupData))
          if (groupData.additionalCharges) groupAdditionalCharges = groupData.additionalCharges
          if (groupData.discount) groupDiscount = groupData.discount
        } catch (e) {
          console.warn('Failed to parse group data for invoice', e)
        }
      }
    }

    const groupChargesTotal = groupAdditionalCharges.reduce((sum, c) => sum + (c.amount || 0), 0)
    let discountAmount = groupDiscount?.amount || 0

    // One request for the whole group's charges. Asking per booking meant a
    // round trip per room, each paying the proxy hop, before any PDF work began.
    const chargesByBooking = await bookingChargesService.getChargesForBookings(
      bookings.map((b: any) => b.id)
    )

    const groupPaid = toCents(totalCollected(bookings as any[]) + chargesPaid([...chargesByBooking.values()].flat()))

    const processedBookings = await Promise.all(bookings.map(async (booking) => {
      // Get ADDITIONAL SERVICES (e.g. food, spa) per booking - distinct from "Booking Charges" added at reception?
      // NOTE: "bookingChargesService" returns charges linked to the booking (e.g. minibar)
      // The "Additional Charges" from reception (Breakfast x2) are stored in METADATA, not DB charges table yet?
      // Wait, standard logic uses `bookingChargesService`.
      // The reception logic ADDED them to `additionalCharges` in the booking helper, but did it save them?
      // In `createBooking`, we mapped `additionalCharges` to `specialRequests` metadata if it didn't exist in schema.
      // SO: We should NOT double count.
      // If we are looking at the Primary Booking, we don't want to double add charges if they were saved as "booking charges" vs "metadata".
      // Current implementation saves them ONLY in metadata (specialRequests).
      // So `bookingChargesService.getChargesForBooking` might return 0 if they weren't saved to `charges` table.

      const dbCharges = chargesByBooking.get(booking.id) || []
      const dbChargesTotal = dbCharges.reduce((sum, c) => sum + (c.amount || 0), 0)

      const checkIn = new Date(booking.checkIn)
      const checkOut = new Date(booking.actualCheckOut || booking.checkOut)
      const d1 = new Date(Date.UTC(checkIn.getFullYear(), checkIn.getMonth(), checkIn.getDate()))
      const d2 = new Date(Date.UTC(checkOut.getFullYear(), checkOut.getMonth(), checkOut.getDate()))
      const nights = Math.max(1, Math.ceil((d2.getTime() - d1.getTime()) / (1000 * 60 * 60 * 24)))

      const roomTotal = booking.totalPrice // This is typically room rate * nights

      // Per-room GROSS nightly rate, consistent with single invoices (roomRate =
      // roomTotal / nights) and the other group path. The old code used a
      // hardcoded 0.17 "tax" with the wrong back-out (× (1 - rate) instead of
      // / (1 + rate)), producing a net figure that contradicted the summary's
      // Ghana tax breakdown. Tax is broken out once, at the summary level, from
      // the tax-inclusive grand total.
      const roomRate = roomTotal / nights

      // Line total (Room + DB Charges)
      const lineTotal = roomTotal + dbChargesTotal

      return {
        id: booking.id,
        guestName: booking.guest?.name || 'Guest',
        roomNumber: booking.room?.roomNumber || 'N/A',
        roomType: booking.room?.roomType || 'Standard Room',
        checkIn: booking.checkIn,
        checkOut: booking.actualCheckOut || booking.checkOut,
        nights,
        roomRate,
        subtotal: lineTotal,
        additionalCharges: dbCharges,
        additionalChargesTotal: dbChargesTotal,
        _roomTotal: roomTotal
      }
    }))

    // Calculate Summary
    // Room prices from booking are the GROSS prices (what customer pays, already includes any tax)
    // The calculation should be: Room Total (incl. per-room services) + Group Charges - Discount = Grand Total

    // 1. Sum of all room LINE TOTALS (room price + per-room services like Breakfast, Jollof rice)
    // This uses 'subtotal' (which is lineTotal = roomTotal + dbChargesTotal)
    const totalRoomsCost = processedBookings.reduce((sum, b) => sum + b.subtotal, 0)

    // For PERCENTAGE discounts, recompute against the CURRENT group base so the
    // displayed "X%" matches the deduction (stored amount goes stale after a
    // stay extension / added charge). Fixed discounts keep their stored amount.
    if (groupDiscount?.type === 'percentage') {
      const shares = bookings.map((b: any) => parseGroupData(b.specialRequests || b.special_requests) as any)
      discountAmount = shares.some((d) => d?.discountShare != null)
        ? toCents(shares.reduce((sum, d) => sum + (Number(d?.discountShare) || 0), 0))
        : (totalRoomsCost + groupChargesTotal) * (groupDiscount.value / 100)
      // Rooms can have charges added after the discount was agreed; the "X%"
      // label is only shown while it matches what is taken off.
      const exact = Math.abs((totalRoomsCost + groupChargesTotal) * (groupDiscount.value / 100) - discountAmount) < 0.02
      groupDiscount = exact
        ? { ...groupDiscount, amount: discountAmount }
        : { type: 'fixed', value: discountAmount, amount: discountAmount }
    }
    // Discounts given on single rooms at check-in come off the bill as well.
    let roomDiscounts = toCents(bookings.reduce(
      (sum, b) => sum + Math.max(0, (Number(b.totalPrice) || 0) - roomPriceAfterDiscount(b)), 0))
    // Older groups can hold one discount twice, on the group and on a room. What
    // the group paid shows it: a discount cannot take the bill below that.
    const stamped = bookings.some((b: any) => (parseGroupData(b.specialRequests || b.special_requests) as any)?.discountShare != null)
    if (discountAmount > 0 && !stamped) {
      const billed = totalRoomsCost + groupChargesTotal - discountAmount
      const paid = groupPaid
      if (paid > 0) roomDiscounts = Math.min(roomDiscounts, Math.max(0, toCents(billed - paid)))
    }
    if (roomDiscounts > 0) {
      discountAmount = toCents(discountAmount + roomDiscounts)
      groupDiscount = { type: 'fixed', value: discountAmount, amount: discountAmount }
    }

    // 2. Calculate Grand Total: Room Line Totals + Group Level Charges - Discount
    const grandTotal = Math.max(0, totalRoomsCost + groupChargesTotal - discountAmount)

    // 3. Calculate Ghana Tax Breakdown
    // The Grand Total is what customer pays - we back-calculate tax components for display
    const taxBreakdown = calculateGhanaTaxBreakdown(grandTotal)

    // 4. What the group has already handed over. Deposits are the norm here —
    // a group reserves rooms weeks out and pays part up front — and the
    // invoice billed the full total regardless, so the guest was asked twice
    // for money already taken. Counted once across the group: a deposit
    // stamped onto every room of a batch is one payment, not one per room.
    const amountPaid = groupPaid
    // A discount applied after payment can leave the collected figure above
    // what the stay is now worth; the bill is settled, not in credit.
    const balanceDue = Math.max(0, Math.round((grandTotal - amountPaid) * 100) / 100)

    return {
      invoiceNumber,
      invoiceDate,
      dueDate,
      groupReference,
      billingContact: {
        name: billingContact?.fullName || billingContact?.name || 'Group Contact',
        email: billingContact?.email || '',
        phone: billingContact?.phone,
        address: billingContact?.address
      },
      bookings: processedBookings,
      summary: {
        totalRooms: bookings.length,
        totalNights: processedBookings.reduce((acc, b) => acc + b.nights, 0),
        roomSubtotal: totalRoomsCost, // Room total including per-room services
        additionalCharges: groupAdditionalCharges, // Array with descriptions
        additionalChargesTotal: groupChargesTotal,
        discount: groupDiscount,
        discountTotal: discountAmount,
        // Ghana Tax Breakdown
        salesTotal: taxBreakdown.salesTotal,
        gfNhil: taxBreakdown.gfNhil,
        taxSubTotal: taxBreakdown.subTotal,
        vat: taxBreakdown.vat,
        tourismLevy: taxBreakdown.tourismLevy,
        total: grandTotal,
        amountPaid,
        balanceDue
      },
      hotel: {
        name: hotelSettings.name,
        address: hotelSettings.address,
        phone: hotelSettings.phone,
        email: hotelSettings.email,
        website: hotelSettings.website
      }
    }

  } catch (error: any) {
    console.error('❌ [GroupInvoiceData] Failed to create group invoice data:', error)
    throw new Error(`Failed to create group invoice data: ${error.message} `)
  }
}

export async function generateGroupInvoiceHTML(data: GroupInvoiceData): Promise<string> {
  const { formatCurrencySync } = await import('@/lib/utils')
  const settings = await hotelSettingsService.getHotelSettings()
  const currency = settings.currency || 'GHS'

  // Says at a glance what the group still owes. Without it a deposit could only
  // be found by reading down to the totals, and before that it was not on the
  // invoice at all.
  const paymentStatus = data.summary.amountPaid <= 0
    ? ''
    : data.summary.balanceDue > 0
      ? `<p style="margin-top:6px"><strong style="background:#fff4ed;color:#c9542a;padding:2px 8px;border-radius:4px;font-size:10px;letter-spacing:0.5px">PART PAID &middot; ${formatCurrencySync(data.summary.balanceDue, currency)} DUE</strong></p>`
      : `<p style="margin-top:6px"><strong style="background:#eefaf1;color:#16a34a;padding:2px 8px;border-radius:4px;font-size:10px;letter-spacing:0.5px">PAID IN FULL</strong></p>`

  return `
  <!DOCTYPE html>
  <html>
  <head>
    <meta charset="utf-8">
    <title>Group Invoice ${data.invoiceNumber}</title>
    <style>
      * { margin: 0; padding: 0; box-sizing: border-box; }
      body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.3; color: #333; background: #fff; font-size: 11px; }
      .invoice-container { max-width: 800px; margin: 0 auto; padding: 20px 30px; background: #fff; }
      .header { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 15px; border-bottom: 2px solid #8B4513; padding-bottom: 10px; }
      .hotel-info h1 { color: #8B4513; font-size: 24px; font-weight: 700; margin-bottom: 4px; letter-spacing: -0.5px; }
      .hotel-info p { color: #555; font-size: 10px; margin: 1px 0; }
      .hotel-info .tin { color: #333; font-size: 10px; font-weight: 600; margin-top: 3px; }
      .invoice-meta { text-align: right; }
      .invoice-meta h2 { color: #8B4513; font-size: 18px; font-weight: 700; margin-bottom: 5px; text-transform: uppercase; letter-spacing: 1px; }
      .invoice-meta p { font-size: 10px; margin: 2px 0; color: #555; }
      .invoice-meta p strong { color: #333; }
      .invoice-details { display: flex; justify-content: space-between; margin-bottom: 15px; background: linear-gradient(135deg, #F5F1E8 0%, #EDE7DA 100%); padding: 12px; border-radius: 6px; border-left: 4px solid #8B4513; }
      .bill-to h3 { color: #8B4513; font-size: 12px; margin-bottom: 4px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; }
      .bill-to p { margin: 1px 0; }
      .summary-stats { text-align: right; }
      .summary-stats p { margin: 1px 0; }
      .charges-table { width: 100%; border-collapse: collapse; margin-bottom: 15px; font-size: 10px; }
      .charges-table th { background: linear-gradient(135deg, #8B4513 0%, #A0522D 100%); color: white; padding: 6px 8px; text-align: left; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px; font-size: 9px; }
      .charges-table td { padding: 6px 8px; border-bottom: 1px solid #e5e7eb; }
      .charges-table tr:hover { background-color: #faf8f5; }
      .sub-row td { background-color: #f9fafb; color: #666; font-style: italic; padding-left: 20px; font-size: 9px; }
      .text-right { text-align: right; }
      .text-center { text-align: center; }
      .totals { display: flex; justify-content: flex-end; margin-top: 10px; }
      .totals-table { width: 250px; border: 1px solid #e5e7eb; border-radius: 6px; overflow: hidden; }
      .totals-table td { padding: 4px 10px; border-bottom: 1px solid #eee; font-size: 10px; }
      .totals-table tr:last-child td { border-bottom: none; }
      .total-row { background: linear-gradient(135deg, #8B4513 0%, #A0522D 100%); color: white; font-weight: 700; font-size: 12px!important; }
      .total-row td { padding: 8px!important; }
      .footer { margin-top: 15px; text-align: center; font-size: 9px; color: #888; border-top: 1px solid #eee; padding-top: 10px; }
      .footer p { margin: 2px 0; }
    </style>
  </head>
  <body>
    <div class="invoice-container">
      <div class="header">
        <div class="hotel-info">
          <h1>${data.hotel.name}</h1>
          <p>${data.hotel.address}</p>
          <p>${data.hotel.phone} | ${data.hotel.email}</p>
          <p class="tin">TIN: 71786161-3</p>
        </div>
        <div class="invoice-meta">
          <h2>Group Invoice</h2>
          <p><strong>Invoice #:</strong> ${data.invoiceNumber}</p>
          <p><strong>Date:</strong> ${new Date(data.invoiceDate).toLocaleDateString()}</p>
          <p><strong>Due Date:</strong> ${new Date(data.dueDate).toLocaleDateString()}</p>
          <p><strong>Reference:</strong> ${data.groupReference}</p>
          ${paymentStatus}
        </div>
      </div>

      <div class="invoice-details">
        <div class="bill-to">
          <h3>Bill To (Group Contact):</h3>
          <p><strong>${data.billingContact.name}</strong></p>
          <p>${data.billingContact.email}</p>
          ${data.billingContact.phone ? `<p>${data.billingContact.phone}</p>` : ''}
        </div>
        <div class="summary-stats">
          <p><strong>Total Rooms:</strong> ${data.summary.totalRooms}</p>
          <p><strong>Total Nights:</strong> ${data.summary.totalNights}</p>
        </div>
      </div>

      <table class="charges-table">
        <thead>
          <tr>
            <th>Room / Guest</th>
            <th class="text-center">Dates</th>
            <th class="text-right">Total</th>
          </tr>
        </thead>
        <tbody>
          ${data.bookings.map(b => `
            <tr>
              <td>
                <strong>Room ${b.roomNumber} (${b.roomType})</strong><br/>
                Guest: ${b.guestName}
              </td>
              <td class="text-center">
                ${new Date(b.checkIn).toLocaleDateString()} - ${new Date(b.checkOut).toLocaleDateString()}<br/>
                (${b.nights} nights)
              </td>
              <td class="text-right">
                <strong>${formatCurrencySync(b.subtotal, currency)}</strong>
              </td>
            </tr>
            ${b.additionalCharges.length > 0 ? b.additionalCharges.map(ch => `
              <tr class="sub-row">
                <td colspan="2">↳ Additional Charge (${ch.description}) (x${ch.quantity})</td>
                <td class="text-right">${formatCurrencySync(ch.amount, currency)}</td>
              </tr>
            `).join('') : ''}
          `).join('')}
        </tbody>
      </table>

      <div class="totals">
        <table class="totals-table">
          ${data.summary.discountTotal > 0 ? `
            <tr style="color: #dc2626;">
              <td>Discount ${data.summary.discount?.type === 'percentage' ? `(${data.summary.discount.value}%)` : ''}</td>
              <td class="text-right">- ${formatCurrencySync(data.summary.discountTotal, currency)}</td>
            </tr>
          ` : ''}
          ${data.summary.additionalCharges && data.summary.additionalCharges.length > 0 ? data.summary.additionalCharges.map(charge => `
            <tr>
              <td>Additional Charge (${charge.description})</td>
              <td class="text-right">+ ${formatCurrencySync(charge.amount, currency)}</td>
            </tr>
          `).join('') : ''}
          <tr style="border-top: 2px solid #8B4513; background: #faf8f5;">
            <td colspan="2" style="padding: 8px 12px; font-size: 10px; color: #666; text-transform: uppercase;">Tax Breakdown</td>
          </tr>
          <tr>
            <td>Sales Total</td>
            <td class="text-right">${formatCurrencySync(data.summary.salesTotal, currency)}</td>
          </tr>
          <tr>
            <td>GF / NHIL (5%)</td>
            <td class="text-right">${formatCurrencySync(data.summary.gfNhil, currency)}</td>
          </tr>
          <tr style="border-bottom: 1px solid #ddd;">
            <td><strong>Sub Total</strong></td>
            <td class="text-right"><strong>${formatCurrencySync(data.summary.taxSubTotal, currency)}</strong></td>
          </tr>
          <tr>
            <td>VAT (15%)</td>
            <td class="text-right">${formatCurrencySync(data.summary.vat, currency)}</td>
          </tr>
          <tr>
            <td>Tourism Levy (1%)</td>
            <td class="text-right">${formatCurrencySync(data.summary.tourismLevy, currency)}</td>
          </tr>
          <tr class="total-row">
            <td>Grand Total</td>
            <td class="text-right">${formatCurrencySync(data.summary.total, currency)}</td>
          </tr>
          ${data.summary.amountPaid > 0 ? `
            <tr style="color:#16a34a">
              <td>Paid</td>
              <td class="text-right">- ${formatCurrencySync(data.summary.amountPaid, currency)}</td>
            </tr>
            <tr style="${data.summary.balanceDue > 0 ? 'color:#c9542a;font-weight:700' : 'color:#16a34a;font-weight:700'}">
              <td>${data.summary.balanceDue > 0 ? 'Balance Due' : 'Balance'}</td>
              <td class="text-right">${formatCurrencySync(data.summary.balanceDue, currency)}</td>
            </tr>
          ` : ''}
          <tr>
            <td colspan="2" style="font-style:italic;color:#555;font-size:9px;padding-top:6px">This payment is not refundable</td>
          </tr>
        </table>
      </div>

      <div class="footer">
        <div style="background: #F5F1E8; padding: 6px 12px; border-radius: 6px; text-align: center; margin-bottom: 8px;">
          <p style="font-size: 11px; color: #8B4513; font-weight: 600; margin: 0;">Thank you for choosing ${data.hotel.name}!</p>
        </div>
        <div style="display: flex; justify-content: space-between; font-size: 9px; color: #888;">
          <div>
            <p style="margin: 1px 0;"><strong>Payment Terms:</strong> Due upon receipt</p>
            <p style="margin: 1px 0;"><strong>Payment Methods:</strong> Cash, Mobile Money, Bank Transfer</p>
          </div>
          <div style="text-align: right;">
            <p style="margin: 1px 0;">${data.hotel.phone} | ${data.hotel.email}</p>
            <p style="margin: 1px 0;">TIN: 71786161-3</p>
          </div>
        </div>
      </div>
    </div>
  </body>
  </html>
  `
}

export async function generateGroupInvoicePDF(data: GroupInvoiceData): Promise<Blob> {
  console.log('📄 [GroupInvoicePDF] Generating PDF with', data.bookings.length, 'bookings...')
  const [jsPDF, html2canvas] = await Promise.all([
    import('jspdf').then(m => m.default),
    import('html2canvas').then(m => m.default)
  ])
  const htmlContent = await generateGroupInvoiceHTML(data)

  const element = document.createElement('div')
  element.innerHTML = htmlContent
  element.style.position = 'absolute'
  element.style.left = '-9999px'
  element.style.top = '0'
  // Set a fixed width to ensure consistent rendering
  element.style.width = '800px'
  document.body.appendChild(element)

  const canvas = await html2canvas(element, {
    scale: 2,
    useCORS: true,
    allowTaint: true,
    backgroundColor: '#ffffff',
    // Ensure full height is captured
    windowHeight: element.scrollHeight,
    height: element.scrollHeight
  })
  document.body.removeChild(element)

  const imgData = canvas.toDataURL('image/jpeg', 0.95)
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })

  const imgWidth = 210 // A4 width in mm
  const pageHeight = 297 // A4 height in mm
  const imgHeight = (canvas.height * imgWidth) / canvas.width
  let heightLeft = imgHeight
  let position = 0

  // Add first page
  pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
  heightLeft -= pageHeight

  // Add additional pages if content extends beyond first page
  while (heightLeft > 0) {
    position = heightLeft - imgHeight
    pdf.addPage()
    pdf.addImage(imgData, 'JPEG', 0, position, imgWidth, imgHeight)
    heightLeft -= pageHeight
  }

  console.log('✅ [GroupInvoicePDF] PDF generated with', pdf.getNumberOfPages(), 'page(s)')
  return pdf.output('blob')
}

export async function downloadGroupInvoicePDF(data: GroupInvoiceData): Promise<void> {
  try {
    const pdfBlob = await generateGroupInvoicePDF(data)
    const url = URL.createObjectURL(pdfBlob)
    const a = document.createElement('a')
    a.href = url
    a.download = `group - invoice - ${data.invoiceNumber}.pdf`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  } catch (e: any) {
    console.error('Failed to download group invoice', e)
    throw e
  }
}