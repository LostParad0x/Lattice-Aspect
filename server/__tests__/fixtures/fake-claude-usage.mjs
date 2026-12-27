// Stand-in for the Claude CLI asked for its own usage (server/platform/claude-cli-usage.ts): print mode with stream-json
// in and out, control requests answered one JSON object per line. It never starts Claude Code or reaches the network.
// Arguments: the log file, the mode, then the launch the reader passed. Its launch, its folder (and what is in it), the
// names of the environment variables it was given, every line it receives and when its input closes are written to the
// log, so a test sees exactly what the reader did. The usage answer is the cleaned real one beside this file
// (claude-get-usage.sample.json, Claude Code 2.1.329, 2026-11-19); the error words of the other modes are the builder's
// stand-ins, not words a real Claude CLI was seen to write.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { setInterval } from 'node:timers';
import { fileURLToPath } from 'node:url';

const [log, mode, ...launch] = process.argv.slice(2);
const record = (entry) => fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
const keys = Object.keys(process.env).map((k) => k.toUpperCase());
record({ event: 'spawn', cwd: process.cwd(), cwdEntries: fs.readdirSync(process.cwd()), launch, env: { keys, mcp: process.env.ENABLE_CLAUDEAI_MCP_SERVERS ?? null, ide: process.env.CLAUDE_CODE_AUTO_CONNECT_IDE ?? null, config: process.env.CLAUDE_CONFIG_DIR ?? null } });

const sample = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'claude-get-usage.sample.json'), 'utf8'));
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const success = (id, response) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
const failure = (id, error) => send({ type: 'control_response', response: { subtype: 'error', request_id: id, error } });
// what initialize answers: an account with an email, which the reader must never keep
const INIT = { commands: [], agents: [], models: [], account: { email: 'owner@personal.example', organization: 'owner@personal.example', subscriptionType: 'Claude Ultra', apiProvider: 'firstParty' }, pid: process.pid, claude_code_version: '9.9.9' };
const usage = () => sample.usageControlResponse.response.response;

if (mode === 'exit-unknown-option') { process.stderr.write("error: unknown option '--no-session-persistence'\n", () => process.exit(1)); }
if (mode === 'exit-plain') { process.stderr.write('Something went wrong owner@personal.example\nfatal: stand-in failure\n', () => process.exit(2)); }

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { record({ event: 'in-unparsed', line: line.slice(0, 200) }); return; }
  record({ event: 'in', message: m });
  if (mode === 'exit-unknown-option' || mode === 'exit-plain') return;
  if (m.type !== 'control_request') return;
  const id = m.request_id, subtype = m.request?.subtype;
  if (subtype === 'initialize') {
    if (mode === 'noise') { process.stdout.write('a warning that is not JSON\n'); send({ type: 'system', subtype: 'status', status: null }); send({ type: 'control_response', response: { subtype: 'success', request_id: 'other', response: {} } }); }
    return success(id, INIT);
  }
  if (subtype !== 'get_usage') return failure(id, `Unsupported control request subtype: ${subtype}`);
  switch (mode) {
    case 'silent': return;
    case 'error-unknown': return failure(id, 'Unknown control request subtype: get_usage');
    case 'error-other': return failure(id, 'stand-in: not logged in, owner@personal.example');
    case 'unavailable': return success(id, { ...usage(), rate_limits_available: false, rate_limits: null });
    case 'garbage': return success(id, { ...usage(), rate_limits: { something: { else: 1 }, limits: 'no' } });
    case 'spend-before':
      send({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'Hello' }] } });
      return success(id, usage());
    case 'spend-after':
      success(id, usage());
      return send({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01 });
    case 'asks-back':
      // the CLI asking the host something (no tool, hook or MCP server is set up, so this is unexpected): never answered
      send({ type: 'control_request', request_id: 'cli_1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
      return success(id, usage());
    case 'huge':
      for (let i = 0; i < 12; i++) send({ type: 'system', subtype: 'status', padding: 'x'.repeat(100_000) });
      return;
    default: return success(id, usage());
  }
});
// Claude Code leaves when its input closes; 'stubborn' does not, so only its handle can end it
rl.on('close', () => { record({ event: 'stdin-closed' }); if (mode !== 'stubborn' && mode !== 'silent') process.exit(0); });
if (mode === 'stubborn' || mode === 'silent') setInterval(() => undefined, 1000);
