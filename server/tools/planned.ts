import { z } from 'zod/v4';
import type { ToolDescriptor } from '../../shared/platform.js';
import { NO_EFFECTS, defineTool, type ToolEffects, type ToolSpec } from './registry.js';
import { projectIdSchema, relPathSchema } from './project.js';
import { ownerName, ownerRef } from '../lib/owner.js';

/**
 * The rest of the map (2026-10-24): tools described so the catalog shows what the shared layer will cover and what each
 * needs first. None has an implementation, so none can be called; each says why. Their schemas are the intended
 * contract, not a promise. Where a human path already exists (the Editor's Save, the Terminal panel, the outbox's
 * confirmation), it stays the way to do that thing. docs/AGENTIC-OS-TOOL-ARCHITECTURE.md gives each one's priority.
 */

const count = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const rev = z.string().regex(/^(?:HEAD(?:~\d{1,4}|\^{1,4})?|[0-9a-f]{4,64})$/).describe('HEAD, HEAD~N, HEAD^ or a commit id');
const commandOutput = z.object({ exitCode: z.number().int().nullable(), stdout: z.string(), stderr: z.string(), truncated: z.boolean(), timedOut: z.boolean() }).strict();
const sessionKey = z.string().regex(/^(?:claude|codex):[A-Za-z0-9_-]{1,64}$/).describe('A session key from the agents list');
/**
 * A command's access, asked for per call and decided separately from starting it: starting needs local-exec; project-write
 * also needs local-write; network on needs a network grant. Credentials and production are never on offer.
 */
const commandAccess = z.object({
  files: z.enum(['project-read', 'project-write']).default('project-read').describe('project-write also needs the local-write class'),
  network: z.enum(['off', 'granted']).default('off').describe('granted: only under a network grant from the owner'),
}).strict();

type Planned = Omit<ToolSpec, 'availability' | 'run' | 'audit' | 'effects'> & { effects: Partial<ToolEffects>; availability: ToolDescriptor['availability'] };

function planned(p: Planned): ToolSpec {
  return defineTool({ ...p, effects: { ...NO_EFFECTS, ...p.effects }, audit: p.permission === 'read' ? 'observation' : 'action', availability: () => p.availability });
}

const schemaOnly = (reason: string): ToolDescriptor['availability'] => ({ state: 'schema-only', reason });
const unavailable = (reason: string): ToolDescriptor['availability'] => ({ state: 'unavailable', reason });
/** A pointer into AGENTS.md, for the owner's own install only: no other install holds that file. */
const rule = (n: number): string => (ownerName() ? ` (AGENTS.md rule ${n})` : '');

export function plannedTools(): ToolSpec[] {
  return [
    // ---------------------------------------------------------------- filesystem
    planned({
      id: 'files.write', name: 'Write a project file', category: 'filesystem', environment: 'service', providers: ['user', 'managed-agent'],
      description: 'Create or replace a text file inside a project, refused when the file changed since `baseVersion` (null for a new file).',
      input: z.object({ projectId: projectIdSchema, path: relPathSchema.min(1), text: z.string().max(4 * 1024 * 1024), baseVersion: sha256.nullable(), encoding: z.enum(['utf-8', 'utf-8-bom', 'utf-16le', 'utf-16be']).default('utf-8'), eol: z.enum(['lf', 'crlf', 'cr']).default('lf') }).strict(),
      output: z.object({ projectId: z.string(), path: z.string(), version: sha256, size: count }).strict(),
      permission: 'local-write', approval: 'per-call', timeoutMs: 10_000, cancellable: false, effects: { writesFiles: true },
      availability: schemaOnly('The Editor’s explicit Save (FileService.writeText, with its base-version check) is the human path. A caller’s write first needs a per-call approval flow.'),
    }),
    planned({
      id: 'files.move', name: 'Move or rename a project file', category: 'filesystem', environment: 'service', providers: ['user', 'managed-agent'],
      description: 'Move or rename a file or folder inside one project; refused when something is already at the destination.',
      input: z.object({ projectId: projectIdSchema, from: relPathSchema.min(1), to: relPathSchema.min(1) }).strict(),
      output: z.object({ projectId: z.string(), from: z.string(), to: z.string() }).strict(),
      permission: 'local-write', approval: 'per-call', timeoutMs: 10_000, cancellable: false, effects: { writesFiles: true },
      availability: schemaOnly('FileService has no move; it needs one that refuses to overwrite, and a per-call approval flow.'),
    }),
    planned({
      id: 'files.delete', name: 'Delete a project file', category: 'filesystem', environment: 'service', providers: ['user'],
      description: 'Delete a file or folder inside a project.',
      input: z.object({ projectId: projectIdSchema, path: relPathSchema.min(1) }).strict(),
      output: z.object({ projectId: z.string(), path: z.string(), recycled: z.boolean() }).strict(),
      permission: 'destructive', approval: 'blocked', timeoutMs: 10_000, cancellable: false, effects: { writesFiles: true, irreversible: true },
      availability: schemaOnly('Destructive, which this build never grants. A later version would move items to the Recycle Bin and still ask each time.'),
    }),
    // ---------------------------------------------------------------- code
    planned({
      id: 'code.search', name: 'Search project text', category: 'code', environment: 'service', providers: ['user', 'managed-agent'],
      description: 'Lines matching a text or a regular expression in a project’s files, skipping what the Explorer refuses, with file, byte and match limits.',
      input: z.object({ projectId: projectIdSchema, query: z.string().min(2).max(200), path: relPathSchema.default(''), regex: z.boolean().default(false), caseSensitive: z.boolean().default(false), limit: z.number().int().min(1).max(500).default(100) }).strict(),
      output: z.object({ projectId: z.string(), matches: z.array(z.object({ path: z.string(), line: count, column: count, preview: z.string().max(400) }).strict()).max(500), truncated: z.boolean(), filesSearched: count }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 15_000, cancellable: true, effects: { readsFiles: true },
      availability: schemaOnly('FileService.find matches file names only. Content search with byte, file and match limits is the next read tool to build.'),
    }),
    planned({
      id: 'code.symbols', name: 'Find code symbols', category: 'code', environment: 'service', providers: ['user', 'managed-agent'],
      description: 'Functions, classes and other symbols by name in a project, with their files and lines.',
      input: z.object({ projectId: projectIdSchema, query: z.string().min(1).max(200), limit: z.number().int().min(1).max(500).default(100) }).strict(),
      output: z.object({ projectId: z.string(), symbols: z.array(z.object({ name: z.string(), kind: z.string(), path: z.string(), line: count }).strict()).max(500), truncated: z.boolean() }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 15_000, cancellable: true, effects: { readsFiles: true },
      availability: unavailable('No symbol index ships with Lattice Aspect; the base CLI’s code map is a separate tool, not part of the app.'),
    }),
    // ---------------------------------------------------------------- terminal
    ...(['powershell', 'cmd'] as const).map((shell) => planned({
      id: `terminal.${shell}`, name: shell === 'powershell' ? 'Run a PowerShell command' : 'Run a CMD command', category: 'terminal', environment: 'windows', providers: ['user', 'managed-agent'],
      description: `Run one ${shell === 'powershell' ? 'PowerShell' : 'CMD'} command in a project folder and return its bounded output. Starting it needs local-exec; the files and network it may reach are asked for separately in \`access\`.`,
      input: z.object({ projectId: projectIdSchema, cwd: relPathSchema.default(''), command: z.string().min(1).max(8000), timeoutMs: z.number().int().min(1000).max(600_000).default(60_000), access: commandAccess.default({ files: 'project-read', network: 'off' }) }).strict(),
      output: commandOutput,
      permission: 'local-exec', approval: 'per-call', timeoutMs: 600_000, cancellable: true, effects: { process: 'caller-command', readsFiles: true },
      availability: schemaOnly(`The Terminal panel is the human path: PowerShell sessions start only from ${ownerRef()}’s explicit New session. A caller’s command first needs a confinement boundary (an AppContainer like Codex Project Restricted), so that starting it grants nothing else.`),
    })),
    planned({
      id: 'terminal.wsl', name: 'Run a WSL command', category: 'terminal', environment: 'wsl', providers: ['user', 'managed-agent'],
      description: 'Run one command in a WSL distribution in a project folder and return its bounded output, with access asked for as for the Windows shells.',
      input: z.object({ projectId: projectIdSchema, distribution: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(), cwd: relPathSchema.default(''), command: z.string().min(1).max(8000), timeoutMs: z.number().int().min(1000).max(600_000).default(60_000), access: commandAccess.default({ files: 'project-read', network: 'off' }) }).strict(),
      output: commandOutput,
      permission: 'local-exec', approval: 'per-call', timeoutMs: 600_000, cancellable: true, effects: { process: 'caller-command', readsFiles: true },
      availability: unavailable('Lattice Aspect neither detects nor confines WSL; nothing in this build starts it.'),
    }),
    // ---------------------------------------------------------------- git
    planned({
      id: 'git.diff', name: 'Git diff', category: 'git', environment: 'service', providers: ['user', 'managed-agent'],
      description: 'A project repository’s uncommitted (or staged) diff, bounded, with paths limited to the project.',
      input: z.object({ projectId: projectIdSchema, staged: z.boolean().default(false), base: rev.optional(), paths: z.array(relPathSchema.min(1)).max(20).default([]), stat: z.boolean().default(false), maxChars: z.number().int().min(1).max(200_000).default(100_000) }).strict(),
      output: z.object({ projectId: z.string(), text: z.string().max(200_000), truncated: z.boolean() }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 15_000, cancellable: true, effects: { process: 'fixed-helper', readsFiles: true },
      availability: schemaOnly('git-broker.ts already answers diff for Codex Project Restricted runtimes with fixed arguments (no external diff or text conversion); this wraps that for a project, redacted.'),
    }),
    planned({
      id: 'git.log', name: 'Git log', category: 'git', environment: 'service', providers: ['user', 'managed-agent'],
      description: 'Recent commits of a project repository: hash, author date and subject.',
      input: z.object({ projectId: projectIdSchema, limit: z.number().int().min(1).max(100).default(20), path: relPathSchema.optional() }).strict(),
      output: z.object({ projectId: z.string(), commits: z.array(z.object({ hash: z.string(), at: z.string(), subject: z.string().max(300) }).strict()).max(100), truncated: z.boolean() }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 15_000, cancellable: true, effects: { process: 'fixed-helper', readsFiles: true },
      availability: schemaOnly('lib/git.ts recentCommits and git-broker.ts log exist; this exposes them for a project.'),
    }),
    planned({
      id: 'git.commit', name: 'Git commit', category: 'git', environment: 'service', providers: ['user'],
      description: 'Commit the staged changes (or the named paths) of a project repository with a message.',
      input: z.object({ projectId: projectIdSchema, message: z.string().min(1).max(5000), paths: z.array(relPathSchema.min(1)).max(200).optional() }).strict(),
      output: z.object({ projectId: z.string(), commit: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict(),
      permission: 'provider-write', approval: 'per-call', timeoutMs: 30_000, cancellable: false, effects: { process: 'fixed-helper', readsFiles: true, providerChange: true },
      availability: schemaOnly(`Commits need ${ownerRef()}’s OK each time${rule(4)}. Team Workspaces’ integration review is the current path for agents’ changes.`),
    }),
    planned({
      id: 'git.branch.create', name: 'Create a Git branch', category: 'git', environment: 'service', providers: ['user'],
      description: 'Create a branch in a project repository at HEAD or a given commit, without switching to it.',
      input: z.object({ projectId: projectIdSchema, name: z.string().regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/), from: rev.optional() }).strict(),
      output: z.object({ projectId: z.string(), branch: z.string(), head: z.string() }).strict(),
      permission: 'provider-write', approval: 'per-call', timeoutMs: 15_000, cancellable: false, effects: { process: 'fixed-helper', readsFiles: true, providerChange: true },
      availability: schemaOnly(`Repository changes need ${ownerRef()}’s OK each time.`),
    }),
    planned({
      id: 'git.push', name: 'Git push', category: 'git', environment: 'windows', providers: ['user'],
      description: 'Push a branch of a project repository to origin.',
      input: z.object({ projectId: projectIdSchema, branch: z.string().min(1).max(200) }).strict(),
      output: z.object({ projectId: z.string(), remote: z.literal('origin'), branch: z.string(), pushed: z.boolean() }).strict(),
      permission: 'provider-write', approval: 'per-call', timeoutMs: 120_000, cancellable: true, effects: { process: 'fixed-helper', readsFiles: true, providerChange: true, network: 'any' },
      availability: schemaOnly(`Pushes need ${ownerRef()}’s OK each time${rule(4)} and use ${ownerRef()}’s own Git sign-in, which Lattice Aspect never reads.`),
    }),
    planned({
      id: 'git.pr.create', name: 'Open a pull request', category: 'git', environment: 'cloud', providers: ['user'],
      description: 'Open a pull request for a pushed branch at the repository’s provider.',
      input: z.object({ projectId: projectIdSchema, base: z.string().min(1).max(200), head: z.string().min(1).max(200), title: z.string().min(1).max(300), body: z.string().max(20_000).default(''), draft: z.boolean().default(true) }).strict(),
      output: z.object({ url: z.url() }).strict(),
      permission: 'provider-write', approval: 'per-call', timeoutMs: 60_000, cancellable: true, effects: { providerChange: true, network: 'any' },
      availability: unavailable('Lattice Aspect has no provider (GitHub) integration and reads no provider sign-in.'),
    }),
    // ---------------------------------------------------------------- remote
    planned({
      id: 'remote.ssh.exec', name: 'Run a command over SSH', category: 'remote', environment: 'remote-host', providers: ['user'],
      description: `Run one command on a host from an inventory ${ownerRef()} keeps, by its alias, never by an address a caller supplies.`,
      input: z.object({ host: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe('An inventory alias'), command: z.string().min(1).max(8000), timeoutMs: z.number().int().min(1000).max(600_000).default(60_000) }).strict(),
      output: commandOutput,
      permission: 'remote-exec', approval: 'blocked', timeoutMs: 600_000, cancellable: true, effects: { process: 'caller-command', remote: true, network: 'any' },
      availability: unavailable('No SSH integration or host inventory exists in Lattice Aspect; remote commands are not offered in this build.'),
    }),
    planned({
      id: 'remote.sftp.transfer', name: 'Transfer a file over SFTP', category: 'remote', environment: 'remote-host', providers: ['user'],
      description: `Copy one file between a project and a host from ${ownerRef()}’s inventory.`,
      input: z.object({ host: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), direction: z.enum(['upload', 'download']), projectId: projectIdSchema, path: relPathSchema.min(1), remotePath: z.string().min(1).max(1024) }).strict(),
      output: z.object({ bytes: count }).strict(),
      permission: 'remote-exec', approval: 'blocked', timeoutMs: 600_000, cancellable: true, effects: { readsFiles: true, writesFiles: true, remote: true, network: 'any' },
      availability: unavailable('No SSH integration or host inventory exists in Lattice Aspect.'),
    }),
    // ---------------------------------------------------------------- computer
    planned({
      id: 'computer.control', name: 'Control the desktop', category: 'computer', environment: 'windows', providers: ['user'],
      description: `Screenshots, mouse and keyboard on ${ownerRef()}’s desktop. Input acts as ${ownerRef()} in every application, so it needs every class that applies on this PC, production and destructive included, which this build never grants.`,
      input: z.object({ action: z.enum(['screenshot', 'click', 'type', 'key', 'scroll']), x: z.number().int().optional(), y: z.number().int().optional(), text: z.string().max(4000).optional() }).strict(),
      output: z.object({ done: z.boolean(), screenshot: z.string().optional().describe('PNG, base64') }).strict(),
      permission: 'destructive', approval: 'blocked', timeoutMs: 60_000, cancellable: true, effects: { process: 'caller-command', readsFiles: true, writesFiles: true, providerChange: true, production: true, irreversible: true, network: 'any' },
      availability: unavailable('Not offered in this build. Agents allowed computer use work through their own tools, under their own approvals.'),
    }),
    planned({
      id: 'browser.control', name: 'Drive a browser', category: 'computer', environment: 'windows', providers: ['user'],
      description: `Navigate, read and act in a browser carrying ${ownerRef()}’s sign-ins. Like desktop input, it acts as ${ownerRef()} on every site, so it needs the same classes, production and destructive included.`,
      input: z.object({ action: z.enum(['navigate', 'read', 'click', 'type']), url: z.url().optional(), selector: z.string().max(1000).optional(), text: z.string().max(4000).optional() }).strict(),
      output: z.object({ url: z.string().optional(), text: z.string().optional() }).strict(),
      permission: 'destructive', approval: 'blocked', timeoutMs: 60_000, cancellable: true, effects: { process: 'caller-command', readsFiles: true, writesFiles: true, providerChange: true, production: true, irreversible: true, network: 'any' },
      availability: unavailable(`Not offered in this build. Agents allowed browser automation${ownerName() ? ` (${ownerName()}, 2026-10-07)` : ''} use their own browser tools; Lattice Aspect drives no browser for callers.`),
    }),
    // ---------------------------------------------------------------- mcp
    planned({
      id: 'mcp.servers.list', name: 'List MCP servers', category: 'mcp', environment: 'service', providers: ['user'],
      description: `The MCP servers ${ownerRef()}’s own Claude or Codex configuration defines: names, transport, an endpoint without credentials or query, and whether a managed agent can use each. Arguments, environment and headers are never read.`,
      input: z.object({ provider: z.enum(['claude', 'codex']) }).strict(),
      output: z.object({ servers: z.array(z.object({ name: z.string(), source: z.string(), transport: z.enum(['stdio', 'http', 'sse', 'unknown']), endpoint: z.string().optional(), local: z.boolean(), available: z.boolean(), reason: z.string().optional() }).strict()).max(200) }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 5_000, cancellable: false, effects: { readsFiles: true },
      availability: schemaOnly('ManagedSessions.mcpServers (agents/managed/mcp-servers.ts, GET /api/managed/mcp/:provider) already lists them for the permissions editor; this wraps it.'),
    }),
    // ---------------------------------------------------------------- workflow
    planned({
      id: 'workflow.attention.list', name: `What needs ${ownerRef()}`, category: 'workflow', environment: 'service', providers: ['user'],
      description: `Approvals, questions, finished work and stalls waiting for ${ownerRef()}, each with its evidence and whether it was observed or inferred, and the sources that could not be read.`,
      input: z.object({ projectId: projectIdSchema.optional() }).strict(),
      output: z.object({ items: z.array(z.object({ key: z.string(), kind: z.string(), title: z.string(), at: z.string() }).strict()).max(200), complete: z.boolean() }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 10_000, cancellable: false, effects: { readsFiles: true },
      availability: schemaOnly('orchestration/attention.ts derives it on request (GET /api/orchestration/attention); this wraps it.'),
    }),
    planned({
      id: 'workflow.outbox.list', name: 'List the outbox', category: 'workflow', environment: 'service', providers: ['user'],
      description: 'Handoffs and follow-ups in the outbox with their delivery states.',
      input: z.object({ projectId: projectIdSchema.optional() }).strict(),
      output: z.object({ dispatches: z.array(z.object({ id: z.string(), kind: z.string(), state: z.string(), createdAt: z.string() }).strict()).max(200) }).strict(),
      permission: 'read', approval: 'none', timeoutMs: 5_000, cancellable: false, effects: { readsFiles: true },
      availability: schemaOnly('OrchestrationService already lists dispatches (GET /api/orchestration/dispatches); this wraps it.'),
    }),
    planned({
      id: 'workflow.handoff.send', name: 'Send a handoff', category: 'workflow', environment: 'service', providers: ['user', 'managed-agent'],
      description: `Queue a review or handoff from one session to another in the outbox. Nothing is sent until ${ownerRef()} confirms it.`,
      input: z.object({ from: sessionKey, to: sessionKey, kind: z.enum(['review', 'handoff']), body: z.string().min(1).max(8000) }).strict(),
      output: z.object({ dispatchId: z.string(), state: z.string() }).strict(),
      permission: 'provider-write', approval: 'per-call', timeoutMs: 10_000, cancellable: false, effects: { providerChange: true },
      availability: schemaOnly(`Sending into a real session needs ${ownerRef()}’s OK each time${rule(2)}; the outbox’s confirmation is that step. Orchestrators already route work through their own decided tools.`),
    }),
  ];
}
