import { api, getUser } from '../api.js';
import { esc, fmtDate } from '../util.js';
import { toast, confirmDialog, errorHTML } from '../ui.js';
import { status, enable, disable, prettyCode, newCode, push } from '../local/sync.js';
import { SYNC } from '../local/sync-config.js';

function syncPanelHTML() {
  const st = status();
  if (st.on) {
    const when = st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleTimeString() : 'waiting';
    return `
      <p class="tiny muted">Enter this code on your other device (Accounts → Sync across devices → Join) and it will show the same tournaments and games.</p>
      <div class="row" style="align-items:center;gap:10px;flex-wrap:wrap">
        <code id="sync-code" style="font-size:18px;letter-spacing:2px">${esc(prettyCode(st.code))}</code>
        <button class="btn btn-sm btn-ghost" id="sync-copy" type="button">Copy code</button>
        <button class="btn btn-sm btn-ghost" id="sync-now" type="button">Sync now</button>
        <button class="btn btn-sm btn-ghost" id="sync-off" type="button">Turn off</button>
      </div>
      <p class="tiny ${st.error ? '' : 'muted'}" id="sync-status">${st.error ? esc(st.error) : `Last sync ${esc(when)} — checks every 5 seconds`}</p>`;
  }
  return `
    <p class="tiny muted">With sync on, a game made on this device shows up on every device that enters the same code. The cloud copy is encrypted with the code, so only people holding it can read the games.</p>
    ${SYNC.url ? '' : `
      <label class="field"><span>Database address</span><input id="sync-url" placeholder="https://xxxx.supabase.co" /></label>
      <label class="field"><span>Database anon key</span><input id="sync-key" placeholder="eyJhbGciOi..." /></label>`}
    <div class="row" style="gap:8px;flex-wrap:wrap">
      <button class="btn btn-primary" id="sync-start" type="button">Start a new code</button>
    </div>
    <label class="field"><span>Or join an existing code</span><input id="sync-join-code" placeholder="ABCD-EFGH-IJKL-MNOP" autocapitalize="characters" /></label>
    <button class="btn btn-ghost" id="sync-join" type="button">Join with this code</button>
    <p class="tiny ${st.error ? '' : 'muted'}" id="sync-status">${st.error ? esc(st.error) : 'Sync is off on this device.'}</p>`;
}

function wireSync(app) {
  const panel = app.querySelector('#sync-panel');
  if (!panel) return;
  const redraw = () => { panel.innerHTML = syncPanelHTML(); bind(); };

  const say = text => {
    const el = panel.querySelector('#sync-status');
    if (el) el.textContent = text;
  };
  const fields = () => ({
    url: panel.querySelector('#sync-url')?.value || SYNC.url,
    key: panel.querySelector('#sync-key')?.value || SYNC.key
  });

  function bind() {
    panel.querySelector('#sync-start')?.addEventListener('click', async () => {
      const { url, key } = fields();
      if (!url || !key) return say('Fill in the database address and key first');
      const code = newCode();
      try {
        await enable({ url, key, code });
        redraw();
        await navigator.clipboard?.writeText(prettyCode(code)).catch(() => {});
        toast('Sync is on — the code is copied');
      } catch (err) {
        say(err.message);
      }
    });

    panel.querySelector('#sync-join')?.addEventListener('click', async () => {
      const code = panel.querySelector('#sync-join-code')?.value || '';
      const { url, key } = fields();
      if (!code.trim()) return say('Type the code from the other device');
      if (!url || !key) return say('Fill in the database address and key first');
      try {
        await enable({ url, key, code });
        redraw();
        toast('Joined — your games are here');
      } catch (err) {
        say(err.message);
      }
    });

    panel.querySelector('#sync-copy')?.addEventListener('click', async () => {
      await navigator.clipboard?.writeText(prettyCode(status().code)).catch(() => {});
      toast('Code copied');
    });

    panel.querySelector('#sync-now')?.addEventListener('click', async () => {
      try {
        await push();
        say('Pushed just now');
      } catch (err) {
        say(err.message);
      }
    });

    panel.querySelector('#sync-off')?.addEventListener('click', () => {
      disable();
      redraw();
      toast('Sync is off on this device');
    });
  }

  redraw();
}

/** Admin-only page: hand out viewer or admin accounts, remove them. */
export async function renderUsers(app) {
  let data;
  try {
    data = await api.users.list();
  } catch (err) {
    app.innerHTML = errorHTML(err.message, '#/');
    return null;
  }

  const me = getUser();
  const rows = data.users
    .slice()
    .sort((a, b) => (a.role === b.role ? a.username.localeCompare(b.username) : a.role === 'admin' ? -1 : 1))
    .map(user => `
      <tr>
        <td><b>${esc(user.username)}</b>${user.id === me.id ? ' <span class="tiny muted">(you)</span>' : ''}</td>
        <td><span class="role-pill ${user.role}">${esc(user.role)}</span></td>
        <td class="tiny muted">${esc(fmtDate(user.createdAt))}</td>
        <td style="text-align:right">
          ${user.id === me.id ? '' : `<button class="btn btn-sm btn-ghost" data-remove="${esc(user.id)}" data-name="${esc(user.username)}">Delete</button>`}
        </td>
      </tr>`)
    .join('');

  app.innerHTML = `
    <div class="page-head">
      <div>
        <h1>Accounts</h1>
        <div class="page-sub">Admins run the tournaments. Viewers can watch everything but change nothing.</div>
      </div>
    </div>
    <div class="tour-layout">
      <section class="panel">
        <div class="panel-head"><span class="panel-title">Everyone who can sign in</span><span class="tiny muted">${data.users.length} account${data.users.length === 1 ? '' : 's'}</span></div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Username</th><th>Role</th><th>Added</th><th></th></tr></thead>
            <tbody>${rows || '<tr><td colspan="4" class="tiny muted">No accounts yet.</td></tr>'}</tbody>
          </table>
        </div>
      </section>
      <div>
        <section class="panel">
          <div class="panel-head"><span class="panel-title">New account</span></div>
          <div class="panel-body">
            <form class="stack" id="new-user">
              <label class="field"><span>Username</span><input name="username" autocomplete="off" required placeholder="e.g. grandma" /></label>
              <label class="field"><span>Password</span><input name="password" type="text" autocomplete="off" required minlength="6" placeholder="at least 6 characters" /></label>
              <label class="field"><span>Role</span>
                <select name="role">
                  <option value="viewer">Viewer — watch only</option>
                  <option value="admin">Admin — full control</option>
                </select>
              </label>
              <button class="btn btn-primary" type="submit">Create account</button>
              <p class="tiny muted">Give the person this username and password so they can sign in on their own device.</p>
            </form>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><span class="panel-title">Your password</span></div>
          <div class="panel-body">
            <form class="stack" id="change-password">
              <label class="field"><span>Current password</span><input name="current" type="password" autocomplete="current-password" required /></label>
              <label class="field"><span>New password</span><input name="password" type="password" autocomplete="new-password" required minlength="6" /></label>
              <button class="btn btn-ghost" type="submit">Update password</button>
            </form>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><span class="panel-title">Backup &amp; restore</span></div>
          <div class="panel-body stack">
            <p class="tiny muted">A backup is one file holding every tournament, team, game and account. Keep it somewhere safe, and load it here on any device or host to bring everything back.</p>
            <div class="row">
              <button class="btn btn-ghost" id="backup-download" type="button">\u2b07 Download backup</button>
              <label class="btn btn-ghost" for="backup-file">\u2b06 Restore from file</label>
              <input id="backup-file" type="file" accept="application/json,.json" hidden />
            </div>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><span class="panel-title">Sync across devices</span></div>
          <div class="panel-body stack" id="sync-panel"></div>
        </section>
      </div>
    </div>`;

  wireSync(app);

  const newForm = app.querySelector('#new-user');
  newForm.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = newForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const body = Object.fromEntries(new FormData(newForm).entries());
      const res = await api.users.create(body);
      toast(`${res.user.username} can sign in as ${res.user.role}`);
      await renderUsers(app);
    } catch (err) {
      toast(err.message, 'error');
      btn.disabled = false;
    }
  });

  const pwForm = app.querySelector('#change-password');
  pwForm.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const { current, password } = Object.fromEntries(new FormData(pwForm).entries());
      await api.users.setPassword(current, password);
      toast('Password updated');
      pwForm.reset();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  app.querySelector('#backup-download').addEventListener('click', async () => {
    try {
      const res = await api.backup.get();
      const blob = new Blob([JSON.stringify(res, null, 1)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `matchday-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('Backup downloaded — keep the file somewhere safe');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  const backupFile = app.querySelector('#backup-file');
  backupFile.addEventListener('change', async () => {
    const file = backupFile.files && backupFile.files[0];
    backupFile.value = '';
    if (!file) return;
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      toast('That file is not a Matchday backup', 'error');
      return;
    }
    const data = parsed && parsed.data ? parsed.data : parsed;
    const ok = await confirmDialog({
      title: 'Restore this backup?',
      message: 'Every tournament, team, game and account will be replaced by the ones in the file. Download a backup first if you are not sure.',
      confirmLabel: 'Replace everything'
    });
    if (!ok) return;
    try {
      const res = await api.backup.restore(data);
      toast(`Restored ${res.tournaments} tournaments, ${res.teams} teams, ${res.games} games, ${res.users} accounts`);
      setTimeout(() => location.reload(), 1200);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  app.querySelectorAll('[data-remove]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Delete account',
        message: `${btn.dataset.name} will no longer be able to sign in.`,
        confirmLabel: 'Delete account'
      });
      if (!ok) return;
      try {
        await api.users.remove(btn.dataset.remove);
        toast('Account deleted');
        await renderUsers(app);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  return null;
}
