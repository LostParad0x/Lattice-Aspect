import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { privateWindowsAcl, requirePrivateEventStorage } from '../mcp-gateway/event-config.js';
import { tmpDir } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('event key storage ACL', () => {
  const user = 'S-1-5-21-100-200-300-1001';
  it('accepts only the owner and SYSTEM as allowed identities', () => {
    expect(privateWindowsAcl({ user, owner: user, allow: [user, 'S-1-5-18'] })).toBe(true);
    expect(privateWindowsAcl({ user, owner: user, allow: [user, 'S-1-1-0'] })).toBe(false);
    expect(privateWindowsAcl({ user, owner: user, allow: [user, 'S-1-5-32-544'] })).toBe(false);
    expect(privateWindowsAcl({ user, owner: 'S-1-5-18', allow: [user] })).toBe(false);
    expect(privateWindowsAcl({ user, owner: user, allow: [] })).toBe(false);
    expect(privateWindowsAcl({ user, owner: user, allow: [user], extra: true })).toBe(false);
  });
  it.skipIf(process.platform !== 'win32')('checks the directory and key ACLs without changing them', () => {
    const dir = tmpDir('aos-event-acl-'), key = path.join(dir, 'mock-key'); fs.writeFileSync(key, 'synthetic key');
    const run = vi.spyOn(childProcess, 'execFileSync').mockReturnValue(JSON.stringify([{ user, owner: user, allow: [user, 'S-1-5-18'] }, { user, owner: user, allow: [user] }]) as never);
    expect(() => requirePrivateEventStorage(dir, key)).not.toThrow();
    const options = run.mock.calls[0]![2] as { env: Record<string, string> };
    expect(options.env.AOS_MCP_EVENT_DIR).toBe(dir); expect(options.env.AOS_MCP_EVENT_KEY).toBe(key);
    run.mockReturnValue(JSON.stringify([{ user, owner: user, allow: [user, 'S-1-1-0'] }, { user, owner: user, allow: [user] }]) as never);
    expect(() => requirePrivateEventStorage(dir, key)).toThrow(/unavailable/);
  });
});
