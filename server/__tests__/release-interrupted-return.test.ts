import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildNow, distLabel, endStages, makeStage, nextBuild, runRelease, snapshots, type Stage } from './release-standin.js';

afterEach(async () => { await endStages(); });

async function fixture() {
  const stage = await makeStage(), archive = path.join(stage.backups, 'archive');
  const live = path.join(stage.repo, 'dist'), source = path.join(archive, 'dist-before');
  fs.cpSync(live, source, { recursive: true });
  nextBuild(stage, 'good', 'v2');
  buildNow(stage);
  const config = path.join(stage.data, 'config.json');
  fs.writeFileSync(config, '{"ownerName":"Harbor"}');
  return { stage, archive, live, source, config, rollback: ['rollback', '--to', archive] };
}

// Instrument only the release child on this stand-in. A hard exit bypasses every catch and finally.
async function fault(stage: Stage, args: string[], mode: 'copy' | 'gap' | 'locked' | 'other-volume' | 'fence' | 'restored') {
  const wrapper = path.join(stage.root, mode + '-' + args[0] + '.mjs');
  fs.writeFileSync(wrapper, `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const mode = ${JSON.stringify(mode)}, repo = ${JSON.stringify(stage.repo)}, backups = ${JSON.stringify(stage.backups)};
    const live = path.join(repo, 'dist'), archive = path.join(backups, 'archive', 'dist-before');
    const copy = fs.copyFileSync, rename = fs.renameSync, stat = fs.statSync;
    fs.copyFileSync = (from, to, ...args) => {
      const result = copy(from, to, ...args);
      if (mode === 'copy' && from.startsWith(archive + path.sep)) process.exit(86);
      return result;
    };
    let locked = mode === 'locked';
    fs.renameSync = (from, to) => {
      if (locked && to === live) {
        locked = false;
        throw Object.assign(new Error('destination held'), { code: 'EBUSY' });
      }
      if (mode === 'other-volume' && from.startsWith(backups + path.sep) !== to.startsWith(backups + path.sep)) {
        throw Object.assign(new Error('different volumes'), { code: 'EXDEV' });
      }
      rename(from, to);
      if (mode === 'gap' && from === live) process.exit(87);
      if (mode === 'restored' && to === live) process.exit(89);
      if (mode === 'fence' && to === path.join(${JSON.stringify(stage.data)}, 'orchestration', 'custody.json')) process.exit(88);
    };
    fs.statSync = (file, ...args) => {
      const result = stat(file, ...args);
      if (mode === 'other-volume' && result && String(file).startsWith(backups + path.sep)) result.dev += 1;
      return result;
    };
    process.argv.splice(1, 1);
    await import(pathToFileURL(process.argv[1]).href);
  `, { flag: 'wx' });
  return runRelease({ ...stage, wrapper }, args, { wrapper: true });
}

const pointOf = (stage: Stage) => {
  const points = snapshots(stage, 'rollback-restore-point');
  expect(points).toHaveLength(1);
  return points[0]!;
};

describe('returning a build on closed, isolated folders', () => {
  it('keeps the whole current build in place if copying the archive stops', async () => {
    const { stage, rollback, source } = await fixture();
    const run = await fault(stage, rollback, 'copy');
    expect(await run.done, run.out()).toBe(86);
    expect(distLabel(stage)).toBe('v2');
    expect(fs.readFileSync(path.join(source, 'app.mjs'), 'utf8')).toContain("LABEL = 'v1'");
  });

  it.each(['rollback', 'restore'])('can return after interruption between the two %s renames', async action => {
    const { stage, live, rollback, config } = await fixture();
    if (action === 'restore') expect(await runRelease(stage, rollback).done).toBe(0);
    const run = await fault(stage, action === 'restore' ? ['restore', '--from', pointOf(stage)] : rollback, 'gap');
    expect(await run.done, run.out()).toBe(87);
    expect(fs.existsSync(live)).toBe(false);
    const point = pointOf(stage);
    expect(fs.existsSync(path.join(point, 'rollback.json'))).toBe(true);
    const restored = runRelease(stage, ['restore', '--from', point]);
    expect(await restored.done, restored.out()).toBe(0);
    expect(distLabel(stage)).toBe('v2');
    expect(fs.readFileSync(config, 'utf8')).toBe('{"ownerName":"Harbor"}');
  });

  it.each(['rollback', 'restore'])('puts the current build straight back when the final %s rename is refused', async action => {
    const { stage, rollback } = await fixture();
    if (action === 'restore') expect(await runRelease(stage, rollback).done).toBe(0);
    const run = await fault(stage, action === 'restore' ? ['restore', '--from', pointOf(stage)] : rollback, 'locked');
    expect(await run.done).not.toBe(0);
    expect(run.out()).toContain('destination held');
    expect(distLabel(stage)).toBe(action === 'restore' ? 'v1' : 'v2');
  });

  it('refuses an altered or already used restore point before moving anything', async () => {
    const { stage, rollback } = await fixture();
    expect(await runRelease(stage, rollback).done).toBe(0);
    const point = pointOf(stage), args = ['restore', '--from', point];
    const file = path.join(point, 'dist', 'app.mjs'), before = fs.readFileSync(file);
    fs.appendFileSync(file, '// changed');
    expect(await runRelease(stage, args).done).toBe(2);
    expect(distLabel(stage)).toBe('v1');
    fs.writeFileSync(file, before);
    expect(await runRelease(stage, args).done).toBe(0);
    expect(await runRelease(stage, args).done).toBe(2);
    expect(distLabel(stage)).toBe('v2');
    expect(fs.readdirSync(point).filter(s => s.startsWith('dist-rolled-back-'))).toHaveLength(1);
  });

  it.each([true, false])('protects restricted access before any legacy downgrade and restores missing custody (interrupted = %s)', async interrupted => {
    const { stage, rollback, source } = await fixture();
    const directory = path.join(stage.data, 'orchestration'), state = path.join(directory, 'state.json'), custody = path.join(directory, 'custody.json');
    fs.mkdirSync(directory, { recursive: true });
    const session = { id: 'private', title: 'Restricted', provider: 'codex', cwd: stage.repo, execution: 'idle', config: { access: 'restricted', policy: 'review' } };
    const original = JSON.stringify({ schemaVersion: 8, managed: { sessions: [session], actions: [] } }, null, 2);
    fs.writeFileSync(state, original);
    fs.writeFileSync(path.join(source, 'server', 'shared', 'access.js'), 'export const ACCESS_CONTRACT = 0;');
    const args = [...rollback, '--downgrade-data'];
    const run = interrupted ? await fault(stage, args, 'fence') : runRelease(stage, args);
    expect(await run.done, run.out()).toBe(interrupted ? 88 : 0);
    expect(JSON.parse(fs.readFileSync(custody, 'utf8')).records).toMatchObject([{ sessionId: 'private', state: 'cleanup-pending' }]);
    expect(JSON.parse(fs.readFileSync(state, 'utf8')).schemaVersion).toBe(interrupted ? 8 : 7);
    const restore = ['restore', '--from', pointOf(stage)];
    if (!interrupted) {
      const stopped = await fault(stage, restore, 'restored');
      expect(await stopped.done, stopped.out()).toBe(89);
      expect(distLabel(stage)).toBe('v2');
      expect(fs.existsSync(custody)).toBe(true);
    }
    const back = runRelease(stage, restore);
    expect(await back.done, back.out()).toBe(0);
    expect(distLabel(stage)).toBe('v2');
    expect(fs.readFileSync(state, 'utf8')).toBe(original);
    expect(fs.existsSync(custody)).toBe(false);
    expect(await runRelease(stage, restore).done).toBe(2);
    expect(distLabel(stage)).toBe('v2');
  });

  it('keeps complete builds on separate volumes during rollback and restore', async () => {
    const { stage, rollback } = await fixture();
    const back = await fault(stage, rollback, 'other-volume');
    expect(await back.done, back.out()).toBe(0);
    expect(distLabel(stage)).toBe('v1');
    const args = ['restore', '--from', pointOf(stage)];
    const restore = await fault(stage, args, 'other-volume');
    expect(await restore.done, restore.out()).toBe(0);
    expect(distLabel(stage)).toBe('v2');
    expect(await runRelease(stage, args).done).toBe(2);
    expect(distLabel(stage)).toBe('v2');
  });
});
