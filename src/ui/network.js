'use strict';
// Who is using this page, and the Network section of Settings. Shares the page's
// globals with app.js. The backend enforces all of this; here it only decides what to show.

let me = null; // { username, admin, local }

function onAccess(msg) {
  me = msg.me;
  $('#version').textContent = `v${msg.version}`;
  $('#who').textContent = me.username;
  $('#who').classList.toggle('hidden', me.local); // at this computer there is no login to show
  $('#who').title = me.admin ? 'Logged in as an admin' : 'Logged in';
  $('#btnLogout').classList.toggle('hidden', me.local);
  for (const c of CHANNELS) {
    $(`#sLimit${c}Note`).textContent = me.admin ? '0–200, the level can never go above this' : 'You can lower this, but only an admin can raise it';
  }
  $('#network').classList.toggle('hidden', !msg.network);
  if (msg.network) renderNetwork(msg.network);
  if (state) render();
}

function renderNetwork(n) {
  $('#nEnabled').checked = n.enabled;
  $('#nEnabled').disabled = !me.local;
  $('#nHint').textContent = me.local ? '' : 'Can only be changed at the computer running OpenDGLE.';
  $('#nError').textContent = n.error ?? '';
  $('#nAddresses').textContent = n.addresses.join('\n');
  $('#nInfo').classList.toggle('hidden', !n.fingerprint);
  $('#nFingerprint').textContent = n.fingerprint ?? '';
  if (n.fingerprint && !n.addresses.length) $('#nAddresses').textContent = 'This computer is not connected to a network';

  const root = $('#userList');
  root.textContent = '';
  for (const u of n.users) root.appendChild(userRow(u));
}

function userRow(u) {
  const row = make('div', 'user');
  row.append(make('span', 'name', u.username));
  if (u.local) {
    row.append(make('span', 'dim small', 'This computer. Always an admin, no password, cannot be changed.'));
    return row;
  }
  const label = make('label', 'check');
  const admin = make('input');
  admin.type = 'checkbox';
  admin.checked = u.admin;
  admin.onchange = () => send('updateUser', { id: u.id, admin: admin.checked }).catch(() => { admin.checked = u.admin; });
  label.append(admin, make('span', '', 'Admin'));

  const change = make('button', 'ghost', 'Change password');
  const remove = make('button', 'ghost icon');
  remove.innerHTML = ICONS.delete;
  remove.title = 'Remove';
  remove.setAttribute('aria-label', `Remove ${u.username}`);
  remove.onclick = () => { if (confirm(`Remove the user "${u.username}"?`)) send('removeUser', { id: u.id }); };

  const form = make('form', 'user-password hidden');
  const input = make('input');
  Object.assign(input, { type: 'password', minLength: 8, maxLength: 200, required: true, autocomplete: 'new-password', placeholder: 'New password' });
  input.setAttribute('aria-label', `New password for ${u.username}`);
  form.append(input, make('button', '', 'Save'));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await send('updateUser', { id: u.id, password: input.value });
      toast(`Password changed for ${u.username}`);
    } catch { /* toast already shown */ }
  };
  change.onclick = () => { if (!form.classList.toggle('hidden')) input.focus(); };
  row.append(label, make('span', 'spacer'), change, remove, form);
  return row;
}

$('#nEnabled').onchange = (e) => send('setRemoteAccess', { enabled: e.target.checked }).catch(() => { e.target.checked = !e.target.checked; });

$('#userAdd').onsubmit = async (e) => {
  e.preventDefault();
  const username = $('#uName').value.trim();
  try {
    await send('addUser', { username, password: $('#uPassword').value, admin: $('#uAdmin').checked });
    e.target.reset();
    toast(`Added ${username}`);
  } catch { /* toast already shown */ }
};

$('#btnLogout').onclick = async () => {
  try { await fetch('/logout', { method: 'POST' }); } catch { /* reloading shows what is wrong */ }
  location.reload();
};
