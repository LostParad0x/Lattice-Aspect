import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { defaultProjectSeeds } from '../seed.js';
import { mcpReadiness } from '../platform/mcp-readiness.js';
import { summarySystem } from '../projects/summary.js';
import { deviceActor } from '../remote/devices.js';
import { setOwnerName } from '../lib/owner.js';
import { tmpDir } from './helpers.js';

/** A new PC (2026-10-27, the share packet): nothing of the original owner's setup applies until it is configured. */
describe('defaults on a new PC', () => {
  const saved = { vault: process.env.AGENTIC_OS_VAULT, owner: process.env.AGENTIC_OS_OWNER };
  afterEach(() => {
    for (const [k, v] of [['AGENTIC_OS_VAULT', saved.vault], ['AGENTIC_OS_OWNER', saved.owner]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    setOwnerName(null);
  });

  it('has no vault, no owner name, no remote agents and no seeded projects', () => {
    delete process.env.AGENTIC_OS_VAULT;
    delete process.env.AGENTIC_OS_OWNER;
    const config = loadConfig({ dataDir: path.join(tmpDir(), 'data') });
    expect(config.vaultPath).toBeNull();
    expect(config.ownerName).toBeNull();
    expect(config.remoteAgents).toBe(false);
    expect(defaultProjectSeeds(config)).toEqual([]);
    expect(mcpReadiness({ agents: config.remoteAgents }).agents).toEqual([]);
  });

  it('takes the vault, owner name and remote agents from data/config.json', () => {
    delete process.env.AGENTIC_OS_VAULT;
    delete process.env.AGENTIC_OS_OWNER;
    const root = tmpDir();
    const vault = path.join(root, 'vault');
    fs.mkdirSync(vault);
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'config.json'), JSON.stringify({ vaultPath: vault, ownerName: ' Sam ', remoteAgents: true }));
    const config = loadConfig({ dataDir: path.join(root, 'data') });
    expect(config.vaultPath).toBe(path.resolve(vault));
    expect(config.ownerName).toBe('Sam');
    expect(mcpReadiness({ agents: config.remoteAgents }).agents.map((a) => a.callsign)).toEqual(['aura', 'nova']);
  });

  it('names the owner only when one is set', () => {
    expect(summarySystem(null)).not.toMatch(/Robin/);
    expect(summarySystem(null)).toContain('for its owner.');
    expect(summarySystem('Sam')).toContain('for its owner, Sam.');
    expect(deviceActor({ name: 'iPad' }).name).toBe('You via iPad');
    setOwnerName('Sam');
    expect(deviceActor({ name: 'iPad' }).name).toBe('Sam via iPad');
  });
});
