import { expect, it, vi } from 'vitest';
vi.hoisted(() => { process.kill = (() => { throw Error('Host termination forbidden'); }) as typeof process.kill; globalThis.fetch = (() => { throw Error('Network forbidden'); }) as typeof fetch; });
import fs from 'node:fs'; import path from 'node:path';
import { tmpDir } from './helpers.js';
import { redactSecrets } from '../agents/redact.js';
import { prepareContext } from '../agents/managed/context.js';
import { quoteAgentText } from '../orchestration/handoff.js';
import { parseLines, readLines } from '../agents/transcripts.js';
// Exact independent F1/F2 corpus, with hard positive and negative assertions on every shared path.
const ordinary = [
  'const token = await getToken();',
  'password: string;',
  '<Field apiKey={props.apiKey} />',
  'secret_santa = []',
  'if (password !== confirmPassword) return;',
  'token: process.env.GITHUB_TOKEN',
  'MAX_TOKENS = 4096',
  'Authorization: `Bearer ${token}`',
  '- Use a password manager; never reuse a password.',
  'Log in with your login and password from the admin page.',
  'commit 4f9c2d1e8b7a6c5d4e3f2a1b0c9d8e7f6a5b4c3d',
  'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  'requestId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301"',
  'const encoded = "QWxhZGRpbjpvcGVuIHNlc2FtZQSyntheticIdentifier";',
  'const header = "eyJhbGciOiJub25lIn0";',
  // Shapes the round-3 fix advice did not list, probing the case-insensitive *KEY/*TOKEN/*PASSWORD alternative and quoted literals.
  "const STORAGE_KEY = 'app-theme';",
  'const cacheKey = "users";',
  'monkey = "george"',
  '<Trans i18nKey="welcome.title" />',
  'partitionKey: "userId",',
  "useState({ email: '', password: '' })",
  'self.password = password',
  'self.refresh_token = refresh_token',
  'password = newPassword;',
  'connect(host, password=db_password, port=5432)',
  'secret: Buffer;',
  'apiKey: ApiKey;',
  'HOTKEY = "ctrl+k"',
  'Options:\n- default\n- account settings\n- password policy',
  'machine learning account manager',
  'token: MY_TOKEN',
];
const secrets = [
  'sk-ant-api03-SYNTHETICSECRETsyntheticSECRET0123456789',
  'OPENAI=sk-proj-SYNTHETICSECRETsyntheticSECRET0123',
  'ghp_SYNTHETICSECRETsyntheticSECRET0123456789',
  'aws AKIASYNTHETICSECRET1 key',
  'machine fixture.invalid login user password SYNTHETICSECRET',
  'MACHINE fixture.invalid LOGIN user PASSWORD SYNTHETICSECRET',
  'Machine fixture.invalid Login user Password SYNTHETICSECRET',
  'machine fixture.invalid\n  login user\n  password SYNTHETICSECRET',
  'Authorization: Bearer SYNTHETICSECRETsyntheticSECRET01',
  'authorization: bearer SYNTHETICSECRETsyntheticSECRET01',
  'DB_PASSWORD="SYNTHETICSECRET"',
  'export AWS_SECRET_ACCESS_KEY=SYNTHETICSECRET/K7MDENG/bPxRfiCY',
  '"apiKey": "SYNTHETICSECRET123"',
  'api_key: SYNTHETICSECRET',
  'x-api-key: SYNTHETICSECRET',
  'PGPASSWORD=SYNTHETICSECRET psql -h fixture.invalid',
  '--password=SYNTHETICSECRET',
  'Authorization: Basic U1lOVEhFVElDU0VDUkVUOnN5bnRoZXRpYw==',
  '-----BEGIN RSA PRIVATE KEY-----\nSYNTHETICSECRET\n-----END RSA PRIVATE KEY-----',
  'postgresql://user:SYNTHETICSECRET@fixture.invalid/db',
  // Shapes outside the documented rule set (probes for residual false negatives).
  'https://fixture.invalid/cb?client_secret=SYNTHETICSECRET&state=x',
  'https://fixture.invalid/cb#access_token=SYNTHETICSECRET&token_type=bearer',
  'redis://:SYNTHETICSECRET@fixture.invalid:6379/0',
  'https://user:SYNTHETICSECRET@fixture.invalid/repo.git',
  'DB_PASSWORD=admin1',
  'mysql -u root --password SYNTHETICSECRET',
];
const related = ['token: abcdef0123456789abcdef0123456789', 'token: SYNTHETICSECRET', 'machine fixture.invalid login user password "SYNTHETICSECRET with spaces"', "MACHINE fixture.invalid PASSWORD 'SYNTHETICSECRET with spaces'", JSON.stringify({ netrc: 'machine fixture.invalid login user password "SYNTHETICSECRET with spaces"' })];
function outputs(text: string) {
  const cwd = tmpDir('first-content-'), session = { id: 'synthetic', cwd, projectId: 'p' } as any;
  const packet = JSON.parse(prepareContext(session, [{ kind: 'file', root: 'project:p', path: 'example.ts', reason: 'Selected code' }], text, { readText: () => ({ text, version: 'one' }) } as any, {} as any).text);
  const file = path.join(cwd, 'fixture.jsonl'); fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n');
  return [redactSecrets(text), packet.userInstructions, packet.resources[0].content, parseLines('claude', readLines(file, 0, fs.statSync(file).size).lines, {})[0]?.text];
}
it.each(ordinary)('F1 preserves ordinary input exactly: %s', text => { for (const out of outputs(text)) expect(out).toBe(text); expect(quoteAgentText(text)).toBe('> ' + text.replace(/\n/g, '\n> ')); });
it.each([...secrets, ...related])('F2 detects reviewed synthetic credential: %s', text => {
  const needle = text.includes('admin1') ? 'admin1' : text.includes('abcdef0123') ? 'abcdef0123456789abcdef0123456789' : text.includes('U1lOVEh') ? 'U1lOVEhFVElDU0VDUkVUOnN5bnRoZXRpYw==' : 'SYNTHETICSECRET';
  for (const out of [...outputs(text), quoteAgentText(text)]) { expect(out).not.toBe(text); expect(out).not.toContain(needle); }
});
it('preserves the repeated ordinary corpus without nonlinear netrc scanning', () => { const text = (ordinary.join('\n') + '\n').repeat(1000); expect(redactSecrets(text)).toBe(text); });
