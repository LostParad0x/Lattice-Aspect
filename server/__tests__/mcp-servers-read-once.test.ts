import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { claudeMcpDefinitions, discoverMcp, type McpSources } from '../agents/managed/mcp-servers.js';

/**
 * The owner's MCP configuration is read once for the file as it is (package G, item 5). A Claude turn that names servers
 * used to read and parse the whole ~/.claude.json twice: once to list the servers (turnMcp, discoverMcp) and once for their
 * definitions (claudeMcpDefinitions). Now its "mcpServers" is kept by the file's path, size and modification time for ten
 * seconds at most; a changed file is read again, and what is handed on is a copy.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-mcp-once-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
afterEach(() => { vi.restoreAllMocks(); });
let n = 0;
/** A stand-in ~/.claude.json: its servers, and the bulk of the rest of such a file (project history, account state). */
function claudeFile(servers: Record<string, unknown>): string {
  const file = path.join(dir, `${++n}.claude.json`);
  fs.writeFileSync(file, JSON.stringify({ projects: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`C:\\work\\p${i}`, { history: 'x'.repeat(200) }])), mcpServers: servers }));
  return file;
}
const sourcesOf = (claude: string): McpSources => ({ claude, codex: path.join(dir, 'none.toml'), antigravity: path.join(dir, 'none.json') });
/** How many times each of these files is read whole. */
function reads(files: string[]) {
  const seen: string[] = [], read = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => { if (files.includes(String(file))) seen.push(String(file)); return (read as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof fs.readFileSync);
  return seen;
}
const SERVERS = { maya: { type: 'stdio', command: 'C:\\Tools\\maya.exe', args: ['-m', 'maya'], env: { MAYA_TOKEN: 'synthetic' } }, web: { type: 'http', url: 'http://127.0.0.1:27182/mcp', headers: { Authorization: 'Bearer synthetic' } } };

describe('the owner\'s MCP configuration, read once per file as it is', () => {
  it('a turn that lists the servers and then takes their definitions reads the file once, with the same results', () => {
    const file = claudeFile(SERVERS), seen = reads([file]);
    const listed = discoverMcp('claude', sourcesOf(file));
    const defs = claudeMcpDefinitions(file, ['maya', 'web']);
    expect(seen).toEqual([file]);
    expect(listed.map(s => [s.name, s.transport, s.endpoint])).toEqual([['maya', 'stdio', 'maya.exe'], ['web', 'http', 'http://127.0.0.1:27182/mcp']]);
    expect(defs).toEqual({ maya: SERVERS.maya, web: SERVERS.web });
  });

  it('a changed file is read again', () => {
    const file = claudeFile(SERVERS);
    expect(discoverMcp('claude', sourcesOf(file)).map(s => s.name)).toEqual(['maya', 'web']);
    const seen = reads([file]);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { blender: { command: 'C:\\Tools\\blender.exe' } } }));
    const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later);
    expect(discoverMcp('claude', sourcesOf(file)).map(s => s.name)).toEqual(['blender']);
    expect(() => claudeMcpDefinitions(file, ['maya'])).toThrow(/no longer in your Claude configuration/);
    expect(seen).toEqual([file]);
    fs.rmSync(file);
    expect(discoverMcp('claude', sourcesOf(file))).toEqual([]);
  });

  it('what a turn is handed is its own copy: changing it changes nothing for the next turn', () => {
    const file = claudeFile(SERVERS);
    const first = claudeMcpDefinitions(file, ['maya']) as Record<string, { env?: Record<string, string>; args?: string[] }>;
    first.maya!.env!.ADDED = 'by the turn'; first.maya!.args!.push('--more');
    expect(claudeMcpDefinitions(file, ['maya'])).toEqual({ maya: SERVERS.maya });
  });

  it('is kept ten seconds at most, then read again though unchanged', () => {
    const file = claudeFile(SERVERS), now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    discoverMcp('claude', sourcesOf(file));
    const seen = reads([file]);
    vi.spyOn(Date, 'now').mockReturnValue(now + 9_000);
    discoverMcp('claude', sourcesOf(file));
    expect(seen).toEqual([]);
    vi.spyOn(Date, 'now').mockReturnValue(now + 10_500);
    discoverMcp('claude', sourcesOf(file));
    expect(seen).toEqual([file]);
  });

  it('agy\'s file the same way, and an unreadable or empty one lists none', () => {
    const agy = path.join(dir, 'mcp_config.json');
    fs.writeFileSync(agy, JSON.stringify({ mcpServers: { maps: { serverUrl: 'http://127.0.0.1:9000/mcp' } } }));
    const seen = reads([agy]), sources = { ...sourcesOf(path.join(dir, 'missing.json')), antigravity: agy };
    expect(discoverMcp('antigravity', sources).map(s => s.name)).toEqual(['maps']);
    expect(discoverMcp('antigravity', sources).map(s => s.name)).toEqual(['maps']);
    expect(seen).toEqual([agy]);
    const empty = path.join(dir, 'empty.json'); fs.writeFileSync(empty, '');
    expect(discoverMcp('antigravity', { ...sources, antigravity: empty })).toEqual([]);
    expect(discoverMcp('claude', sources)).toEqual([]);
  });
});
