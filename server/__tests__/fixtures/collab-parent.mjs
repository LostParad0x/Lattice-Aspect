// Stand-in for the service in the orphan test (server/__tests__/collab-engine.test.ts): it starts the real Shared projects
// engine with the launch it is handed (JSON, its first argument: command, args, env, cwd) and an IPC channel, prints the
// engine's pid once the engine says it is ready, then waits to be killed. It ends itself after 20 seconds.
import { spawn } from 'node:child_process';
import process from 'node:process';
import { setTimeout } from 'node:timers';

const launch = JSON.parse(process.argv[2]);
const child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
child.on('message', (m) => { if (m && m.event === 'ready') process.stdout.write(`${JSON.stringify({ engine: child.pid })}\n`); });
child.on('error', () => process.exit(5));
setTimeout(() => process.exit(0), 20_000);
