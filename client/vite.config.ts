import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

/**
 * pdf.js's data files (character maps, standard fonts, image decoders and colour profiles), served under /pdfjs/ with
 * their own names, because pdf.js asks for them by name (client/src/panels/preview/pdf.ts). The scripting engine is
 * left out: the Media panel never runs a PDF's scripts.
 */
function pdfjsData(): Plugin {
  const dist = path.resolve(root, 'node_modules/pdfjs-dist');
  const dirs = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
  // a plain file name (never "." or ".."), and not the scripting engine
  const keep = (dir: string, name: string) => dirs.includes(dir) && /^\w[\w.-]*$/.test(name) && !name.startsWith('quickjs');
  return {
    name: 'aos-pdfjs-data',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const [dir = '', name = '', ...rest] = (req.url ?? '').split('?')[0]!.replace(/^\/+/, '').split('/');
        const file = path.join(dist, dir, name);
        if (rest.length || !keep(dir, name) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return next();
        res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream');
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const dir of dirs) for (const name of fs.readdirSync(path.join(dist, dir))) if (keep(dir, name)) this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: fs.readFileSync(path.join(dist, dir, name)) });
      // pdf.js's own licence goes with the build (the bundled script loses its notice)
      this.emitFile({ type: 'asset', fileName: 'pdfjs/LICENSE', source: fs.readFileSync(path.join(dist, 'LICENSE')) });
    },
  };
}

/**
 * The folders the dev server may serve: the client itself, the shared code it imports and the installed packages (and
 * where they really are, when node_modules is a link, as in a worktree). Never the repository root.
 */
export function devServedFolders(): string[] {
  const modules = path.resolve(root, 'node_modules');
  let real = modules;
  try { real = fs.realpathSync.native(modules); } catch { /* not installed yet */ }
  return [...new Set([here, path.resolve(root, 'shared'), modules, real])];
}

/**
 * What the dev server refuses even inside those folders: Vite's own list, any key file, and the data folder (the
 * repository's, and AGENTIC_OS_DATA when it names another). By its absolute path rather than "**\/data/**", which would
 * refuse every file of a checkout that happens to sit under a folder named data.
 */
export function devDenied(env: NodeJS.ProcessEnv = process.env): string[] {
  const data = [path.resolve(root, 'data'), ...(env.AGENTIC_OS_DATA ? [path.resolve(env.AGENTIC_OS_DATA)] : [])];
  return ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/*.key', ...data.map((d) => `${d.replace(/\\/g, '/')}/**`)];
}

/**
 * The build's stamp (Issues and Releases A2, shared/build-identity.ts): fixed by release.mjs before anything is compiled,
 * from the frozen source, the toolchain and the build time, and handed in as AOS_BUILD_STAMP. Compiled into the page so
 * the page can tell when it is not the build the service runs. Empty in a page not built by release.mjs (the dev server).
 */
export function buildStamp(env: NodeJS.ProcessEnv = process.env): string {
  const stamp = env.AOS_BUILD_STAMP ?? '';
  return /^[0-9a-f]{64}$/.test(stamp) ? stamp : '';
}

export default defineConfig({
  root: here,
  plugins: [react(), pdfjsData()],
  define: {
    __AOS_BUILD_STAMP__: JSON.stringify(buildStamp()),
    __LATTICE_VERSION__: JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version),
  },
  resolve: {
    alias: {
      '@shared': path.resolve(root, 'shared'),
      '@': path.resolve(here, 'src'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 4870,
    strictPort: true,
    // No cross-origin reads, and files only from what the page loads (review of claude/upgrade-sec-reads, 2026-11-10).
    // Vite's defaults served anything under the repository, data\page.key and data\mcp\delivery.key included, to any local
    // program, and its default CORS let a page on another loopback port read them through the owner's browser.
    cors: false,
    fs: {
      strict: true,
      allow: devServedFolders(),
      deny: devDenied(),
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4871',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: path.resolve(root, 'dist/client'),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      // two pages: the workspace, and the touch view (Issues and Releases E, 2026-11-20), which the service serves only
      // through the remote door (server/remote/touch.ts). Its entry imports nothing of the workspace frame, Dockview or
      // three.js, so its bundle holds none of them.
      input: { main: path.resolve(here, 'index.html'), touch: path.resolve(here, 'touch.html') },
    },
  },
});
