import fs from 'node:fs';
import path from 'node:path';
import { coded } from '../lib/http.js';
import { updateClient } from '../mcp-gateway/clients.js';
import { ALL_TOOL_NAMES, type ToolName } from '../mcp-gateway/contracts.js';
import { GATEWAY_STATUS_FRESH_MS, readGatewayStatus, type ClientExpiry } from '../mcp-gateway/status.js';
import type { ConnectionsRegistry } from './registry.js';
import type { ConnectionBasis, ConnectionLevel } from '../../shared/trust.js';
import { ASSISTANT_ID_RE, ASSISTANT_MAX_HOURS, EVERYONE, assistantConnectionId, validateManifest, type Act, type AssistantKey, type AssistantsGroup, type ConnectionManifest, type ConnectionRecord, type ConnectionRow } from '../../shared/connections.js';
import { V1_MCP_SERVER_NAME, V2_MCP_SERVER_NAME, assertV2RuntimeIsolation, resolveInstallChannel } from '../../shared/install-channel.js';

/**
 * Assistants in Connections (upgrade plan 4b.3, 2026-11-10): external AI assistants that reach Agentic OS through its MCP
 * gateway with a scoped key, each listed with what it may do and when its key lapses, and added, rotated and revoked from
 * the page instead of the command line.
 *
 * Listing reads only what the gateway publishes about its own clients (mcp-gateway/status.ts: an id, an expiry and the
 * scope names each), the same file the health list reads. The service never opens the key registry, which holds the
 * token hashes. Issuing, rotating and revoking call the gateway's own owner function (mcp-gateway/clients.ts
 * updateClient) as it is: it writes the new token to a file beside the registry (it requires that folder), and this
 * service reads that file once, removes it, and hands the token to the one answer that asked for it. The token is never
 * kept, logged or written anywhere else by Agentic OS, and no other answer carries it.
 *
 * Each client is also a Connections record (kind assistant, id "assistant:<client id>", the same client id the trust
 * model's external principal carries), for its row and the change record. What it may do is its level (4b.5), set by the
 * owner in the trust model (off, read, or read and act; TrustService.assistantLevel) and shown in its row; its 4b.3 switch
 * and "who it is on for" decided nothing and are no longer offered (connections/routes.ts refuses them). Neither level
 * revokes anything: the gateway keeps accepting its key until it is revoked or lapses, and the row says so.
 */
export type IssueFn = typeof updateClient;
export interface AssistantPlaces {
  registryFile: string;
  gatewayPort: number;
  serverName?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}
export interface AssistantsDeps {
  places: () => AssistantPlaces;
  statusFile: string;
  registry: ConnectionsRegistry;
  /** The gateway's issue function; a test hands a stand-in. */
  issue?: IssueFn;
  now?: () => number;
  /** What each assistant may do through its key now (upgrade plan 4b.5; TrustService.assistantLevel). Absent: as its key allows. */
  level?: (clientId: string) => { level: ConnectionLevel; basis: ConnectionBasis };
}

const CONVERSATION_READS = new Set(['list_conversations', 'read_messages', 'read_managed_messages']);
const STARTS = new Set(['orchestrate', 'create_team', 'add_team_members', 'voice_action']);
const SENDS = new Set(['send_message', 'send_managed_message']);
/** What an assistant's row says about its level (4b.5), in place of the switch that revoked nothing (4b.3). */
export const LEVEL_NOTE = 'Its level holds from its next call: Off refuses every call it makes and every event notice it would be sent (which conversation has a new message, never the text), keeping its subscriptions for when you turn it on again, and Read refuses those that act. Its key stays valid either way; revoke it to end it.';
/** Said beside it while the gateway runs code from before this build (its published status says its code changed). */
export const OLD_GATEWAY_NOTE = 'The gateway is running an older build until it is restarted: until then Off does not stop this assistant reading the app\'s state (agents, teams, usage, activity, conversations) or receiving its event notices, and a refused call reaches it as "backend unavailable". Its sends, team starts, proposals and note reads are refused already.';
const TOKEN_RE = /^aos_mcp_[A-Za-z0-9_-]{16,200}$/;

const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** What a client may do as a manifest: declared from its scopes when they are known, assumed cautiously when not. */
export function assistantManifest(clientId: string, name: string, scopes: readonly string[] | undefined, issuedHere: boolean): ConnectionManifest {
  const s = scopes ?? [];
  const acts: Act[] = [...(s.some((x) => SENDS.has(x)) ? ['send' as const] : []), ...(s.includes('propose_workspace') || s.includes('issues_write') ? ['write' as const] : []), ...(s.some((x) => STARTS.has(x)) ? ['start' as const] : [])];
  return validateManifest({
    schema: 1, id: assistantConnectionId(clientId), kind: 'assistant', name, version: 'gateway key',
    description: issuedHere ? 'An external assistant with a gateway key issued in Lattice Aspect.' : 'A gateway client found in the list the gateway publishes.',
    origin: { type: 'built-in', note: 'MCP gateway client' }, needs: { tools: s },
    ...(scopes ? { may: { reads: s.some((x) => CONVERSATION_READS.has(x)) ? 'anything' : 'nothing', scripts: false, network: true, acts } } : {}),
  }).manifest!;
}

/** A client id from a name: lower case letters, digits and dashes, starting with a letter, as the gateway accepts. */
export function clientIdFor(name: string): string {
  let id = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(id)) id = `a-${id}`;
  return id.slice(0, 40).replace(/-+$/, '');
}

export class AssistantsService {
  /** The gateway's issue function (a test sets a stand-in here). */
  issueFn: IssueFn;
  private readonly now: () => number;
  /** Clients revoked from this page since start: the published list still names them until the gateway's next write. */
  private readonly revoked = new Set<string>();

  constructor(private readonly deps: AssistantsDeps) {
    this.issueFn = deps.issue ?? updateClient;
    this.now = deps.now ?? Date.now;
  }

  private status() { return readGatewayStatus(this.deps.statusFile); }

  group(): AssistantsGroup {
    const st = this.status(), pl = this.deps.places();
    return {
      status: !st ? 'none' : this.now() - Date.parse(st.writtenAt) <= GATEWAY_STATUS_FRESH_MS ? 'fresh' : 'stale',
      ...(st ? { statusAt: st.writtenAt } : {}),
      canIssue: fs.existsSync(path.dirname(pl.registryFile)),
      address: `http://127.0.0.1:${pl.gatewayPort}/mcp`,
      header: 'Authorization: Bearer <token>',
      maxHours: ASSISTANT_MAX_HOURS,
    };
  }

  private listed(): ClientExpiry[] { return this.status()?.clients ?? []; }
  private records(): ConnectionRecord[] { return this.deps.registry.list().filter((r) => r.manifest.kind === 'assistant' && r.id.startsWith('assistant:')); }

  rows(): ConnectionRow[] {
    const listed = new Map(this.listed().map((c) => [c.id, c])), records = new Map(this.records().map((r) => [r.id.slice('assistant:'.length), r]));
    const ids = [...new Set([...listed.keys(), ...records.keys()])].sort(), status = this.status();
    return ids.map((clientId): ConnectionRow => {
      const pub = listed.get(clientId), rec = records.get(clientId), revoked = this.revoked.has(clientId);
      const recorded = rec?.manifest.needs.tools.length ? rec.manifest.needs.tools : undefined;
      const scopes = pub?.scopes ?? recorded;
      // a record's switch from 4b.3 revoked nothing and decided nothing; the row is on, and its level says what it may do
      const base: ConnectionRecord = { ...(rec ?? { id: assistantConnectionId(clientId), manifest: assistantManifest(clientId, clientId, scopes, false), scope: EVERYONE, updatedAt: status?.writtenAt ?? new Date(this.now()).toISOString() }), on: true };
      const level = this.deps.level?.(clientId) ?? { level: 'act' as const, basis: 'key' as const };
      const notes = [revoked ? 'Revoked: the gateway refuses its key now; its published list catches up within five minutes.' : LEVEL_NOTE];
      if (!revoked && level.level !== 'act' && status?.codeChanged) notes.push(OLD_GATEWAY_NOTE);
      if (!pub && !revoked) notes.push('Not in the gateway\'s last published list: it publishes every five minutes, so a key issued since appears then.');
      return {
        ...base, recorded: !!rec,
        assistant: { clientId, ...(scopes ? { scopes: [...scopes] } : {}), scopesFrom: pub?.scopes ? 'gateway' : recorded ? 'issued here' : 'unknown', ...(pub ? { expiresAt: pub.expiresAt } : {}), listed: !!pub, revoked, level: level.level, basis: level.basis },
        // its level is set in the trust model (POST /api/trust/connections/assistant); the switch and "who it is on for"
        // of 4b.3 decided nothing for an assistant, so they are not offered (upgrade plan 4b.5: no control that does nothing)
        can: { toggle: false, scope: false, remove: false, level: !revoked },
        note: notes.join(' '),
      };
    });
  }

  private clientOf(id: string): string {
    const clientId = id.startsWith('assistant:') ? id.slice('assistant:'.length) : id;
    if (!ASSISTANT_ID_RE.test(clientId)) throw coded('There is no such assistant.', 'NOT_FOUND');
    return clientId;
  }

  private known(clientId: string): boolean { return this.listed().some((c) => c.id === clientId) || !!this.deps.registry.get(assistantConnectionId(clientId)); }

  /** A client the gateway lists is recorded here, on for everyone, before its first change (as a skill is). */
  ensureRecorded(id: string, by: string): void {
    const clientId = this.clientOf(id), cid = assistantConnectionId(clientId);
    if (this.deps.registry.get(cid)) return;
    const pub = this.listed().find((c) => c.id === clientId);
    if (!pub) throw coded('There is no such assistant.', 'NOT_FOUND');
    this.deps.registry.add(assistantManifest(clientId, clientId, pub.scopes, false), by, { on: true, summary: `${clientId} recorded as the gateway lists it, on for everyone.` });
  }

  private hours(h: unknown): number {
    if (!Number.isInteger(h) || (h as number) < 1 || (h as number) > ASSISTANT_MAX_HOURS) throw coded(`A key lasts 1 to ${ASSISTANT_MAX_HOURS} hours.`, 'BAD_REQUEST');
    return h as number;
  }

  private entryNameOf(pl: AssistantPlaces): string {
    if (pl.serverName) return pl.serverName;
    const channel = resolveInstallChannel({ env: pl.env ?? process.env });
    return channel === 'v2' ? V2_MCP_SERVER_NAME : V1_MCP_SERVER_NAME;
  }

  private assertSafePlaces(pl: AssistantPlaces): void {
    const env = pl.env ?? process.env;
    if (resolveInstallChannel({ env }) !== 'v2') return;
    if (this.entryNameOf(pl) === V1_MCP_SERVER_NAME) {
      throw coded('Side-by-side v2 refuses to hand out v1\'s MCP config entry name.', 'CONFLICT');
    }
    try {
      assertV2RuntimeIsolation({
        channel: 'v2',
        env,
        home: pl.home,
        gatewayPort: pl.gatewayPort,
        gatewayDir: path.dirname(path.resolve(pl.registryFile)),
        clientsFile: path.resolve(pl.registryFile),
      });
    } catch (error) {
      throw coded((error as Error).message, 'CONFLICT');
    }
  }

  /** A fresh file beside the registry for the issue function to create: it refuses a name that exists. */
  private tokenFile(clientId: string): string {
    const pl = this.deps.places();
    this.assertSafePlaces(pl);
    const dir = path.dirname(pl.registryFile);
    if (!fs.existsSync(dir)) throw coded('The gateway\'s private credentials folder is not set up on this PC yet (docs/MCP-GATEWAY.md, "Local setup"), so no key can be issued.', 'CONFLICT');
    return path.join(dir, `${clientId}.${this.now().toString(36)}.token`);
  }

  private call(input: Parameters<IssueFn>[1], what: string): void {
    const pl = this.deps.places();
    this.assertSafePlaces(pl);
    try { this.issueFn(pl.registryFile, input); }
    catch (error) {
      // a token written before the registry refused is inert (clients.ts), and is not left lying beside it
      if ('tokenFile' in input) try { fs.rmSync(input.tokenFile, { force: true }); } catch { /* the gateway's own note covers an orphan */ }
      // the gateway's messages name no secret (a lock's owner pid at the most); they are passed on as they are
      throw coded(`${what}: ${String((error as Error)?.message ?? 'the gateway refused').slice(0, 400)}`, 'CONFLICT');
    }
  }

  /** Reads the token the issue function wrote, once, and removes its file. */
  private take(file: string): { token: string; removed: boolean } {
    let token: string;
    try { token = fs.readFileSync(file, 'utf8').trim(); } catch { throw coded('The key was made but its file could not be read; rotate it for a new one.', 'CONFLICT'); }
    if (!TOKEN_RE.test(token)) throw coded('The key file did not hold a gateway key; rotate it for a new one.', 'CONFLICT');
    let removed = true;
    try { fs.rmSync(file); } catch { removed = false; }
    return { token, removed };
  }

  private key(clientId: string, scopes: string[], expiresAt: string, file: string, taken: { token: string; removed: boolean }): AssistantKey {
    const pl = this.deps.places();
    const entryName = this.entryNameOf(pl);
    const g = this.group();
    return {
      clientId, scopes, expiresAt, token: taken.token, address: g.address, header: `Authorization: Bearer ${taken.token}`,
      config: JSON.stringify({ mcpServers: { [entryName]: { url: g.address, headers: { Authorization: `Bearer ${taken.token}` } } } }, null, 2),
      tokenFile: { path: file, removed: taken.removed },
      once: 'This key is shown once, here. Lattice Aspect keeps no copy and will not show it again: copy it into the assistant now, or rotate the key later for a new one.',
    };
  }

  /** "Add an assistant": a new gateway client with exactly these scopes and this duration. The one answer with its token. */
  issue(input: { name: string; scopes: string[]; hours: number }, by: string): AssistantKey {
    const name = input.name.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!name) throw coded('Give the assistant a name.', 'BAD_REQUEST');
    const clientId = clientIdFor(name);
    if (!ASSISTANT_ID_RE.test(clientId)) throw coded('The name needs at least two letters or digits.', 'BAD_REQUEST');
    const scopes = [...new Set(input.scopes)];
    if (!scopes.length || scopes.some((s) => !(ALL_TOOL_NAMES as readonly string[]).includes(s))) throw coded('Choose one or more of the gateway\'s scopes.', 'BAD_REQUEST');
    const hours = this.hours(input.hours);
    if (this.known(clientId) || this.revoked.has(clientId)) throw coded(`A client named ${clientId} is known already. Choose another name, or rotate that one's key.`, 'CONFLICT');
    const file = this.tokenFile(clientId), expiresAt = new Date(this.now() + hours * 3_600_000).toISOString();
    this.call({ action: 'issue', id: clientId, scopes: scopes as ToolName[], hours, tokenFile: file }, 'No key was issued');
    const taken = this.take(file);
    this.deps.registry.add(assistantManifest(clientId, name, scopes, true), by, { on: true, summary: `${name} (${clientId}) added with a gateway key for ${scopes.join(', ')}; it lapses on ${dateOf(Date.parse(expiresAt))}.` });
    return this.key(clientId, scopes, expiresAt, file, taken);
  }

  /** A new key for the same client id (its scopes stay); the old key stops at once. The one answer with the new token. */
  rotate(id: string, hours: number, by: string): AssistantKey {
    const clientId = this.clientOf(id), h = this.hours(hours);
    if (!this.known(clientId) || this.revoked.has(clientId)) throw coded('There is no such assistant.', 'NOT_FOUND');
    const file = this.tokenFile(clientId), expiresAt = new Date(this.now() + h * 3_600_000).toISOString();
    this.call({ action: 'rotate', id: clientId, hours: h, tokenFile: file }, 'The key was not rotated');
    const taken = this.take(file);
    const row = this.rows().find((r) => r.assistant?.clientId === clientId);
    this.ensureRecorded(clientId, by);
    this.deps.registry.noteChange(assistantConnectionId(clientId), 'rotated', by, `${clientId}'s key rotated: the old key stopped at once; the new one lapses on ${dateOf(Date.parse(expiresAt))}.`);
    return this.key(clientId, row?.assistant?.scopes ?? [], expiresAt, file, taken);
  }

  /** Revokes a client at the gateway, which refuses its key from then on. `confirm` must name the client. */
  revoke(id: string, confirm: string, by: string): { revoked: string } {
    const clientId = this.clientOf(id);
    if (confirm !== clientId) throw coded(`Confirm by naming the client: ${clientId}.`, 'BAD_REQUEST');
    if (!this.known(clientId) || this.revoked.has(clientId)) throw coded('There is no such assistant.', 'NOT_FOUND');
    this.call({ action: 'revoke', id: clientId }, 'Nothing was revoked');
    this.revoked.add(clientId);
    const cid = assistantConnectionId(clientId), summary = `${clientId} revoked: the gateway refuses its key from now on.`;
    if (this.deps.registry.get(cid)) this.deps.registry.remove(cid, by, summary, 'revoked');
    else this.deps.registry.noteChange({ id: cid, manifest: assistantManifest(clientId, clientId, this.listed().find((c) => c.id === clientId)?.scopes, false) }, 'revoked', by, summary);
    return { revoked: clientId };
  }
}
