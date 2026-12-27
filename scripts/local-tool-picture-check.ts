/**
 * One tool-result exchange with a picture, sent to a real model server the way a Local · Strata turn sends a picture an app
 * tool returned (2026-11-23, list 2; docs/AGENT-OPERATIONS.md, "A picture a tool returns"): the user's message, the model's
 * call of the tool, the tool's result in words, then the message that carries the tool's picture (local-pictures.ts
 * toolPicturesWords and withPictures, a data URL after the words), all in one request with the tool's definition, as the
 * local agent's own client sends it (local-client.ts streamChat). The call is written here rather than asked of the model, so
 * the check is the same every time: it shows whether the server's chat template takes a picture after a tool's result, and
 * whether the model describes what the tool made. It prints what the server said of picture input, the model's answer, the
 * token counts the server reported beside Lattice Aspect's own allowance, and the bytes the picture added to the request.
 *
 * Nothing else runs: no tool runs, no app, no data folder, no key read from anywhere but the environment variable named. The
 * picture is read as the app's tools read one (tool-pictures.ts readToolPicture: an ordinary PNG, JPEG or WebP file of at
 * most 5 MB). The server must be on this PC (127.0.0.1, localhost or [::1]) and already running with the model's vision
 * projector (llama.cpp's --mmproj); it is not started or stopped here. A server that says the model takes no pictures is not
 * sent one: the script says so and stops.
 *
 *   node scripts/job.mjs run --class light --label "<who>: local tool picture check" --minutes 6 -- npx tsx scripts/local-tool-picture-check.ts --url http://127.0.0.1:8080 --picture C:\Users\you\Pictures\test.png
 *
 * Options: --url <address> (required); --picture <PNG, JPEG or WebP file, at most 5 MB> (required); --ask "<request>"
 * (default: "Make a picture of something, then tell me in two sentences what is in it."); --model <id> (default: the
 * server's first); --key-env <name> (an environment variable holding the server's key, when it asks for one); --minutes <n>
 * (the whole run's hard limit, 1 to 10, default 4). Exit codes: 0 answered, 2 bad options, 3 the time limit passed, 4 the
 * model takes no pictures, 1 an error (a refusal by the server included, with its words).
 */
import path from 'node:path';
import { listModels, localEndpoint, readPictureInput, streamChat, type ChatMessage } from '../server/agents/managed/local-client.js';
import { pictureAllowance, promptTokensOf, toolPicturesWords, withPictures } from '../server/agents/managed/local-pictures.js';
import { readToolPicture } from '../server/agents/managed/tool-pictures.js';

function args(argv: string[]) {
  const out: { url?: string; picture?: string; ask: string; model?: string; keyEnv: string; minutes: number } = { ask: 'Make a picture of something, then tell me in two sentences what is in it.', keyEnv: 'STRATA_API_KEY', minutes: 4 };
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
  return { ...out, url: out.url, picture: path.resolve(out.picture) };
}

let o: ReturnType<typeof args>;
try { o = args(process.argv.slice(2)); } catch (error) { console.error((error as Error).message); process.exit(2); }
// the hard limit for the whole run: it ends the process whatever is in flight
const deadline = setTimeout(() => { console.error(`\nStopped: the run's ${o.minutes}-minute limit passed.`); process.exit(3); }, o.minutes * 60_000);
const stop = new AbortController();
const ms = (t: number) => `${((Date.now() - t) / 1000).toFixed(1)} s`;
const TOOL = 'media_result';

try {
  const picture = readToolPicture(o.picture, path.dirname(o.picture));
  if ('problem' in picture) { console.error(picture.problem); process.exit(2); }
  const allowance = pictureAllowance(picture.width, picture.height);
  const endpoint = localEndpoint(o.url, o.keyEnv, process.env, 'The model server');
  const models = await listModels(endpoint, stop.signal);
  const info = o.model ? models.find(m => m.id === o.model) : models[0];
  if (!info) { console.error(`The server lists ${models.map(m => m.id).join(', ') || 'no models'}${o.model ? `, not ${o.model}` : ''}.`); process.exit(1); }
  const sight = await readPictureInput(endpoint, info, stop.signal);
  console.log(`Server ${endpoint.host} · model ${info.id}${info.context ? ` · window ${info.context.toLocaleString('en-US')} tokens` : ''}`);
  console.log(`Picture input: ${sight.takes ? 'yes' : 'no'}${sight.source ? ` (from its ${sight.source})` : ' (its model list and /props say nothing of it)'}`);
  console.log(`Picture: ${picture.name} · ${picture.mimeType} · ${picture.bytes.toLocaleString('en-US')} bytes${picture.width ? ` · ${picture.width} x ${picture.height}` : ''} · Lattice Aspect's allowance ${allowance.toLocaleString('en-US')} tokens`);
  if (!sight.takes) { console.log('Not sent: a local agent is given a plain line in the tool\'s result for this model, not the picture.'); clearTimeout(deadline); process.exit(4); }
  // the exchange as a Local · Strata turn stores and sends it: the call, its result, then the tool's picture after the results
  const tools = [{ type: 'function', function: { name: TOOL, description: 'The picture a Creative Studio run made (a check: answered by this script, not run).', parameters: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] } } }];
  const messages: ChatMessage[] = [
    { role: 'system', content: 'You are a local agent in Lattice Aspect. Tools return their results to you; a picture a tool returns comes after its result.' },
    { role: 'user', content: o.ask },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_check_1', type: 'function', function: { name: TOOL, arguments: JSON.stringify({ run_id: '0badf00d' }) } }] },
    { role: 'tool', tool_call_id: 'call_check_1', content: JSON.stringify({ run_id: '0badf00d', state: 'done', kind: 'image', files: [{ kind: 'image', filename: picture.name }], attached_pictures: [picture.name] }) },
    { role: 'user', content: withPictures(toolPicturesWords(TOOL, [picture.name]), [`data:${picture.mimeType};base64,${picture.data}`]) },
  ];
  const request = { model: info.id, messages, tools };
  const added = Buffer.byteLength(JSON.stringify(request)) - Buffer.byteLength(JSON.stringify({ ...request, messages: messages.slice(0, -1) }));
  console.log(`The picture adds ${added.toLocaleString('en-US')} bytes to the request (${(4 * Math.ceil(picture.bytes / 3)).toLocaleString('en-US')} of them its base64).`);
  const t0 = Date.now();
  let first = 0;
  process.stdout.write(`\nYou: ${o.ask}\n(${TOOL} called, its result and its picture handed over)\nModel: `);
  const result = await streamChat(endpoint, request, { text: d => { if (!first) first = Date.now(); process.stdout.write(d); } }, stop.signal);
  console.log(`\n\nFinished (${result.finish ?? 'no finish reason'}) in ${ms(t0)}${first ? `, first words after ${((first - t0) / 1000).toFixed(1)} s` : ''}.`);
  if (result.toolCalls.length) console.log(`It also asked for ${result.toolCalls.map(c => c.function.name).join(', ')} (not run here).`);
  console.log(`Usage the server reported: ${result.usage ? JSON.stringify(result.usage) : 'none'}`);
  console.log(`Timings the server reported: ${result.timings ? JSON.stringify(result.timings) : 'none'}`);
  const counted = promptTokensOf(result);
  if (counted) console.log(`Prompt tokens by the server's count: ${counted.toLocaleString('en-US')} (the words and the tool's definition are a few hundred of them; the picture's allowance was ${allowance.toLocaleString('en-US')})`);
  clearTimeout(deadline);
  process.exit(0);
} catch (error) {
  console.error(`\n${(error as Error).message}`);
  clearTimeout(deadline);
  process.exit(1);
}
