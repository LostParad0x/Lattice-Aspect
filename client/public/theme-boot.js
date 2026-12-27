/*
  The saved theme before the first paint (Theme Studio, 2026-11-21). The page's stylesheets hold Signal, and the app's
  own script runs after the first frame, so a page whose saved theme is another one (a light one above all) would flash
  Signal's black first. This small script is loaded in <head>, before anything is drawn: it puts the last committed
  appearance this browser kept (localStorage aos.theme.boot, written by themes/runtime.ts) on <html>.

  It trusts nothing it reads: every name must be a --th-* property and every value plain (no url, no statement end, no
  expression), exactly the checks themes/boot.ts makes again when the app starts. ?theme=safe (or the safe appearance
  kept for this tab), ?identity=off and ?identity=<name> leave the page as the stylesheets have it: the app's boot
  decides those. It changes nothing saved and asks the service nothing.
*/
/* global URLSearchParams */
(function () {
  try {
    var q = new URLSearchParams(location.search);
    if (q.get('theme') === 'safe' || q.has('identity')) return;
    try {
      if (q.get('theme') !== 'saved' && sessionStorage.getItem('aos.theme.safe') === '1') return;
    } catch {
      /* no session storage: go on */
    }
    var text = localStorage.getItem('aos.theme.boot');
    if (!text) return;
    var c = JSON.parse(text);
    if (!c || c.v !== 1 || c.schema !== 1 || (c.kind !== 'dark' && c.kind !== 'light')) return;
    if (['signal', 'constellation', 'ember', 'none'].indexOf(c.motif) < 0 || (c.material !== 'glass' && c.material !== 'solid')) return;
    var vars = c.vars;
    if (!vars || typeof vars !== 'object') return;
    var names = Object.keys(vars);
    if (names.length < 20 || names.length > 600) return;
    var NAME = /^--th-[a-z0-9-]{1,60}$/;
    var UNSAFE = /[;{}<>\\]|url\(|@import|expression|javascript:/i;
    var i, v;
    for (i = 0; i < names.length; i++) {
      v = vars[names[i]];
      if (!NAME.test(names[i]) || typeof v !== 'string' || !v || v.length > 600 || UNSAFE.test(v)) return;
    }
    var root = document.documentElement;
    for (i = 0; i < names.length; i++) root.style.setProperty(names[i], vars[names[i]]);
    root.setAttribute('data-theme', c.kind);
    root.setAttribute('data-material', c.material);
    root.setAttribute('data-identity', c.motif);
    root.style.colorScheme = c.kind;
  } catch {
    /* no storage, or a damaged copy: the page paints Signal and the app's boot takes over */
  }
})();
