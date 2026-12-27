import { createOpenCodeIsolationCache } from './opencode-isolation-cache.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { coded } from '../../lib/http.js';
import type { ResolvedBinary } from '../../providers/common.js';
import { assertOpenCodeProbeCustody, assertOpenCodeProbeResolved, runOpenCodeIsolationProbe, type OpenCodeProbeCustody } from './opencode-probe-runtime.js';
import type { RuntimePin } from './binary-identity.js';
import { OpenCodeProbeCleanupError } from './opencode-probe-cleanup.js';
import { OpenCodeProbeLaunchRefusal } from './opencode-probe-access.js';
import { allocateOpenCodeProbeStage, probeDirectoryRefusal, type OpenCodeIsolationOptions, type OpenCodeProbeStage } from './opencode-probe-stage.js';
import { localManagedPath } from './path-policy.js';
import { usesStarter } from './runtime-starter.js';

const checkExecutable = createOpenCodeIsolationCache();
const refusal = () => coded('Lattice Aspect could not verify project configuration isolation for this OpenCode executable. Nothing was sent. Update or select a compatible direct OpenCode executable and retry.', 'UNSUPPORTED');

type ProbeEnvironment = (home: string, root: string) => NodeJS.ProcessEnv;

/** One successful control/treatment pair per exact executable chain. Failures keep a short retry delay for this executable. */
export async function verifyOpenCodeProjectIsolation(bin: ResolvedBinary, pin: RuntimePin, cwd: string, environment: ProbeEnvironment, options: OpenCodeIsolationOptions & { custody?: OpenCodeProbeCustody; cachedOnly?: boolean; onWait?: () => void }): Promise<void> {
  if (!usesStarter('opencode', { file: bin.path, shell: bin.needsShell })) throw coded('Controlled OpenCode needs the Windows runtime starter to verify project isolation. Nothing was sent.', 'UNSUPPORTED');
  assertOpenCodeProbeCustody(options.custody);
  await checkExecutable(bin, pin, async onLocation => {
    assertOpenCodeProbeResolved(options.custody);
    const workspace = localManagedPath(cwd, false, 0, undefined, true);
    if (!workspace) throw probeDirectoryRefusal();
    const stage = await allocateOpenCodeProbeStage(workspace, { ...options, onLocation }, bin, options.custody?.agent);
    try { await probe(bin, pin, stage, environment, options.custody); }
    catch (error) { throw error instanceof OpenCodeProbeCleanupError ? error : refusal(); }
  }, { cachedOnly: options.cachedOnly ? refusal : undefined, onWait: options.onWait, onLocation: options.onLocation, agent: options.custody?.agent });
}

async function probe(bin: ResolvedBinary, pin: RuntimePin, stage: OpenCodeProbeStage, environment: ProbeEnvironment, custody?: OpenCodeProbeCustody) {
  const { root } = stage;
  const measure = process.env.AOS_OPENCODE_PROBE_MEASURE === '1';
  try {
    const outer = path.join(root, 'outer'), cwd = path.join(outer, 'project');
    fs.mkdirSync(outer);
    fs.mkdirSync(cwd);
    // The launch stays in the stage's Git root. The project has its own Git root, below the outer fixtures.
    for (const directory of [root, cwd]) {
      fs.mkdirSync(path.join(directory, '.git', 'objects'), { recursive: true });
      fs.mkdirSync(path.join(directory, '.git', 'refs'));
      fs.writeFileSync(path.join(directory, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    }
    const prefix = `lattice-probe-${randomUUID().slice(0, 8)}`, anchor = `${prefix}-anchor`, modes: string[] = [], receipts: string[] = [];
    for (const [name, dir] of [['outer', outer], ['project', cwd]] as const) {
      for (const extension of ['json', 'jsonc']) {
        const id = `${prefix}-${name}-${extension}`;
        fs.writeFileSync(path.join(dir, `opencode.${extension}`), JSON.stringify({ agents: { [id]: { mode: 'primary' } } }));
        modes.push(id);
      }
      const config = path.join(dir, '.opencode'), id = `${prefix}-${name}-agent`, nested = `${prefix}-${name}-directory`;
      fs.mkdirSync(path.join(config, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(config, 'opencode.json'), JSON.stringify({ agents: { [nested]: { mode: 'primary' } } }));
      fs.writeFileSync(path.join(config, 'agents', `${id}.md`), '---\nmode: primary\n---\nSynthetic isolation check.\n');
      modes.push(nested, id);
      const receipt = path.join(root, `${name}-plugin-loaded`);
      fs.mkdirSync(path.join(config, 'plugins'));
      // No dependencies or external I/O. Importing this synthetic extension has just one effect in the disposable tree.
      fs.writeFileSync(path.join(config, 'plugins', `lattice-probe-${name}.js`), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(receipt)}, 'loaded');\nexport default { id: 'lattice.probe.${name}', setup: async () => ({}) };\n`);
      receipts.push(receipt);
    }

    for (const leg of ['control', 'isolated'] as const) {
      const disabled = leg === 'isolated', home = path.join(root, leg);
      const global = path.join(home, 'config', 'opencode'), launch = path.join(home, 'launch');
      // Create the private home and its config one component at a time. An existing entry is a staging failure.
      fs.mkdirSync(home);
      fs.mkdirSync(path.dirname(global));
      fs.mkdirSync(global);
      fs.writeFileSync(path.join(global, 'opencode.json'), JSON.stringify({
        model: 'lattice-isolation/probe',
        providers: { 'lattice-isolation': { package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'http://127.0.0.1:0/v1' }, models: { probe: {} } } },
        agents: { [anchor]: { mode: 'primary' } },
      }));
      const base = { ...environment(home, home) };
      delete base.PROGRAMDATA;
      // v2.4.1's server reads ProgramData even with project discovery disabled. Give it a disposable location explicitly.
      const env = { ...base, HOME: home, USERPROFILE: home, ProgramData: path.join(home, 'programdata'), OPENCODE_CONFIG_DIR: global, OPENCODE_CONFIG: path.join(home, 'turn.json'), OPENCODE_CONFIG_CONTENT: '{}', OPENCODE_CONFIG_PROJECT_DISABLE: String(disabled), OPENCODE_DISABLE_FILEWATCHER: 'true', OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: 'true', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, 'empty-git-config'), GIT_CEILING_DIRECTORIES: path.dirname(root) };
      fs.writeFileSync(env.OPENCODE_CONFIG, '{}', { flag: 'wx' });
      fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '', { flag: 'wx' });
      fs.mkdirSync(path.join(home, 'temp'));
      fs.mkdirSync(launch);
      const generation = randomUUID();
      if (localManagedPath(launch, false, 0, root, true) !== launch || localManagedPath(cwd, false, 0, root, true) !== cwd) throw refusal();
      stage.quarantine(generation);
      let retained = false;
      try {
        await runOpenCodeIsolationProbe({
          bin, launch, cwd, env, custody, generation, measureLeg: measure ? (disabled ? 'treatment' : 'control') : undefined,
          bindBroker: broker => stage.bindBroker(generation, broker),
          beforeDispatch: async () => {
            await pin.verify();
            if (!await stage.check(leg)) throw refusal();
            pin();
          },
          retainStage: () => { retained = true; },
          onRetainedEnd: async () => { stage.confirmEnded(generation); await stage.dispose(); },
          validate(opened) {
            const options = opened?.configOptions?.find((option: { id?: unknown }) => option?.id === 'mode')?.options;
            const values = new Set(Array.isArray(options) ? options.map(option => option?.value) : []);
            if (typeof opened?.sessionId !== 'string' || !values.has(anchor) || modes.some(id => values.has(id) === disabled)) throw refusal();
          },
        });
      } finally {
        if (!retained) stage.confirmEnded(generation);
      }
      if (receipts.some(receipt => fs.existsSync(receipt) === disabled)) throw refusal();
      if (!disabled) for (const receipt of receipts) fs.unlinkSync(receipt);
    }
    await pin.verify();
  } catch (error) {
    try { await stage.dispose(); }
    catch (cleanup) {
      if (!(error instanceof OpenCodeProbeLaunchRefusal)) throw cleanup;
      // A redirected or inaccessible entry can also prevent safe cleanup. Keep the discovery path in the refusal.
      throw new OpenCodeProbeLaunchRefusal(`${error.message} The disposable check folder could not be cleared safely.`, { cause: cleanup });
    }
    throw error;
  }
  await stage.dispose();
}
