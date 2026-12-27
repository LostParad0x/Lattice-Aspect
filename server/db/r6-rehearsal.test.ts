import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { tmpDir } from '../__tests__/helpers.js';
import {
  assertAllowedSourceDir,
  runR6SanitizedRehearsal,
} from '../../scripts/rehearse-r6-sanitized.mjs';

const REPO_ROOT = path.resolve(__dirname, '../..');
const REHEARSE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'rehearse-r6-sanitized.mjs');

const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = tmpDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup races
    }
  }
});

describe('Section 37 R6 sanitized rehearsal (scripts/rehearse-r6-sanitized.mjs)', () => {
  it('excludes all planted secret/credential files, strips embedded secrets and private payloads, passes Stage 3B & Stage 4 cutover/rollback parity, and removes temp dir in finally', async () => {
    const sourceDir = makeTemp('aos-r6-src-');
    const tempBaseDir = makeTemp('aos-r6-workbase-');

    const SENTINEL_SECRETS = [
      'FAKE_PAGE_KEY_DO_NOT_COPY_998877',
      'FAKE_SECRET_STORE_BLOB_665544',
      'FAKE_HERMES_API_KEY_332211',
      'FAKE_AUTH_OAUTH_TOKEN_112233',
      'FAKE_EMBEDDED_API_KEY_sk-live-secret999999',
      'FAKE_EMBEDDED_BEARER_TOKEN_xyz789',
      'FAKE_PASSWORD_VALUE_hunter2',
      'FAKE_PRIVATE_ROOM_MESSAGE_SECRET_CONTENT',
      'FAKE_PRIVATE_SESSION_TITLE_PROJECT_X',
      'FAKE_PRIVATE_USER_PATH_segment_alpha',
    ];

    // Plant excluded secret files and directories at root and inside subdirectories.
    fs.writeFileSync(path.join(sourceDir, 'page.key'), SENTINEL_SECRETS[0]!, 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'SecretStore.bin'), SENTINEL_SECRETS[1]!, 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'hermes-key.json'), JSON.stringify({ key: SENTINEL_SECRETS[2] }), 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'auth.json'), JSON.stringify({ token: SENTINEL_SECRETS[3] }), 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'id_ed25519'), '-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE\n', 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'client.pem'), '-----BEGIN PRIVATE KEY-----\nFAKE\n', 'utf8');
    fs.mkdirSync(path.join(sourceDir, 'voice'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'voice', 'hermes-key.json'), SENTINEL_SECRETS[2]!, 'utf8');
    fs.mkdirSync(path.join(sourceDir, 'mcp'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'mcp', 'tokens.json'), SENTINEL_SECRETS[3]!, 'utf8');
    fs.mkdirSync(path.join(sourceDir, 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'attachments', 'private.txt'), 'private attachment', 'utf8');
    fs.mkdirSync(path.join(sourceDir, 'lattice'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'lattice', 'lattice.sqlite'), 'not-opened', 'utf8');

    const nowIso = '2026-12-07T12:00:00.000Z';

    // Plant allowlisted orchestration/state.json with embedded secrets & private payloads.
    fs.mkdirSync(path.join(sourceDir, 'orchestration'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'orchestration', 'custody.json'), '{"ignored":"sibling"}', 'utf8');
    const stateJson = {
      schemaVersion: 7,
      bootCount: 4,
      updatedAt: nowIso,
      managed: {
        version: 1,
        nextSeq: 2,
        sessions: [
          {
            id: '11111111111111111111111111111111',
            key: 'claude:11111111111111111111111111111111',
            version: 1,
            provider: 'claude',
            kind: 'managed',
            title: SENTINEL_SECRETS[8],
            projectId: 'proj-alpha',
            cwd: `C:\\synthetic-private\\${SENTINEL_SECRETS[9]}`,
            createdBy: 'user',
            binding: { executor: 'owned-process', writer: 'os' },
            config: {
              model: 'claude-fixture-model',
              effort: 'medium',
              policy: 'workspace',
              access: 'restricted',
              role: 'edit',
              network: 'off',
              approvals: 'scoped',
              trustRuntime: true,
              apiKey: SENTINEL_SECRETS[4],
              headers: { Authorization: `Bearer ${SENTINEL_SECRETS[5]}` },
              env: { SECRET_PASSWORD: SENTINEL_SECRETS[6] },
            },
            configVersion: 2,
            contextRef: 'a'.repeat(64),
            connection: 'disconnected',
            execution: 'idle',
            outcome: 'unreviewed',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: '22222222222222222222222222222222',
            key: 'codex:22222222222222222222222222222222',
            version: 1,
            provider: 'codex',
            kind: 'managed',
            title: 'Second Private Builder',
            projectId: 'proj-alpha',
            cwd: `C:\\synthetic-private\\other\\${SENTINEL_SECRETS[9]}`,
            createdBy: 'user',
            binding: { executor: 'owned-process', writer: 'os' },
            config: {
              model: 'codex-fixture-model',
              policy: 'review',
              role: 'review',
              network: 'off',
              trustRuntime: true,
              token: SENTINEL_SECRETS[5],
            },
            configVersion: 1,
            connection: 'disconnected',
            execution: 'idle',
            outcome: 'unreviewed',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: '33333333333333333333333333333333',
            key: 'antigravity:33333333333333333333333333333333',
            version: 1,
            provider: 'antigravity',
            kind: 'managed',
            title: 'Synthetic Antigravity Builder',
            projectId: 'proj-alpha',
            cwd: `C:\\synthetic-private\\agy\\${SENTINEL_SECRETS[9]}`,
            createdBy: 'user',
            binding: { executor: 'owned-process', writer: 'os' },
            config: {
              model: 'antigravity-fixture-model',
              policy: 'review',
              role: 'review',
              network: 'off',
              trustRuntime: true,
            },
            configVersion: 1,
            connection: 'disconnected',
            execution: 'idle',
            outcome: 'unreviewed',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        actions: [],
        requests: [],
        events: [],
      },
      dispatches: [],
      roles: [],
      attentionMarks: {},
      usage: {},
      associations: [],
      links: [],
      relationsRev: 0,
    };
    fs.writeFileSync(path.join(sourceDir, 'orchestration', 'state.json'), JSON.stringify(stateJson, null, 2), 'utf8');

    // Plant allowlisted rooms/rooms.json with rooms, messages, deliveries, teams, tasks, and embedded secrets.
    fs.mkdirSync(path.join(sourceDir, 'rooms'), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, 'rooms', 'rooms.json.bak'), '{"ignored":"backup"}', 'utf8');
    const roomsJson = {
      schemaVersion: 2,
      rooms: [
        {
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          key: 'room-idem-secret-key-001',
          version: 2,
          title: 'Secret Project War Room',
          cwd: `C:\\synthetic-private\\${SENTINEL_SECRETS[9]}`,
          projectId: 'proj-alpha',
          teamId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          participants: [
            {
              id: 'part-1',
              handle: 'privatebuilder',
              provider: 'claude',
              sessionId: '11111111111111111111111111111111',
              cursor: 1,
              color: 0,
            },
          ],
          defaultRecipients: ['part-1'],
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      messages: [
        {
          seq: 1,
          roomId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          author: 'user',
          text: `${SENTINEL_SECRETS[7]} apiKey=${SENTINEL_SECRETS[4]}`,
          at: nowIso,
          recipients: ['part-1'],
          key: 'msg-idem-key-001',
          kind: 'message',
          cookie: 'session=secretcookie',
          password: SENTINEL_SECRETS[6],
        },
      ],
      deliveries: [
        {
          id: 'cccccccccccccccccccccccccccccccc',
          roomId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          messageSeq: 1,
          participantId: 'part-1',
          sessionId: '11111111111111111111111111111111',
          key: 'del-idem-key-001',
          state: 'finished',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      nextSeq: { aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: 2 },
      teams: [
        {
          id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          key: 'team-idem-key-001',
          name: 'Private Team Alpha',
          objective: SENTINEL_SECRETS[7],
          projectId: 'proj-alpha',
          cwd: `C:\\synthetic-private\\${SENTINEL_SECRETS[9]}`,
          roomId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          isolation: 'worktrees',
          participants: [
            {
              id: 'part-1',
              handle: 'privatebuilder',
              provider: 'claude',
              sessionId: '11111111111111111111111111111111',
              role: 'edit',
              workRoot: `C:\\synthetic-private\\wt\\${SENTINEL_SECRETS[9]}`,
              color: 0,
            },
          ],
          decisions: [],
          contextRefs: [],
          revision: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      tasks: [
        {
          id: 'dddddddddddddddddddddddddddddddd',
          teamId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          title: 'Private Task Title',
          detail: SENTINEL_SECRETS[7],
          status: 'open',
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
      actions: [],
      activity: [],
      artifacts: [],
    };
    fs.writeFileSync(path.join(sourceDir, 'rooms', 'rooms.json'), JSON.stringify(roomsJson, null, 2), 'utf8');

    let capturedTempDir = '';
    const stagedFiles: string[] = [];
    const stagedContents: string[] = [];
    let stagedStateJson: { managed?: { sessions?: Array<{ id: string; provider: string; key?: string }> } } | undefined;

    const report = await runR6SanitizedRehearsal({
      sourceDir,
      tempBaseDir,
      onSanitizedPrepared(dir: string) {
        capturedTempDir = dir;
        for (const file of collectFilesRecursive(dir)) {
          const rel = path.relative(dir, file).replace(/\\/g, '/');
          const content = fs.readFileSync(file, 'utf8');
          stagedFiles.push(rel);
          stagedContents.push(content);
          if (rel === 'orchestration/state.json') {
            stagedStateJson = JSON.parse(content) as typeof stagedStateJson;
          }
        }
      },
    });

    // 1. Only the 2 allowlisted files were staged; 0 excluded files copied!
    expect(stagedFiles.sort()).toEqual(['orchestration/state.json', 'rooms/rooms.json']);

    // 1b. Verifier P2: 'antigravity' session is recognized as structural and preserves its sanitized session.key!
    const stagedAgy = stagedStateJson?.managed?.sessions?.find((s) => s.id === '33333333333333333333333333333333');
    expect(stagedAgy?.provider).toBe('antigravity');
    expect(stagedAgy?.key).toBe('antigravity:33333333333333333333333333333333');

    // 2. Zero secret or private payload strings survived into staged files OR output report!
    const allStagedBlob = stagedContents.join('\n');
    const reportBlob = JSON.stringify(report);
    for (const secret of SENTINEL_SECRETS) {
      expect(allStagedBlob).not.toContain(secret);
      expect(reportBlob).not.toContain(secret);
    }
    expect(allStagedBlob).not.toContain('"apiKey"');
    expect(allStagedBlob).not.toContain('"headers"');
    expect(allStagedBlob).not.toContain('"env"');
    expect(allStagedBlob).not.toContain('"cookie"');
    expect(allStagedBlob).not.toContain('"password"');
    expect(allStagedBlob).not.toContain('"token"');

    // 3. Aggregate counts & Stage 3B + Stage 4 parity + SHA-256 verified!
    expect(report.ok).toBe(true);
    expect(report.sourcePresent).toEqual({ orchestrationState: true, roomsState: true });
    expect(report.excludedFileCount).toBe(12); // 10 top-level excluded + 2 sibling files (custody.json, rooms.json.bak)
    expect(report.agentsCount).toBe(3);
    expect(report.sessionsCount).toBe(3);
    expect(report.candidateDuplicatesCount).toBe(0);
    expect(report.roomsCount).toBe(1);
    expect(report.messagesCount).toBe(1);
    expect(report.teamsCount).toBe(1);
    expect(report.tasksCount).toBe(1);
    expect(report.deliveriesCount).toBe(1);
    expect(report.stage3bCutoverAndRollbackParityOk).toBe(true);
    expect(report.stage4CutoverAndRollbackParityOk).toBe(true);
    expect(report.sha256Verified).toBe(true);

    // 4. Temp rehearsal directory was removed cleanly in `finally`!
    expect(capturedTempDir).toBeTruthy();
    expect(fs.existsSync(capturedTempDir)).toBe(false);
    expect(fs.readdirSync(tempBaseDir)).toEqual([]);

    // 5. CLI invocation (`node scripts/rehearse-r6-sanitized.mjs --source-dir ... --json`) also exits 0 with aggregate-only JSON.
    const cliOut = execFileSync(
      process.execPath,
      [REHEARSE_SCRIPT, '--source-dir', sourceDir, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 90_000 },
    );
    const cliParsed = JSON.parse(cliOut);
    expect(cliParsed.ok).toBe(true);
    expect(cliParsed.stage3bCutoverAndRollbackParityOk).toBe(true);
    expect(cliParsed.stage4CutoverAndRollbackParityOk).toBe(true);
    expect(cliParsed.sha256Verified).toBe(true);
    for (const secret of SENTINEL_SECRETS) {
      expect(cliOut).not.toContain(secret);
    }
  }, 60_000);

  it('refuses forbidden v1 data, Obsidian vault, and ~/.claude / ~/.codex source directories', () => {
    const fakeVault = makeTemp('aos-r6-vault-');
    fs.mkdirSync(path.join(fakeVault, '.obsidian'), { recursive: true });
    expect(() => assertAllowedSourceDir(fakeVault)).toThrow(/vault/i);

    const fakeV1 = path.join(makeTemp('aos-r6-v1-'), 'Agentic-OS', 'data');
    fs.mkdirSync(fakeV1, { recursive: true });
    expect(() => assertAllowedSourceDir(fakeV1)).toThrow(/v1/i);

    expect(() => assertAllowedSourceDir(path.join(os.homedir(), '.claude'))).toThrow(/forbidden/i);
    expect(() => assertAllowedSourceDir(path.join(os.homedir(), '.codex'))).toThrow(/forbidden/i);
  });
});
