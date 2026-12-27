// Standalone browser regression. Run from the repository root with the light job lease.
// No service or profile is used. Headless Edge normally hides the very scrollbars under test.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

const browser = await chromium.launch({ channel: 'msedge', args: ['--force-device-scale-factor=1.25'], ignoreDefaultArgs: ['--hide-scrollbars'] });
try {
  const page = await browser.newPage({ offline: true, viewport: null });
  await page.setContent('<main style="display:flex;position:absolute;top:0;left:0"><div class="sw-dock-viewport"><div style="width:100%;height:100%"></div></div></main>');
  await page.addScriptTag({ path: 'node_modules/dockview-core/dist/dockview-core.js' });
  await page.addStyleTag({ path: 'client/src/styles/spatial.css' });
  const result = await page.evaluate(async () => {
    const { document, devicePixelRatio } = globalThis;
    const frame = () => new Promise(resolve => globalThis.requestAnimationFrame(resolve));
    const box = document.querySelector('main'), viewport = box.firstElementChild;
    // Same measuring element, percentage geometry and integer renderer as DockviewReact in DockHost.
    const dock = globalThis['dockview-core'].createDockview(viewport.firstElementChild, {
      className: 'sw-dockview',
      createComponent: () => ({ element: document.createElement('div'), init() {} }),
    });
    dock.addPanel({ id: 'one', component: 'one' });
    if (devicePixelRatio !== 1.25) throw Error('The test needs a 1.25 display scale');
    const sizes = [];
    for (const [width, height] of [[945, 610], [945.2, 609.6], [944.6, 610.2], [945.6, 609.6]]) {
      box.style.width = width + 'px';
      box.style.height = height + 'px';
      for (let i = 0; i < 5; i++) await frame();
      const frames = new Set();
      for (let i = 0; i < 16; i++) {
        await frame();
        const panel = viewport.querySelector('.dv-groupview').getBoundingClientRect();
        frames.add([viewport.clientWidth, viewport.clientHeight, panel.width, panel.height].join('/'));
      }
      sizes.push({ width, height, frames: [...frames], dx: viewport.scrollWidth - viewport.clientWidth, dy: viewport.scrollHeight - viewport.clientHeight });
    }
    viewport.style.setProperty('--sw-dock-min-width', '1150px');
    viewport.style.setProperty('--sw-dock-min-height', '800px');
    for (let i = 0; i < 5; i++) await frame();
    viewport.scrollTo(viewport.scrollWidth, viewport.scrollHeight);
    const scroll = [viewport.scrollLeft, viewport.scrollTop];
    dock.dispose();
    return { sizes, scroll };
  });
  for (const size of result.sizes) {
    assert.equal(size.frames.length, 1, 'Dock oscillated at ' + JSON.stringify(size));
    assert.equal(size.dx + size.dy, 0, 'Spurious scrollbars at ' + JSON.stringify(size));
  }
  assert(result.scroll.every(offset => offset > 150), 'Oversized splits must remain reachable on both axes');
  console.log('Stable dock at 125% zoom. Oversized layout scrolled', result.scroll);
} finally {
  await browser.close();
}
