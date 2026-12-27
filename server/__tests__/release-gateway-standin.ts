/**
 * The stand-in for the MCP gateway (server/mcp-gateway/index.ts), started as `node <stage>/gateway/server/mcp-gateway/index.mjs`
 * so its command line names its entry the way the real one's does. It listens on the stage's gateway port. "new": like the
 * gateway since review finding 5, it asks the stage app for the gateway proof every 200 ms, with the stage's delivery key,
 * and writes the answer where AOS_GATEWAY_BACKEND points (server/mcp-gateway/backend-state.ts). "old": like a gateway left
 * running from before, it only listens. Like a stand-in app it says who it is, an id of its own and a heartbeat on its
 * alive file (gateway-alive-<pid>), and records its start apart from the app's (gateway-pids.log, so a test that counts
 * the app's starts counts only those); it leaves on quit-all and ends by itself after 90 s.
 *
 * In a module of its own (open fault 2, 2026-11-23) so scripts/gateway-probe.mjs can run exactly this source outside vitest
 * (release-standin.ts imports the test helpers, which import vitest).
 */
export const standInGateway = (ctl: string) => `
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
const ctl = ${JSON.stringify(ctl)};
const arg = (name) => process.argv[process.argv.indexOf('--' + name) + 1];
const port = Number(arg('port')), service = Number(arg('service')), data = arg('data'), file = arg('file'), kind = arg('kind');
const mine = path.join(ctl, 'gateway-alive-' + process.pid), id = crypto.randomUUID();
fs.writeFileSync(mine, JSON.stringify({ startedAt: new Date().toISOString(), id }));
setInterval(() => { try { const t = new Date(); fs.utimesSync(mine, t, t); } catch { /* it is leaving */ } }, 200);
fs.appendFileSync(path.join(ctl, 'gateway-pids.log'), process.pid + ' ' + id + '\\n');
const server = net.createServer((socket) => socket.destroy());
server.listen(port, '127.0.0.1');
const leave = () => { try { fs.unlinkSync(mine); } catch { /* already gone */ } server.close(); process.exit(0); };
setTimeout(leave, 90000);
setInterval(() => { if (fs.existsSync(path.join(ctl, 'quit-all'))) leave(); }, 100);
if (kind === 'new') {
  let since, last;
  const ask = () => new Promise((resolve) => {
    let key;
    try { key = fs.readFileSync(path.join(data, 'mcp', 'delivery.key'), 'utf8').trim(); } catch { return resolve('unavailable'); }
    const nonce = crypto.randomBytes(32).toString('base64url');
    const req = http.get({ host: '127.0.0.1', port: service, path: '/api/platform/mcp/proof?nonce=' + nonce, agent: false, timeout: 1000 }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      // as Backend.proofState: no proof route (a build from before the proof) is "older"
      res.on('end', () => { if (res.statusCode === 404) return resolve('older'); try { resolve(JSON.parse(text).proof === crypto.createHmac('sha256', key).update('agentic-os gateway proof 1\\n127.0.0.1:' + service + '\\n' + nonce).digest('base64url') ? 'proven' : 'refused'); } catch { resolve('refused'); } });
    });
    req.on('timeout', () => { resolve('silent'); req.destroy(); });
    req.on('error', () => resolve('absent'));
  });
  // as the real gateway's watchBackend: a file that cannot be written is simply not written this time. A reader that holds it
  // open without delete-sharing (restart-gateway.ps1's Get-Content) makes the rename fail with EPERM; unhandled, that ended
  // this stand-in right after the helper saw it listen (open fault 2, measured by scripts/gateway-probe.mjs)
  const write = async () => {
    const state = await ask(), at = new Date().toISOString();
    if (state !== last) { since = at; last = state; }
    const temporary = file + '.' + process.pid + '.tmp';
    try { fs.writeFileSync(temporary, JSON.stringify({ version: 1, pid: process.pid, port, backend: service, state, checkedAt: at, since })); fs.renameSync(temporary, file); }
    catch { try { fs.rmSync(temporary, { force: true }); } catch { /* written next time */ } }
    setTimeout(write, 200);
  };
  void write();
}
`;
