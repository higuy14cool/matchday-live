# Sync across devices (the free GitHub Pages copy)

On `https://higuy14cool.github.io/matchday-live/` the app runs entirely in the
browser, so by itself it only sees the data in that one browser. Turning on sync
gives every device one shared copy: sign in with the same account on the iPad and
on the computer and both show the same tournaments, teams, games and scores.

Viewers stay read-only; only an admin can create or change anything.

## One-time setup (about five minutes, free)

1. Make a free project at <https://supabase.com> (any name, any region near you).
2. In the project, open **SQL Editor → New query**, paste this and press **Run**:

   ```sql
   create table if not exists public.matchday_rooms (
     room text primary key,
     rev bigint not null default 1,
     payload text not null,
     updated_at timestamptz not null default now()
   );

   alter table public.matchday_rooms enable row level security;

   create policy "matchday anon read"  on public.matchday_rooms for select using (true);
   create policy "matchday anon write" on public.matchday_rooms for insert with check (true);
   create policy "matchday anon edit"  on public.matchday_rooms for update using (true) with check (true);
   ```

3. Open **Project Settings → API** and copy two values:
   * **Project URL** — looks like `https://abcdefgh.supabase.co`
   * **anon public** key — the long one starting with `eyJ`
4. Put them into the live page in one of two ways:
   * **Once, in the code (best):** edit `docs/js/local/sync-config.js` and set
     `url` and `key`. Every device that opens the page then syncs with no typing
     at all, and whoever signs in — admin or viewer — sees the league.
   * **Per device:** open **Accounts → Sync across devices**, paste the two
     values, press **Save the database**, then **Turn on sync**.

That is all. From then on, any change made on one device reaches the others
within about five seconds, and a new device fills itself in as soon as the login
page opens.

## What travels and what does not

* Tournaments, teams, games, scores, clock, referee calls and accounts travel.
* Video recordings stay on the device that filmed them (they are large files);
  they are not part of the synced data.
* The admin's live camera does not travel through this shared database. To watch
  a live game on another device, use the server edition (see the README), which
  sends the video between devices directly.
* Edits are last-write-wins on the whole league. If two admins score at the same
  moment on two devices, the later save wins; use one scoring device at a time.

## A note on privacy

The row is encrypted with a key built into the page, so casual browsing of the
database shows nothing readable. It is not a bank vault: someone who reads the
page source and the key could decrypt it. This is a small private league app, so
that is the intended trade-off. Never put anything sensitive in team names.

## If it says the key was refused

The **anon public** key was copied wrong, or the project URL points at a
different project. Copy both again from **Project Settings → API**.
