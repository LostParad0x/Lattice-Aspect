import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { localAddress, parsePreviewOpen, previewKey, previewNavigation, previewPartition, previewRequestAllowed } from './preview-policy';

/**
 * Shared project previews in the desktop shell (package P3; 6B.md, "What the page must do to show a preview safely"): what
 * the page may ask the shell to open, and what the preview's untrusted page may load and navigate to.
 */
const P = 'sp_' + 'ab'.repeat(16), V = 'sv_' + 'cd'.repeat(16);
const SERVICE = [4871, 4873, 4875];
const open = (url: string, over: Record<string, unknown> = {}) => parsePreviewOpen({ projectId: P, previewId: V, url, ...over }, SERVICE);

describe('what the page may ask the shell to open', () => {
  it('a shared project, an offered preview and this PC\'s tunnel address on 127.0.0.1, nothing else', () => {
    expect(open('http://127.0.0.1:52011/')).toEqual({ projectId: P, previewId: V, origin: 'http://127.0.0.1:52011', port: 52011 });
    for (const bad of ['https://127.0.0.1:52011/', 'http://localhost:52011/', 'http://192.168.1.20:52011/', 'http://example.com:52011/', 'http://user:pw@127.0.0.1:52011/', 'http://127.0.0.1/', 'file:///C:/x', 'http://127.0.0.1:4871/', 'http://127.0.0.1:4875/', 'not a url']) expect(open(bad), bad).toBeNull();
    expect(open('http://127.0.0.1:52011/', { projectId: 'sp_nothex' })).toBeNull();
    expect(open('http://127.0.0.1:52011/', { previewId: 'st_' + 'c'.repeat(32) })).toBeNull();
    expect(parsePreviewOpen(null, SERVICE)).toBeNull();
    expect(parsePreviewOpen([P, V], SERVICE)).toBeNull();
  });

  it('each preview has its own in-memory partition, never persisted', () => {
    const t = { projectId: P, previewId: V };
    expect(previewPartition(t)).toBe(`collab-preview-${P}-${V}`);
    expect(previewPartition(t)).not.toMatch(/^persist:/);
    expect(previewPartition({ projectId: P, previewId: 'sv_' + 'ef'.repeat(16) })).not.toBe(previewPartition(t));
    expect(previewKey(t)).toBe(`${P}/${V}`);
  });
});

describe('what the preview\'s page may reach', () => {
  const t = { port: 52011 };
  it('navigates only within its own origin', () => {
    expect(previewNavigation('http://127.0.0.1:52011/cart?id=2', t)).toBe('allow');
    expect(previewNavigation('http://localhost:52011/', t)).toBe('allow');
    for (const bad of ['http://127.0.0.1:52012/', 'http://127.0.0.1:4871/', 'https://example.com/', 'https://127.0.0.1:52011/', 'file:///C:/Windows', 'lattice-aspect://join/x', 'javascript:alert(1)', 'http://u:p@127.0.0.1:52011/']) expect(previewNavigation(bad, t), bad).toBe('block');
  });

  it('loads its own origin, and from elsewhere only https on the internet below the top level: never this PC\'s other ports or the local network', () => {
    expect(previewRequestAllowed('http://127.0.0.1:52011/app.js', t, { topLevel: false })).toBe(true);
    expect(previewRequestAllowed('ws://127.0.0.1:52011/hmr', t, { topLevel: false })).toBe(true);
    expect(previewRequestAllowed('https://fonts.example.com/a.woff2', t, { topLevel: false })).toBe(true);
    expect(previewRequestAllowed('https://fonts.example.com/', t, { topLevel: true })).toBe(false);
    expect(previewRequestAllowed('data:image/png;base64,AAAA', t, { topLevel: false })).toBe(true);
    expect(previewRequestAllowed('data:text/html,hi', t, { topLevel: true })).toBe(false);
    for (const bad of ['http://127.0.0.1:4871/api/agents', 'http://localhost:4875/mcp', 'http://127.0.0.1:52012/', 'http://192.168.1.1/', 'https://10.0.0.5/', 'https://172.20.1.1/', 'https://169.254.169.254/latest', 'https://100.64.0.5/', 'https://[::1]/', 'https://[fd00::1]/', 'https://printer.local/', 'https://nas/', 'http://example.com/a.js', 'file:///C:/x', 'https://u:p@example.com/']) expect(previewRequestAllowed(bad, t, { topLevel: false }), bad).toBe(false);
    expect(localAddress('8.8.8.8')).toBe(false);
    expect(localAddress('example.com')).toBe(false);
  });

  it('the view runs sandboxed with no preload, no Node, its own partition, every permission refused and no download', () => {
    const src = fs.readFileSync(path.join(__dirname, 'preview.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(src).toMatch(/sandbox: true/);
    expect(src).toMatch(/contextIsolation: true/);
    expect(src).toMatch(/nodeIntegration: false/);
    expect(src).toMatch(/webviewTag: false/);
    expect(src).toMatch(/webSecurity: true/);
    expect(src).toMatch(/allowRunningInsecureContent: false/);
    expect(src).not.toMatch(/preload\s*:/);
    expect(src).toMatch(/setPermissionRequestHandler\([^)]*\) => \{ callback\(false\)/);
    expect(src).toMatch(/setPermissionCheckHandler\(\(\) => false\)/);
    expect(src).toMatch(/will-download[^\n]*preventDefault/);
    expect(src).toMatch(/session\.fromPartition\(partition\)/);
    expect(src).not.toMatch(/persist:/);
    expect(src).toMatch(/clearStorageData/);
    // nothing of the person's is added to the preview's requests
    expect(src).not.toMatch(/onBeforeSendHeaders|cookies\.set|setUserAgent/);
  });
});
