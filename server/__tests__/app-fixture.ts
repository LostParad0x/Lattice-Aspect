import fs from 'node:fs';
import path from 'node:path';

/**
 * A stand-in for the Claude desktop app's conversation index (claude-code-sessions/<account>/<org>/local_<id>.json).
 * Every record carries the kinds of fields the real files hold beside the six Agentic OS may read: settings, tool
 * grants and MCP server configuration with credential-looking values. None of the markers below may ever come out.
 */
export const APP_ACCOUNT = 'a7f114f0-0000-4000-8000-00000000000a';
export const APP_ORG = 'c9253f49-0000-4000-8000-00000000000b';

export const localId = (n: number) => `local_${String(n).padStart(8, 'a')}-1111-4111-8111-${String(n).padStart(12, '0')}`;
export const cliId = (n: number) => `${String(n).padStart(8, 'c')}-2222-4222-8222-${String(n).padStart(12, '0')}`;

export const SENSITIVE = {
  sessionSettings: { env: { ANTHROPIC_API_KEY: 'sk-ant-api03-FIXTURESECRETFIXTURESECRET0001' }, permissions: { allow: ['Bash(*)'] } },
  enabledMcpTools: { 'fixture-remote': { token: 'FIXTURE-TOKEN-0002' } },
  remoteMcpServersConfig: [{ name: 'fixture', url: 'https://mcp.fixture.example/sse', headers: { Authorization: 'Bearer FIXTURE-BEARER-0003-abcdefghijklmnop' } }],
  cwd: 'C:\\Fixture\\Private-Folder-0004',
  model: 'fixture-model-0005',
  pendingSystemReminder: 'FIXTURE-REMINDER-0006',
  envScopeId: 'FIXTURE-ENV-0007',
  cuGrantFlags: { clipboard: true },
};

export const SENSITIVE_MARKERS = ['FIXTURESECRET', 'FIXTURE-TOKEN', 'FIXTURE-BEARER', 'mcp.fixture.example', 'Private-Folder', 'fixture-model', 'FIXTURE-REMINDER', 'FIXTURE-ENV', 'sessionSettings', 'enabledMcpTools', 'remoteMcpServersConfig', 'cuGrantFlags'];

/** A full app record for conversation n, sensitive fields included; `extra` overrides any field. */
export function appRecord(n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { sessionId: localId(n), cliSessionId: cliId(n), title: `Conversation ${n}`, isArchived: false, lastActivityAt: 1_790_914_494_000 + n, completedTurns: 3, ...SENSITIVE, ...extra };
}

/** Creates <root>/<account>/<org> and returns the org folder, where the app keeps its local_<id>.json files. */
export function appOrgDir(root: string): string {
  const dir = path.join(root, APP_ACCOUNT, APP_ORG);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Writes local_<id>.json for a record (or raw text as is) into the org folder. */
export function writeAppRecord(orgDir: string, name: string, value: Record<string, unknown> | string): string {
  const file = path.join(orgDir, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  return file;
}
