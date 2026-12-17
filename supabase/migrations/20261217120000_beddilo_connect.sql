-- Beddilo Connect: AMP Lodge's rooms and bookings in step with its listing on
-- Beddilo (gh-hostels.com), through Beddilo's Connect API.
--
-- 1. beddilo_links: one row per Beddilo booking taken into this system, with
--    the AMP booking it became. It is how a cancellation finds its way across in
--    either direction, and why a booking delivered twice is booked once.
-- 2. beddilo_state: small values the sync keeps between runs (the calendar last
--    sent to Beddilo, so only changed nights are sent again; the poll cursor).
--
-- Only the Netlify functions use these, with the service role. Nobody with the
-- public anon key can read or write them: RLS on, no policies, grants revoked.
-- Safe to run more than once.

create table if not exists public.beddilo_links (
  beddilo_booking_id uuid primary key,
  reference text not null,
  booking_id uuid references public.bookings(id) on delete set null,
  beddilo_status text not null,
  cancel_sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists beddilo_links_booking_idx on public.beddilo_links (booking_id);
comment on table public.beddilo_links is
  'Beddilo bookings taken into this system: the Beddilo booking, its reference and the AMP booking it became.';

create table if not exists public.beddilo_state (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
comment on table public.beddilo_state is
  'Values the Beddilo sync keeps between runs: the calendar last sent, the poll cursor.';

alter table public.beddilo_links enable row level security;
alter table public.beddilo_state enable row level security;
revoke all on public.beddilo_links from anon, authenticated;
revoke all on public.beddilo_state from anon, authenticated;

-- Staff may see which bookings came from Beddilo (read only).
drop policy if exists beddilo_links_staff_read on public.beddilo_links;
grant select on public.beddilo_links to authenticated;
create policy beddilo_links_staff_read on public.beddilo_links
  for select to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid()));
