/* global require, process, setTimeout, __dirname */
/* eslint-disable @typescript-eslint/no-require-imports */
'use strict';
// A stand-in for llama-server's --help and --list-devices (cockpit plan C2 tests). It reads only its own fixtures, writes
// its PID to the file named second (so the test can end it by PID), and ends itself after 8 s whatever happens.
// node fake-llama-help.cjs <mode> <pid file> <llama-server's own arguments…>
// mode: real (build 12395's help and device list), big (the help padded past 1 MiB), hang (prints nothing, never ends by
// itself before its 8 s), garbage (text that is not a help), fail (an error and exit code 2).
const fs = require('node:fs');
const path = require('node:path');

const [mode, pidFile, ...args] = process.argv.slice(2);
setTimeout(() => process.exit(0), 8000).unref();
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const fixture = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
const devices = args.includes('--list-devices');

if (mode === 'hang') setTimeout(() => undefined, 60000);
else if (mode === 'fail') { process.stderr.write('error: the stand-in refuses\n'); process.exit(2); }
else if (mode === 'garbage') process.stdout.write('nothing to see here\n\tno flags\n', () => process.exit(0));
else if (devices) process.stdout.write(fixture('llama-server-devices-b12395.txt'), () => process.exit(0));
else if (mode === 'big') process.stdout.write(fixture('llama-server-help-b12395.txt') + `${' '.repeat(40)}padding\n`.repeat(30000), () => process.exit(0));
else process.stdout.write(fixture('llama-server-help-b12395.txt'), () => process.exit(0));
