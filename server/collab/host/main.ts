import path from 'node:path';
import { engineBuild } from '../engine/build.js';
import { ask } from './control.js';
import { authoriseDevice, initDevice, HostSetupError } from './device.js';
import { alive, readHealth, runHeadless } from './headless.js';

/**
 * The unattended host's command line (Shared projects package 7B; docs/collab/HEADLESS-HOST.md). Every command names its
 * data folder with `--data-dir <absolute folder>`; output is one JSON object on stdout, a refusal one on stderr with exit
 * code 1. Secrets never travel in arguments: a backup's passphrase is read from LATTICE_BACKUP_PASSPHRASE, and the device
 * key is never printed.
 *
 *   init        make the host's device key (once) and show its device code
 *   authorise   --code <LDG1-…>: take the delegation code your own installation gave for that device code
 *   start       run the host in the foreground until stopped: --listen <ip+port address> (repeat), --allow-wildcard,
 *               --relay <relay address> (repeat), --relay-only
 *   stop        ask the running host to stop, and wait for it (--timeout <seconds>, 20)
 *   status      the host's health (exit code 0 while it runs and is fresh, 3 otherwise)
 *   projects    the projects it holds
 *   create      --name <name>: host a new project here
 *   invite      --project <id> --role <role>: an invitation to hand to the person joining (shown once)
 *   backup      --project <id>: an encrypted backup into the data folder (passphrase from LATTICE_BACKUP_PASSPHRASE)
 *   retention   --project <id>: apply the project's retention policy to this host's copy now
 *   admin       --project <id>: the project's administration view
 */

function args(argv: string[]): { command: string; flags: Map<string, string[]>; switches: Set<string> } {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string[]>(), switches = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) continue;
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    const value = inline ?? (rest[i + 1] && !rest[i + 1]!.startsWith('--') ? rest[++i] : undefined);
    if (value === undefined) switches.add(name);
    else flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command, flags, switches };
}

const out = (value: unknown) => { process.stdout.write(`${JSON.stringify(value)}\n`); };
const refuse = (code: string, message: string): never => { process.stderr.write(`${JSON.stringify({ error: message, code })}\n`); process.exit(1); };

async function main(): Promise<number> {
  const { command, flags, switches } = args(process.argv.slice(2));
  const one = (name: string): string | undefined => flags.get(name)?.[0];
  const need = (name: string): string => one(name) ?? refuse('missing', `--${name} is needed.`);
  if (command === 'help' || switches.has('help')) { out({ commands: ['init', 'authorise', 'start', 'stop', 'status', 'projects', 'create', 'invite', 'backup', 'retention', 'admin'], see: 'docs/collab/HEADLESS-HOST.md' }); return 0; }
  const dataDir = need('data-dir');
  if (!path.isAbsolute(dataDir)) refuse('bad-data-dir', 'The data folder must be an absolute path.');
  const control = async (op: string, body: unknown, seconds = 30) => {
    const reply = await ask(dataDir, op, body, seconds * 1000);
    if (!reply.ok) refuse(reply.error.code, reply.error.message);
    const result = (reply as { result: unknown }).result as { ok?: boolean; code?: string; message?: string };
    if (result && result.ok === false) refuse(result.code ?? 'refused', result.message ?? 'The host refused that.');
    return result;
  };
  switch (command) {
    case 'init': out(await initDevice(dataDir)); return 0;
    case 'authorise': out(authoriseDevice(dataDir, need('code'))); return 0;
    case 'start': {
      const code = await runHeadless({
        dataDir, listen: flags.get('listen') ?? [], allowWildcard: switches.has('allow-wildcard'), relays: flags.get('relay') ?? [], relayOnly: switches.has('relay-only'), build: engineBuild(),
      });
      // stopped: whatever a library left scheduled, the process ends now
      setTimeout(() => process.exit(code), 200);
      return code;
    }
    case 'stop': {
      const before = readHealth(dataDir);
      if (!before?.alive || before.state === 'stopped') { out({ stopped: true, wasRunning: false }); return 0; }
      await control('host.stop', {}, 10);
      const until = Date.now() + Number(one('timeout') ?? 20) * 1000;
      while (alive(before.pid) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
      if (alive(before.pid)) refuse('still-running', `The host (process ${before.pid}) did not stop in time. Stop it from the system's service manager.`);
      out({ stopped: true, wasRunning: true, pid: before.pid });
      return 0;
    }
    case 'status': {
      const h = readHealth(dataDir);
      out(h ?? { state: 'never-started' });
      return h && h.alive && h.fresh && h.state === 'running' ? 0 : 3;
    }
    case 'projects': out(await control('project.list', {})); return 0;
    case 'create': out(await control('project.create', { name: need('name') })); return 0;
    case 'invite': out(await control('project.invite', { projectId: need('project'), role: need('role'), internet: false })); return 0;
    case 'admin': out(await control('lifecycle.admin', { projectId: need('project') })); return 0;
    case 'retention': out(await control('lifecycle.retention.run', { projectId: need('project') }, 70)); return 0;
    case 'backup': {
      const passphrase = process.env.LATTICE_BACKUP_PASSPHRASE ?? refuse('missing', 'Set LATTICE_BACKUP_PASSPHRASE to the backup\'s passphrase (12 characters or more).');
      out(await control('lifecycle.backup.create', { projectId: need('project'), passphrase }, 70));
      return 0;
    }
    default: return refuse('unknown-command', `There is no command ${command}. Run help.`);
  }
}

main().then((code) => { process.exitCode = code; }, (error) => {
  if (error instanceof HostSetupError) refuse(error.code, error.message);
  // never the error's own text: it may hold anything
  refuse('failed', `The host could not do that (${(error as Error)?.name ?? 'Error'}).`);
});
