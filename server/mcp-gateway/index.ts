import { Backend } from './backend.js';
import { Credentials, turnCapFrom } from './security.js';
import { startGateway } from './server.js';
import { startRemoteListeners } from './remote.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventService } from './event-service.js';
import { EventStore } from './event-store.js';
import { IssueEvents } from './issue-events.js';
import { requirePrivateEventStorage } from './event-config.js';
import { updateInProgress } from './updating.js';
import { publishGatewayStatus } from './status.js';
import { watchBackend } from './backend-state.js';
import { resolveGatewayStartupConfig } from './startup.js';

try {
  const startup = resolveGatewayStartupConfig(process.env);
  const { clientsFile: file, port } = startup;
  // send_message delivers with the service's own key (server/platform/mcp-inbox.ts); unset, nothing is ever sent.
  // While an install has the app closed, a call is answered "updating, try again" (updating.ts), not "not running".
  const backend = new Backend(startup.backendUrl, undefined, undefined, process.env.AOS_MCP_DELIVERY_KEY_FILE || undefined, () => updateInProgress());
  const turnCap = turnCapFrom(process.env.AOS_MCP_AURA_TURNS_PER_HOUR);
  const credentials = new Credentials(file);
  const gateway = await startGateway({ credentials, backend, port, turnCap });
  process.stderr.write(`Agentic OS read-only MCP listening at ${gateway.url}\n`);
  // What the app's health list may know of this gateway (status.ts): that it runs, on which tool contracts, and each
  // client's id and expiry as this process reads them from the registry. Never a hash, a token or a path.
  const status = publishGatewayStatus({ file: startup.statusFile, port, registry: () => credentials.read() });
  // whether the service proves it holds the delivery key, so this gateway can read from it (backend-state.ts): what the
  // install checks after it opens the app again, since a connection to this port tells nothing about that
  const backendState = watchBackend({ file: startup.backendStateFile, backend, port });
  // Remote listeners only when the owner names a remote configuration; one that does not validate is not started.
  const remote = process.env.AOS_MCP_REMOTE_FILE;
  const eventsDir = process.env.AOS_MCP_EVENTS_DIR, eventsKeyFile = process.env.AOS_MCP_EVENTS_KEY_FILE;
  const remotes: Array<{ close: () => Promise<void> }> = [];
  if (remote) {
    try {
      const r = await startRemoteListeners({ file: remote, clientsFile: file, backend, localPort: port, turnCap, ...((eventsDir || eventsKeyFile) ? { eventFactory: async (listener, auth, profile) => {
        if (listener.id !== 'aura' || listener.auth.kind !== 'oauth') return undefined;
        if (!eventsDir || !eventsKeyFile || !path.isAbsolute(eventsDir) || !path.isAbsolute(eventsKeyFile)) throw new Error('Events are not configured.');
        const directory = fs.realpathSync(eventsDir), keyPath = path.resolve(eventsKeyFile);
        const stat = fs.lstatSync(keyPath);
        if (directory.startsWith('\\\\') || path.dirname(fs.realpathSync(keyPath)).toLowerCase() !== directory.toLowerCase() || !stat.isFile() || stat.size > 128) throw new Error('Events are not configured.');
        requirePrivateEventStorage(directory, keyPath);
        const encoded = fs.readFileSync(keyPath, 'utf8').trim(), key = Buffer.from(encoded, 'base64');
        try {
          if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('Events are not configured.');
          const store = await EventStore.open(path.join(directory, `${listener.id}-events.sqlite`), key);
          // issue and release events (package D): their own tables in the same file; tables it cannot read leave them off
          let issues: IssueEvents | undefined;
          try { issues = new IssueEvents({ store: store.issueStore(), backend, auth, listener: listener.id, enabled: profile.enabled, access: profile.eventAccess }); }
          catch { process.stderr.write(`Issue events for ${listener.id} refused: its issue tables did not validate. Message events run.\n`); }
          return new EventService({ store, backend, auth, listener: listener.id, enabled: profile.enabled, access: profile.eventAccess, ...(issues ? { issues } : {}) });
        }
        finally { key.fill(0); }
      } } : {}) });
      remotes.push(...r.started);
      for (const s of r.started) process.stderr.write(`Remote listener ${s.id} listening at ${s.url}\n`);
      for (const id of r.refused) process.stderr.write(`Remote listener ${id} refused: check its keys, principals, credentials and port.\n`);
      for (const id of r.eventsRefused) process.stderr.write(`Event support for ${id} refused: ${r.eventsRefusedReasons[id] ?? 'review the event access requirements.'}\n`);
    } catch {
      process.stderr.write('Remote listeners refused: the remote configuration did not validate. The local listener runs.\n');
    }
  }
  let closing = false;
  const close = () => { if (closing) return; closing = true; status.stop(); backendState.stop(); void Promise.all([gateway.close(), ...remotes.map((r) => r.close())]).then(() => process.exit(0), () => process.exit(1)); };
  process.on('SIGINT', close); process.on('SIGTERM', close);
} catch {
  // Do not echo JSON parse errors, filesystem paths or credential material at startup.
  process.stderr.write('MCP startup refused. Check the dedicated registry, local backend URL and available port; see docs/MCP-GATEWAY.md.\n');
  process.exitCode = 1;
}
