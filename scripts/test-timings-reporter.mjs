// A vitest reporter that writes how long each test file took (2026-11-10). It does nothing unless AOS_TEST_TIMINGS names
// the file to write, so it can sit beside the default reporter on any run:
//
//   vitest run --reporter=default --reporter=./scripts/test-timings-reporter.mjs
//
// `node scripts/check-isolated.mjs --timings [file]` and `node scripts/check-fast.mjs --timings [file]` set both. The
// report lists every test file, slowest first, with the seconds a worker spent on it: its tests and hooks (`run`), importing
// it (`collect`), the setup file, and vitest's own preparation. `seconds` is their sum, which is what a worker is busy for.
// A file whose tests passed while it threw an error nothing caught is listed as failed, with `uncaught`: the full check then
// runs it again with the failed files, and a pass of those others can't hide it (2026-12-21).
// `node scripts/heavy-tests.mjs <report>` turns a full run's report into the list the fast tier leaves out.
import fs from 'node:fs';
import path from 'node:path';

const s = (ms) => Math.round(Number(ms) || 0) / 1000;

export default class TimingsReporter {
  onInit(vitest) {
    this.vitest = vitest;
    this.started = Date.now();
  }

  onTestRunEnd(modules, errors, reason) {
    const out = process.env.AOS_TEST_TIMINGS;
    if (!out) return;
    try {
      const count = { passed: 0, failed: 0, skipped: 0, pending: 0 };
      const config = this.vitest?.config ?? {}, root = config.root ?? process.cwd();
      const named = (id) => path.relative(root, id).replace(/\\/g, '/');
      // vitest names the test file an uncaught error came from; its own (a worker that answered late) have none
      const uncaught = new Set((errors ?? []).map((e) => e?.VITEST_TEST_PATH).filter((p) => typeof p === 'string' && p).map((p) => named(path.resolve(root, p))));
      const files = modules.map((module) => {
        const d = module.diagnostic();
        let tests = 0;
        for (const test of module.children.allTests()) { tests++; const state = test.result().state; if (state in count) count[state]++; }
        const parts = { run: s(d.duration), collect: s(d.collectDuration), setup: s(d.setupDuration), prepare: s(d.prepareDuration), environment: s(d.environmentSetupDuration) };
        const seconds = Math.round((parts.run + parts.collect + parts.setup + parts.prepare + parts.environment) * 1000) / 1000;
        const file = named(module.moduleId);
        return { file, seconds, ...parts, tests, state: uncaught.has(file) ? 'failed' : module.state(), ...(uncaught.has(file) ? { uncaught: true } : {}) };
      }).sort((a, b) => b.seconds - a.seconds || a.file.localeCompare(b.file));
      const head = {
        at: new Date().toISOString(),
        reason,
        workers: config.maxWorkers ?? null,
        wallSeconds: s(Date.now() - this.started),
        workerSeconds: Math.round(files.reduce((sum, f) => sum + f.seconds, 0) * 10) / 10,
        fileCount: files.length,
        tests: count.passed + count.failed + count.skipped + count.pending,
        ...count,
      };
      // one test file to a line, so the report can be read and compared as text
      const text = `${JSON.stringify(head, null, 1).replace(/\n}$/, '')},\n "files": [\n${files.map((f) => `  ${JSON.stringify(f)}`).join(',\n')}\n ]\n}\n`;
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, text);
    } catch (error) {
      // the timings are an extra: a run never fails because they could not be written
      console.error(`The test timings could not be written to ${out}: ${error?.message ?? error}`);
    }
  }
}
