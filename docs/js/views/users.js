import { api, getUser } from '../api.js';
import { esc, fmtDate } from '../util.js';
import { toast, confirmDialog, errorHTML } from '../ui.js';
import { status, configure } from '../local/sync.js';

function syncPanelHTML() {
  const st = status();
  if (!st.ready) {
    return `
      <p class="tiny muted">Once the shared database is set up (see <code>docs/SYNC-SETUP.md</code>, about five minutes), the same account shows the same tournaments, games and scores on every device: sign in on the iPad, sign in on the computer, same data.</p>
      <label class="field"><span>Database address</span><input id="sync-url" placeholder="https://xxxx.supabase.co" /></label>
      <label class="field"><span>Database anon key</span><input id="sync-key" placeholder="eyJhbGciOi..." /></label>
      <button class="btn btn-primary" id="sync-save" type="button">Save the database</button>
      <div id="sync-turn-on"></div>
      <p class="tiny muted" id="sync-status">Sync is off on this device.</p>`;
  }
  const when = st.lastSyncAt ? new Date(st.lastSyncAt).toLocaleTimeString() : 'waiting';
  return `
    <p class="tiny muted">Every device that signs in as the same account shows the same tournaments, teams and games. Changes reach the other device in a few seconds.</p>
    <p class="tiny ${st.error ? '' : 'muted'}" id="sync-status">${
      st.error ? esc(st.error) : st.on ? `On — last check ${esc(when)}` : 'Shared database ready — this device will catch up in a moment.'
    }</p>`;
}

function wireSync(app) {
  const panel = app.querySelector('#sync-panel');
  if (!panel) return;
  const redraw = () => { panel.innerHTML = syncPanelHTML(); bind(); };

  const say = text => {
    const el = panel.querySelector('#sync-status');
    if (el) el.textContent = text;
  };

  function bind() {
    panel.querySelector('#sync-save')?.addEventListener('click', () => {
      const url = panel.querySelector('#sync-url')?.value || '';
      const key = panel.querySelector('#sync-key')?.value || '';
      if (!url.trim() || !key.trim()) return say('Fill in both the address and the key');
      if (!configure({ url, key })) return say('That address does not look like a web address');
      const box = panel.querySelector('#sync-turn-on');
      if (box) {
        box.innerHTML = `
          <label class="field"><span>Your password, to turn sync on now</span><input id="sync-pass" type="password" autocomplete="current-password" /></label>
          <button class="btn btn-primary" id="sync-go" type="button">Turn on sync</button>`;
        box.querySelector('#sync-go').addEventListener('click', async () => {
          const password = box.querySelector('#sync-pass').value;
          if (!password) return say('Enter your password');
          box.querySelector('#sync-go').disabled = true;
          try {
            const me = await api.me();
            const username = me?.user?.username || me?.username;
            if (!username) throw new Error('Sign in again, then turn sync on');
            await api.login(username, password);
            redraw();
            toast('Sync is on for this account');
          } catch (err) {
            box.querySelector('#sync-go').disabled = false;
            say(err.message);
          }
        });
      }
      say('Database saved — enter your password to turn sync on now, or sign out and back in.');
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
