/**
 * One typed question about one picture, sent to a real model server through the local agent's own client code (2026-11-23;
 * docs/LOCAL-MODELS.md, "27. A local agent sees a picture"): the same check of whether the model takes pictures
 * (local-client.ts readPictureInput: the model list, then llama.cpp's /props), the same image part a Local · Strata turn
 * sends (local-pictures.ts withPictures, a data URL after the words) and the same streaming client (streamChat). It prints
 * what the server said of picture input, the model's answer, and the token counts the server reported (usage and llama.cpp's
 * timings) beside Lattice Aspect's own allowance for the picture, so the allowance can be compared with a real count.
 *
 * Nothing else runs: no tools, no app, no data folder, no key read from anywhere but the environment variable named. The
 * server must be on this PC (127.0.0.1, localhost or [::1]) and already running; it is not started or stopped here. A server
 * that says the model takes no pictures is not sent one: the script says so and stops.
 *
 *   node scripts/job.mjs run --class light --label "<who>: local vision check" --minutes 6 -- npx tsx scripts/local-vision-check.ts --url http://127.0.0.1:8080 --picture C:\Users\you\Pictures\test.png
 *
 * Options: --url <address> (required); --picture <PNG, JPEG or WebP file, at most 5 MB> (required); --ask "<question>"
 * (default: "What is in this picture? Answer in two sentences."); --model <id> (default: the server's first); --key-env <name>
 * (an environment variable holding the server's key, when it asks for one); --minutes <n> (the whole run's hard limit, 1 to
 * 10, default 4). Exit codes: 0 answered, 2 bad options, 3 the time limit passed, 4 the model takes no pictures, 1 an error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listModels, localEndpoint, readPictureInput, streamChat } from '../server/agents/managed/local-client.js';
import { pictureAllowance, pictureSize, promptTokensOf, withPictures, PICTURE_BYTES } from '../server/agents/managed/local-pictures.js';
import { sniffImage } from '../server/lib/image-sniff.js';

function args(argv: string[]) {
  const out: { url?: string; picture?: string; ask: string; model?: string; keyEnv: string; minutes: number } = { ask: 'What is in this picture? Answer in two sentences.', keyEnv: 'STRATA_API_KEY', minutes: 4 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value.`); return v; };
    if (a === '--url') out.url = next();
    else if (a === '--picture') out.picture = next();
    else if (a === '--ask') out.ask = next();
    else if (a === '--model') out.model = next();
    else if (a === '--key-env') out.keyEnv = next();
    else if (a === '--minutes') out.minutes = Number(next());
    else throw new Error(`Unknown option ${a}.`);
  }
  if (!out.url) throw new Error('Name the model server: --url http://127.0.0.1:<port>');
  if (!out.picture) throw new Error('Name the picture: --picture <file>');
  if (!Number.isFinite(out.minutes) || out.minutes < 1 || out.minutes > 10) throw new Error('--minutes must be 1 to 10.');
  return { ...out, url: out.url, picture: out.picture };
}

let o: ReturnType<typeof args>;
try { o = args(process.argv.slice(2)); } catch (error) { console.error((error as Error).message); process.exit(2); }
// the hard limit for the whole run: it ends the process whatever is in flight
const deadline = setTimeout(() => { console.error(`\nStopped: the run's ${o.minutes}-minute limit passed.`); process.exit(3); }, o.minutes * 60_000);
const stop = new AbortController();
const ms = (t: number) => `${((Date.now() - t) / 1000).toFixed(1)} s`;

try {
  const bytes = fs.readFileSync(o.picture);
  const type = sniffImage(bytes);
  if (!type) { console.error(`${o.picture} is not a PNG, JPEG or WebP picture.`); process.exit(2); }
  if (bytes.length > PICTURE_BYTES) { console.error(`${o.picture} is ${bytes.length.toLocaleString('en-US')} bytes, more than the ${PICTURE_BYTES.toLocaleString('en-US')} a local agent sends as a picture.`); process.exit(2); }
  const size = pictureSize(bytes), allowance = pictureAllowance(size?.width, size?.height);
  const endpoint = localEndpoint(o.url, o.keyEnv, process.env, 'The model server');
  const models = await listModels(endpoint, stop.signal);
  const info = o.model ? models.find(m => m.id === o.model) : models[0];
  if (!info) { console.error(`The server lists ${models.map(m => m.id).join(', ') || 'no models'}${o.model ? `, not ${o.model}` : ''}.`); process.exit(1); }
  const sight = await readPictureInput(endpoint, info, stop.signal);
  console.log(`Server ${endpoint.host} · model ${info.id}${info.context ? ` · window ${info.context.toLocaleString('en-US')} tokens` : ''}`);
  console.log(`Picture input: ${sight.takes ? 'yes' : 'no'}${sight.source ? ` (from its ${sight.source})` : ' (its model list and /props say nothing of it)'}`);
  console.log(`Picture: ${path.basename(o.picture)} · ${type} · ${bytes.length.toLocaleString('en-US')} bytes${size ? ` · ${size.width} x ${size.height}` : ''} · Lattice Aspect's allowance ${allowance.toLocaleString('en-US')} tokens`);
  if (!sight.takes) { console.log('Not sent: a local agent sends this model the picture\'s path only.'); clearTimeout(deadline); process.exit(4); }
  const t0 = Date.now();
  let first = 0;
  process.stdout.write(`\nYou: ${o.ask}\nModel: `);
  const result = await streamChat(endpoint, { model: info.id, messages: [{ role: 'user', content: withPictures(o.ask, [`data:${type};base64,${bytes.toString('base64')}`]) }] }, { text: d => { if (!first) first = Date.now(); process.stdout.write(d); } }, stop.signal);
  console.log(`\n\nFinished (${result.finish ?? 'no finish reason'}) in ${ms(t0)}${first ? `, first words after ${((first - t0) / 1000).toFixed(1)} s` : ''}.`);
  console.log(`Usage the server reported: ${result.usage ? JSON.stringify(result.usage) : 'none'}`);
  console.log(`Timings the server reported: ${result.timings ? JSON.stringify(result.timings) : 'none'}`);
  const counted = promptTokensOf(result);
  if (counted) console.log(`Prompt tokens by the server's count: ${counted.toLocaleString('en-US')} (the question's words are a few dozen of them; the picture's allowance was ${allowance.toLocaleString('en-US')})`);
  clearTimeout(deadline);
  process.exit(0);
} catch (error) {
  console.error(`\n${(error as Error).message}`);
  clearTimeout(deadline);
  process.exit(1);
}
