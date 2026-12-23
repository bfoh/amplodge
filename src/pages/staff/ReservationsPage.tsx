import { chargesOwed, chargesPaid } from '@/lib/charge-payments'
import { BrandLoader } from '@/components/BrandLoader'
import { useEffect, useMemo, useState, useTransition, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { db, auth, onTableUpdated } from '@/lib/db'
import { useSubscription } from '@/hooks/use-subscription'
import { useTableChanges } from '@/hooks/use-table-changes'
import type { Booking, Room, Guest, RoomType, Property } from '@/types'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Download, Loader2, Calendar } from 'lucide-react'
import { format, parseISO, isBefore, isAfter, subDays } from 'date-fns'
import { safeFormatDate, safeParseISO } from '@/lib/safe-date'
import { formatCurrencySync } from '@/lib/utils'
import { useCurrency } from '@/hooks/use-currency'
import { toast } from 'sonner'
import { warmPdfLibraries, createInvoiceData, downloadInvoicePDF, createGroupInvoiceData, downloadGroupInvoicePDF, createPreInvoiceData, downloadPreInvoicePDF, generatePreInvoicePDF, buildGuestInvoiceUrl } from '@/services/invoice-service'
import { parsePaymentEvents, formatMethodsLabel, displayMethodName } from '@/lib/payment-events'
import { activityLogService } from '@/services/activity-log-service'
import { bookingChargesService, CHARGE_CATEGORIES } from '@/services/booking-charges-service'
import { BookingCharge } from '@/types'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { LogIn, LogOut, CheckCircle2 } from 'lucide-react'
import { calculateNights } from '@/lib/display'
import { CheckInDialog } from '@/components/dialogs/CheckInDialog'
import { useCheckOut } from '@/hooks/use-check-out'
import { CheckOutPaymentFields, buildCheckOutPayment, type CheckOutPayment } from '@/components/CheckOutPaymentFields'
import { outstandingBalance, effectiveRoomPrice, roomPriceAfterDiscount } from '@/services/booking-payment-service'
import { ClockStatusWarning } from '@/components/ClockStatusWarning'
import { GuestChargesDialog } from '@/components/dialogs/GuestChargesDialog'
import { ExtendStayDialog } from '@/components/dialogs/ExtendStayDialog'
import { GroupManageDialog } from '@/components/dialogs/GroupManageDialog'
import { getGroupMembers } from '@/lib/booking-groups'
import { Settings } from 'lucide-react'
import { Receipt, CalendarPlus, MoreHorizontal, CreditCard, User, Users, Mail, Ban, MessageCircle, FileText, KeyRound, Clock } from 'lucide-react'
import { promptLateCheckout, promptStayCards } from '@/services/key-card-prompt'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

/**
 * Resolve a guest's display name with a tiered fallback chain. Older bookings
 * were created with empty fullName values, which caused both the GUEST_SNAPSHOT
 * and the linked guests row to land on the literal string "Guest". This helper
 * recovers something readable from whatever is actually present.
 */
function resolveGuestDisplayName(b: Booking, guest: Guest | undefined): string {
  const isUseful = (s: string | undefined | null) =>
    !!s && s.trim().length > 0 && s.trim().toLowerCase() !== 'guest'

  // 1. Captured-at-booking-time snapshot
  const snapshotName = (b as any).guestNameSnapshot as string | undefined
  if (isUseful(snapshotName)) return snapshotName!.trim()

  // 2. Live guests-table record
  if (isUseful(guest?.name)) return guest!.name.trim()

  // 3. Derive from email local-part — skip placeholder/fallback emails
  const email = (b as any).guestEmailSnapshot || guest?.email || ''
  if (
    email &&
    !email.endsWith('@guest.local') &&
    !email.startsWith('fallback-') &&
    email.includes('@')
  ) {
    const local = email.split('@')[0]
    const pretty = local
      .replace(/[._-]+/g, ' ')
      .replace(/\b\w/g, (c: string) => c.toUpperCase())
      .trim()
    if (pretty) return pretty
  }

  // 4. Last-resort tag so staff can still distinguish rows
  const tail = (b.id || '').slice(-4).toUpperCase()
  return tail ? `Guest #${tail}` : 'Guest'
}

function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    confirmed: 'bg-emerald-50 text-emerald-700 border-emerald-200 ring-emerald-600/20',
    'checked-in': 'bg-blue-50 text-blue-700 border-blue-200 ring-blue-600/20',
    'checked-out': 'bg-slate-50 text-slate-700 border-slate-200 ring-slate-600/20',
    cancelled: 'bg-rose-50 text-rose-700 border-rose-200 ring-rose-600/20',
    reserved: 'bg-amber-50 text-amber-700 border-amber-200 ring-amber-600/20'
  }

  const defaultStyle = 'bg-gray-50 text-gray-700 border-gray-200 ring-gray-600/20'
  const style = styles[status] || defaultStyle

  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border ring-1 ring-inset ${style} capitalize shadow-sm`}>
      {(status || '').replace('-', ' ')}
    </span>
  )
}

/** Bookings that can have key cards: arriving, staying, or just left with cards to take back. */
const KEY_CARD_STATUSES = ['confirmed', 'reserved', 'checked-in', 'checked-out']

/** How far back the list reaches before "Show older" is used. Older stays live on the History page. */
const HISTORY_WINDOW_DAYS = 60

/** Rows added each time the end of the list comes into view. */
const ROWS_PER_CHUNK = 50

/**
 * Marks the end of a rendered list and asks for more when it is scrolled to.
 *
 * Self-observing on purpose: the desktop table and the mobile cards are both in
 * the DOM with one hidden by CSS, and a single shared ref would leave the
 * observer watching whichever mounted last — quite possibly the hidden one,
 * which never intersects and never loads anything.
 */
function LoadMoreSentinel({ shown, total, onVisible }: { shown: number; total: number; onVisible: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const onVisibleRef = useRef(onVisible)
  onVisibleRef.current = onVisible

  useEffect(() => {
    const node = ref.current
    if (!node) return
    const observer = new IntersectionObserver(
      entries => { if (entries.some(e => e.isIntersecting)) onVisibleRef.current() },
      { rootMargin: '400px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [shown, total])

  return (
    <div ref={ref} className="py-6 text-center text-xs text-stone-500">
      Showing {shown} of {total} — scroll for more
    </div>
  )
}

/**
 * A reservations_list row in the shape the page already speaks.
 *
 * The view returns the fields that used to be dug out of special_requests in
 * the browser, so this is a rename rather than a parse.
 */
/**
 * The methods a guest actually paid with — "Cash", or "Cash + Momo" when the
 * deposit and the balance came in differently.
 *
 * The view returns the methods directly; the fallback path still has the
 * payment events to read them from.
 */
const methodsLabel = (b: any): string => {
  const fromView: string[] = b.paymentMethods || []
  if (fromView.length) return fromView.map(displayMethodName).filter(Boolean).join(' + ')
  return formatMethodsLabel(parsePaymentEvents(b._rawSpecialRequests || b.special_requests || ''))
}

const fromListRow = (r: any): any => ({
  ...r,
  guestNameSnapshot: r.guestName || undefined,
  guestEmailSnapshot: r.guestEmail || undefined,
  roomNumber: r.roomNumber || undefined,
  groupId: r.groupId || undefined,
  groupReference: r.groupReference || undefined,
  amountPaid: Number(r.amountPaid || 0),
  chargesTotal: Number(r.chargesTotal || 0),
  paymentMethods: r.paymentMethods || [],
  // The list never needs the blob itself; a dialog that does fetches its row.
  _rawSpecialRequests: '',
  special_requests: '',
})

export function ReservationsPage() {
  const navigate = useNavigate()
  const { currency } = useCurrency()
  const [user, setUser] = useState<{ id: string; email: string | undefined } | null>(null)
  const [bookings, setBookings] = useState<Booking[]>([])
  const [rooms, setRooms] = useState<Room[]>([])
  const [roomTypes, setRoomTypes] = useState<RoomType[]>([])
  const [guests, setGuests] = useState<Guest[]>([])
  // Pending/in-progress housekeeping tasks, keyed by propertyId / roomNumber
  // so resolveRoomStatus can tell whether a 'cleaning' badge is justified.
  const [openTaskRoomKeys, setOpenTaskRoomKeys] = useState<Set<string>>(new Set())

  // Subscriptions
  // bookings and booking_charges are handled by useTableChanges below, which
  // patches the affected rows rather than reloading the page.
  const updatedAtProp = useSubscription('properties')
  const updatedAtGuests = useSubscription('guests')
  const updatedAtTasks = useSubscription('housekeeping_tasks')

  const [isPending, startTransition] = useTransition()
  const { checkOut } = useCheckOut()

  // Filters
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<'all' | Booking['status']>('all')
  // Off by default: the list covers recent and upcoming stays, which is what a
  // reception desk needs. Turning it on re-fetches without the date window.
  const [showOlder, setShowOlder] = useState(false)
  // Rows are built as they are scrolled to. Every row rendered at once is a
  // second of layout on a mid-range phone at 250 rows, and far worse at 1,005.
  const [renderLimit, setRenderLimit] = useState(ROWS_PER_CHUNK)
  // How many reservations exist in total, so a windowed list can say so rather
  // than just showing a smaller number.
  const [totalCount, setTotalCount] = useState<number | null>(null)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [loading, setLoading] = useState(true)
  const [updatingId, setUpdatingId] = useState<string | null>(null)
  const [processing, setProcessing] = useState(false)

  // Check-in/out dialogs
  const [checkInDialog, setCheckInDialog] = useState<Booking | null>(null)
  const [checkOutDialog, setCheckOutDialog] = useState<Booking | null>(null)
  const [chargesDialog, setChargesDialog] = useState<Booking | null>(null)
  const [extendStayDialog, setExtendStayDialog] = useState<Booking | null>(null)
  const [downloadingInvoice, setDownloadingInvoice] = useState<string | null>(null)
  const [downloadingPreInvoice, setDownloadingPreInvoice] = useState<string | null>(null)
  const [sharingWhatsApp, setSharingWhatsApp] = useState<string | null>(null)
  const [manageGroupDialog, setManageGroupDialog] = useState<{ groupId: string; groupReference: string } | null>(null)

  // Cancellation dialog
  const [cancelDialog, setCancelDialog] = useState<Booking | null>(null)
  const [cancelReason, setCancelReason] = useState('')

  // Checkout charges summary
  const [checkoutBooking, setCheckoutBooking] = useState<any>(null)
  const [checkoutCharges, setCheckoutCharges] = useState<BookingCharge[]>([])
  const [checkoutLoading, setCheckoutLoading] = useState(false)
  // Money taken at the desk as the guest leaves — recorded against the booking.
  const [checkoutAmount, setCheckoutAmount] = useState<string>('')
  const [checkoutMethod, setCheckoutMethod] = useState<string>('cash')

  // All booking charges for displaying totals
  const [allCharges, setAllCharges] = useState<BookingCharge[]>([])

  useEffect(() => {
    const unsub = auth.onAuthStateChanged((state) => {
      setUser(state.user)
      if (!state.user && !state.isLoading) navigate('/staff')
    })
    return unsub
  }, [navigate])

  // Fetch charges when checkout dialog opens
  useEffect(() => {
    setCheckoutBooking(null)
    if (checkOutDialog) {
      setCheckoutAmount('')
      setCheckoutMethod((checkOutDialog as any).paymentMethod || (checkOutDialog as any).payment_method || 'cash')
      setCheckoutLoading(true)
      // The list row carries no notes, and that is where payments and group
      // discounts are kept: read the stored booking before showing a balance.
      Promise.all([bookingChargesService.getChargesForBooking(checkOutDialog.id), db.bookings.get(checkOutDialog.id)])
        .then(([charges, stored]) => {
          if (!stored) throw new Error('Booking not found')
          setCheckoutCharges(charges)
          setCheckoutBooking({ ...checkOutDialog, ...stored })
        })
        .catch(err => {
          console.error('Failed to load the check-out bill:', err)
          toast.error('Could not load the bill. Close this window and try again.')
        })
        .finally(() => setCheckoutLoading(false))
    } else {
      setCheckoutCharges([])
    }
  }, [checkOutDialog])

  useEffect(() => {
    if (!user) return
    let inFlight = false
    let pending: ReturnType<typeof setTimeout> | null = null
    // Hydrate a raw booking row: parse GUEST_SNAPSHOT and GROUP_DATA from
    // special_requests so the rest of the page can rely on derived fields.
    // Extracted so the fast first-paint and the full load both use the same logic.
    const hydrateBooking = (booking: Booking) => {
      const rawSpecialRequests = (booking as any).special_requests || booking.specialRequests || ''
      let guestNameSnapshot: string | undefined
      let guestEmailSnapshot: string | undefined
      const snapshotMatch = rawSpecialRequests.match(/<!-- GUEST_SNAPSHOT:(.*?) -->/)
      if (snapshotMatch) {
        try {
          const snap = JSON.parse(snapshotMatch[1])
          if (snap.name) guestNameSnapshot = snap.name
          if (snap.email) guestEmailSnapshot = snap.email
        } catch { /* ignore */ }
      }
      if (!rawSpecialRequests) return { ...booking, _rawSpecialRequests: '', guestNameSnapshot, guestEmailSnapshot }
      const groupMatch = rawSpecialRequests.match(/<!-- GROUP_DATA:(.*?) -->/)
      if (groupMatch && groupMatch[1]) {
        try {
          const groupData = JSON.parse(groupMatch[1])
          return {
            ...booking,
            ...groupData,
            guestNameSnapshot,
            guestEmailSnapshot,
            _rawSpecialRequests: rawSpecialRequests,
            special_requests: rawSpecialRequests,
            specialRequests: rawSpecialRequests.replace(/<!-- GROUP_DATA:.*? -->/g, '').trim(),
          }
        } catch (e) {
          console.warn('Failed to parse group data for booking', booking.id, e)
        }
      }
      return { ...booking, guestNameSnapshot, guestEmailSnapshot, _rawSpecialRequests: rawSpecialRequests, special_requests: rawSpecialRequests }
    }

    const load = async () => {
      if (inFlight) return
      inFlight = true
      try {
        // The list reads from reservations_list, a view that returns the fields
        // a row draws with special_requests already parsed server-side. Pulling
        // the raw table meant 1,098 KB per load, two thirds of it a metadata
        // blob the browser parsed and threw away.
        //
        // Only recent and upcoming stays are fetched. Older ones live on the
        // History page, and "Show older" below lifts the window when needed.
        const windowStart = showOlder ? null : format(subDays(new Date(), HISTORY_WINDOW_DAYS), 'yyyy-MM-dd')
        const listRows = await db.reservationsList
          .listAll({
            ...(windowStart ? { where: { checkOut: { gte: windowStart } } } : {}),
            orderBy: { createdAt: 'desc' },
          })
          .catch((err: any) => {
            // The view may not exist yet on a database that has not taken the
            // migration. Fall back rather than showing an empty page.
            console.warn('[Reservations] reservations_list unavailable, falling back to the raw table:', err?.message)
            return null
          })

        // A view that exists but does not carry these fields is an older
        // revision of the migration. Trusting it would quietly drop charges
        // from every row total, so the raw path is used until it matches.
        const VIEW_FIELDS = ['guestName', 'roomNumber', 'paymentMethods', 'chargesTotal']
        const viewShapeOk = Array.isArray(listRows)
          && (listRows.length === 0 || VIEW_FIELDS.every(f => f in (listRows[0] as any)))
        if (Array.isArray(listRows) && !viewShapeOk) {
          console.warn(
            '[Reservations] reservations_list is an older revision — missing',
            VIEW_FIELDS.filter(f => !(f in (listRows[0] as any))).join(', '),
            '· re-run supabase/migrations/20260822_reservations_list_view.sql. Using the raw table meanwhile.'
          )
        }
        const usingView = viewShapeOk
        if (usingView && !showOlder) {
          db.reservationsList.count().then(setTotalCount).catch(() => setTotalCount(null))
        } else {
          setTotalCount(null)
        }

        // Guests are not on the critical path: the view already carries the name
        // each row displays, and the guest record itself is only needed once a
        // dialog opens. Fetching it alongside held first paint back by 85 KB.
        const guestsPromise: Promise<any[]> = usingView
          ? db.guests
              .list({ where: { id: { in: [...new Set(listRows!.map((x: any) => x.guestId).filter(Boolean))] } } })
              .catch(() => [])
          : db.guests.listAll()
        if (usingView) guestsPromise.then(rows => setGuests((rows || []) as any)).catch(() => {})

        const [b, r, g, rt, charges, roomsTable, tasks] = await Promise.all([
          usingView
            ? Promise.resolve(listRows!.map(fromListRow))
            : db.bookings.listAll({ orderBy: { createdAt: 'desc' } }),
          db.properties.listAll(),
          usingView ? Promise.resolve([]) : guestsPromise,
          db.roomTypes.list({ limit: 100 }),
          // The view sums charges per booking, so the whole charges table is
          // only needed on the fallback path.
          usingView ? Promise.resolve([]) : (db.bookingCharges.listAll() || Promise.resolve([])),
          (db as any).rooms.listAll().catch(() => []),
          db.housekeepingTasks.list({ limit: 1000 }).catch(() => [])
        ])

        // Build the set of room keys that have at least one OPEN (pending /
        // in_progress) housekeeping task. Used by resolveRoomStatus to be
        // strict: 'cleaning' is shown only when an actual task is pending,
        // not just because property.status was never flipped back to
        // available in the DB.
        const openKeys = new Set<string>()
        for (const t of (tasks as any[])) {
          if (!t || t.status === 'completed') continue
          if (t.propertyId) openKeys.add(`id:${t.propertyId}`)
          if (t.roomNumber) openKeys.add(`num:${String(t.roomNumber)}`)
        }
        setOpenTaskRoomKeys(openKeys)

        // Store charges for calculating totals
        setAllCharges(charges || [])

        // Rows from the view arrive already hydrated; raw rows still need parsing.
        const hydratedBookings = usingView ? (b as Booking[]) : (b as Booking[]).map(hydrateBooking)

        // Only deduplicate by ID (React keys) in case of rare DB sync overlaps.
        // We no longer aggressively deduplicate by guest/room/date client-side,
        // so all actual DB records will be visible.
        const seenIds = new Set<string>()
        const uniqueBookings = hydratedBookings.filter(b => {
          if (seenIds.has(b.id)) return false
          seenIds.add(b.id)
          return true
        })

        setBookings(uniqueBookings)
        // Combine properties and rooms tables for maximum ID coverage
        const combinedRooms = [...r]
        const seenRoomIds = new Set(r.map(item => item.id))
        
        ;(roomsTable || []).forEach((rt: any) => {
          if (!seenRoomIds.has(rt.id)) {
            combinedRooms.push(rt)
            seenRoomIds.add(rt.id)
          }
        })

        setRooms(combinedRooms)
        // On the view path guests arrive on their own promise above; writing the
        // empty placeholder here would wipe them if they landed first.
        if (!usingView) setGuests(g)
        setRoomTypes(rt)
      } catch (e) {
        console.error('Failed to load reservations', e)
      } finally {
        setLoading(false)
        inFlight = false
      }
    }
    load()
  }, [user, showOlder, updatedAtProp, updatedAtGuests, updatedAtTasks])

  // A booking or one of its charges changing used to reload the entire page —
  // every booking, every guest, every charge — on top of whatever the action
  // itself had already done. Only the rows that moved are re-read now, from the
  // same view the list is built from, so a check-out costs a few hundred bytes
  // instead of a table.
  const patchRows = async (ids: string[]) => {
    const wanted = [...new Set(ids.filter(Boolean))]
    if (!wanted.length) return
    try {
      const fresh = await db.reservationsList.list({ where: { id: { in: wanted } } })
      const byId = new Map((fresh || []).map((r: any) => [r.id, fromListRow(r)]))
      setBookings(prev => {
        const next = prev.map(b => byId.get(b.id) ?? b)
        // A row that no longer comes back has been deleted, or has moved out of
        // the window this page is showing.
        const gone = new Set(wanted.filter(id => !byId.has(id)))
        const kept = gone.size ? next.filter(b => !gone.has(b.id)) : next
        // Genuinely new rows land at the top, where the list is newest-first.
        const known = new Set(kept.map(b => b.id))
        const added = [...byId.values()].filter((r: any) => !known.has(r.id))
        return added.length ? [...added, ...kept] : kept
      })
    } catch (err) {
      console.warn('[Reservations] Could not patch changed rows:', err)
    }
  }

  useTableChanges('bookings', changes => {
    patchRows(changes.map(c => c.id).filter(Boolean) as string[])
  })

  // A charge changes what a row's total reads, so the booking it belongs to is
  // re-read — not the whole charges table.
  useTableChanges('booking_charges', changes => {
    patchRows(changes.map(c => (c.new?.bookingId || c.old?.bookingId)).filter(Boolean) as string[])
  })

  // The total is only worth saying when it is known and consistent with what is
  // on screen. A count that failed comes back null, and one smaller than the
  // rows already loaded would be nonsense — "250 of 0" came from trusting it.
  const showTotal = !showOlder && totalCount !== null && totalCount >= bookings.length

  // Invoices are downloaded from this page, so the PDF libraries are fetched
  // while it sits idle rather than when someone is waiting on a click.
  useEffect(() => { warmPdfLibraries() }, [])

  const roomMap = useMemo(() => new Map(rooms.map(r => [r.id, r])), [rooms])
  const guestMap = useMemo(() => new Map(guests.map(g => [g.id, g])), [guests])
  const roomTypeMap = useMemo(() => new Map(roomTypes.map(rt => [rt.id, rt])), [roomTypes])

  // Calculate total charges per booking
  const chargesMap = useMemo(() => {
    const map = new Map<string, number>()
    allCharges.forEach((charge: BookingCharge) => {
      const current = map.get(charge.bookingId) || 0
      map.set(charge.bookingId, current + charge.amount)
    })
    return map
  }, [allCharges])

  // Helper to get room price from roomType
  const getRoomPrice = (room: Room | undefined): number => {
    if (!room) return 0
    // Try to get basePrice from roomType
    const roomType = roomTypeMap.get(room.roomTypeId)
    if (roomType?.basePrice && roomType.basePrice > 0) {
      return roomType.basePrice
    }
    // Fallback to room's price field
    return room.price || 0
  }

  // Helper to get total amount (room cost + additional charges)
  const getBookingTotal = (booking: Booking): number => {
    const roomCost = booking.totalPrice != null ? roomPriceAfterDiscount(booking) : Number((booking as any).amount) || 0
    // The view sums charges per booking; chargesMap only has rows on the
    // fallback path.
    const additionalCharges = (booking as any).chargesTotal ?? (chargesMap.get(booking.id) || 0)
    return roomCost + additionalCharges
  }

  // Pre-compute: for each roomId, the id of the MOST RECENT checked-out
  // booking. Used so the "Cleaning" label only paints the booking that
  // actually caused the room's current cleaning state — not every historical
  // checkout that ever used the room.
  const mostRecentCheckoutByRoom = useMemo(() => {
    const map = new Map<string, string>() // roomId -> booking.id
    const byRoom = new Map<string, Booking[]>()
    for (const b of bookings) {
      if (b.status !== 'checked-out') continue
      const rid = b.roomId
      if (!rid) continue
      if (!byRoom.has(rid)) byRoom.set(rid, [])
      byRoom.get(rid)!.push(b)
    }
    byRoom.forEach((list, rid) => {
      // Pick the booking with the latest checkOut (fall back to checkIn).
      const latest = list.reduce((a, b) => {
        const ka = (a.checkOut || a.checkIn || '')
        const kb = (b.checkOut || b.checkIn || '')
        return kb > ka ? b : a
      })
      map.set(rid, latest.id)
    })
    return map
  }, [bookings])

  // Compute the room-status secondary label rendered under the room number
  // in each reservation row.
  //
  // Rules:
  //   - reserved / confirmed -> 'available'. A future booking shows what the
  //     room WILL be at check-in time. Current cleaning/occupancy is for the
  //     guest in the room right now, not the next arrival. Only 'maintenance'
  //     stays surfaced because that's an open-ended block.
  //   - checked-in           -> 'occupied'.
  //   - checked-out          -> 'cleaning' ONLY if this is the most recent
  //     checkout for the room AND the room is still in 'cleaning' state.
  //     Otherwise the cleaning has been completed (or the task deleted) and
  //     this booking's stay is fully closed -> 'available'.
  //   - cancelled            -> 'available'. The booking never used the room.
  //   - anything else        -> empty.
  const resolveRoomStatus = (booking: Booking, room?: Room): string => {
    if (booking.status === 'checked-in') return 'occupied'

    if (booking.status === 'confirmed' || booking.status === 'reserved') {
      if (room?.status === 'maintenance') return 'maintenance'
      return 'available'
    }

    if (booking.status === 'checked-out') {
      const recentId = booking.roomId ? mostRecentCheckoutByRoom.get(booking.roomId) : undefined
      const isMostRecent = recentId === booking.id
      // Only show 'cleaning' when an actual open housekeeping task still
      // targets this room. property.status alone is unreliable — older
      // rooms may have been left at 'cleaning' before the lifecycle
      // transition was wired, even though their task is long done.
      const hasOpenTask =
        (room && openTaskRoomKeys.has(`id:${room.id}`)) ||
        (room?.roomNumber && openTaskRoomKeys.has(`num:${String(room.roomNumber)}`))
      if (isMostRecent && hasOpenTask) return 'cleaning'
      return 'available'
    }

    if (booking.status === 'cancelled') return 'available'

    return ''
  }

  const filtered = useMemo(() => {
    return bookings.filter(b => {
      if (status !== 'all' && b.status !== status) return false
      if (from && b.checkOut && isBefore(parseISO(b.checkOut), parseISO(from))) return false
      if (to && b.checkIn && isAfter(parseISO(b.checkIn), parseISO(to))) return false
      if (query) {
        const guest = guestMap.get(b.guestId)
        const room = roomMap.get(b.roomId)
        // Prefer snapshot name/email for search so results match what is displayed
        const searchName = (b as any).guestNameSnapshot || guest?.name || ''
        const searchEmail = (b as any).guestEmailSnapshot || guest?.email || ''
        const hay = `${searchName} ${searchEmail} ${room?.roomNumber || ''} ${b.id}`.toLowerCase()
        if (!hay.includes(query.toLowerCase().trim())) return false
      }
      return true
    })
  }, [bookings, status, from, to, query, guestMap, roomMap])

  // Only the rows scrolled to are built. Filtering or reloading starts the
  // count again, so a search does not begin halfway down a previous list.
  const visible = useMemo(() => filtered.slice(0, renderLimit), [filtered, renderLimit])
  useEffect(() => { setRenderLimit(ROWS_PER_CHUNK) }, [status, from, to, query, showOlder])

  const cancelBooking = async (id: string, reason: string) => {
    const original = bookings
    const booking = bookings.find(b => b.id === id)
    setUpdatingId(id)
    // Optimistic update
    setBookings(prev => prev.map(b => (b.id === id ? { ...b, status: 'cancelled' } : b)))
    try {
      await db.bookings.update(id, { status: 'cancelled' })

      // Log cancellation with reason to activity logs
      try {
        const guest = booking ? guestMap.get(booking.guestId) : null
        const room = booking ? roomMap.get(booking.roomId) : null
        await activityLogService.log({
          action: 'cancelled',
          entityType: 'booking',
          entityId: id,
          details: {
            reason: reason,
            guestName: guest?.name || 'Unknown Guest',
            roomNumber: room?.roomNumber || 'Unknown Room',
            checkIn: booking?.checkIn,
            checkOut: booking?.checkOut,
            amount: booking?.totalPrice,
            cancelledAt: new Date().toISOString(),
            bookingId: id
          },
          userId: user?.id || 'system'
        })
        console.log('✅ Cancellation logged with reason:', reason)
      } catch (logError) {
        console.error('Failed to log cancellation activity:', logError)
      }

      toast.success('Booking cancelled')
    } catch (e) {
      console.error('Cancel failed', e)
      setBookings(original)
      toast.error('Failed to cancel booking')
    } finally {
      setUpdatingId(null)
    }
  }

  // Check-out handler

  // Check-out handler
  /** The notes as stored: list rows leave them out, and discounts and payments live there. */
  const storedNotes = async (id: string): Promise<string> => {
    const row: any = await db.bookings.get(id)
    if (!row) throw new Error('Booking not found')
    return row.special_requests || row.specialRequests || ''
  }

  const handleDownloadInvoice = async (booking: Booking) => {
    const guest = guestMap.get(booking.guestId)
    const room = roomMap.get(booking.roomId)

    if (!guest || !room) {
      toast.error('Guest or room information not available')
      return
    }

    setDownloadingInvoice(booking.id)
    try {
      console.log('📄 [ReservationsPage] Generating invoice for staff download...', {
        bookingId: booking.id,
        existingInvoiceNumber: booking.invoiceNumber,
        guestEmail: guest.email,
        roomNumber: room.roomNumber
      })

      // Create booking with details for invoice
      const bookingWithDetails = {
        ...booking,
        // CRITICAL: specific invoice data (discounts/charges) is in the raw specialRequests
        // The 'specialRequests' field on the booking object is cleaned for UI display
        // We must use _rawSpecialRequests or special_requests to get the metadata
        specialRequests: await storedNotes(booking.id),
        guest: guest,
        room: {
          roomNumber: room.roomNumber,
          roomType: roomTypeMap.get(room.roomTypeId)?.name || 'Standard Room'
        }
      }

      // Generate invoice data
      const invoiceData = await createInvoiceData(bookingWithDetails, room)

      // IMPORTANT: Use existing invoice number if available for consistency
      if (booking.invoiceNumber) {
        invoiceData.invoiceNumber = booking.invoiceNumber
        console.log('✅ [ReservationsPage] Using existing invoice number:', booking.invoiceNumber)
      } else {
        // Save the new invoice number to booking for future consistency
        await db.bookings.update(booking.id, { invoiceNumber: invoiceData.invoiceNumber }).catch(() => { })
        console.log('✅ [ReservationsPage] Saved new invoice number:', invoiceData.invoiceNumber)
      }

      // Download PDF using service function
      await downloadInvoicePDF(invoiceData)

      toast.success(`Invoice downloaded for ${guest.name}`)
      console.log('✅ [ReservationsPage] Invoice downloaded successfully')
    } catch (error: any) {
      console.error('❌ [ReservationsPage] Invoice download failed:', error)
      toast.error('Failed to download invoice')
    } finally {
      setDownloadingInvoice(null)
    }
  }

  const handleDownloadPreInvoice = async (booking: Booking) => {
    const guest = guestMap.get(booking.guestId)
    const room = roomMap.get(booking.roomId)
    if (!guest || !room) { toast.error('Guest or room information not available'); return }

    setDownloadingPreInvoice(booking.id)
    try {
      const bookingWithDetails = {
        ...booking,
        specialRequests: await storedNotes(booking.id),
        guest,
        room: { roomNumber: room.roomNumber, roomType: roomTypeMap.get(room.roomTypeId)?.name || 'Standard Room' }
      }
      const preInvoiceData = await createPreInvoiceData(bookingWithDetails, room)
      await downloadPreInvoicePDF(preInvoiceData)
      toast.success(`Pre-invoice downloaded for ${guest.name}`)
    } catch {
      toast.error('Failed to download pre-invoice')
    } finally {
      setDownloadingPreInvoice(null)
    }
  }

  const handleWhatsAppShare = async (booking: Booking, type: 'invoice' | 'pre-invoice') => {
    const guest = guestMap.get(booking.guestId)
    const room = roomMap.get(booking.roomId)
    if (!guest || !room) { toast.error('Guest or room information not available'); return }

    const label = type === 'invoice' ? 'Invoice' : 'Pre-Invoice'
    const nights = Math.ceil((new Date(booking.checkOut).getTime() - new Date(booking.checkIn).getTime()) / 86400000)
    const displayRef = type === 'invoice' && (booking as any).invoiceNumber
      ? (booking as any).invoiceNumber
      : `BK-${booking.id.slice(-8).toUpperCase()}`

    // Public invoice view page — no login required, works for both invoice and pre-invoice
    const typeParam = type === 'pre-invoice' ? '&type=pre-invoice' : ''
    const viewUrl = await buildGuestInvoiceUrl(booking.id, (booking as any).invoiceNumber, typeParam)

    const message = `Dear ${guest.name},\n\nPlease find your ${label} from AMP Lodge.\n\n📋 ${label}: ${displayRef}\n🏠 Room ${room.roomNumber}\n📅 ${booking.checkIn} → ${booking.checkOut} (${nights} night${nights !== 1 ? 's' : ''})\n💰 Total: GH₵${Number((booking as any).totalPrice ?? (booking as any).amount ?? 0).toFixed(2)}\n\n🔗 View ${label}: ${viewUrl}\n\nThank you for choosing AMP Lodge!`

    const rawPhone = (guest as any).phone || ''
    const phone = rawPhone.replace(/[^0-9]/g, '').replace(/^0/, '233')
    const waUrl = phone
      ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}`
      : `https://wa.me/?text=${encodeURIComponent(message)}`

    window.open(waUrl, '_blank')
    toast.success(`WhatsApp opened — ${label.toLowerCase()} link included`)
  }

  // Group Invoice Download handler
  const handleGroupInvoiceDownload = async (booking: Booking) => {
    if (!booking.groupId) return

    setDownloadingInvoice(booking.id)
    try {
      console.log('📄 [ReservationsPage] Generating GROUP invoice...', { groupId: booking.groupId })

      // Ask for the group's own rows rather than filtering the rows this page
      // happens to be holding: the list is windowed by date, so a room outside
      // the window would be left off the bill entirely. These carry
      // special_requests too, which the list view deliberately does not — the
      // invoice needs it to know what has already been paid.
      const groupBookings = await getGroupMembers(booking.groupId)

      if (groupBookings.length === 0) {
        throw new Error('No bookings found for this group')
      }

      // Guests for the group's rooms — the page may not hold all of them.
      const groupGuestIds = [...new Set(groupBookings.map((b: any) => b.guestId).filter(Boolean))]
      const missingGuestIds = groupGuestIds.filter(id => !guestMap.has(id))
      const extraGuests = missingGuestIds.length
        ? await db.guests.list({ where: { id: { in: missingGuestIds } } }).catch(() => [])
        : []
      const guestLookup = new Map<string, any>([
        ...guestMap.entries(),
        ...(extraGuests as any[]).map(g => [g.id, g] as [string, any]),
      ])

      // Collect all necessary details for each booking
      const fullBookingDetails = groupBookings.map((b: any) => {
        const guest = guestLookup.get(b.guestId)
        const room = roomMap.get(b.roomId)
        return {
          ...b,
          guest,
          room: {
            roomNumber: room?.roomNumber || 'N/A',
            roomType: (room as any)?.roomType || 'Standard'
            // We could resolve roomType name from ID if needed, but room object usually has type ID.
            // However, let's stick to what createInvoiceData expects or what we have.
            // If room.roomType is just an ID, we might want to map it.
            // Let's improve:
            // roomType: roomTypeMap.get(room?.roomTypeId)?.name || 'Standard Room'
          }
        }
      }).map(b => ({
        ...b,
        // Enhance room type to be human readable
        room: {
          ...b.room,
          roomType: roomTypeMap.get(roomMap.get(b.roomId)?.roomTypeId || '')?.name || b.room.roomType
        }
      }))

      // Use billing contact from the clicked booking (or the first one)
      const billingContact = booking.billingContact || (booking.guestId ? guestMap.get(booking.guestId) : null)

      const groupInvoiceData = await createGroupInvoiceData(fullBookingDetails as any, billingContact)

      await downloadGroupInvoicePDF(groupInvoiceData)
      toast.success('Group invoice downloaded')

    } catch (error: any) {
      console.error('Group invoice failed', error)
      toast.error('Failed to generate group invoice')
    } finally {
      setDownloadingInvoice(null)
    }
  }
  // Check-out handler
  const handleCheckOut = async (booking: Booking, payment?: CheckOutPayment) => {
    setProcessing(true)
    setCheckOutDialog(null) // Close dialog immediately
    try {
      const room = roomMap.get(booking.roomId)
      const guest = guestMap.get(booking.guestId)
      const roomTypeName = room ? roomTypeMap.get(room.roomTypeId)?.name : undefined

      const success = await checkOut({ booking, room, guest, roomTypeName, user, payment })

      if (success) {
        // Optimistic UI update — realtime subscriptions will reconcile shortly after.
        setBookings(prev => prev.map(b => (b.id === booking.id ? { ...b, status: 'checked-out' as const } : b)))
        if (room) setRooms(prev => prev.map(r => (r.id === room.id ? { ...r, status: 'cleaning' } : r)))
      } else {
        // Put the row back the way the database has it, rather than re-reading
        // every booking to correct one.
        await patchRows([booking.id])
      }
    } finally {
      setProcessing(false)
    }
  }

  // Determine if check-in is allowed
  const canCheckIn = (booking: Booking) => {
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const checkInDate = new Date(booking.checkIn)
    checkInDate.setHours(0, 0, 0, 0)
    return booking.status === 'confirmed' && checkInDate <= today
  }

  // Determine if check-out is allowed
  const canCheckOut = (booking: Booking) => {
    return booking.status === 'checked-in'
  }

  if (loading) {
    return (
      <BrandLoader label="Loading reservations" />
    )
  }

  return (
    <>
      {/* Check-In Dialog */}
      <CheckInDialog
        open={!!checkInDialog}
        onOpenChange={(open) => !open && setCheckInDialog(null)}
        booking={checkInDialog}
        room={checkInDialog ? roomMap.get(checkInDialog.roomId) : null}
        guest={checkInDialog ? guestMap.get(checkInDialog.guestId) : null}
        user={user}
        onSuccess={async () => {
          // Subscriptions will handle the data refresh automatically
          setCheckInDialog(null)
        }}
      />

      {/* Guest Charges Dialog */}
      <GuestChargesDialog
        open={!!chargesDialog}
        onOpenChange={(open) => !open && setChargesDialog(null)}
        booking={chargesDialog}
        guest={chargesDialog ? guestMap.get(chargesDialog.guestId) : null}
        onChargesUpdated={async () => {
          // Only this booking's total can have moved.
          if (chargesDialog) await patchRows([chargesDialog.id])
        }}
      />

      {/* Extend Stay Dialog */}
      {extendStayDialog && (() => {
        const extendRoom = roomMap.get(extendStayDialog.roomId)
        return (
          <ExtendStayDialog
            open={!!extendStayDialog}
            onOpenChange={(open) => !open && setExtendStayDialog(null)}
            booking={extendStayDialog}
            guest={guestMap.get(extendStayDialog.guestId) || { id: '', name: 'Guest', email: '' }}
            room={{
              id: extendRoom?.id || '',
              roomNumber: extendRoom?.roomNumber || 'N/A',
              roomType: roomTypeMap.get(extendRoom?.roomTypeId)?.name,
              price: getRoomPrice(extendRoom)
            }}
            onExtensionComplete={async () => {
              // The extension changes this booking's dates and adds a charge to
              // it; nothing else on the page moves.
              await patchRows([extendStayDialog.id])
            }}
          />
        )
      })()}

      {/* Group Manage Dialog */}
      {manageGroupDialog && (
        <GroupManageDialog
          open={!!manageGroupDialog}
          onOpenChange={(open) => !open && setManageGroupDialog(null)}
          groupId={manageGroupDialog.groupId}
          groupReference={manageGroupDialog.groupReference}
          onUpdate={async () => {
            // Re-read the group's own rows. A room may have been added or
            // removed, so the group is queried rather than the rows we happen
            // to hold.
            try {
              const rows = await db.reservationsList.list({
                where: { groupId: manageGroupDialog.groupId },
              })
              const fresh = (rows || []).map(fromListRow)
              setBookings(prev => {
                const byId = new Map(fresh.map((r: any) => [r.id, r]))
                const kept = prev
                  .filter(b => (b as any).groupId !== manageGroupDialog.groupId || byId.has(b.id))
                  .map(b => byId.get(b.id) ?? b)
                const known = new Set(kept.map(b => b.id))
                const added = fresh.filter((r: any) => !known.has(r.id))
                return added.length ? [...added, ...kept] : kept
              })
            } catch (err) {
              console.warn('[Reservations] Could not refresh the group:', err)
            }
          }}
        />
      )}

      {/* Check-Out Dialog */}
      <Dialog open={!!checkOutDialog} onOpenChange={(open) => !open && setCheckOutDialog(null)}>
        {/* Only the details scroll: the payment and Confirm stay on screen however many charges there are. */}
        <DialogContent className="flex flex-col">
          <DialogHeader>
            <DialogTitle>Confirm Guest Check-Out</DialogTitle>
            <DialogDescription>
              Complete the checkout process and create cleaning task
            </DialogDescription>
          </DialogHeader>
          {checkOutDialog && (
            <div className="-mx-6 min-h-24 flex-1 space-y-4 overflow-y-auto px-6 py-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Guest Name</p>
                  <p className="text-base font-semibold">{guestMap.get(checkOutDialog.guestId)?.name || 'Guest'}</p>
                </div>
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Room Number</p>
                  <p className="text-base font-semibold">
                    {roomMap.get(checkOutDialog.roomId)?.roomNumber || 'N/A'}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Stay Duration</p>
                  <p className="text-base">
                    {calculateNights(checkOutDialog.checkIn, checkOutDialog.checkOut)} nights
                  </p>
                </div>
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Room Cost (Paid)</p>
                  <p className="text-base font-semibold">
                    {formatCurrencySync(effectiveRoomPrice(checkoutBooking || checkOutDialog), currency)}
                  </p>
                  {Number(checkOutDialog.discountAmount) > 0 && (
                    <p className="text-xs text-green-600">
                      Discount applied: -{formatCurrencySync(checkOutDialog.discountAmount, currency)}
                    </p>
                  )}
                </div>
              </div>

              {/* Charges Summary */}
              {checkoutLoading ? (
                <div className="flex items-center gap-2 py-2 text-muted-foreground">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  Loading charges...
                </div>
              ) : checkoutCharges.length > 0 && (
                <div className="rounded-lg border p-4 space-y-3">
                  <p className="text-sm font-medium text-muted-foreground">Additional Charges</p>
                  <div className="space-y-2">
                    {checkoutCharges.map(charge => (
                      <div key={charge.id} className="flex justify-between text-sm">
                        <span>{charge.description} ({charge.quantity}×)</span>
                        <span className="font-medium">{formatCurrencySync(charge.amount, currency)}</span>
                      </div>
                    ))}
                  </div>
                  <div className="border-t pt-2 flex justify-between font-medium">
                    <span>Additional Charges Total</span>
                    <span className="text-primary">
                      {formatCurrencySync(checkoutCharges.reduce((sum, c) => sum + c.amount, 0), currency)}
                    </span>
                  </div>
                </div>
              )}

              {/* Grand Total */}
              {!checkoutLoading && (
                <div className="rounded-lg bg-muted/50 p-4">
                  <div className="flex justify-between items-center">
                    <span className="font-medium">Grand Total</span>
                    <span className="text-xl font-bold text-primary">
                      {formatCurrencySync(
                        (effectiveRoomPrice(checkoutBooking || checkOutDialog)) + checkoutCharges.reduce((sum, c) => sum + c.amount, 0),
                        currency
                      )}
                    </span>
                  </div>
                  {checkoutCharges.length > 0 && (
                    <p className="text-xs text-muted-foreground mt-1">
                      Room: {formatCurrencySync(effectiveRoomPrice(checkoutBooking || checkOutDialog), currency)} +
                      Charges: {formatCurrencySync(checkoutCharges.reduce((sum, c) => sum + c.amount, 0), currency)}
                    </p>
                  )}
                </div>
              )}

              <div className="rounded-lg bg-blue-50 p-4 border border-blue-200">
                <p className="text-sm font-medium text-blue-900">What happens next?</p>
                <ul className="mt-2 text-sm text-blue-700 space-y-1">
                  <li>✓ Booking status updated to "Checked-Out"</li>
                  <li>✓ Room status set to "Cleaning"</li>
                  <li>✓ Housekeeping task automatically created</li>
                  <li>✓ Invoice generated with all charges</li>
                </ul>
              </div>
            </div>
          )}
          {checkoutBooking && !checkoutLoading && (() => {
            const chargesTotal = chargesOwed(checkoutCharges)
            const paidExtras = chargesPaid(checkoutCharges)
            const balanceDue = outstandingBalance(checkoutBooking, chargesTotal)
            return (
              <>
                {paidExtras > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Extras already paid when added</span>
                    <span className="font-medium text-green-700">{formatCurrencySync(paidExtras, currency)}</span>
                  </div>
                )}
                {balanceDue > 0 && (
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">Balance due</span>
                    <span className="font-bold text-amber-600">{formatCurrencySync(balanceDue, currency)}</span>
                  </div>
                )}
                <CheckOutPaymentFields
                  balanceDue={balanceDue}
                  amount={checkoutAmount}
                  method={checkoutMethod}
                  onAmountChange={setCheckoutAmount}
                  onMethodChange={setCheckoutMethod}
                  currency={currency}
                  disabled={processing}
                />
              </>
            )
          })()}
          <ClockStatusWarning className="mb-2" />
          <DialogFooter>
            <Button variant="outline" onClick={() => setCheckOutDialog(null)} disabled={processing}>
              Cancel
            </Button>
            <Button
              onClick={() => handleCheckOut(
                checkOutDialog!,
                buildCheckOutPayment(
                  outstandingBalance(checkoutBooking, chargesOwed(checkoutCharges)),
                  checkoutAmount,
                  checkoutMethod
                )
              )}
              disabled={processing || checkoutLoading || !checkoutBooking}
            >
              {processing ? 'Processing...' : 'Confirm Check-Out'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Cancel Booking Dialog */}
      <Dialog open={!!cancelDialog} onOpenChange={(open) => { if (!open) { setCancelDialog(null); setCancelReason(''); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="text-destructive">Cancel Reservation</DialogTitle>
            <DialogDescription>
              Please provide a reason for cancelling this reservation. This will be recorded in the activity logs.
            </DialogDescription>
          </DialogHeader>
          {cancelDialog && (
            <div className="space-y-4 py-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Guest Name</p>
                  <p className="text-base font-semibold">{(cancelDialog as any).guestNameSnapshot || guestMap.get(cancelDialog.guestId)?.name || 'Guest'}</p>
                </div>
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Room Number</p>
                  <p className="text-base font-semibold">
                    {roomMap.get(cancelDialog.roomId)?.roomNumber || 'N/A'}
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Check-in</p>
                  <p className="text-sm">{cancelDialog.checkIn ? format(parseISO(cancelDialog.checkIn), 'MMM dd, yyyy') : '—'}</p>
                </div>
                <div>
                  <p className="text-sm font-medium text-muted-foreground">Check-out</p>
                  <p className="text-sm">{cancelDialog.checkOut ? format(parseISO(cancelDialog.checkOut), 'MMM dd, yyyy') : '—'}</p>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="cancel-reason" className="text-sm font-medium">
                  Reason for Cancellation <span className="text-destructive">*</span>
                </Label>
                <Textarea
                  id="cancel-reason"
                  placeholder="e.g. Guest requested cancellation, No-show, Change of plans..."
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  rows={3}
                  className="resize-none"
                />
                {cancelReason.length > 0 && cancelReason.trim().length < 3 && (
                  <p className="text-xs text-destructive">Please provide a more detailed reason (at least 3 characters)</p>
                )}
              </div>

              <div className="rounded-lg bg-rose-50 p-4 border border-rose-200">
                <p className="text-sm font-medium text-rose-900">⚠️ This action cannot be undone</p>
                <p className="text-sm text-rose-700 mt-1">The booking will be marked as cancelled and the reason will be recorded in the activity logs.</p>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => { setCancelDialog(null); setCancelReason(''); }}>
              Go Back
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (cancelDialog && cancelReason.trim().length >= 3) {
                  cancelBooking(cancelDialog.id, cancelReason.trim())
                  setCancelDialog(null)
                  setCancelReason('')
                }
              }}
              disabled={cancelReason.trim().length < 3}
            >
              Confirm Cancellation
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <div className="min-h-screen bg-gradient-to-br from-stone-50 via-amber-50/30 to-stone-100">
        <header className="bg-white/80 backdrop-blur-md border-b border-stone-200/60 sticky top-0 z-10 shadow-sm">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5 flex items-center justify-between">
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-3">
                <h1 className="text-2xl font-serif font-bold text-stone-800">Reservations</h1>
                <span className="inline-flex items-center justify-center px-3 py-1 text-sm font-medium rounded-full bg-amber-100 text-amber-800 border border-amber-200/60">
                  {showTotal ? `${filtered.length} of ${totalCount!.toLocaleString()}` : filtered.length}
                </span>
              </div>
              <span className="hidden lg:block text-stone-400">|</span>
              <p className="hidden lg:block text-sm text-stone-500">Search, filter and manage bookings</p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                className="border-stone-200 hover:bg-stone-50 hover:border-stone-300 transition-all"
                onClick={() => navigate('/staff/onsite')}
              >
                <span className="mr-1">+</span>
                <span className="hidden sm:inline">New Booking</span>
                <span className="sm:hidden">New</span>
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="border-stone-200 hover:bg-stone-50 hover:border-stone-300 transition-all sm:hidden"
                onClick={() => navigate('/staff/calendar')}
                title="Calendar View"
              >
                <Calendar className="w-4 h-4" />
              </Button>
              <Button
                variant="outline"
                className="border-stone-200 hover:bg-stone-50 hover:border-stone-300 transition-all hidden sm:flex"
                onClick={() => navigate('/staff/calendar')}
              >
                Calendar View
              </Button>
              <Button
                variant="outline"
                size="icon"
                className="border-stone-200 hover:bg-stone-50 hover:border-stone-300 transition-all sm:hidden"
                onClick={() => navigate('/staff/invoices')}
                title="Manage Invoices"
              >
                <Receipt className="w-4 h-4" />
              </Button>
              <Button
                variant="outline"
                className="border-stone-200 hover:bg-stone-50 hover:border-stone-300 transition-all hidden sm:flex"
                onClick={() => navigate('/staff/invoices')}
              >
                <Receipt className="w-4 h-4 mr-1.5" />
                Manage Invoices
              </Button>
            </div>
          </div>
        </header>

        <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6">
          {/* Filters Section */}
          <Card className="mb-6 border-stone-200/60 shadow-sm bg-white/90 backdrop-blur-sm">
            <CardContent className="pt-5 pb-5">
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-center">
                <div className="md:col-span-4">
                  <Input
                    placeholder="Search by guest, email, room or reference…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    className="bg-white border-stone-200 focus:border-amber-400 focus:ring-amber-400/20"
                  />
                </div>
                <div className="md:col-span-2">
                  <Select value={status} onValueChange={(v: any) => setStatus(v)}>
                    <SelectTrigger className="bg-white border-stone-200">
                      <SelectValue placeholder="Status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All statuses</SelectItem>
                      <SelectItem value="confirmed">Confirmed</SelectItem>
                      <SelectItem value="reserved">Reserved</SelectItem>
                      <SelectItem value="checked-in">Checked-in</SelectItem>
                      <SelectItem value="checked-out">Checked-out</SelectItem>
                      <SelectItem value="cancelled">Cancelled</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="md:col-span-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-stone-500 font-medium">From</span>
                    <Input
                      type="date"
                      value={from}
                      onChange={(e) => setFrom(e.target.value)}
                      className="bg-white border-stone-200"
                    />
                  </div>
                </div>
                <div className="md:col-span-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs text-stone-500 font-medium">To</span>
                    <Input
                      type="date"
                      value={to}
                      onChange={(e) => setTo(e.target.value)}
                      className="bg-white border-stone-200"
                    />
                  </div>
                </div>
              </div>
              <div className="mt-3 flex items-center justify-between gap-3 border-t border-stone-200/60 pt-3">
                <p className="text-xs text-stone-500">
                  {showOlder
                    ? 'Showing every reservation on record.'
                    : showTotal
                      ? `Showing stays from the last ${HISTORY_WINDOW_DAYS} days onwards — ${(totalCount! - bookings.length).toLocaleString()} older ones are not loaded.`
                      : `Showing stays from the last ${HISTORY_WINDOW_DAYS} days onwards.`}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setShowOlder(v => !v)}
                  disabled={loading}
                  className="border-stone-200"
                >
                  {showOlder
                    ? 'Show recent only'
                    : showTotal
                      ? `Load all ${totalCount!.toLocaleString()}`
                      : 'Show older reservations'}
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Desktop Table View */}
          <Card className="hidden md:block border-stone-200/60 shadow-sm bg-white/90 backdrop-blur-sm overflow-hidden">
            <CardContent className="p-0">
              {filtered.length === 0 ? (
                <p className="text-center text-muted-foreground py-12">No bookings found matching your filters.</p>
              ) : (
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="hover:bg-transparent border-b border-border/60">
                        <TableHead className="w-[140px] text-xs font-semibold text-muted-foreground uppercase tracking-wider">Reference</TableHead>
                        <TableHead className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Guest</TableHead>
                        <TableHead className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Room</TableHead>
                        <TableHead className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Dates</TableHead>
                        <TableHead className="text-right text-xs font-semibold text-muted-foreground uppercase tracking-wider">Amount</TableHead>
                        <TableHead className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Status</TableHead>
                        <TableHead className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Payment</TableHead>
                        <TableHead className="text-right text-xs font-semibold text-muted-foreground uppercase tracking-wider">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visible.map((b) => {
                        const guest = guestMap.get(b.guestId)
                        const liveRoom = roomMap.get(b.roomId)
                        // The view already resolves this; the blob parse below is the
                        // fallback path only.
                        let roomNumber = liveRoom?.roomNumber || (b as any).roomNumber || 'N/A'

                        if (roomNumber === 'N/A' && b.special_requests) {
                          const snapMatch = b.special_requests.match(/<!-- ROOM_SNAPSHOT:(.*?) -->/)
                          if (snapMatch) {
                            try {
                              const snap = JSON.parse(snapMatch[1])
                              if (snap.roomNumber) roomNumber = snap.roomNumber
                            } catch {}
                          }
                        }
                        
                        if (roomNumber === 'N/A' && (b as any).roomNumber) {
                          roomNumber = (b as any).roomNumber
                        }

                        const isMainActionLoading = downloadingInvoice === b.id || updatingId === b.id
                        const displayName = resolveGuestDisplayName(b, guest)
                        const displayEmail = (b as any).guestEmailSnapshot || guest?.email

                        const canShowCheckIn = canCheckIn(b)
                        const canShowCheckOut = canCheckOut(b)
                        const isCheckedOut = b.status === 'checked-out'
                        const isCancelled = b.status === 'cancelled'
                        const isGroup = !!b.groupId

                        return (
                          <TableRow key={b.id} className="hover:bg-muted/30 transition-colors cursor-default group">
                            <TableCell>
                              <div className="font-mono text-xs text-muted-foreground bg-muted/50 px-2 py-1 rounded w-fit">
                                #{b.id.slice(-8)}
                              </div>
                              {isGroup && (
                                <div className="mt-1 text-[10px] text-amber-600 font-medium flex items-center gap-1">
                                  <Users className="w-3 h-3" /> {(b as any).groupReference || 'Group'}
                                </div>
                              )}
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col">
                                <span className="font-medium text-sm text-foreground">{displayName}</span>
                                {displayEmail && <span className="text-xs text-muted-foreground truncate max-w-[180px]">{displayEmail}</span>}
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col">
                                <span className="font-medium text-sm">Room {roomNumber}</span>
                                <span className="text-[10px] text-muted-foreground capitalize">{(resolveRoomStatus(b, liveRoom) || '').replace('-', ' ')}</span>
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-col text-sm">
                                <span className="font-medium">{b.checkIn ? format(parseISO(b.checkIn), 'MMM dd') : '—'} <span className="text-muted-foreground">-</span> {b.checkOut ? format(parseISO(b.checkOut), 'MMM dd') : '—'}</span>
                                <span className="text-xs text-muted-foreground">{b.checkOut ? format(parseISO(b.checkOut), 'yyyy') : ''}</span>
                              </div>
                            </TableCell>
                            <TableCell className="text-right font-medium text-sm">
                              {formatCurrencySync(getBookingTotal(b), currency)}
                            </TableCell>
                            <TableCell>
                              <StatusBadge status={b.status} />
                            </TableCell>
                            <TableCell>
                              {(() => {
                                // Prefer the recorded payment events — they carry every
                                // method the guest actually paid with, across booking
                                // and check-in stages (e.g. "Momo + Cash").
                                const eventsLabel = methodsLabel(b)
                                const method = eventsLabel || b.paymentMethod || 'Not Paid'
                                const isUnpaid = method === 'Not Paid' || method === 'Not paid' || method === 'not_paid'

                                if (isUnpaid) {
                                  return (
                                    <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-gray-100 text-gray-600 text-[10px] font-medium border border-gray-200">
                                      <Ban className="w-3 h-3" />
                                      Unpaid
                                    </span>
                                  )
                                }

                                return (
                                  <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-emerald-50 text-emerald-700 text-[10px] font-medium border border-emerald-100 ring-1 ring-emerald-600/10">
                                    <CheckCircle2 className="w-3 h-3" />
                                    {method === 'Credit/Debit Card' ? 'Card' : (method === 'mobile_money' ? 'Momo' : method)}
                                  </span>
                                )
                              })()}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex items-center justify-end gap-2 opacity-100 group-hover:opacity-100 transition-opacity">
                                {canShowCheckIn && (
                                  <Button size="sm" onClick={() => setCheckInDialog(b)} className="h-8 shadow-sm">
                                    <LogIn className="w-3.5 h-3.5 mr-1.5" /> Check In
                                  </Button>
                                )}

                                {canShowCheckOut && (
                                  <Button size="sm" variant="outline" onClick={() => setCheckOutDialog(b)} className="h-8 border-primary/20 text-primary hover:bg-primary/5 hover:text-primary shadow-sm text-xs">
                                    <LogOut className="w-3.5 h-3.5 mr-1.5" /> Check Out
                                  </Button>
                                )}

                                {isCheckedOut && (
                                  <Button size="sm" variant="ghost" onClick={() => handleDownloadInvoice(b)} disabled={downloadingInvoice === b.id} className="h-8 text-muted-foreground hover:text-foreground">
                                    {downloadingInvoice === b.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
                                  </Button>
                                )}

                                <DropdownMenu>
                                  <DropdownMenuTrigger asChild>
                                    <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:text-foreground">
                                      <MoreHorizontal className="w-4 h-4" />
                                    </Button>
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent align="end" className="w-[180px]">
                                    <DropdownMenuLabel>Actions</DropdownMenuLabel>
                                    {isGroup && (
                                      <>
                                        <DropdownMenuItem onClick={() => setManageGroupDialog({ groupId: b.groupId!, groupReference: (b as any).groupReference || 'Group' })}>
                                          <Settings className="w-4 h-4 mr-2 text-blue-600" />
                                          <span>Manage Group</span>
                                        </DropdownMenuItem>
                                        <DropdownMenuItem onClick={() => handleGroupInvoiceDownload(b)}>
                                          <Users className="w-4 h-4 mr-2 text-amber-600" />
                                          <span>Group Invoice</span>
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                    {canShowCheckOut && (
                                      <>
                                        <DropdownMenuItem onClick={() => setChargesDialog(b)}>
                                          <Receipt className="w-4 h-4 mr-2" />
                                          <span>Add Charges</span>
                                        </DropdownMenuItem>
                                        <DropdownMenuItem onClick={() => setExtendStayDialog(b)}>
                                          <CalendarPlus className="w-4 h-4 mr-2" />
                                          <span>Extend Stay</span>
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                    {KEY_CARD_STATUSES.includes(b.status) && (
                                      <DropdownMenuItem onClick={() => void promptStayCards({ bookingId: b.id, guestName: displayName, roomNumber })}>
                                        <KeyRound className="w-4 h-4 mr-2" />
                                        <span>Key cards</span>
                                      </DropdownMenuItem>
                                    )}
                                    {b.status === 'checked-in' && (
                                      <DropdownMenuItem onClick={() => void promptLateCheckout({ bookingId: b.id, guestName: displayName, roomNumber })}>
                                        <Clock className="w-4 h-4 mr-2" />
                                        <span>Late check-out</span>
                                      </DropdownMenuItem>
                                    )}
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem onClick={() => handleDownloadInvoice(b)}>
                                      <Download className="w-4 h-4 mr-2" />
                                      <span>Download Invoice</span>
                                    </DropdownMenuItem>
                                    {!isCancelled && (
                                      <DropdownMenuItem onClick={() => handleDownloadPreInvoice(b)} disabled={downloadingPreInvoice === b.id}>
                                        {downloadingPreInvoice === b.id
                                          ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                          : <FileText className="w-4 h-4 mr-2" />}
                                        <span>Download Pre-Invoice</span>
                                      </DropdownMenuItem>
                                    )}
                                    <DropdownMenuSeparator />
                                    {isCheckedOut && (
                                      <DropdownMenuItem onClick={() => handleWhatsAppShare(b, 'invoice')} disabled={sharingWhatsApp === `${b.id}-invoice`}>
                                        {sharingWhatsApp === `${b.id}-invoice`
                                          ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                          : <MessageCircle className="w-4 h-4 mr-2 text-green-600" />}
                                        <span>Share Invoice via WhatsApp</span>
                                      </DropdownMenuItem>
                                    )}
                                    {!isCancelled && (
                                      <DropdownMenuItem onClick={() => handleWhatsAppShare(b, 'pre-invoice')} disabled={sharingWhatsApp === `${b.id}-pre-invoice`}>
                                        {sharingWhatsApp === `${b.id}-pre-invoice`
                                          ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                                          : <MessageCircle className="w-4 h-4 mr-2 text-green-500" />}
                                        <span>Share Pre-Invoice via WhatsApp</span>
                                      </DropdownMenuItem>
                                    )}
                                    {!isCheckedOut && !isCancelled && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem
                                          onClick={() => setCancelDialog(b)}
                                          className="text-destructive focus:text-destructive focus:bg-destructive/10"
                                        >
                                          <LogOut className="w-4 h-4 mr-2 rotate-180" />
                                          <span>Cancel Booking</span>
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Building every row up front costs a second of layout on a phone at
              250 rows. The next chunk is built when this comes into view. */}
          {visible.length < filtered.length && (
            <LoadMoreSentinel
              shown={visible.length}
              total={filtered.length}
              onVisible={() => setRenderLimit(n => Math.min(n + ROWS_PER_CHUNK, filtered.length))}
            />
          )}

          <div className="md:hidden space-y-3 pb-24">
            {filtered.length === 0 ? (
              <p className="text-center text-muted-foreground py-12">No bookings found matching your filters.</p>
            ) : (
              visible.map((b) => {
                const guest = guestMap.get(b.guestId)
                const liveRoom = roomMap.get(b.roomId)
                let roomNumber = liveRoom?.roomNumber || 'N/A'
                
                if (roomNumber === 'N/A' && b.special_requests) {
                  const snapMatch = b.special_requests.match(/<!-- ROOM_SNAPSHOT:(.*?) -->/)
                  if (snapMatch) {
                    try {
                      const snap = JSON.parse(snapMatch[1])
                      if (snap.roomNumber) roomNumber = snap.roomNumber
                    } catch {}
                  }
                }
                
                const displayName = resolveGuestDisplayName(b, guest)
                const displayEmail = (b as any).guestEmailSnapshot || guest?.email
                const canShowCheckIn = canCheckIn(b)
                const canShowCheckOut = canCheckOut(b)
                const isGroup = !!b.groupId

                return (
                  <div key={b.id} className="bg-white border rounded-xl p-4 shadow-sm active:scale-[0.99] transition-transform">
                    <div className="flex justify-between items-start mb-3">
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-2 mb-1">
                          <span className="font-mono text-[9px] text-muted-foreground bg-stone-100 px-1.5 py-0.5 rounded">#{b.id.slice(-8)}</span>
                          <StatusBadge status={b.status} />
                        </div>
                        <h3 className="font-bold text-base text-stone-800 leading-tight">{displayName}</h3>
                        {displayEmail && <p className="text-[11px] text-muted-foreground truncate max-w-[220px]">{displayEmail}</p>}
                      </div>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon" className="h-8 w-8 -mt-1 -mr-2 rounded-full">
                            <MoreHorizontal className="w-5 h-5 text-muted-foreground" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-[200px]">
                          <DropdownMenuLabel>Actions</DropdownMenuLabel>
                          {isGroup && (
                            <>
                              <DropdownMenuItem onClick={() => setManageGroupDialog({ groupId: b.groupId!, groupReference: (b as any).groupReference || 'Group' })}>
                                <Settings className="w-4 h-4 mr-2 text-blue-600" /> Manage Group
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => handleGroupInvoiceDownload(b)}>
                                <Users className="w-4 h-4 mr-2 text-amber-600" /> Group Invoice
                              </DropdownMenuItem>
                            </>
                          )}
                          {canShowCheckOut && (
                            <>
                              <DropdownMenuItem onClick={() => setChargesDialog(b)}>
                                <Receipt className="w-4 h-4 mr-2" /> Add Charges
                              </DropdownMenuItem>
                              <DropdownMenuItem onClick={() => setExtendStayDialog(b)}>
                                <CalendarPlus className="w-4 h-4 mr-2" /> Extend Stay
                              </DropdownMenuItem>
                            </>
                          )}
                          {KEY_CARD_STATUSES.includes(b.status) && (
                            <DropdownMenuItem onClick={() => void promptStayCards({ bookingId: b.id, guestName: displayName, roomNumber })}>
                              <KeyRound className="w-4 h-4 mr-2" /> Key cards
                            </DropdownMenuItem>
                          )}
                          {b.status === 'checked-in' && (
                            <DropdownMenuItem onClick={() => void promptLateCheckout({ bookingId: b.id, guestName: displayName, roomNumber })}>
                              <Clock className="w-4 h-4 mr-2" /> Late check-out
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem onClick={() => handleDownloadInvoice(b)}>
                            <Download className="w-4 h-4 mr-2" /> Download Invoice
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => handleWhatsAppShare(b, 'invoice')}>
                            <MessageCircle className="w-4 h-4 mr-2 text-green-600" /> Share via WhatsApp
                          </DropdownMenuItem>
                          {b.status !== 'cancelled' && b.status !== 'checked-out' && (
                            <DropdownMenuItem onClick={() => setCancelDialog(b)} className="text-destructive">
                              <LogOut className="w-4 h-4 mr-2 rotate-180" /> Cancel Booking
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>

                    <div className="grid grid-cols-2 gap-3 pt-3 border-t border-stone-50">
                       <div className="space-y-0.5">
                         <p className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground">Room</p>
                         <p className="font-bold text-stone-700 text-sm">Room {roomNumber}</p>
                       </div>
                       <div className="space-y-0.5">
                         <p className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground">Total</p>
                         <p className="font-bold text-primary text-sm tabular-nums">{formatCurrencySync(getBookingTotal(b), currency)}</p>
                       </div>
                       <div className="space-y-0.5">
                         <p className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground">Dates</p>
                         <p className="text-[11px] font-medium text-stone-600">
                           {safeFormatDate(b.checkIn, 'MMM dd')} - {safeFormatDate(b.checkOut, 'MMM dd')}
                         </p>
                       </div>
                       <div className="space-y-0.5">
                         <p className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground">Payment</p>
                         <p className="text-[11px] font-medium text-stone-600">
                           {methodsLabel(b) || b.paymentMethod || 'Unpaid'}
                         </p>
                       </div>
                    </div>
                    
                    <div className="flex items-center gap-2 mt-4 pt-3 border-t border-stone-50">
                      {canShowCheckIn && (
                        <Button className="flex-1 h-9 font-bold text-xs bg-primary hover:bg-primary/90" onClick={() => setCheckInDialog(b)}>
                          <LogIn className="w-3.5 h-3.5 mr-1.5" /> Check In
                        </Button>
                      )}
                      {canShowCheckOut && (
                        <Button variant="outline" className="flex-1 h-9 font-bold text-xs border-primary/30 text-primary hover:bg-primary/5" onClick={() => setCheckOutDialog(b)}>
                          <LogOut className="w-3.5 h-3.5 mr-1.5" /> Check Out
                        </Button>
                      )}
                      {!canShowCheckIn && !canShowCheckOut && b.status === 'checked-out' && (
                        <Button variant="secondary" className="flex-1 h-9 font-bold text-xs bg-stone-100 text-stone-700 hover:bg-stone-200" onClick={() => handleDownloadInvoice(b)}>
                          <Download className="w-3.5 h-3.5 mr-1.5" /> Invoice
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })
            )}

          {/* Building every row up front costs a second of layout on a phone at
              250 rows. The next chunk is built when this comes into view. */}
          {visible.length < filtered.length && (
            <LoadMoreSentinel
              shown={visible.length}
              total={filtered.length}
              onVisible={() => setRenderLimit(n => Math.min(n + ROWS_PER_CHUNK, filtered.length))}
            />
          )}
          </div>
        </main>
      </div >
    </>
  )
}

export default ReservationsPage
