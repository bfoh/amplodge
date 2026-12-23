import { db, auth } from '@/lib/db'
import { bookingEngine } from './booking-engine'
import { format, startOfWeek, endOfWeek, startOfMonth, endOfMonth, startOfYear, endOfYear, subMonths, subYears } from 'date-fns'
import { toCents } from '@/lib/money'
import {
  ALL_TIME, hotelDay, loadRevenueData, revenueEntries, roomRates,
  type RevenueEntry, type StaffRevenueSharedData,
} from './revenue-service'
import type {
  RevenueAnalytics,
  OccupancyAnalytics,
  GuestAnalytics,
  PerformanceMetrics,
  FinancialAnalytics
} from '@/types/analytics'

/** Pre-fetched shared data — pass to analytics methods to avoid redundant DB calls. */
export interface AnalyticsSharedData {
  bookings: any[]
  /** The same bookings as stored, notes included; revenue is worked out from these. */
  rawBookings?: any[]
  roomTypes: any[]
  properties: any[]
  chargesRaw: any[]
  standaloneSales: any[]
  guests: any[]
  staff: any[]
}

const revenueDataOf = new WeakMap<AnalyticsSharedData, StaffRevenueSharedData>()

class AnalyticsService {
  /**
   * Fetch all shared data once. Pass result to individual analytics methods
   * to eliminate redundant DB calls across a single page load.
   */
  async prefetchSharedData(): Promise<AnalyticsSharedData> {
    // A read that fails must not pass for "nothing taken", so none are caught.
    const [bookings, rawBookings, roomTypes, properties, chargesRaw, standaloneSales, guests, staff] =
      await Promise.all([
        bookingEngine.getAllBookings(),
        db.bookings.listAll({ strict: true }),
        db.roomTypes.listAll().catch(() => [] as any[]),
        db.properties.listAll({ strict: true }),
        db.bookingCharges.listAll({ strict: true }) as Promise<any[]>,
        db.standaloneSales.listAll({ strict: true }) as Promise<any[]>,
        db.guests.listAll({ strict: true }),
        db.staff.listAll({ strict: true }),
      ])
    // getAllBookings answers with an empty list when it fails.
    if (bookings.length === 0 && rawBookings.length > 0) throw new Error('The bookings could not be loaded')
    return { bookings, rawBookings, roomTypes, properties, chargesRaw, standaloneSales, guests, staff }
  }

  /** The stored rows in the shape every revenue figure is worked out from. */
  async revenueData(shared?: AnalyticsSharedData): Promise<StaffRevenueSharedData> {
    if (!shared) return loadRevenueData()
    const known = revenueDataOf.get(shared)
    if (known) return known
    const data: StaffRevenueSharedData = {
      bookings: shared.rawBookings ?? await db.bookings.listAll({ strict: true }),
      properties: shared.properties, guests: shared.guests, chargesRaw: shared.chargesRaw,
      staffRows: shared.staff, standaloneSales: shared.standaloneSales,
    }
    revenueDataOf.set(shared, data)
    return data
  }

  /**
   * Revenue for a period (all time when none is given).
   *
   * Every figure here is a sum over the same list of payments the staff
   * reports add up, so this page and those can never disagree.
   */
  async getRevenueAnalytics(
    startDate?: Date,
    endDate?: Date,
    shared?: AnalyticsSharedData
  ): Promise<RevenueAnalytics> {
    const data = await this.revenueData(shared)
    const roomTypes: any[] = shared?.roomTypes ?? await db.roomTypes.listAll().catch(() => [])
    const from = startDate ? format(startDate, 'yyyy-MM-dd') : ALL_TIME.from
    const to = endDate ? format(endDate, 'yyyy-MM-dd') : ALL_TIME.to
    const all = revenueEntries(ALL_TIME.from, ALL_TIME.to, data)
    const inRange = (a: string, b: string) => all.filter((e) => e.day >= a && e.day <= b)
    const sum = (list: RevenueEntry[]) => toCents(list.reduce((s, e) => s + e.amount, 0))
    const entries = inRange(from, to)

    // Stay extensions are extra nights, so they count as room money.
    const isRoom = (e: RevenueEntry) => e.kind === 'room' || e.category === 'room_extension'
    const roomEntries = entries.filter(isRoom)
    const extras = entries.filter((e) => e.kind !== 'room')
    const additionalRevenueByCategory: Record<string, number> = {}
    for (const e of extras) {
      additionalRevenueByCategory[e.category] = toCents((additionalRevenueByCategory[e.category] || 0) + e.amount)
    }

    const now = new Date()
    const day = (d: Date) => format(d, 'yyyy-MM-dd')
    const today = hotelDay(now)
    const week = { from: day(startOfWeek(now, { weekStartsOn: 1 })), to: day(endOfWeek(now, { weekStartsOn: 1 })) }
    const month = { from: day(startOfMonth(now)), to: day(endOfMonth(now)) }
    const lastMonth = { from: day(startOfMonth(subMonths(now, 1))), to: day(endOfMonth(subMonths(now, 1))) }
    const year = { from: day(startOfYear(now)), to: day(endOfYear(now)) }
    const lastYear = { from: day(startOfYear(subYears(now, 1))), to: day(endOfYear(subYears(now, 1))) }
    const total = (p: { from: string; to: string }) => sum(inRange(p.from, p.to))

    const byMethod = (list: RevenueEntry[]) => {
      const r = { cash: 0, cashCount: 0, mobileMoney: 0, mobileMonetyCount: 0, card: 0, cardCount: 0, notPaid: 0, notPaidCount: 0 }
      for (const e of list) {
        let named = 0
        for (const [method, amount] of Object.entries(e.byMethod)) {
          if (method === 'cash') { r.cash = toCents(r.cash + amount); r.cashCount++ }
          else if (method === 'mobile_money') { r.mobileMoney = toCents(r.mobileMoney + amount); r.mobileMonetyCount++ }
          else if (method === 'card') { r.card = toCents(r.card + amount); r.cardCount++ }
          else continue
          named += amount
        }
        const rest = toCents(e.amount - named)
        if (rest !== 0) { r.notPaid = toCents(r.notPaid + rest); r.notPaidCount++ }
      }
      return r
    }

    const rowOf = new Map(data.bookings.map((b: any) => [b.id, b]))
    const typeName = new Map(roomTypes.map((t: any) => [t.id, t.name]))
    const typeOfRoom = new Map(data.properties.map((p: any) => [p.id, p.propertyTypeId || p.property_type_id || '']))
    const types = new Map<string, { revenue: number; bookings: Set<string> }>()
    const source = { online: 0, reception: 0 }
    for (const e of roomEntries) {
      const row: any = rowOf.get(e.bookingId) || {}
      const typeId = String(typeOfRoom.get(row.roomId || row.room_id) || '')
      const t = types.get(typeId) || { revenue: 0, bookings: new Set<string>() }
      t.revenue = toCents(t.revenue + e.amount)
      t.bookings.add(e.bookingId)
      types.set(typeId, t)
      const from = row.source === 'online' ? 'online' : 'reception'
      source[from] = toCents(source[from] + e.amount)
    }
    const roomRevenueTotal = sum(roomEntries)
    const totalRevenue = sum(entries)

    const dailyRevenueHistory = Array.from({ length: 30 }, (_, i) => {
      const date = hotelDay(new Date(now.getTime() - (29 - i) * 86400000))
      return {
        date,
        revenue: sum(inRange(date, date)),
        bookingCount: data.bookings.filter((b: any) =>
          ['checked-in', 'checked-out'].includes(b.status) && hotelDay(b.checkIn || b.check_in) === date).length,
      }
    })

    const rates = roomRates(from, to, data)
    return {
      totalRevenue,
      roomRevenueTotal,
      servicesRevenueTotal: toCents(totalRevenue - roomRevenueTotal),
      roomExtensionRevenueTotal: additionalRevenueByCategory.room_extension || 0,
      standaloneSalesTotal: sum(entries.filter((e) => e.kind === 'sale')),
      additionalRevenueByCategory,
      revenueByPeriod: {
        today: total({ from: today, to: today }),
        thisWeek: total(week),
        thisMonth: total(month),
        lastMonth: total(lastMonth),
        thisYear: total(year),
        lastYear: total(lastYear),
      },
      revenueByRoomType: [...types.entries()].map(([id, t]) => ({
        roomTypeId: id,
        roomTypeName: String(typeName.get(id) || 'Other'),
        revenue: t.revenue,
        bookingCount: t.bookings.size,
        percentage: roomRevenueTotal > 0 ? (t.revenue / roomRevenueTotal) * 100 : 0,
      })).sort((a, b) => b.revenue - a.revenue),
      revenueByPaymentMethod: byMethod(entries),
      revenueByPaymentMethodByPeriod: {
        thisWeek: byMethod(inRange(week.from, week.to)),
        thisMonth: byMethod(inRange(month.from, month.to)),
        thisYear: byMethod(inRange(year.from, year.to)),
      },
      revenueBySource: source,
      averageDailyRate: rates.adr,
      revenuePerAvailableRoom: rates.revPAR,
      roomNightsSold: rates.nightsSold,
      dailyRevenueHistory,
      bookings: (shared?.bookings ?? []).filter((b: any) => ['checked-in', 'checked-out'].includes(b.status)),
    }
  }

  /**
   * Calculate occupancy analytics
   */
  async getOccupancyAnalytics(shared?: AnalyticsSharedData): Promise<OccupancyAnalytics> {
    try {
      const bookings = shared?.bookings ?? await bookingEngine.getAllBookings()
      const [properties, roomTypes] = shared
        ? [shared.properties, shared.roomTypes]
        : await Promise.all([
            db.properties.listAll({ strict: true }),
            db.roomTypes.listAll()
          ])

      const totalRooms = new Set(
        properties.map((p: any) => String(p.roomNumber || '').trim()).filter(Boolean)
      ).size

      const today = new Date().toISOString().split('T')[0]

      // Current occupancy
      const currentOccupied = bookings.filter(b => {
        const checkIn = b.dates.checkIn
        const checkOut = b.dates.checkOut
        const isActive = ['confirmed', 'checked-in', 'reserved'].includes(b.status)
        return isActive && checkIn <= today && checkOut > today
      }).length

      const currentOccupancyRate = totalRooms > 0
        ? (currentOccupied / totalRooms) * 100
        : 0

      // Occupancy by room type
      const roomTypeOccupancy = new Map<string, { occupied: number; total: number }>()

      // Count total rooms by type
      properties.forEach((p: any) => {
        const typeId = p.propertyTypeId
        if (typeId) {
          const current = roomTypeOccupancy.get(typeId) || { occupied: 0, total: 0 }
          roomTypeOccupancy.set(typeId, { ...current, total: current.total + 1 })
        }
      })

      // Count occupied rooms by type
      const currentBookings = bookings.filter(b => {
        const checkIn = b.dates.checkIn
        const checkOut = b.dates.checkOut
        const isActive = ['confirmed', 'checked-in', 'reserved'].includes(b.status)
        return isActive && checkIn <= today && checkOut > today
      })

      const propertyTypeByRoomNumber = new Map<string, string>()
      properties.forEach((p: any) => {
        if (p.roomNumber && p.propertyTypeId) {
          propertyTypeByRoomNumber.set(p.roomNumber, p.propertyTypeId)
        }
      })

      currentBookings.forEach(b => {
        const typeId = propertyTypeByRoomNumber.get(b.roomNumber)
        if (typeId) {
          const current = roomTypeOccupancy.get(typeId) || { occupied: 0, total: 0 }
          roomTypeOccupancy.set(typeId, { ...current, occupied: current.occupied + 1 })
        }
      })

      const roomTypeMap = new Map<string, string>()
      roomTypes.forEach((rt: any) => {
        roomTypeMap.set(rt.id, rt.name)
      })

      const occupancyByRoomType = Array.from(roomTypeOccupancy.entries()).map(
        ([typeId, data]) => ({
          roomTypeId: typeId,
          roomTypeName: roomTypeMap.get(typeId) || typeId,
          occupancyRate: data.total > 0 ? (data.occupied / data.total) * 100 : 0,
          occupiedRooms: data.occupied,
          totalRooms: data.total
        })
      )

      // Occupancy trend (last 30 days)
      const occupancyTrend = []
      for (let i = 29; i >= 0; i--) {
        const date = new Date()
        date.setDate(date.getDate() - i)
        const dateStr = date.toISOString().split('T')[0]

        const occupied = bookings.filter(b => {
          const checkIn = b.dates.checkIn
          const checkOut = b.dates.checkOut
          const isActive = ['confirmed', 'checked-in', 'checked-out'].includes(b.status)
          return isActive && checkIn <= dateStr && checkOut > dateStr
        }).length

        const rate = totalRooms > 0 ? (occupied / totalRooms) * 100 : 0

        occupancyTrend.push({
          date: dateStr,
          rate: Math.round(rate * 10) / 10,
          occupiedRooms: occupied
        })
      }

      // Average length of stay
      const completedBookings = bookings.filter(
        b => b.status === 'checked-out' || b.status === 'confirmed'
      )

      const totalStayDays = completedBookings.reduce((sum, b) => {
        const checkIn = new Date(b.dates.checkIn)
        const checkOut = new Date(b.dates.checkOut)
        const days = Math.max(
          1,
          Math.ceil((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24))
        )
        return sum + days
      }, 0)

      const averageLengthOfStay = completedBookings.length > 0
        ? totalStayDays / completedBookings.length
        : 0

      // Booking lead time (days between booking created and check-in)
      const bookingsWithLeadTime = bookings.filter(b => b.createdAt && b.dates.checkIn)
      const totalLeadTime = bookingsWithLeadTime.reduce((sum, b) => {
        const created = new Date(b.createdAt)
        const checkIn = new Date(b.dates.checkIn)
        const days = Math.max(0, Math.ceil((checkIn.getTime() - created.getTime()) / (1000 * 60 * 60 * 24)))
        return sum + days
      }, 0)

      const bookingLeadTime = bookingsWithLeadTime.length > 0
        ? totalLeadTime / bookingsWithLeadTime.length
        : 0

      // Forecast (simple: based on existing future bookings)
      const futureBookings = bookings.filter(b => {
        const checkIn = new Date(b.dates.checkIn)
        const isActive = ['confirmed', 'reserved'].includes(b.status)
        return isActive && checkIn > new Date()
      })

      const next7Days = new Date()
      next7Days.setDate(next7Days.getDate() + 7)
      const next30Days = new Date()
      next30Days.setDate(next30Days.getDate() + 30)
      const next90Days = new Date()
      next90Days.setDate(next90Days.getDate() + 90)

      const forecast = {
        next7Days: Math.round((futureBookings.filter(b => {
          const checkIn = new Date(b.dates.checkIn)
          return checkIn <= next7Days
        }).length / totalRooms) * 100),

        next30Days: Math.round((futureBookings.filter(b => {
          const checkIn = new Date(b.dates.checkIn)
          return checkIn <= next30Days
        }).length / totalRooms) * 100),

        next90Days: Math.round((futureBookings.filter(b => {
          const checkIn = new Date(b.dates.checkIn)
          return checkIn <= next90Days
        }).length / totalRooms) * 100)
      }

      return {
        currentOccupancyRate: Math.round(currentOccupancyRate),
        occupiedRooms: currentOccupied,
        availableRooms: totalRooms - currentOccupied,
        totalRooms,
        occupancyByRoomType,
        averageLengthOfStay: Math.round(averageLengthOfStay * 10) / 10,
        occupancyTrend,
        bookingLeadTime: Math.round(bookingLeadTime * 10) / 10,
        forecast
      }
    } catch (error) {
      console.error('Failed to calculate occupancy analytics:', error)
      throw error
    }
  }

  /**
   * Calculate guest analytics
   */
  async getGuestAnalytics(shared?: AnalyticsSharedData): Promise<GuestAnalytics> {
    try {
      const guests = shared?.guests ?? await db.guests.listAll({ strict: true })
      const bookings = shared?.bookings ?? await bookingEngine.getAllBookings()

      const totalGuests = guests.length

      // New guests this month and year
      const thisMonthStart = new Date()
      thisMonthStart.setDate(1)
      const thisYearStart = new Date()
      thisYearStart.setMonth(0, 1)

      const newGuestsThisMonth = guests.filter(
        (g: any) => new Date(g.createdAt) >= thisMonthStart
      ).length

      const newGuestsThisYear = guests.filter(
        (g: any) => new Date(g.createdAt) >= thisYearStart
      ).length

      // Repeat guest rate
      const guestBookingCount = new Map<string, number>()
      bookings.forEach(b => {
        const guestEmail = (b.guest?.email || '').toLowerCase().trim()
        if (!guestEmail) return
        guestBookingCount.set(
          guestEmail,
          (guestBookingCount.get(guestEmail) || 0) + 1
        )
      })

      const repeatGuests = Array.from(guestBookingCount.values()).filter(
        count => count > 1
      ).length

      const vipGuests = Array.from(guestBookingCount.values()).filter(
        count => count >= 5
      ).length

      const repeatGuestRate = totalGuests > 0
        ? (repeatGuests / totalGuests) * 100
        : 0

      const guestSegmentation = {
        new: totalGuests - repeatGuests,
        returning: repeatGuests,
        vip: vipGuests
      }

      // Top guests by revenue
      // What each booking brought in, extras included, as on the Guests page.
      const taken = new Map<string, number>()
      for (const e of revenueEntries(ALL_TIME.from, ALL_TIME.to, await this.revenueData(shared))) {
        if (e.bookingId) taken.set(e.bookingId, toCents((taken.get(e.bookingId) || 0) + e.amount))
      }
      const takenOn = (b: any) => taken.get(b.remoteId || b.id) || 0
      const guestRevenueMap = new Map<string, {
        id: string
        name: string
        email: string
        totalRevenue: number
        bookingCount: number
        lastVisit: string
        totalNights: number
      }>()

      bookings
        .filter(b => ['checked-in', 'checked-out'].includes(b.status))
        .forEach(b => {
          const email = (b.guest?.email || '').toLowerCase().trim()
          if (!email) return
          const existing = guestRevenueMap.get(email)

          const checkIn = new Date(b.dates.checkIn)
          const checkOut = new Date(b.dates.checkOut)
          const nights = Math.max(1, Math.ceil((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24)))

          if (existing) {
            existing.totalRevenue += takenOn(b)
            existing.bookingCount += 1
            existing.totalNights += nights
            if (b.dates.checkIn > existing.lastVisit) {
              existing.lastVisit = b.dates.checkIn
            }
          } else {
            guestRevenueMap.set(email, {
              id: email,
              name: b.guest.fullName,
              email: b.guest.email,
              totalRevenue: takenOn(b),
              bookingCount: 1,
              lastVisit: b.dates.checkIn,
              totalNights: nights
            })
          }
        })

      const topGuests = Array.from(guestRevenueMap.values())
        .map(guest => ({
          ...guest,
          averageStay: guest.bookingCount > 0 ? guest.totalNights / guest.bookingCount : 0
        }))
        .sort((a, b) => b.totalRevenue - a.totalRevenue)
        .slice(0, 10)

      // Guest lifetime value calculations
      const allGuestRevenues = Array.from(guestRevenueMap.values())
        .map(g => g.totalRevenue)
        .sort((a, b) => b - a)

      const average = allGuestRevenues.length > 0
        ? allGuestRevenues.reduce((sum, val) => sum + val, 0) / allGuestRevenues.length
        : 0

      const median = allGuestRevenues.length > 0
        ? (allGuestRevenues[Math.floor((allGuestRevenues.length - 1) / 2)] + allGuestRevenues[Math.floor(allGuestRevenues.length / 2)]) / 2
        : 0

      const top10PercentCount = Math.ceil(allGuestRevenues.length * 0.1)
      const top10Percent = top10PercentCount > 0
        ? allGuestRevenues.slice(0, top10PercentCount).reduce((sum, val) => sum + val, 0) / top10PercentCount
        : 0

      // Booking patterns
      const bookingWindows = bookings
        .filter(b => b.createdAt && b.dates.checkIn)
        .map(b => {
          const created = new Date(b.createdAt)
          const checkIn = new Date(b.dates.checkIn)
          return Math.max(0, Math.ceil((checkIn.getTime() - created.getTime()) / (1000 * 60 * 60 * 24)))
        })

      const averageBookingWindow = bookingWindows.length > 0
        ? bookingWindows.reduce((sum, val) => sum + val, 0) / bookingWindows.length
        : 0

      const stayDurations = bookings.map(b => {
        const checkIn = new Date(b.dates.checkIn)
        const checkOut = new Date(b.dates.checkOut)
        return Math.max(1, Math.ceil((checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60 * 24)))
      })

      const averageStayDuration = stayDurations.length > 0
        ? stayDurations.reduce((sum, val) => sum + val, 0) / stayDurations.length
        : 0

      // Peak booking days (day of week analysis)
      const dayOfWeekCounts = new Map<string, number>()
      const daysOfWeek = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

      bookings.forEach(b => {
        if (b.createdAt) {
          const created = new Date(b.createdAt)
          const dayName = daysOfWeek[created.getDay()]
          dayOfWeekCounts.set(dayName, (dayOfWeekCounts.get(dayName) || 0) + 1)
        }
      })

      const peakBookingDays = Array.from(dayOfWeekCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([day]) => day)

      return {
        totalGuests,
        newGuestsThisMonth,
        newGuestsThisYear,
        repeatGuestRate: Math.round(repeatGuestRate),
        guestSegmentation,
        topGuests,
        guestLifetimeValue: {
          average: Math.round(average * 100) / 100,
          median: Math.round(median * 100) / 100,
          top10Percent: Math.round(top10Percent * 100) / 100
        },
        bookingPatterns: {
          averageBookingWindow: Math.round(averageBookingWindow * 10) / 10,
          averageStayDuration: Math.round(averageStayDuration * 10) / 10,
          peakBookingDays
        }
      }
    } catch (error) {
      console.error('Failed to calculate guest analytics:', error)
      throw error
    }
  }

  /**
   * Calculate performance metrics.
   * Accepts pre-computed revenue/occupancy to avoid re-fetching everything.
   */
  async getPerformanceMetrics(
    shared?: AnalyticsSharedData,
    precomputed?: { revenue: RevenueAnalytics; occupancy: OccupancyAnalytics }
  ): Promise<PerformanceMetrics> {
    try {
      const [revenueAnalytics, occupancyAnalytics] = precomputed
        ? [precomputed.revenue, precomputed.occupancy]
        : await Promise.all([
            this.getRevenueAnalytics(undefined, undefined, shared),
            this.getOccupancyAnalytics(shared)
          ])

      const bookings = shared?.bookings ?? await bookingEngine.getAllBookings()

      const totalBookings = bookings.filter(
        (b: any) => ['checked-in', 'checked-out'].includes(b.status)
      ).length

      const cancelledBookings = bookings.filter((b: any) => b.status === 'cancelled').length
      const cancellationRate = (totalBookings + cancelledBookings) > 0
        ? (cancelledBookings / (totalBookings + cancelledBookings)) * 100
        : 0

      // RevPOR: everything taken, per room-night sold
      const nightsSold = revenueAnalytics.roomNightsSold || 0
      const revPOR = nightsSold > 0 ? toCents(revenueAnalytics.totalRevenue / nightsSold) : 0

      // Room status distribution
      const rooms = shared?.properties ?? await db.properties.listAll({ strict: true })

      const roomStatusDistribution = {
        available: rooms.filter((r: any) => r.status === 'available').length,
        occupied: occupancyAnalytics.occupiedRooms,
        maintenance: rooms.filter((r: any) => r.status === 'maintenance').length,
        cleaning: rooms.filter((r: any) => r.status === 'cleaning').length
      }

      return {
        adr: revenueAnalytics.averageDailyRate,
        revPAR: revenueAnalytics.revenuePerAvailableRoom,
        revPOR,
        occupancyRate: occupancyAnalytics.currentOccupancyRate,
        totalBookings,
        conversionMetrics: {
          bookingConversionRate: 100, // Placeholder - track this when booking attempts are tracked
          cancellationRate: Math.round(cancellationRate * 10) / 10,
          noShowRate: 0 // Placeholder - track no-shows when implemented
        },
        operationalMetrics: {
          averageCheckInTime: '14:00', // Placeholder - calculate from actual check-in times
          averageCheckOutTime: '11:00', // Placeholder - calculate from actual check-out times
          roomStatusDistribution
        }
      }
    } catch (error) {
      console.error('Failed to calculate performance metrics:', error)
      throw error
    }
  }

  /**
   * Calculate financial analytics
   */
  async getFinancialAnalytics(shared?: AnalyticsSharedData): Promise<FinancialAnalytics> {
    try {
      const [invoices, revenueAnalytics] = await Promise.all([
        db.invoices.list(),
        this.getRevenueAnalytics(undefined, undefined, shared)
      ])

      // Revenue breakdown
      const totalRoomRevenue = revenueAnalytics.totalRevenue
      const totalTaxes = invoices.reduce(
        (sum: number, inv: any) => sum + (Number(inv.taxAmount) || 0),
        0
      )

      const revenueBreakdown = {
        roomRevenue: totalRoomRevenue,
        taxes: totalTaxes,
        fees: 0 // Placeholder for additional fees
      }

      // Invoice metrics
      const paidInvoices = invoices.filter((inv: any) => inv.status === 'paid')
      const unpaidInvoices = invoices.filter((inv: any) => inv.status === 'unpaid')

      const today = new Date()
      const overdueInvoices = unpaidInvoices.filter((inv: any) => {
        const dueDate = new Date(inv.dueDate)
        return dueDate < today
      })

      const totalInvoiced = invoices.reduce(
        (sum: number, inv: any) => sum + (Number(inv.total) || 0),
        0
      )

      const totalCollected = paidInvoices.reduce(
        (sum: number, inv: any) => sum + (Number(inv.total) || 0),
        0
      )

      const invoiceMetrics = {
        totalInvoices: invoices.length,
        paidInvoices: paidInvoices.length,
        unpaidInvoices: unpaidInvoices.length,
        overdueInvoices: overdueInvoices.length,
        totalInvoiced,
        totalCollected
      }

      // Outstanding payments
      const outstandingTotal = totalInvoiced - totalCollected

      // Age outstanding payments
      const outstandingByAge = unpaidInvoices.reduce((acc: any, inv: any) => {
        const dueDate = new Date(inv.dueDate)
        const daysOverdue = Math.ceil((today.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24))
        const amount = Number(inv.total) || 0

        if (daysOverdue <= 30) {
          acc.current += amount
        } else if (daysOverdue <= 60) {
          acc.late30 += amount
        } else if (daysOverdue <= 90) {
          acc.late60 += amount
        } else {
          acc.late90Plus += amount
        }

        return acc
      }, { current: 0, late30: 0, late60: 0, late90Plus: 0 })

      const outstandingPayments = {
        total: outstandingTotal,
        byAge: outstandingByAge
      }

      // Payment collection metrics
      const collectionRate = totalInvoiced > 0
        ? (totalCollected / totalInvoiced) * 100
        : 0

      // Calculate average days to payment
      const paidInvoicesWithDates = paidInvoices.filter(
        (inv: any) => inv.invoiceDate && inv.sentAt
      )
      const totalDaysToPayment = paidInvoicesWithDates.reduce((sum: number, inv: any) => {
        const invoiceDate = new Date(inv.invoiceDate)
        const paidDate = new Date(inv.sentAt)
        const days = Math.ceil((paidDate.getTime() - invoiceDate.getTime()) / (1000 * 60 * 60 * 24))
        return sum + Math.max(0, days)
      }, 0)

      const averageDaysToPayment = paidInvoicesWithDates.length > 0
        ? totalDaysToPayment / paidInvoicesWithDates.length
        : 0

      const paymentCollection = {
        collectionRate: Math.round(collectionRate * 10) / 10,
        averageDaysToPayment: Math.round(averageDaysToPayment)
      }

      // Tax analytics by period
      const taxByPeriod = []
      for (let i = 11; i >= 0; i--) {
        const date = new Date()
        date.setMonth(date.getMonth() - i)
        const monthStr = date.toLocaleDateString('en-US', { year: 'numeric', month: 'short' })

        const monthStart = new Date(date.getFullYear(), date.getMonth(), 1)
        const monthEnd = new Date(date.getFullYear(), date.getMonth() + 1, 0)

        const monthTax = invoices
          .filter((inv: any) => {
            const invDate = new Date(inv.invoiceDate)
            return invDate >= monthStart && invDate <= monthEnd
          })
          .reduce((sum: number, inv: any) => sum + (Number(inv.taxAmount) || 0), 0)

        taxByPeriod.push({
          period: monthStr,
          amount: monthTax
        })
      }

      const taxAnalytics = {
        totalTaxCollected: totalTaxes,
        taxByPeriod
      }

      return {
        revenueBreakdown,
        outstandingPayments,
        paymentCollection,
        invoiceMetrics,
        taxAnalytics
      }
    } catch (error) {
      console.error('Failed to calculate financial analytics:', error)
      throw error
    }
  }
}

export const analyticsService = new AnalyticsService()






