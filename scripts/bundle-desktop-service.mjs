// Reduce Windows file opens on the installed desktop's critical path. The service, its config and
// the two supervised child processes share ESM chunks. Include the app's direct Hono and Zod
// imports and the small peer identity utilities. SDKs, plugins and native addons still use their own installed dependency trees.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL, URL } from 'node:url';
import { build, transform } from 'esbuild';

const entries = ['server/config.js', 'server/start.js', 'server/runtime-host/host-process.js', 'server/terminal/terminal-host-process.js'];
const relative = (from, to) => path.relative(from, to).split(path.sep).join('/');

export async function bundleDesktopService(dir) {
  const root = path.resolve(dir);
  const outdir = path.join(root, 'boot');
  if (fs.existsSync(outdir)) throw new Error('Expected fresh desktop compiler output.');
  const entryPoints = Object.fromEntries(entries.map(file => [path.basename(file, '.js'), path.join(root, file)]));
  for (const file of Object.values(entryPoints)) {
    if (!fs.lstatSync(file).isFile()) throw new Error('Missing desktop service entry ' + path.basename(file));
  }
  const libraryDirs = ['hono', 'zod'].map(name => path.dirname(fileURLToPath(import.meta.resolve(name))) + path.sep);
  const result = await build({
    absWorkingDir: root, entryPoints, outdir, bundle: true, splitting: true, format: 'esm', platform: 'node',
    target: 'node22', keepNames: true, minifyWhitespace: true, legalComments: 'inline', packages: 'external', write: false,
    // Keep every output at the same depth. Worker paths, the manifest, the voice lexicon, and
    // the child hosts' direct-entry checks all depend on the original module URL after installation.
    entryNames: '[name]', chunkNames: 'chunk-[hash]',
    plugins: [{
      name: 'desktop-module-locations',
      setup(builder) {
        // The invite parser imports these ESM utilities even with sharing off. Their
        // transitive modules cost many cold file opens on Windows. Keep the two
        // exports in a single graph and leave the networking engine external.
        builder.onResolve({ filter: /^@libp2p\/(crypto\/keys|peer-id)$/ }, args => {
          if (args.importer.startsWith(root + path.sep)) return { path: 'peer-identity', namespace: 'desktop-library' };
        });
        builder.onLoad({ filter: /^peer-identity$/, namespace: 'desktop-library' }, async () => {
          const peers = await build({
            stdin: {
              contents: "export * from '@libp2p/crypto/keys'; export * from '@libp2p/peer-id';",
              resolveDir: fileURLToPath(new URL('../', import.meta.url)),
            },
            platform: 'node', target: 'node22', format: 'esm', bundle: true, write: false, legalComments: 'inline',
          });
          return { contents: peers.outputFiles[0].text };
        });
        // Resolve only the installed ESM exports the boot graph uses. These two libraries
        // otherwise cost over a hundred module opens on the service startup path.
        builder.onResolve({ filter: /^(zod(\/v[34])?|hono(\/(body-limit|compress))?)$/ }, args => {
          if (args.importer.startsWith(root + path.sep)) return { path: fileURLToPath(import.meta.resolve(args.path)) };
        });
        builder.onLoad({ filter: /\.m?js$/ }, async ({ path: file }) => {
          if (libraryDirs.some(dir => file.startsWith(dir))) return;
          if (!file.startsWith(root + path.sep)) throw new Error('Unexpected desktop service input ' + file);
          const src = fs.readFileSync(file, 'utf8');
          if (!src.includes('import.meta.url')) return { contents: src };
          const url = JSON.stringify(relative(outdir, file));
          const { code } = await transform(src, {
            format: 'esm', target: 'node22', sourcefile: relative(root, file),
            define: { 'import.meta.url': '__latticeModuleUrl' },
            banner: 'const __latticeModuleUrl = new URL(' + url + ', import.meta.url).href;',
          });
          return { contents: code };
        });
      },
    }],
  });
  fs.mkdirSync(outdir);
  for (const file of result.outputFiles) {
    if (path.dirname(file.path) !== outdir) throw new Error('Unexpected desktop chunk path.');
    fs.writeFileSync(file.path, file.contents, { flag: 'wx' });
  }
  // Preserve the public file names used by Electron, other workers and the install checks.
  for (const file of Object.values(entryPoints)) {
    const target = relative(path.dirname(file), path.join(outdir, path.basename(file)));
    fs.writeFileSync(file, 'export * from ' + JSON.stringify(target) + ';\n');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await bundleDesktopService(fileURLToPath(new URL('../dist/server/', import.meta.url)));
}
