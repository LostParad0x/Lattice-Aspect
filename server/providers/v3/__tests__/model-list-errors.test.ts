import { describe, expect, it } from 'vitest';
import { listAgyModelsAsync, listGrokModelsAsync, type AsyncCommandRunner } from '../drivers/acp-dialects.js';

describe.each([
  { label: 'Gemini', list: listAgyModelsAsync, command: 'agy acp --login', generic: 'agy could not list its models.' },
  { label: 'Grok', list: listGrokModelsAsync, command: 'grok login', generic: 'The Grok CLI could not list its models.' },
])('$label model discovery failure', ({ list, command, generic }) => {
  const lookup = (error: string, output = '', status: number | null = 1) => {
    const run: AsyncCommandRunner = async (_file, args) => {
      expect(args).toEqual(['models']);
      return { status, stderr: error, stdout: output };
    };
    return list({ path: 'fixture.exe', needsShell: false }, '.', {}, run);
  };
  it.each(['Sign in required. No account configured.', 'Session expired. Sign in again.', 'Not logged in', 'Authentication required'])('shows the recovery command for %s without repeating output', async reason => {
    const failure = await lookup(reason + ' PRIVATE_FIXTURE_TEXT').catch(e => e as Error);
    expect(failure).toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining(command) });
    expect(failure).toMatchObject({ message: expect.stringMatching(/refresh models/i) });
    expect((failure as Error).message).not.toContain('PRIVATE_FIXTURE_TEXT');
  });

  it('also recognizes the same diagnosis in standard output', async () => {
    await expect(lookup('', 'Login required')).rejects.toMatchObject({ message: expect.stringContaining(command) });
  });

  it.each(['quota exhausted', 'authentication required by proxy', 'authentication requiredness', 'not logged into a model', 'model access denied', 'unavailable', 'could not confirm whether sign in is required', 'the network session expired during DNS lookup'])('does not infer an account problem from %s', async reason => {
    await expect(lookup(reason)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: generic });
  });

  it('ignores incomplete output from a process that did not exit on its own', async () => {
    await expect(lookup('Authentication required', '', null)).rejects.toMatchObject({ message: generic });
  });
});
