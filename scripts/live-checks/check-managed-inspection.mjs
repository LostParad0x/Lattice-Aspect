// Standalone browser regression. Run from the repository root with the light job lease.
// Mount the real follow panel with controllable reads. No service, provider or account is used.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const entry = `
  import { createRoot } from 'react-dom/client';
  import { flushSync } from 'react-dom';
  import Panel from './client/src/panels/ManagedPanels';

  const root = createRoot(document.querySelector('main'));
  window.pending = [];
  window.select = (id, view = 'changes', cwd = id, projectId = cwd) => {
    window.target = { id, cwd, projectId, title: id, provider: 'claude', execution: 'idle' };
    flushSync(() => root.render(<Panel params={{ view }} setParams={() => {}} visible context={{ mode: 'follow' }} />));
  };
  window.select('Lattice');
`;
const fixture = `
  const read = id => new Promise(resolve => window.pending.push({ id, resolve }));
  module.exports = {
    useHostWorkspaceId: () => 'host', useHostWorkspace: () => undefined, useFollowedTeammate: () => ({}),
    useTeam: () => ({}), useWorkspaces: () => window.target.id, providerName: () => 'Claude',
    useManaged: () => ({ data: { session: window.target, actions: [], events: [], requests: [] } }),
    managedApi: { evidence: read, requestHistory: read },
  };
`;
const bundle = await build({
  bundle: true, write: false, platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: entry },
  plugins: [{
    name: 'inspection-fixture',
    setup(builder) {
      builder.onResolve({ filter: /^(\.\.|@shared)/ }, args => args.importer.endsWith('ManagedPanels.tsx') ? { path: args.path, namespace: 'fixture' } : undefined);
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ loader: 'js', contents: fixture }));
    },
  }],
});

const browser = await chromium.launch({ channel: 'msedge' });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const pick = (...args) => page.evaluate(args => globalThis.select(...args), args);
  const submit = (name = 'Inspect current working tree') => page.getByRole('button', { name }).click();
  const finish = async (expected, data) => {
    const id = await page.evaluate(async data => {
      const pending = globalThis.pending.shift();
      pending.resolve(data);
      await new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)));
      return pending.id;
    }, data);
    assert.equal(id, expected);
  };
  const tree = label => ({ root: label, dirty: 1, files: [{ path: label + '.txt' }] });
  const content = () => page.locator('main').innerText();

  await submit();
  await finish('Lattice', tree('Lattice'));
  assert.match(await content(), /Lattice\.txt/);
  await pick('Harbor');
  assert.doesNotMatch(await content(), /Lattice\.txt/);
  await submit();
  await pick('Third');
  await finish('Harbor', tree('Harbor'));
  assert.doesNotMatch(await content(), /Harbor\.txt/);

  await submit();
  await finish('Third', tree('Third'));
  assert.match(await content(), /1 changed file\b/);
  await pick('Third', 'changes', 'NewFolder');
  assert.doesNotMatch(await content(), /Third\.txt/);
  await submit();
  await finish('Third', tree('NewFolder'));
  await pick('Third', 'changes', 'NewFolder', 'NewProject');
  assert.doesNotMatch(await content(), /NewFolder\.txt/);
  await submit();
  await finish('Third', { files: [], unavailable: 'No Git here' });
  assert.match(await content(), /Change count unavailable/);
  await submit();
  await finish('Third', { dirty: 2, files: [] });
  assert.match(await content(), /2 changed files/);

  await pick('Lattice', 'requests');
  await submit('Inspect older request history');
  await pick('Harbor', 'requests');
  await finish('Lattice', { hasEarlier: false, requests: [{ id: 'r1', title: 'Old receipt' }] });
  assert.doesNotMatch(await content(), /Old receipt/);
  assert(await page.getByRole('button', { name: 'Inspect older request history' }).isEnabled());
  assert.deepEqual(errors, []);
  console.log('Session, project, folder, late reads, count labels and request history passed.');
} finally {
  await browser.close();
}
