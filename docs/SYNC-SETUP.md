# Sync across devices (GitHub Pages edition)

The static edition keeps its database in the browser. To show the same games on
an iPad and a computer it needs one small free database to write into. The page
talks to it through Supabase's REST API, and everything it stores there is
encrypted with your sync code.

## One-time setup (about 5 minutes)

1. Open <https://supabase.com> → **Start your project** → sign in with GitHub.
   No card is needed.
2. **New project** → give it any name → wait for it to finish building.
3. Open **SQL Editor** → **New query** → paste the SQL below → **Run**.
4. Open **Project Settings → API** and copy two values:
   - **Project URL** (looks like `https://abcdwxyz.supabase.co`)
   - **anon public** key (the long `eyJ...` string)

Paste both into the app once: **Accounts → Sync across devices** (the page
offers the two fields until the address is built into the page), then press
**Start a new code**. The code that appears is the only thing your other
devices need: **Accounts → Sync across devices → Join with this code**.

## The SQL

```sql
create table if not exists public.matchday_rooms (
  room text primary key,
  rev bigint not null default 1,
  payload text not null,
  updated_at timestamptz not null default now()
);

alter table public.matchday_rooms enable row level security;

create policy "matchday read"   on public.matchday_rooms for select to anon using (true);
create policy "matchday insert" on public.matchday_rooms for insert to anon with check (true);
create policy "matchday update" on public.matchday_rooms for update to anon using (true) with check (true);
```

## How it works

- The sync code (20 letters and digits) is turned into an AES-GCM key with
  PBKDF2. The row in the database holds base64 ciphertext only, so a stranger
  reading the table learns nothing, and nobody can join without the code.
- Every change is pushed about a second after it happens; every device checks
  for changes every 5 seconds, so the other device updates on its own.
- The newest write wins for the whole database. Two admins scoring the same
  game on two devices at the same second is the only way to lose a change, so
  keep scoring on one device and let the others watch.
- Sync does not make the devices *live*: video and the running clock are still
  sent the hosted way (embedded stream, or the server edition). Tournament
  data, teams, games and results do follow the account everywhere.

## Where the settings live

- The database address and key can be built into the page in
  `docs/js/local/sync-config.js`, which leaves only the code to type.
- Until then they are typed once per device on the Accounts page and kept in
  that browser.
- The code and its derived key live in `localStorage` (`matchday.sync.v1`) per
  browser, so a new device has to be given the code once.
