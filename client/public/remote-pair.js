// The remote door's pairing page (2026-10-22, docs/REMOTE-COMPANION.md): asks the PC to pair this device, shows the code
// to approve there, and waits for the approval. The claim secret stays in this page's memory; the device cookie is set by
// the PC's answer (HttpOnly), never by this script.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var pairing = null;
  var timer = 0;
  var deadline = 0;

  function show(id) {
    ['start', 'code', 'done'].forEach(function (s) { $(s).hidden = s !== id; });
  }
  function error(text) {
    $('error').textContent = text || '';
    $('error').hidden = !text;
  }
  function finish(title, text) {
    clearTimeout(timer);
    pairing = null;
    $('done-title').textContent = title;
    $('done-text').textContent = text;
    show('done');
  }
  async function json(res) {
    try { return await res.json(); } catch { return {}; }
  }
  // Where the device goes once paired: back to the touch view when that is what it opened (2026-11-20), else the workspace.
  function home() {
    return /^\/touch(\/|\.html$|$)/.test(location.pathname) ? '/touch' : '/';
  }
  // The touch view keeps a draft, queued files and the lists it last fetched on the device (client/src/touch/capture.ts,
  // TOUCH_STORAGE_PREFIX and TOUCH_DB). A device the PC answers as unpaired (revoked, or its pairing lapsed) forgets them
  // here, so a device revoked while the touch view was closed is cleared at its next visit.
  function forgetTouchData() {
    try {
      for (var i = localStorage.length - 1; i >= 0; i--) {
        var k = localStorage.key(i);
        if (k && k.indexOf('aos-touch:') === 0) localStorage.removeItem(k);
      }
    } catch { /* storage refused: nothing kept there */ }
    try { indexedDB.deleteDatabase('aos-touch'); } catch { /* none kept */ }
  }

  // A device that is paired already goes on to the app. (Opened from a link on another site, the browser holds the
  // SameSite=Strict cookie back from that first page, but sends it with this page's own requests.)
  async function begin() {
    try {
      var res = await fetch('/api/health', { credentials: 'same-origin', cache: 'no-store' });
      if (res.ok) {
        var last = 0;
        try { last = Number(sessionStorage.getItem('aos-pair-reload') || 0); sessionStorage.setItem('aos-pair-reload', String(Date.now())); } catch { last = 0; }
        if (Date.now() - last > 10000) { location.replace(home()); return; }
      } else if (res.status === 401) {
        forgetTouchData();
      } else if (res.status === 503 || res.status === 403) {
        error((await json(res)).error || 'This device cannot reach Lattice Aspect right now.');
      }
    } catch {
      error('Lattice Aspect cannot be reached right now.');
    }
    show('start');
  }

  async function poll() {
    if (!pairing) return;
    try {
      var res = await fetch('/api/remote/claim/' + encodeURIComponent(pairing.id), { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Agentic-OS-Claim': pairing.secret } });
      var data = await json(res);
      if (res.ok && data.state === 'approved') {
        pairing = null;
        $('wait-text').textContent = 'Approved. Opening Lattice Aspect…';
        try { sessionStorage.removeItem('aos-pair-reload'); } catch { /* nothing to clear */ }
        location.replace(home());
        return;
      }
      if (res.ok && data.state === 'denied') return finish('Not paired', 'The request was denied on the PC.');
      if (res.ok && data.state === 'expired') return finish('The code expired', 'A code lasts ten minutes. Start again for a new one.');
      if (res.status === 503) return finish('Remote access is off', 'Remote access was turned off on the PC.');
      if (!res.ok && res.status < 500) return finish('Not paired', data.error || 'This pairing request is no longer valid.');
    } catch {
      // a moment without a connection: keep waiting
    }
    if (Date.now() > deadline + 120000) return finish('The code expired', 'A code lasts ten minutes. Start again for a new one.');
    timer = setTimeout(poll, 2000);
  }

  $('form').addEventListener('submit', async function (e) {
    e.preventDefault();
    error('');
    var name = $('name').value.trim();
    if (!name) return;
    $('pair').disabled = true;
    try {
      var res = await fetch('/api/remote/pair', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) });
      var data = await json(res);
      if (!res.ok) {
        error(data.error || 'Pairing was refused (' + res.status + ').');
        return;
      }
      pairing = { id: data.pairingId, secret: data.claimSecret };
      deadline = Date.parse(data.expiresAt) || Date.now() + 600000;
      $('code-text').textContent = data.code;
      $('wait-text').textContent = 'Waiting for approval on the PC…';
      show('code');
      poll();
    } catch {
      error('Lattice Aspect cannot be reached right now.');
    } finally {
      $('pair').disabled = false;
    }
  });
  $('again').addEventListener('click', function () {
    error('');
    show('start');
  });

  show('start');
  begin();
})();
