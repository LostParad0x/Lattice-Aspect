import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { LOCAL_ACTOR, deviceActor, deviceCookie, plainText, type RemoteAccess } from './devices.js';
import { sameKey } from '../lib/page-key.js';

const deviceName = z.string().trim().min(1).max(40).refine(plainText, 'A device name is plain text.');

/**
 * The remote door's own routes (the owner, 2026-10-22; docs/REMOTE-COMPANION.md). Only in the app on the PC: approving or
 * denying a pairing, turning the door on and unpairing everything (a new device is approved only there, never through
 * the door). From either side: the status, turning the door off, revoking and renaming a device. Only through the door,
 * before a device is paired: the pairing request and its claim. Changes need the page's exact Origin and this start's
 * approval token, like every confirmation.
 */
export function registerRemoteRoutes(api: Hono, ctx: AppContext): void {
  // the Remote door module's routes (upgrade plan 5.2, remote/module.ts): registered only while it is on; the door's state
  // is read at each request, so registering them touches nothing (the registry also runs this to note the paths)
  const remote = (): RemoteAccess => { if (!ctx.remote) throw coded('Remote access isn’t running.', 'UNAVAILABLE'); return ctx.remote; };
  const door = (c: Context) => c.get('listener')?.door === true;
  const actor = (c: Context) => {
    const device = c.get('listener')?.device;
    return device ? deviceActor(device) : LOCAL_ACTOR;
  };
  const status = (c: Context) => {
    const device = c.get('listener')?.device;
    return remote().status({ door: door(c), ...(device ? { deviceId: device.id } : {}) });
  };
  const id = (c: Context, re: RegExp, what: string) => {
    const value = c.req.param('id') ?? '';
    if (!re.test(value)) throw coded(`${what} not found.`, 'NOT_FOUND');
    return value;
  };
  const wrap = (fn: (c: Context) => unknown, opts: { local?: boolean } = {}) => async (c: Context) => {
    try {
      if (opts.local && door(c)) throw coded('This is done only in Lattice Aspect on the PC.', 'FORBIDDEN');
      if (c.req.method !== 'GET' && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) {
      return fail(c, error);
    }
  };

  api.get('/remote/status', wrap((c) => status(c)));
  api.post('/remote/switch', wrap(async (c) => {
    const { enabled } = await body(c, z.object({ enabled: z.boolean() }).strict());
    if (enabled && door(c)) throw coded('Remote access is turned on only in Lattice Aspect on the PC.', 'FORBIDDEN');
    remote().setEnabled(enabled, actor(c));
    return status(c);
  }));
  api.post('/remote/pairings/:id/approve', wrap((c) => (remote().approve(id(c, /^rp[a-f0-9]{16}$/, 'Pairing request'), actor(c)), status(c)), { local: true }));
  api.post('/remote/pairings/:id/deny', wrap((c) => (remote().deny(id(c, /^rp[a-f0-9]{16}$/, 'Pairing request'), actor(c)), status(c)), { local: true }));
  api.post('/remote/reset', wrap((c) => (remote().reset(actor(c)), status(c)), { local: true }));
  api.post('/remote/devices/:id/revoke', wrap((c) => (remote().revoke(id(c, /^rd[a-f0-9]{16}$/, 'Device'), actor(c)), status(c))));
  api.patch('/remote/devices/:id', wrap(async (c) => {
    const device = id(c, /^rd[a-f0-9]{16}$/, 'Device');
    remote().rename(device, (await body(c, z.object({ name: deviceName }).strict())).name, actor(c));
    return status(c);
  }));

  // ---------------------------------------------------------------- through the door, before the device is paired
  // (the door's checks ran first: the switch, the Host, HTTPS, the Tailscale login). Not routes on the PC.
  api.post('/remote/pair', async (c) => {
    try {
      const seen = c.get('listener')?.tailscale;
      if (!door(c) || !seen) throw coded('Not found', 'NOT_FOUND');
      if (!trustedOrigin(c, c.req.header('origin'))) throw coded('Pairing is requested only from the pairing page.', 'FORBIDDEN');
      const { name } = await body(c, z.object({ name: deviceName }).strict());
      return c.json(remote().requestPairing({ name, ...seen }), 201);
    } catch (error) {
      return fail(c, error);
    }
  });
  /** The device asks with the secret only it holds (a header, never the address); the cookie is set once, on approval. */
  api.get('/remote/claim/:id', async (c) => {
    try {
      const seen = c.get('listener')?.tailscale;
      if (!door(c) || !seen) throw coded('Not found', 'NOT_FOUND');
      const out = remote().claim(id(c, /^rp[a-f0-9]{16}$/, 'Pairing'), c.req.header('x-agentic-os-claim') ?? '', seen);
      if (out.token) c.header('Set-Cookie', deviceCookie(out.token));
      return c.json({ state: out.state, ...(out.device ? { device: { id: out.device.id, name: out.device.name } } : {}) });
    } catch (error) {
      return fail(c, error);
    }
  });
}
