import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readConfigFile } from '../config/file.js';
import { call, createApp, NO_PAGE_KEY, testApp } from './helpers.js';

const settings = '/api/update/settings';
function installed() {
  const h = testApp();
  h.config.appRoot = path.join(h.root, 'release');
  fs.mkdirSync(h.config.appRoot);
  fs.writeFileSync(path.join(h.config.appRoot, 'package.json'), JSON.stringify({ version: '1.0.0-beta.1' }));
  h.config.releaseInstall = true;
  h.config.releaseUpdateChecks = false;
  return { ...h, app: createApp(h.ctx), file: path.join(h.config.dataDir, 'config.json') };
}

describe('local software update settings', () => {
  it('requires the page key, the installed release and a boolean as the only field', async () => {
    const ordinary = testApp();
    expect((await call(ordinary.app, 'POST', settings, { enabled: false })).status).toBe(403);
    const { app, file } = installed();
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    expect((await call(app, 'POST', settings, { enabled: true }, NO_PAGE_KEY)).status).toBe(403);
    for (const value of [{ enabled: 1 }, { enabled: 'false' }, { enabled: true, keys: [] }, { enabled: true, address: 'https://example.invalid' }]) {
      expect((await call(app, 'POST', settings, value)).status).toBe(400);
    }
    expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null).toBe(before);
  });

  it('keeps the preference across reads and a new service, preserving unrelated keys', async () => {
    const { app, file, config, ctx } = installed();
    fs.writeFileSync(file, JSON.stringify({ ownerName: 'Harbor' }));
    const off = await call(app, 'POST', settings, { enabled: false });
    expect(off).toMatchObject({ status: 200, json: { release: true, enabled: false, available: false, current: '1.0.0-beta.1' } });
    const saved = readConfigFile(config.dataDir).config;
    expect(saved).toMatchObject({ releaseUpdateChecks: false, ownerName: 'Harbor' });
    config.releaseUpdateChecks = saved.releaseUpdateChecks;
    expect((await call(createApp(ctx), 'GET', '/api/update?check=1')).json).toMatchObject({ enabled: false, message: 'Update checks are off.' });
  });

  it('keeps the current preference and the original file when a newer config refuses a write', async () => {
    const { app, file } = installed(), newer = JSON.stringify({ configVersion: 99999 });
    fs.writeFileSync(file, newer);
    expect((await call(app, 'POST', settings, { enabled: true })).status).toBe(409);
    expect((await call(app, 'GET', '/api/update')).json.enabled).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe(newer);
  });
});
