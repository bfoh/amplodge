import { deskPayment, NO_PAYMENT_YET, paymentProblem, type PaymentRow } from '@/lib/payment-rows'
import { PaymentRows } from '@/components/PaymentRows'
import { amountPaidOf, effectiveRoomPrice } from '@/services/booking-payment-service'
import { useState, useEffect } from 'react'
import { format, parseISO } from 'date-fns'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { formatCurrencySync, getCurrencySymbol } from '@/lib/utils'
import { useCurrency } from '@/hooks/use-currency'
import { useCheckIn } from '@/hooks/use-check-in'
import { createInvoiceData } from '@/services/invoice-service'
import { promptPrintReceipt } from '@/services/receipt-print'
import { promptKeyCards } from '@/services/key-card-prompt'
import { Tag, Plus, X } from 'lucide-react'
import type { PaymentSplit } from '@/types'
import { ClockStatusWarning } from '@/components/ClockStatusWarning'

interface CheckInDialogProps {
    open: boolean
    onOpenChange: (open: boolean) => void
    booking: any
    room: any
    guest: any
    onSuccess?: () => void
    user?: any
}

const DISCOUNT_REASONS = [
    { value: 'loyalty', label: 'Loyalty Discount' },
    { value: 'promo', label: 'Promo Code' },
    { value: 'manager', label: 'Manager Approval' },
    { value: 'corporate', label: 'Corporate Rate' },
    { value: 'repeat', label: 'Repeat Guest' },
    { value: 'other', label: 'Other' }
]

export function CheckInDialog({
    open,
    onOpenChange,
    booking,
    room,
    guest,
    onSuccess,
    user
}: CheckInDialogProps) {
    const { currency } = useCurrency()
    const { checkIn, isProcessing } = useCheckIn()
    const [paymentRows, setPaymentRows] = useState<PaymentRow[]>(NO_PAYMENT_YET)
    const [discountAmount, setDiscountAmount] = useState<string>('')
    const [discountReason, setDiscountReason] = useState<string>('')

    // Parse dates safely (safe even when booking is null)
    const checkInDate = booking?.checkIn || booking?.dates?.checkIn
    const checkOutDate = booking?.checkOut || booking?.dates?.checkOut
    const formattedCheckIn = checkInDate ? format(parseISO(checkInDate), 'PPP') : 'N/A'
    const formattedCheckOut = checkOutDate ? format(parseISO(checkOutDate), 'PPP') : 'N/A'
    const totalAmount = booking ? effectiveRoomPrice({ ...booking, totalPrice: booking.totalPrice ?? booking.amount }) : 0
    const roomNumber = room?.roomNumber || booking?.roomNumber || 'N/A'

    // Prior payment tracking
    const priorAmountPaid = booking ? amountPaidOf(booking) : 0
    const priorPaymentStatus = priorAmountPaid <= 0 ? 'pending' : priorAmountPaid >= totalAmount ? 'full' : 'part'

    const discount = parseFloat(discountAmount) || 0
    const afterDiscount = Math.max(0, totalAmount - discount)
    const remainingBalance = Math.max(0, Math.round((afterDiscount - priorAmountPaid) * 100) / 100)
    const discountError = discount > totalAmount ? 'Discount cannot exceed total amount' : ''

    // Every check-in starts unanswered: staff say how the guest paid, or that they have not.
    // IMPORTANT: all useEffect calls must be before any early return (Rules of Hooks)
    useEffect(() => {
        if (open) {
            setPaymentRows(NO_PAYMENT_YET())
            setDiscountAmount('')
            setDiscountReason('')
        }
    }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

    // Early return after all hooks
    if (!booking || !guest) return null

    const handleConfirm = async () => {
        if (discountError) return

        const payment = deskPayment(paymentRows, remainingBalance)
        const checkInPaidAmount = payment.amount

        const success = await checkIn({
            booking,
            room,
            guest,
            paymentMethod: payment.method,
            paymentSplits: payment.splits as PaymentSplit[] | undefined,
            checkInAmount: checkInPaidAmount,
            discountAmount: discount > 0 ? discount : undefined,
            discountReason: discount > 0 && discountReason ? discountReason : undefined,
            user
        })

        if (success) {
            onSuccess?.()
            onOpenChange(false)

            // Key cards first (only for rooms with a door lock), then the receipt, so
            // the two dialogs never open on top of each other.
            try {
                await promptKeyCards({ bookingId: success, guestName: guest.name || booking.guestName, roomNumber })
            } catch (err) {
                console.error('❌ [CheckInDialog] Key card prompt failed:', err)
            }

            // Payment is taken at check-in — offer to print an 80mm receipt.
            // Best-effort: never blocks the completed check-in.
            if (checkInPaidAmount > 0) {
                try {
                    const roomType = room?.roomType || room?.name || 'Standard Room'
                    const bookingWithDetails = {
                        id: booking.remoteId || booking.id,
                        guestId: booking.guestId || '',
                        roomId: booking.propertyId || booking.roomId || room?.id || '',
                        checkIn: checkInDate,
                        checkOut: checkOutDate,
                        status: 'checked-in',
                        totalPrice: totalAmount,
                        numGuests: booking.numGuests || 1,
                        createdAt: booking.createdAt || new Date().toISOString(),
                        discountAmount: discount > 0 ? discount : undefined,
                        guest: {
                            name: guest.name || booking.guestName || 'Guest',
                            email: guest.email || '',
                            phone: guest.phone,
                            address: guest.address
                        },
                        room: { roomNumber, roomType }
                    }
                    const invoiceData = await createInvoiceData(bookingWithDetails as any, { roomNumber, roomType })
                    const amountPaidTotal = priorAmountPaid + checkInPaidAmount
                    promptPrintReceipt(invoiceData, {
                        amountPaid: amountPaidTotal,
                        balanceDue: invoiceData.charges.total - amountPaidTotal
                    })
                } catch (err) {
                    console.error('❌ [CheckInDialog] Failed to prepare receipt:', err)
                }
            }
        }
    }

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="w-[calc(100vw-2rem)] max-w-lg max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>Confirm Guest Check-In</DialogTitle>
                    <DialogDescription>
                        Verify guest details and apply any discounts before checking in
                    </DialogDescription>
                </DialogHeader>

                <div className="space-y-4 py-4">
                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Guest Name</p>
                            <p className="text-sm font-semibold">{guest.name || booking.guestName || 'Guest'}</p>
                        </div>
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Room Number</p>
                            <p className="text-sm font-semibold">{roomNumber}</p>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Check-in Date</p>
                            <p className="text-sm">{formattedCheckIn}</p>
                        </div>
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Check-out Date</p>
                            <p className="text-sm">{formattedCheckOut}</p>
                        </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Number of Guests</p>
                            <p className="text-sm">{booking.numGuests || 1}</p>
                        </div>
                        <div>
                            <p className="text-xs font-medium text-muted-foreground">Room Rate (Original)</p>
                            <p className="text-sm font-semibold">
                                {formatCurrencySync(totalAmount, currency)}
                            </p>
                        </div>
                    </div>

                    {/* Prior Payment Info */}
                    {priorAmountPaid > 0 && (
                        <div className="rounded-lg border border-green-200 bg-green-50 p-4 space-y-2">
                            <div className="flex items-center gap-2">
                                <span className="text-sm font-medium text-green-800">💰 Prior Payment Received</span>
                                <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${priorPaymentStatus === 'full' ? 'bg-green-200 text-green-800' :
                                    priorPaymentStatus === 'part' ? 'bg-amber-200 text-amber-800' :
                                        'bg-red-200 text-red-800'
                                    }`}>
                                    {priorPaymentStatus === 'full' ? 'Paid in Full' :
                                        priorPaymentStatus === 'part' ? 'Part Payment' : 'Pending'}
                                </span>
                            </div>
                            <div className="flex justify-between text-sm">
                                <span className="text-green-700">Amount Already Paid:</span>
                                <span className="font-bold text-green-700">{formatCurrencySync(priorAmountPaid, currency)}</span>
                            </div>
                        </div>
                    )}

                    {/* Discount Section */}
                    <div className="border-t pt-4 space-y-3">
                        <div className="flex items-center gap-2 text-sm font-medium">
                            <Tag className="w-4 h-4" />
                            <span>Apply Discount (Optional)</span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div className="space-y-2">
                                <Label htmlFor="discountAmount">Discount Amount</Label>
                                <div className="relative">
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
                                        {getCurrencySymbol(currency)}
                                    </span>
                                    <Input
                                        id="discountAmount"
                                        type="number"
                                        min="0"
                                        max={totalAmount}
                                        step="1"
                                        placeholder="0"
                                        value={discountAmount}
                                        onChange={(e) => setDiscountAmount(e.target.value)}
                                        className="pl-8"
                                    />
                                </div>
                                {discountError && (
                                    <p className="text-xs text-destructive">{discountError}</p>
                                )}
                            </div>
                            <div className="space-y-2">
                                <Label htmlFor="discountReason">Reason</Label>
                                <Select value={discountReason} onValueChange={setDiscountReason}>
                                    <SelectTrigger id="discountReason">
                                        <SelectValue placeholder="Select reason" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {DISCOUNT_REASONS.map((reason) => (
                                            <SelectItem key={reason.value} value={reason.value}>
                                                {reason.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                    </div>

                    {/* Final Amount Breakdown */}
                    <div className="bg-muted/50 rounded-lg p-4 border space-y-2">
                        <div className="flex justify-between text-sm">
                            <span className="text-muted-foreground">Room Rate:</span>
                            <span>{formatCurrencySync(totalAmount, currency)}</span>
                        </div>
                        {discount > 0 && (
                            <div className="flex justify-between text-sm text-destructive">
                                <span>Discount:</span>
                                <span>-{formatCurrencySync(discount, currency)}</span>
                            </div>
                        )}
                        {priorAmountPaid > 0 && (
                            <div className="flex justify-between text-sm text-green-600">
                                <span>Already Paid:</span>
                                <span>-{formatCurrencySync(priorAmountPaid, currency)}</span>
                            </div>
                        )}
                        <div className="flex items-center justify-between border-t pt-2">
                            <span className="text-sm font-medium">Remaining Balance to Collect</span>
                            <span className={`text-xl font-bold ${remainingBalance > 0 ? 'text-amber-600' : 'text-green-600'}`}>
                                {formatCurrencySync(remainingBalance, currency)}
                            </span>
                        </div>
                        {remainingBalance === 0 && priorAmountPaid > 0 && (
                            <p className="text-xs text-green-600 font-medium">✓ Fully paid — no balance to collect</p>
                        )}
                    </div>

                    {remainingBalance > 0 && (
                        <div className="space-y-2">
                            <Label>How did the guest pay?</Label>
                            <PaymentRows
                                mode="desk"
                                rows={paymentRows}
                                onChange={setPaymentRows}
                                due={remainingBalance}
                                currency={currency}
                                disabled={isProcessing}
                            />
                        </div>
                    )}
                </div>

                <ClockStatusWarning />

                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isProcessing}>
                        Cancel
                    </Button>
                    <Button onClick={handleConfirm} disabled={isProcessing || !!discountError || !!paymentProblem('desk', paymentRows, remainingBalance)}>
                        {isProcessing ? 'Processing...' : 'Confirm Check-In'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
