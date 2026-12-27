import { describe, expect, it } from 'vitest';
import { eventRefusalReason } from '../mcp-gateway/event-config.js';

// 2026-11-08: a gateway the scheduled task started refused events for a day and logged no reason. The reason is now
// written in words; it must never carry the path, key, SID or user name that Node's own file errors include.
describe('eventRefusalReason', () => {
  it('names a missing folder or key without the path', () => {
    const error = Object.assign(new Error("ENOENT: no such file or directory, lstat 'C:\\Users\\someone\\AppData\\Local\\Lattice Aspect MCP'"), { code: 'ENOENT' });
    const reason = eventRefusalReason(error);
    expect(reason).toContain('does not exist for this process');
    expect(reason).not.toContain('Users');
    expect(reason).not.toContain('AppData');
  });
  it('names a denied read, a slow storage check and other coded errors by code only', () => {
    expect(eventRefusalReason(Object.assign(new Error('EACCES: permission denied, open /x/y'), { code: 'EACCES' }))).toBe('this process may not read the events folder or its key file.');
    expect(eventRefusalReason(Object.assign(new Error('spawnSync powershell.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }))).toBe('the storage check did not answer in time.');
    expect(eventRefusalReason(Object.assign(new Error('EBUSY: resource busy or locked, open /x/y'), { code: 'EBUSY' }))).toBe('a file or process error (EBUSY).');
  });
  it('passes the gateway\'s own messages through and explains the ACL refusal', () => {
    expect(eventRefusalReason(new Error('Events are not configured.'))).toBe('Events are not configured.');
    expect(eventRefusalReason(new Error('Event store key mismatch.'))).toBe('Event store key mismatch.');
    expect(eventRefusalReason(new Error('Event storage unavailable.'))).toBe('the events folder or key file is not private to the owner and SYSTEM, or is not a plain file.');
  });
  it('says nothing of an unknown error\'s text', () => {
    expect(eventRefusalReason(new Error('secret=abc path=C:\\x'))).toBe('an unexpected error.');
    expect(eventRefusalReason('a string')).toBe('an unexpected error.');
    expect(eventRefusalReason(undefined)).toBe('an unexpected error.');
  });
});
