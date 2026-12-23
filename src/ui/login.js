'use strict';
// The login page other devices get before anything else.

const byId = (id) => document.getElementById(id);

byId('login').onsubmit = async (e) => {
  e.preventDefault();
  byId('submit').disabled = true;
  byId('error').textContent = '';
  let error = 'OpenDGLE is not answering';
  try {
    const res = await fetch('/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: byId('username').value, password: byId('password').value }),
    });
    if (res.ok) { location.reload(); return; }
    ({ error } = await res.json());
  } catch { /* keep the message above */ }
  byId('error').textContent = error;
  byId('submit').disabled = false;
  byId('password').select();
};
