import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { endStages, makeStage, runRelease, snapshots } from './release-standin.js';

afterEach(async () => { await endStages(); });

describe('snapshot file selection', () => {
  it('applies the build exclusions to source, QA helpers and data while retaining ordinary files', async () => {
    const stage = await makeStage();
    const source = ['.env', 'nested/.ENV.test', 'nested/auth.json', 'nested/test.key', 'qa/.credentials.json', 'qa/.env.json', 'qa/id_rsa.pub', 'qa/credentials.json'];
    const data = ['.env', 'local/.env.test', 'local/.ENV.STAGING', 'local/page.key', 'local/credentials.json'];
    const write = (root: string, name: string, text = '') => {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text, { flag: 'wx' });
    };
    for (const name of source) write(stage.repo, name);
    for (const name of data) write(stage.data, name);
    write(stage.repo, 'qa/helper.js', 'export const ok = true;');
    write(stage.repo, 'source.txt', 'regular');
    write(stage.data, 'config.json', '{}');
    write(stage.data, 'rooms/rooms.json', '{}');
    const result = runRelease(stage, ['snapshot', '--label', 'names']);
    expect(await result.done, result.out()).toBe(0);
    const [folder] = snapshots(stage, 'names');
    const saved = JSON.parse(fs.readFileSync(path.join(folder!, 'manifest.json'), 'utf8'));
    for (const [bucket, names] of [['source', source], ['data', data]] as const) {
      for (const name of names) {
        expect(Object.hasOwn(saved[bucket], name)).toBe(false);
        expect(fs.existsSync(path.join(folder!, bucket, name))).toBe(false);
      }
    }
    expect(fs.readFileSync(path.join(folder!, 'source/qa/helper.js'), 'utf8')).toContain('ok = true');
    expect(fs.readFileSync(path.join(folder!, 'source/source.txt'), 'utf8')).toBe('regular');
    expect(fs.readFileSync(path.join(folder!, 'data/rooms/rooms.json'), 'utf8')).toBe('{}');
    expect(fs.readFileSync(path.join(folder!, 'data/config.json'), 'utf8')).toBe('{}');
  });

  it.each([true, false])('OR-8 includes only the two tracked public files and names omissions (tracked = %s)', async tracked => {
    const stage = await makeStage();
    const wrapper = path.join(stage.root, 'public-source.mjs');
    const names = ['share/update-key.pem', 'services/collab-relay/.env.example'];
    const other = ['other/update-key.pem', 'other/.env.example', 'nested/private.key', 'qa/credential.key'];
    for (const name of [...names, ...other]) {
      const file = path.join(stage.repo, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'public fixture', { flag: 'wx' });
    }
    // Model the index without adding credential-like paths to any Git index.
    fs.writeFileSync(wrapper, `
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const original = cp.execFileSync;
      cp.execFileSync = (program, args, options) => {
        if (program !== 'git' || !args.includes('ls-files')) return original(program, args, options);
        const files = args.includes('--others') ? ${JSON.stringify([...names, ...other])} : ${JSON.stringify(tracked ? names : [])};
        return [...files, ''].join('\\0');
      };
      syncBuiltinESMExports();
      process.argv.splice(1, 1);
      await import(pathToFileURL(process.argv[1]).href);
    `, { flag: 'wx' });
    const result = runRelease({ ...stage, wrapper }, ['snapshot', '--label', 'public', '--source-only'], { wrapper: true });
    expect(await result.done, result.out()).toBe(0);
    const [folder] = snapshots(stage, 'public');
    const saved = JSON.parse(fs.readFileSync(path.join(folder!, 'manifest.json'), 'utf8'));
    for (const name of names) expect(fs.existsSync(path.join(folder!, 'source', name))).toBe(tracked);
    for (const name of [...other, ...(!tracked ? names : [])]) {
      expect(fs.existsSync(path.join(folder!, 'source', name))).toBe(false);
      expect(saved.log.join(' ').replaceAll('\\', '/')).toContain(name);
    }
  });

  it.each([true, false])('never asks Git for a credential patch, including deletions and renames (ordinary change = %s)', async ordinary => {
    const stage = await makeStage();
    const wrapper = path.join(stage.root, 'patch-input.mjs');
    // Stand in only for Git's change list and patch. No commit, credentials or real index entries.
    fs.writeFileSync(wrapper, `
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { pathToFileURL } from 'node:url';
      const original = cp.execFileSync;
      cp.execFileSync = (program, args, options) => {
        if (program !== 'git' || !args.includes('diff')) return original(program, args, options);
        if (args.includes('--name-only')) return ['.env','nested/.ENV.test','qa/auth.json','user.key',...(${ordinary} ? ['src/a[1].ts'] : []),''].join('\\0');
        const paths = args.slice(args.indexOf('--') + 1);
        return args.includes('--literal-pathspecs') && args.includes('--no-renames') && args.includes('--no-textconv')
          && args.includes('--no-ext-diff') && args.includes('--binary') && paths.length === 1 && paths[0] === 'src/a[1].ts'
          ? 'ordinary change' : 'unexpected input';
      };
      syncBuiltinESMExports();
      process.argv.splice(1, 1);
      await import(pathToFileURL(process.argv[1]).href);
    `, { flag: 'wx' });
    const result = runRelease({ ...stage, wrapper }, ['snapshot', '--label', 'changes', '--source-only'], { wrapper: true });
    expect(await result.done, result.out()).toBe(0);
    const [folder] = snapshots(stage, 'changes');
    expect(fs.readFileSync(path.join(folder!, 'git-diff-head.patch'), 'utf8')).toBe(ordinary ? 'ordinary change' : '');
  });
});
