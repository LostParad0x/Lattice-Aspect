#!/usr/bin/env node
import { runCli } from './cli.js';

// The entry point: everything is in cli.ts, so tests can drive the same commands without a process of their own.
const code = await runCli(process.argv.slice(2), {
  out: (s) => process.stdout.write(`${s}\n`),
  err: (s) => process.stderr.write(`${s}\n`),
  env: process.env,
  stdin: async () => { const chunks: Buffer[] = []; for await (const c of process.stdin) chunks.push(c as Buffer); return Buffer.concat(chunks).toString('utf8'); },
});
// exit only once standard output is flushed: `backup -` can write megabytes into a pipe, which an immediate exit would cut
process.stdout.write('', () => process.exit(code));
