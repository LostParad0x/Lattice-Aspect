// Makes server/machines/engine-lock.json (2026-12-22, docs/SHARED-COMPUTE.md): everything the helper downloads to set up
// ComfyUI on a Linux computer, each file by its address, size and SHA-256, so what is installed there is what was tried here
// and the page can say how large it is before anything is downloaded.
//   node scripts/make-engine-lock.mjs <folder with ComfyUI's requirements.txt> [path to uv]
// It resolves with uv (nothing is installed) for Python 3.13 on x86-64 Linux with glibc 2.28 or later, once for AMD cards and
// once for NVIDIA cards. PyTorch's ROCm build asks for `rocm`, an umbrella with no wheel that names the kernels of every
// AMD card: its parts are named here instead, and the helper downloads only the ones for the card it finds.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile), dir = path.resolve(process.argv[2] ?? '.'), uv = process.argv[3] ?? 'uv';
const PINS = {
  comfy: { version: '0.49.0', commit: '81ede5430d11d1b4020e8bf0d84fbf990896696e', url: 'https://codeload.github.com/comfyanonymous/ComfyUI/tar.gz/81ede5430d11d1b4020e8bf0d84fbf990896696e', bytes: 13194937, sha256: '0ac4575f58f26ae2243329e38cc03bb96fbbbe27e3ad7c8e51a5ba2ead459aba' },
  uv: { version: '0.14.0', url: 'https://github.com/astral-sh/uv/releases/download/0.14.0/uv-x86_64-unknown-linux-musl.tar.gz', bytes: 19079478, sha256: 'faea6f7a44be208b108a0356a889cad02491e558920276c8622cf8c9d2caca08' },
  python: '3.13',
};
const ROCM = '10.2.0', GFX = ['900', '906', '908', '90a', '942', '950', '1010', '1011', '1012', '1030', '1031', '1032', '1033', '1034', '1035', '1036', '1100', '1101', '1102', '1103', '1150', '1151', '1152', '1153', '1200', '1201', '1250'];
const BUILDS = { amd: { index: 'rocm10.2', torch: '2.16.0+rocm10.2' }, nvidia: { index: 'cu134', torch: '2.16.0+cu134' } };

/** How well a wheel fits CPython 3.13 on x86-64 Linux with glibc 2.28; 0: it does not. */
export function fits(file) {
  const m = /-([^-]+)-([^-]+)-([^-]+)\.whl$/.exec(decodeURIComponent(file)); if (!m) return 0;
  const [, py, abi, plat] = m, pys = py.split('.'), abis = abi.split('.');
  const p = abis.includes('cp313') && pys.includes('cp313') ? 300 : abis.includes('abi3') && pys.some((x) => /^cp3(\d+)$/.test(x) && Number(x.slice(3)) <= 13) ? 200 : abis.includes('none') && pys.some((x) => x === 'py3' || x === 'cp313' || x === 'py313') ? 100 : 0;
  const glibc = plat.split('.').map((x) => (x === 'any' ? 1 : x === 'linux_x86_64' ? 2 : /^manylinux(1|2010|2014)_x86_64$/.test(x) ? 17 : Number(/^manylinux_2_(\d+)_x86_64$/.exec(x)?.[1] ?? 0))).filter((n) => n && n <= 28);
  return p && glibc.length ? p + Math.max(...glibc) : 0;
}
/** The packages of a pylock.toml as uv writes it: one matching wheel each. */
export function packagesOf(toml) {
  return toml.split(/^\[\[packages\]\]$/m).slice(1).map((b) => {
    const name = /^name = "([^"]+)"/m.exec(b)[1], version = /^version = "([^"]+)"/m.exec(b)?.[1];
    const wheels = [...b.matchAll(/\{[^{}]*url = "([^"]+\.whl)"[^{}]*?(?:size = (\d+))?[^{}]*hashes = \{ sha256 = "([0-9a-f]{64})" \}/g)].map(([all, url, , sha256]) => ({ url, bytes: Number(/size = (\d+)/.exec(all)?.[1] ?? 0), sha256, fit: fits(url.split('/').pop()) }));
    const best = wheels.filter((w) => w.fit).sort((a, z) => z.fit - a.fit)[0];
    if (!best) throw Error(`${name} ${version} has no wheel that fits`);
    return { name, version, url: best.url, bytes: best.bytes, sha256: best.sha256 };
  });
}
async function build(kind) {
  const b = BUILDS[kind], base = fs.readFileSync(path.join(dir, 'requirements.txt'), 'utf8'), work = fs.mkdtempSync(path.join(dir, `${kind}-`)), at = (f) => path.join(work, f);
  const pi = fs.readFileSync(path.join(dir, 'rocm-parts.txt'), 'utf8').trim().split(/\s+/);
  const extra = kind === 'amd' ? ['rocm-sdk-core', 'rocm-sdk-libraries', ...GFX.map((g) => `rocm-sdk-device-gfx${g}`).filter((n) => pi.includes(n))].map((n) => `${n}==${ROCM}`) : [];
  fs.writeFileSync(at('in.txt'), [base, `torch==${b.torch}`, ...extra, ''].join('\n'));
  fs.writeFileSync(at('over.txt'), "rocm ; sys_platform == 'never'\n");
  const common = ['--python-version', PINS.python, '--python-platform', 'x86_64-manylinux_2_28', '--only-binary', ':all:', '--index-strategy', 'unsafe-best-match', '--index-url', `https://download.pytorch.org/whl/${b.index}`, '--extra-index-url', 'https://pypi.org/simple', '-q'];
  const compile = (...args) => run(uv, ['pip', 'compile', ...args, ...common], { timeout: 100_000, maxBuffer: 32 * 1024 * 1024 });
  // the versions first, then each one's files: asked for together, uv reads every candidate's files and takes minutes
  await compile(at('in.txt'), '--override', at('over.txt'), '--no-annotate', '--no-header', '-o', at('pins.txt'));
  await compile(at('pins.txt'), '--no-deps', '--format', 'pylock.toml', '-o', at('pylock.toml'));
  const packages = packagesOf(fs.readFileSync(at('pylock.toml'), 'utf8'));
  // PyTorch's own index gives no size, so each of those is asked for it
  await Promise.all(packages.filter((p) => !p.bytes).map(async (p) => { const r = await fetch(p.url, { method: 'HEAD', signal: AbortSignal.timeout(30_000) }); p.bytes = Number(r.headers.get('content-length')); if (!r.ok || !p.bytes) throw Error(`${p.name}: no size (${r.status})`); }));
  fs.rmSync(work, { recursive: true });
  return packages.sort((a, z) => a.name.localeCompare(z.name));
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [amd, nvidia] = await Promise.all([build('amd'), build('nvidia')]), out = { ...PINS, builds: { amd, nvidia } };
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'machines', 'engine-lock.json');
  fs.writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  for (const [k, list] of Object.entries(out.builds)) { const gfx = list.filter((p) => p.name.includes('-device-')), rest = list.filter((p) => !p.name.includes('-device-')); process.stdout.write(`${k}: ${list.length} packages, ${(rest.reduce((n, p) => n + p.bytes, 0) / 1e9).toFixed(2)} GB${gfx.length ? ` and ${gfx.map((p) => `${p.name.replace(/.*gfx/, '')}:${Math.round(p.bytes / 1e6)}`).join(' ')} MB a card` : ''}\n`); }
}
