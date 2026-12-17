# Beddilo connection

AMP Lodge is also listed on Beddilo (gh-hostels.com). This connection keeps the
listing in step with this system, so the front desk works only here:

| What | Direction | When |
|---|---|---|
| Rooms free each night, next 12 months | AMP → Beddilo | every 5 minutes and straight after a Beddilo booking: each run reads back Beddilo's calendar and sends only the nights that differ |
| Nightly price (`room_types.base_price`) | AMP → Beddilo | with the rooms free |
| A Beddilo booking | Beddilo → AMP | within seconds by webhook, or at the next 5-minute run |
| A cancellation on Beddilo | Beddilo → AMP | the same way (a guest already checked in here is kept) |
| A Beddilo booking cancelled or deleted here | AMP → Beddilo | at the next 5-minute run |

Code: `netlify/functions/_lib/beddilo.js` (all the logic), `beddilo-sync.js`
(scheduled in netlify.toml), `beddilo-webhook.js`. Tests:
`./tests/run.sh beddilo` (in-memory database and a fake Beddilo; nothing real is touched).
Beddilo's API: https://gh-hostels.com/developers/connect

## How it decides

- **Room types are matched by name.** A Beddilo room type goes with the AMP room
  type of the same name, or the one named by the type's code on Beddilo
  (Settings → Integrations → room type codes). Beddilo types with no match are
  left alone, and bookings for them stay unacknowledged so the owner is told.
- **Rooms free** are counted as the website does (`_lib/room-catalog.js`): rooms on
  the Rooms page, less archived ones and those under maintenance, less rooms with a
  reserved, confirmed or checked-in booking that night. A Beddilo booking that is
  waiting for online payment (or not yet taken in) also holds a room.
- **A Beddilo booking** is booked into the first free room of its type, as
  `source = 'beddilo'`, `client_request_id` = the Beddilo booking id (so it is never
  booked twice), the price the guest agreed on Beddilo (after any offer) in
  `total_price`, and `[Beddilo BK-…]` with how it is paid in the notes. It shows a
  **Beddilo** badge on Bookings. Then it is acknowledged on Beddilo with the room.
- **No room free here** (the front desk sold it meanwhile): it is not booked and not
  acknowledged. Beddilo then texts and emails the owner to sort it out by hand.
- Bookings waiting for online payment on Beddilo are only taken in once paid.
- Not sent across: changing a Beddilo booking's dates or room here (cancel and
  rebook instead), check-in and check-out.

## Turning it on

1. **Database:** run `supabase/migrations/20261217120000_beddilo_connect.sql`
   (two new tables, `beddilo_links` and `beddilo_state`; nothing existing changes).
2. **On Beddilo**, signed in as AMP Lodge's owner:
   - Settings → Integrations → **Create API key**. Copy it (shown once).
   - Settings → Webhooks → **Add endpoint**:
     `https://amplodge.org/.netlify/functions/beddilo-webhook`, events *Booking
     created, Booking confirmed, Booking cancelled, Payment received*. Then
     **Signing secret** → Copy. (Optional: without it, bookings still arrive
     within 5 minutes.)
   - Make the room types match AMP's names (see above).
3. **On Netlify** (Site settings → Environment variables), then redeploy:
   - `BEDDILO_API_KEY` = the key
   - `BEDDILO_WEBHOOK_SECRET` = the signing secret
   - `BEDDILO_API_URL` only to point at another Beddilo (defaults to gh-hostels.com)
4. **Check:** Netlify doesn't let a scheduled function be called by URL on the
   live site (it answers 403), so wait for the next 5-minute run and read its
   report in Netlify's function log for beddilo-sync. Beddilo lists every
   calendar change under Settings → Integrations.
5. **Test** with one real booking far ahead on Beddilo (pay at the lodge): it
   should appear on Bookings with the Beddilo badge within seconds, and show as
   received on Beddilo. Cancel it here; it should be cancelled on Beddilo within
   5 minutes.
6. Only then, on Beddilo: Settings → Integrations → **Who decides which rooms are
   free** → *My own system*.

To turn it off, remove `BEDDILO_API_KEY` on Netlify (and switch Beddilo back to
*Beddilo*).
