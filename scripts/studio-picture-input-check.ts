/** Check an already running local ComfyUI through Studio with a temporary run store.
 *  tsx scripts/studio-picture-input-check.ts ADDRESS PICTURE [--strength 0.3] [--description "A watercolour harbour at dusk."]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { DEFAULT_PICTURE_STRENGTH } from '../shared/local-media-studio.js';
import { validStrength } from '../shared/studio-picture.js';
import { loopback, MediaGenerate } from '../server/local-media/generate.js';
import { MediaStudio, type StudioHost } from '../server/local-media/studio.js';
import { readPicture } from '../server/local-media/picture.js';
import type { ComfyInstall } from '../shared/local-media.js';

async function check() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { strength: { type: 'string' }, description: { type: 'string' } } });
  const [address, filename] = positionals;
  if (positionals.length !== 2 || !address || !filename) throw new Error('Usage: studio-picture-input-check.ts ADDRESS PICTURE [--strength 0.01-1] [--description "finished picture"]');
  const strength = values.strength === undefined ? DEFAULT_PICTURE_STRENGTH : Number(values.strength);
  if (!validStrength(strength)) throw new Error('Give a strength from 0.01 to 1 (for example, 0.6 for 60%).');
  const prompt = (values.description ?? 'A watercolour painting of a spaceship docked in a hangar.').trim();
  if (!prompt) throw new Error('Give a description of the finished picture.');
  const url = new URL(address);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || !url.port || [4871, 4875].includes(Number(url.port)) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Give the local HTTP address of ComfyUI, including its port.');
  const file = path.resolve(filename);
  const picture = readPicture(path.dirname(file), file);
  const port = Number(url.port);
  const paths = await loopback(port, '/internal/folder_paths', 'GET', undefined, 5000, 256 * 1024);
  const folders = !('error' in paths) && paths.status === 200 ? (paths.json as { checkpoints?: unknown })?.checkpoints : undefined;
  const root = Array.isArray(folders) && folders.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p))
    .map(p => path.resolve(p, '../..')).find(p => fs.existsSync(path.join(p, 'main.py')));
  if (!root) throw new Error('Could not locate local ComfyUI main.py from its checkpoint folders.');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-picture-check-'));
  // Only the run record is temporary. Studio reads this ComfyUI's input/output folders as it does in the app.
  const profile = '00000001';
  const install: ComfyInstall = { id: '00000002', kind: 'manual', folder: root, root, mainArg: 'main.py', python: '', pythonSha256: '', mainSha256: '', customNodes: [], modelPaths: [], readAt: new Date().toISOString() };
  const server = { name: 'Operator check', port, install };
  const host: StudioHost = {
    target: () => ({ kind: 'running', profile, name: server.name }), server: () => server, runKey: () => profile,
    startFor: async () => { throw new Error('Start ComfyUI before the check.'); }, settled: async () => {},
    install: () => install, profile: () => undefined, now: Date.now, closing: () => false,
  };
  const generate = new MediaGenerate({ dir: scratch, host: { ...host, servers: () => [{ ...server, id: profile }] } });
  const studio = new MediaStudio({ host, generate });
  const started = Date.now();
  try {
    const attempt = await studio.create({ recipe: 'z-image-turbo', values: { prompt, seed: 42, size: 'draft' }, strength }, picture);
    for (;;) {
      const item = studio.item(attempt.id);
      if (item?.state === 'failed' || item?.state === 'stopped') throw new Error(item.failure ?? item.detail ?? item.state);
      const run = generate.studioRuns().find(r => r.id === attempt.id && r.state === 'done');
      if (run) {
        const output = run.files.find(f => f.kind === 'image');
        if (!output) throw new Error('ComfyUI finished without a picture.');
        const query = new URLSearchParams({ filename: output.filename, subfolder: output.subfolder, type: output.type });
        if (item?.files.some(f => f.path === output.path && f.url)) console.log('Result file: ' + output.path);
        console.log('Finished in ' + ((Date.now() - started) / 1000).toFixed(1) + ' s. ' + url.origin + '/view?' + query);
        break;
      }
      if (Date.now() - started >= 285_000) {
        await studio.cancel(attempt.id);
        throw new Error('The check timed out and requested cancellation.');
      }
      await delay(250);
    }
  } finally {
    studio.shutdown();
    generate.shutdown();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
const deadline = setTimeout(() => { console.error('Five-minute hard time limit reached.'); process.exit(1); }, 300_000);
check().catch(e => { console.error(e.message); process.exitCode = 1; }).finally(() => clearTimeout(deadline));
