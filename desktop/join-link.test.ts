import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { appNavigation, AT_LOGIN_ARG, browserNavigation, findJoinLink, hasSwitch, isJoinScheme, JOIN_ARGV_CANDIDATES, JOIN_LINK_MAX, JOIN_SCHEME, JOIN_TEXT_MAX, parseJoinLink, startsQuietly, switchArgs, switchValue, urlAction, type JoinLink, type JoinRefusal } from './policy.js';
import { JOIN_ACCEPT_GAP_MS, JOIN_CAP_LINE, JOIN_LOG_PER_MINUTE, JOIN_PENDING_MS, JOIN_WEB_LINE, JoinInbox, JoinLinks, joinFailLine, joinHandlerState, joinLinkRegistration, joinLogLine, LineBudget, type JoinPayload } from './join-link.js';

/** A small seeded generator, so a failing fuzz case is the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const body = (n: number, r: () => number) => Array.from({ length: n }, () => B64[Math.floor(r() * 64)]).join('');
const r0 = rng(1);
/** An invitation-shaped text: what 2C's encodeInvitationText makes (`lsi2.` and base64url), with a distinctive body. */
const TEXT = `lsi2.${body(600, r0)}`;
const LINK = `${JOIN_SCHEME}://join/${TEXT}`;
const PREFIX = `${JOIN_SCHEME}://join/`;
const CODES: readonly JoinRefusal[] = ['not-text', 'too-long', 'bad-character', 'wrong-scheme', 'malformed', 'credentials', 'port', 'query', 'fragment', 'wrong-action', 'extra-path', 'no-invitation', 'bad-encoding', 'bad-invitation'];
const refused = (link: JoinLink) => (link.kind === 'refused' ? link.code : undefined);
/** No eight-character run of the secret's body appears in `s`. */
function holdsNoSecret(s: string, text: string = TEXT): boolean {
  const secret = text.slice(5);
  for (let i = 0; i + 8 <= secret.length; i++) if (s.includes(secret.slice(i, i + 8))) return false;
  return true;
}
/** Every line the shell may log about a link, and nothing else. */
const LOG_LINE = /^\[join-link\] (?:(?:launch|running|app-page): (?:accepted, passed to the page|refused \([a-z-]+\)|failed while passing the link on)|browser-panel: a link from web content was ignored|more than \d+ links this minute; the rest of this minute is not logged)$/;

describe('join links: the parser (S1)', () => {
  it('chose a scheme that carries the product name in a valid scheme form', () => {
    expect(JOIN_SCHEME).toBe('lattice-aspect');
    expect(/^[a-z][a-z0-9+.-]*$/.test(JOIN_SCHEME)).toBe(true);
  });

  it('accepts the one documented shape, and gives the text and nothing else', () => {
    expect(parseJoinLink(LINK)).toEqual({ kind: 'join', text: TEXT });
    expect(Object.keys(parseJoinLink(LINK)).sort()).toEqual(['kind', 'text']);
    // the shortest text and the longest text; the longest link is exactly the limit
    expect(parseJoinLink(`${PREFIX}lsi2.A`)).toEqual({ kind: 'join', text: 'lsi2.A' });
    const longest = `lsi2.${'A'.repeat(JOIN_TEXT_MAX - 5)}`;
    expect(parseJoinLink(`${PREFIX}${longest}`)).toEqual({ kind: 'join', text: longest });
    expect(`${PREFIX}${longest}`.length).toBe(JOIN_LINK_MAX);
  });

  it('passes any format number of one to three digits, and no other', () => {
    // a newer format reaches the page, whose own parser refuses a format it does not know without echoing the text
    for (const n of ['1', '3', '9', '10', '99', '999']) expect(parseJoinLink(`${PREFIX}lsi${n}.AAAA`), n).toEqual({ kind: 'join', text: `lsi${n}.AAAA` });
    for (const n of ['0', '00', '01', '012', '1000', '9999', '']) expect(refused(parseJoinLink(`${PREFIX}lsi${n}.AAAA`)), n).toBe('bad-invitation');
  });

  it('takes the scheme in any case, as Windows does, and the rest only as written', () => {
    for (const scheme of ['LATTICE-ASPECT', 'Lattice-Aspect', 'lAtTiCe-aSpEcT']) expect(parseJoinLink(`${scheme}://join/${TEXT}`)).toEqual({ kind: 'join', text: TEXT });
    expect(refused(parseJoinLink(`${JOIN_SCHEME}://JOIN/${TEXT}`))).toBe('wrong-action');
    expect(refused(parseJoinLink(`${PREFIX}LSI2.AAAA`))).toBe('bad-invitation');
  });

  it('refuses a trailing slash and any percent sign: the documented shape is the only shape (fix pass)', () => {
    expect(parseJoinLink(`${PREFIX}lsi2.A/`)).toEqual({ kind: 'refused', code: 'extra-path' });
    expect(parseJoinLink(`${LINK}/`)).toEqual({ kind: 'refused', code: 'extra-path' });
    // base64url never needs percent-encoding: an escape that would decode to a valid text is refused too, and so is %25
    expect(parseJoinLink(`${PREFIX}lsi2%2E${TEXT.slice(5)}`)).toEqual({ kind: 'refused', code: 'bad-encoding' });
    expect(parseJoinLink(`${PREFIX}%6Csi2.AAAA`)).toEqual({ kind: 'refused', code: 'bad-encoding' });
    expect(parseJoinLink(`${PREFIX}lsi2.AA%41`)).toEqual({ kind: 'refused', code: 'bad-encoding' });
    expect(parseJoinLink(`${PREFIX}lsi2.%252E${TEXT.slice(5)}`)).toEqual({ kind: 'refused', code: 'bad-encoding' });
  });

  it('refuses everything else, with a code', () => {
    const cases: Array<[string, unknown, JoinRefusal]> = [
      ['not a string', 42, 'not-text'],
      ['undefined', undefined, 'not-text'],
      ['over the length', `${PREFIX}lsi2.${'A'.repeat(JOIN_TEXT_MAX)}`, 'too-long'],
      ['the longest text with a slash', `${PREFIX}lsi2.${'A'.repeat(JOIN_TEXT_MAX - 5)}/`, 'too-long'],
      ['a text one over its limit', `${PREFIX}lsi2.${'A'.repeat(JOIN_TEXT_MAX - 4)}`, 'too-long'],
      ['another scheme', `https://join/${TEXT}`, 'wrong-scheme'],
      ['a look-alike scheme', `lattice-aspects://join/${TEXT}`, 'wrong-scheme'],
      ['the earlier name', `agentic-os://join/${TEXT}`, 'wrong-scheme'],
      ['no slashes', `${JOIN_SCHEME}:join/${TEXT}`, 'malformed'],
      ['one slash', `${JOIN_SCHEME}:/join/${TEXT}`, 'malformed'],
      ['another action', `${JOIN_SCHEME}://open/${TEXT}`, 'wrong-action'],
      ['no action', `${JOIN_SCHEME}:///${TEXT}`, 'wrong-action'],
      ['credentials', `${JOIN_SCHEME}://user:pw@join/${TEXT}`, 'credentials'],
      ['a user only', `${JOIN_SCHEME}://user@join/${TEXT}`, 'credentials'],
      ['a port', `${JOIN_SCHEME}://join:4871/${TEXT}`, 'port'],
      ['an empty port', `${JOIN_SCHEME}://join:/${TEXT}`, 'port'],
      ['a query', `${LINK}?run=1`, 'query'],
      ['an empty query', `${LINK}?`, 'query'],
      ['a fragment', `${LINK}#x`, 'fragment'],
      ['the text in a fragment', `${JOIN_SCHEME}://join#${TEXT}`, 'fragment'],
      ['no text', PREFIX, 'no-invitation'],
      ['no path', `${JOIN_SCHEME}://join`, 'no-invitation'],
      ['an extra segment', `${LINK}/more`, 'extra-path'],
      ['a segment before', `${PREFIX}x/${TEXT}`, 'extra-path'],
      ['two trailing slashes', `${LINK}//`, 'extra-path'],
      ['a dot segment', `${PREFIX}../${TEXT}`, 'extra-path'],
      ['a backslash', `${JOIN_SCHEME}://join\\${TEXT}`, 'wrong-action'],
      ['a space', `${LINK} --gpu-launcher=cmd`, 'bad-character'],
      ['a tab', `${PREFIX}\t${TEXT}`, 'bad-character'],
      ['a NUL', `${LINK}\u0000`, 'bad-character'],
      ['a newline', `${LINK}\n`, 'bad-character'],
      ['DEL', `${LINK}\u007f`, 'bad-character'],
      ['non-ASCII', `${PREFIX}lsi2.\u00e9${TEXT.slice(5)}`, 'bad-character'],
      ['a full-width letter', `${PREFIX}\uff4csi2.AAAA`, 'bad-character'],
      ['a decomposed accent', `${PREFIX}lsi2.e\u0301AAA`, 'bad-character'],
      ['a broken escape', `${PREFIX}lsi2.%E0%A4%A`, 'bad-encoding'],
      ['a lone percent', `${PREFIX}lsi2.%`, 'bad-encoding'],
      ['an encoded slash', `${PREFIX}lsi2.AA%2FBB`, 'bad-encoding'],
      ['an encoded NUL', `${PREFIX}lsi2.AA%00BB`, 'bad-encoding'],
      ['encoded non-ASCII', `${PREFIX}lsi2.%C3%A9AA`, 'bad-encoding'],
      ['an encoded space', `${PREFIX}lsi2.AA%20--inspect`, 'bad-encoding'],
      ['not an invitation', `${PREFIX}hello`, 'bad-invitation'],
      ['an empty body', `${PREFIX}lsi2.`, 'bad-invitation'],
      ['a padded body', `${PREFIX}lsi2.AAAA==`, 'bad-invitation'],
      ['format zero', `${PREFIX}lsi0.AAAA`, 'bad-invitation'],
      ['an embedded second link', `${LINK}${LINK}`, 'extra-path'],
      ['a second scheme glued on', `${LINK}${JOIN_SCHEME}:`, 'bad-invitation'],
      ['a link inside the path', `${PREFIX}${LINK}`, 'extra-path'],
      ['a file path', `${PREFIX}C:\\Windows\\System32\\cmd.exe`, 'bad-invitation'],
    ];
    for (const [why, raw, code] of cases) {
      const got = parseJoinLink(raw);
      expect(got, why).toEqual({ kind: 'refused', code });
      // a refusal is a code and nothing else: no part of the link comes back
      expect(Object.keys(got).sort(), why).toEqual(['code', 'kind']);
      expect(holdsNoSecret(JSON.stringify(got)), why).toBe(true);
    }
  });

  it('never throws, never echoes, and accepts only the documented shape (seeded fuzz)', () => {
    const r = rng(20261122);
    const pool = ['%', '%25', '%2F', '%2E', '%00', '%C3%A9', '%E0%A4', '/', '//', '?', '#', '@', ':', ':443', ' ', '\t', '\u0000', '\u00e9', '\u202e', '\\', '.', '..', '"', "'", '&', '=', '+', '-', '_', 'A', 'z', '9', PREFIX, 'JOIN', 'lsi2.', '\r\n'];
    let accepted = 0;
    const seenCodes = new Set<string>();
    for (let round = 0; round < 4000; round++) {
      let s = r() < 0.15 ? `${PREFIX}lsi2.${body(1 + Math.floor(r() * 40), r)}` : LINK;
      const n = 1 + Math.floor(r() * 4);
      for (let k = 0; k < n; k++) {
        const at = Math.floor(r() * (s.length + 1));
        const op = r();
        if (op < 0.45) s = s.slice(0, at) + pool[Math.floor(r() * pool.length)] + s.slice(at);
        else if (op < 0.6) s = s.slice(0, at) + s.slice(at + 1 + Math.floor(r() * 3));
        else if (op < 0.7) s = s.slice(0, at) + s.charAt(at).toUpperCase() + s.slice(at + 1);
        else if (op < 0.8) s = s.slice(0, at) + encodeURIComponent(s.charAt(at)) + s.slice(at + 1);
        else if (op < 0.9) s = s + s.slice(0, Math.floor(r() * s.length));
        else s = s.slice(0, at);
      }
      expect(() => parseJoinLink(s)).not.toThrow();
      const got = parseJoinLink(s);
      if (got.kind === 'refused') {
        seenCodes.add(got.code);
        expect(CODES).toContain(got.code);
        expect(Object.keys(got).sort()).toEqual(['code', 'kind']);
        continue;
      }
      accepted++;
      // what is accepted is the scheme (any case), `://join/` and exactly the text: no escape, no slash, nothing else
      expect(got.text).toMatch(/^lsi[1-9][0-9]{0,2}\.[A-Za-z0-9_-]+$/);
      expect(got.text.length).toBeLessThanOrEqual(JOIN_TEXT_MAX);
      expect(s.slice(0, PREFIX.length).toLowerCase()).toBe(PREFIX);
      expect(s.slice(PREFIX.length)).toBe(got.text);
    }
    // the fuzz reaches both sides and most refusals
    expect(accepted).toBeGreaterThan(50);
    expect(seenCodes.size).toBeGreaterThanOrEqual(8);
  });
});

describe('join links: finding the link on a command line (S1)', () => {
  const exe = 'C:\\Users\\x\\AppData\\Local\\Programs\\Agentic OS\\Agentic OS.exe';
  it('finds the link among other arguments and ignores everything else', () => {
    expect(findJoinLink([exe])).toBeUndefined();
    expect(findJoinLink([exe, '--at-login'])).toBeUndefined();
    expect(findJoinLink([exe, '--allow-file-access-from-files', '--original-process-start-time=1', LINK])).toEqual({ kind: 'join', text: TEXT });
    // Electron's own second-instance argv may reorder and append; the link is still the only thing read
    expect(findJoinLink([LINK, exe, '--profile', 'C:\\Temp\\p'])).toEqual({ kind: 'join', text: TEXT });
  });

  it('takes the first valid candidate and ignores the others', () => {
    const other = `${PREFIX}lsi2.${body(80, rng(7))}`;
    expect(findJoinLink([exe, LINK, other])).toEqual({ kind: 'join', text: TEXT });
    expect(findJoinLink([exe, other, LINK])).toEqual({ kind: 'join', text: other.slice(PREFIX.length) });
    expect(findJoinLink([exe, `${JOIN_SCHEME}://open/x`, LINK])).toEqual({ kind: 'join', text: TEXT });
    expect(findJoinLink([exe, `${LINK}?x`, `${JOIN_SCHEME}://join:1/${TEXT}`])).toEqual({ kind: 'refused', code: 'query' });
    const flood = Array.from({ length: JOIN_ARGV_CANDIDATES }, () => `${JOIN_SCHEME}://nope`);
    expect(findJoinLink([exe, ...flood, LINK])).toEqual({ kind: 'refused', code: 'wrong-action' });
  });

  it('ignores arguments that only resemble a link', () => {
    for (const arg of [`--${LINK}`, `"${LINK}"`, ` ${LINK}`, `x${LINK}`, `--url=${LINK}`, `lattice-aspect.exe`, `lattice-aspect`, `https://example.com/${LINK}`, `latticeaspect://join/${TEXT}`]) {
      expect(findJoinLink([exe, arg]), arg).toBeUndefined();
    }
    expect(findJoinLink([exe, `LATTICE-ASPECT://join/${TEXT}`])).toEqual({ kind: 'join', text: TEXT });
    expect(findJoinLink([exe, 1, null, undefined, {}, LINK])).toEqual({ kind: 'join', text: TEXT });
  });

  it('a link Windows split into several arguments gives only its first piece, and no piece after it is read as anything', () => {
    // `lattice-aspect://join/lsi2.AAAA" --dev --inspect "x` with the registration's quotes around it
    const split = [exe, `${PREFIX}lsi2.AAAA`, '--dev', '--inspect', 'x'];
    expect(findJoinLink(split)).toEqual({ kind: 'join', text: 'lsi2.AAAA' });
    expect(switchArgs(split.slice(1))).toEqual([]);
    expect(hasSwitch(split.slice(1), '--dev')).toBe(false);
    // split inside the text: the first piece is a shorter text (which the page's parser then refuses), the rest is nothing
    const inText = [exe, `${PREFIX}lsi2.AB`, 'CD', '--gpu-launcher=cmd'];
    expect(findJoinLink(inText)).toEqual({ kind: 'join', text: 'lsi2.AB' });
    expect(switchArgs(inText.slice(1))).toEqual([]);
    // split right after the action: nothing to pass on, and the loose text is never taken as a link
    expect(findJoinLink([exe, PREFIX, TEXT])).toEqual({ kind: 'refused', code: 'no-invitation' });
    // a piece that is itself a whole link is only ever a second candidate
    expect(findJoinLink([exe, `${PREFIX}lsi2.AAAA`, LINK])).toEqual({ kind: 'join', text: 'lsi2.AAAA' });
  });
});

describe('the command line: switches stop at a link or `--` (fix pass)', () => {
  const exe = 'C:\\Users\\x\\AppData\\Local\\Programs\\Agentic OS\\Agentic OS.exe';
  const injected = ['--dev', '--profile=C:\\Temp\\evil', '--profile', 'C:\\Temp\\evil', '--inspect', '--inspect=9229', '--remote-debugging-port=9222', '--user-data-dir=C:\\Temp\\evil', '--repo', 'C:\\Temp\\evil', '--data', 'C:\\Temp\\evil', '--port', '4999', AT_LOGIN_ARG];

  it('honours no switch at or after a link, whatever follows it', () => {
    for (const link of [LINK, `LATTICE-ASPECT://join/${TEXT}`, `${JOIN_SCHEME}://join/hello`, `${JOIN_SCHEME}:`]) {
      const argv = [link, ...injected];
      expect(switchArgs(argv), link.slice(0, 20)).toEqual([]);
      for (const name of ['--dev', '--inspect', AT_LOGIN_ARG]) expect(hasSwitch(argv, name), name).toBe(false);
      for (const name of ['--profile', '--repo', '--data', '--port']) expect(switchValue(argv, name), name).toBeUndefined();
      for (const arg of ['--profile=C:\\Temp\\evil', '--remote-debugging-port=9222', '--user-data-dir=C:\\Temp\\evil', '--inspect=9229']) expect(switchArgs(argv)).not.toContain(arg);
      // a link opened the app: it does not start quietly because of an --at-login after the link
      expect(startsQuietly({ settings: {}, argv: [exe, ...argv], uptimeSeconds: 3600 })).toBe(false);
    }
    // and with the executable first, as process.argv has it
    expect(switchArgs([exe, LINK, ...injected])).toEqual([exe]);
  });

  it('honours switches before the link: a developer\'s own launch', () => {
    const argv = ['desktop-dist\\desktop\\main.js', '--dev', '--profile', 'C:\\Temp\\qa', '--repo', 'C:\\Dev\\x', LINK, '--port', '4999'];
    expect(hasSwitch(argv, '--dev')).toBe(true);
    expect(switchValue(argv, '--profile')).toBe('C:\\Temp\\qa');
    expect(switchValue(argv, '--repo')).toBe('C:\\Dev\\x');
    expect(switchValue(argv, '--port')).toBeUndefined();
    expect(startsQuietly({ settings: {}, argv: [exe, AT_LOGIN_ARG, LINK], uptimeSeconds: 3600 })).toBe(true);
  });

  it('stops at `--` too, whether or not a link follows', () => {
    expect(switchArgs(['--dev', '--', '--profile', 'x', LINK])).toEqual(['--dev']);
    expect(switchValue(['--', '--profile', 'x'], '--profile')).toBeUndefined();
    expect(hasSwitch(['--', '--dev'], '--dev')).toBe(false);
    // the registration with a `--` in front of the link, if one is ever added
    expect(switchArgs([exe, '--', LINK, '--dev'])).toEqual([exe]);
  });

  it('never takes a link or `--` as a switch\'s value', () => {
    expect(() => switchValue(['--profile', LINK], '--profile')).toThrow('Missing value for --profile.');
    expect(() => switchValue(['--repo', `lattice-ASPECT://join/x`], '--repo')).toThrow('Missing value for --repo.');
    expect(() => switchValue(['--data', '--'], '--data')).toThrow('Missing value for --data.');
    expect(() => switchValue(['--port', '--dev'], '--port')).toThrow('Missing value for --port.');
    expect(() => switchValue(['--port'], '--port')).toThrow('Missing value for --port.');
    // an ordinary command line reads as before
    expect(switchValue([exe, '--port', '4881'], '--port')).toBe('4881');
    expect(switchValue([exe], '--port')).toBeUndefined();
    expect(hasSwitch([exe, AT_LOGIN_ARG], AT_LOGIN_ARG)).toBe(true);
  });
});

describe('join links: one waiting link (S1)', () => {
  it('holds one, hands it over once, and drops it when replaced or stale', () => {
    const inbox = new JoinInbox<string>(1000);
    expect(inbox.take(0)).toBeUndefined();
    inbox.offer('a', 100);
    expect(inbox.remaining(600)).toBe(500);
    expect(inbox.take(600)).toBe('a');
    expect(inbox.take(600)).toBeUndefined();
    inbox.offer('a', 0);
    inbox.offer('b', 10);
    expect(inbox.take(20)).toBe('b');
    inbox.offer('c', 0);
    expect(inbox.take(1000)).toBe('c');
    inbox.offer('d', 0);
    expect(inbox.remaining(1001)).toBe(0);
    expect(inbox.take(1001)).toBeUndefined();
    expect(inbox.waiting).toBe(false);
    inbox.offer('e', 500);
    expect(inbox.take(499)).toBeUndefined();
    inbox.offer('f', 0);
    inbox.sweep(999);
    expect(inbox.waiting).toBe(true);
    inbox.sweep(1001);
    expect(inbox.waiting).toBe(false);
  });

  it('a line budget logs up to its limit, gives one notice, then drops until the minute ends', () => {
    const b = new LineBudget(3, 60_000);
    expect([0, 1, 2, 3, 4, 5].map((t) => b.take(t))).toEqual(['log', 'log', 'log', 'notice', 'drop', 'drop']);
    expect(b.take(60_000)).toBe('log');
    // a clock that went back starts a new window rather than silencing the log
    expect(b.take(10)).toBe('log');
  });
});

/** A JoinLinks with a fake clock, window and timers, counting everything the flood tests bound. */
function harness(opts: { live?: boolean; sendThrows?: boolean; showThrows?: boolean } = {}) {
  let now = 1_000_000, live = opts.live ?? true, shown = 0, scheduled = 0, maxPending = 0;
  const sent: JoinPayload[] = [], logs: string[] = [], timers: Array<{ fn: () => void; at: number }> = [];
  const links = new JoinLinks({
    now: () => now,
    log: (line) => logs.push(line),
    show: () => { shown++; if (opts.showThrows) throw new Error(`window gone while showing ${TEXT}`); },
    send: (p) => {
      if (opts.sendThrows) throw new Error(`could not clone ${JSON.stringify(p)}`);
      if (!live) return false;
      sent.push(p);
      return true;
    },
    schedule: (fn, ms) => { scheduled++; timers.push({ fn, at: now + ms }); maxPending = Math.max(maxPending, timers.length); },
  });
  const advance = (ms: number) => {
    now += ms;
    for (let fired = true; fired;) {
      fired = false;
      for (const t of timers.splice(0)) if (t.at <= now) { t.fn(); fired = true; } else timers.push(t);
    }
  };
  return { links, sent, logs, timers, advance, shown: () => shown, scheduled: () => scheduled, maxPending: () => maxPending, setLive: (v: boolean) => { live = v; } };
}

describe('join links: delivery (S1, with the fix pass limits)', () => {
  it('queues a launch link until the page subscribes, then hands it over once', () => {
    const h = harness();
    expect(h.links.fromArgv(['exe', LINK], 'launch')).toBe(true);
    expect(h.sent).toEqual([]);
    expect(h.shown()).toBe(1);
    h.advance(5000);
    h.links.subscribe();
    expect(h.sent).toEqual([{ kind: 'join', text: TEXT, source: 'launch' }]);
    h.links.subscribe();
    expect(h.sent).toHaveLength(1);
    expect(h.links.fromArgv(['exe', '--at-login'], 'launch')).toBe(false);
  });

  it('sends at once to a subscribed page, and queues again after it reloads', () => {
    const h = harness();
    h.links.subscribe();
    h.links.fromArgv(['exe', LINK], 'running');
    expect(h.sent).toEqual([{ kind: 'join', text: TEXT, source: 'running' }]);
    h.links.unsubscribe();
    h.advance(JOIN_ACCEPT_GAP_MS);
    h.links.fromUrl(LINK, 'app-page');
    expect(h.sent).toHaveLength(1);
    h.links.subscribe();
    expect(h.sent[1]).toEqual({ kind: 'join', text: TEXT, source: 'app-page' });
  });

  it('inside the gap a newer link replaces one still waiting, silently; one already handed over is not swapped', () => {
    const h = harness();
    const older = `${PREFIX}lsi2.${body(64, rng(3))}`;
    h.links.fromArgv(['exe', older], 'launch');
    h.advance(100);
    h.links.fromArgv(['exe', LINK], 'running');
    expect(h.shown()).toBe(1);
    expect(h.logs).toHaveLength(1);
    h.links.subscribe();
    expect(h.sent).toEqual([{ kind: 'join', text: TEXT, source: 'running' }]);
    // the page is reading that preview: another link inside the gap changes nothing
    h.advance(100);
    h.links.fromArgv(['exe', older], 'running');
    expect(h.sent).toHaveLength(1);
    expect(h.shown()).toBe(1);
    // after the gap, a new click is a new link
    h.advance(JOIN_ACCEPT_GAP_MS);
    h.links.fromArgv(['exe', older], 'running');
    expect(h.sent).toHaveLength(2);
    expect(h.shown()).toBe(2);
  });

  it('drops a link nobody took after its limit, with one timer at a time that follows a replacement', () => {
    const h = harness();
    h.links.fromArgv(['exe', LINK], 'launch');
    expect(h.scheduled()).toBe(1);
    // replaced inside the gap: fresher, but no second timer
    h.advance(2000);
    h.links.fromArgv(['exe', `${PREFIX}lsi2.BBBB`], 'running');
    expect(h.scheduled()).toBe(1);
    // the first timer fires while the replacement is still fresh, and sets itself again for what is left
    h.advance(JOIN_PENDING_MS - 2000 + 1000);
    expect(h.scheduled()).toBe(2);
    expect(h.timers).toHaveLength(1);
    h.advance(2000);
    expect(h.timers).toEqual([]);
    expect(h.maxPending()).toBe(1);
    h.links.subscribe();
    expect(h.sent).toEqual([]);
  });

  it('a page that went away does not lose the link', () => {
    const h = harness({ live: false });
    h.links.subscribe();
    h.links.fromArgv(['exe', LINK], 'running');
    expect(h.sent).toEqual([]);
    h.setLive(true);
    h.links.subscribe();
    expect(h.sent).toEqual([{ kind: 'join', text: TEXT, source: 'running' }]);
  });

  it('tells the page a link was refused, with the code and never the text', () => {
    const h = harness();
    h.links.subscribe();
    h.links.fromArgv(['exe', `${LINK}?cmd=calc`], 'running');
    h.advance(JOIN_ACCEPT_GAP_MS);
    h.links.fromUrl(`${LINK}/x`, 'app-page');
    expect(h.sent).toEqual([{ kind: 'refused', code: 'query', source: 'running' }, { kind: 'refused', code: 'extra-path', source: 'app-page' }]);
    expect(holdsNoSecret(JSON.stringify(h.sent))).toBe(true);
  });

  it('only a link from Windows brings the window forward; one from the app\'s page never does', () => {
    const h = harness();
    h.links.fromArgv(['exe', LINK], 'launch');
    expect(h.shown()).toBe(1);
    h.advance(JOIN_ACCEPT_GAP_MS);
    h.links.fromUrl(LINK, 'app-page');
    expect(h.shown()).toBe(1);
    h.advance(JOIN_ACCEPT_GAP_MS);
    h.links.fromArgv(['exe', `${LINK}?x`], 'running');
    expect(h.shown()).toBe(2);
  });

  it('a second launch: a plain one brings the window forward each time, one with a link only within the limits', () => {
    const h = harness();
    h.links.secondInstance(['exe']);
    h.links.secondInstance(['exe', '--at-login']);
    expect(h.shown()).toBe(2);
    h.links.secondInstance(['exe', LINK]);
    h.links.secondInstance(['exe', LINK]);
    expect(h.shown()).toBe(3);
    expect(h.logs).toEqual(['[join-link] running: accepted, passed to the page']);
  });

  it('refuses a link from web content in the Browser panel: nothing to the page, no focus, no timer, one log line a minute', () => {
    const h = harness();
    h.links.subscribe();
    h.links.fromWebContent();
    h.links.fromWebContent();
    expect(h.sent).toEqual([]);
    expect(h.shown()).toBe(0);
    expect(h.scheduled()).toBe(0);
    expect(h.logs).toEqual([JOIN_WEB_LINE]);
    h.advance(60_000);
    h.links.fromWebContent();
    expect(h.logs).toEqual([JOIN_WEB_LINE, JOIN_WEB_LINE]);
    // and it does not use up the gap: a link the person clicks elsewhere right after still arrives
    h.links.fromArgv(['exe', LINK], 'running');
    expect(h.sent).toEqual([{ kind: 'join', text: TEXT, source: 'running' }]);
    expect(h.shown()).toBe(1);
  });

  it('a window that throws while showing or sending is logged as one fixed line, and the link waits', () => {
    const s = harness({ sendThrows: true });
    s.links.subscribe();
    expect(() => s.links.fromArgv(['exe', LINK], 'running')).not.toThrow();
    expect(s.logs).toEqual(['[join-link] running: accepted, passed to the page', joinFailLine('running')]);
    expect(holdsNoSecret(s.logs.join('\n'))).toBe(true);
    // a later subscribe that throws again is caught too
    expect(() => s.links.subscribe()).not.toThrow();
    expect(s.logs).toEqual(['[join-link] running: accepted, passed to the page', joinFailLine('running'), joinFailLine('running')]);
    const w = harness({ showThrows: true });
    w.links.subscribe();
    expect(() => w.links.fromArgv(['exe', LINK], 'launch')).not.toThrow();
    expect(() => w.links.secondInstance(['exe'])).not.toThrow();
    expect(w.sent).toEqual([{ kind: 'join', text: TEXT, source: 'launch' }]);
    expect(w.logs).toEqual(['[join-link] launch: accepted, passed to the page', joinFailLine('launch')]);
    // a console that throws never stops the handling
    const quiet = new JoinLinks({ now: () => 0, log: () => { throw new Error('EPIPE'); }, show: () => undefined, send: () => true });
    quiet.subscribe();
    expect(() => quiet.fromArgv(['exe', LINK], 'running')).not.toThrow();
    expect(() => quiet.fromWebContent()).not.toThrow();
  });

  it('logs only fixed lines, on every path, and no part of the invitation text', () => {
    const h = harness();
    const r = rng(99);
    const variants = [LINK, `${LINK}/`, `${LINK}?q`, `${LINK}#f`, `${LINK}/x`, `${JOIN_SCHEME}://u@join/${TEXT}`, `${JOIN_SCHEME}://join:1/${TEXT}`, `${LINK} x`, `${PREFIX}lsi2.%25${TEXT.slice(5)}`, `${PREFIX}lsi2.%${TEXT.slice(5)}`, `LATTICE-ASPECT://join/${TEXT}`];
    for (const v of variants) {
      for (const s of ['launch', 'running'] as const) { h.links.fromArgv(['exe', v], s); h.advance(JOIN_ACCEPT_GAP_MS); }
      h.links.fromUrl(v, 'app-page');
      h.links.fromWebContent();
      h.links.secondInstance(['exe', v]);
      h.advance(JOIN_ACCEPT_GAP_MS);
      h.advance(60_000);
    }
    for (let i = 0; i < 200; i++) {
      const at = Math.floor(r() * LINK.length);
      h.links.fromUrl(LINK.slice(0, at) + '%/?#@: '[Math.floor(r() * 7)] + LINK.slice(at), 'app-page');
      h.advance(JOIN_ACCEPT_GAP_MS);
    }
    // the failure paths
    const f = harness({ sendThrows: true, showThrows: true });
    f.links.subscribe();
    f.links.fromArgv(['exe', LINK], 'running');
    const all = [...h.logs, ...f.logs];
    // every path is reached: each source's acceptance and refusal, web content, the per-minute cap and a failure
    const kinds = (l: string) => (l === JOIN_CAP_LINE ? 'cap' : l === JOIN_WEB_LINE ? 'web' : l.replace(/^\[join-link\] ([a-z-]+): ([a-z]+).*$/, '$1 $2'));
    expect(new Set(all.map(kinds))).toEqual(new Set(['launch accepted', 'launch refused', 'running accepted', 'running refused', 'app-page accepted', 'app-page refused', 'web', 'cap', 'running failed']));
    for (const line of all) {
      expect(line).toMatch(LOG_LINE);
      expect(holdsNoSecret(line)).toBe(true);
    }
    for (const code of CODES) expect(joinLogLine('launch', { kind: 'refused', code })).toBe(`[join-link] launch: refused (${code})`);
    expect(holdsNoSecret(joinLogLine('running', { kind: 'join', text: TEXT }))).toBe(true);
    expect(JOIN_CAP_LINE).toMatch(LOG_LINE);
  });
});

describe('join links: floods (fix pass)', () => {
  const N = 20_000;

  it('20,000 links from Windows, one a millisecond, bring the window forward a bounded number of times', () => {
    for (const subscribed of [false, true]) {
      const h = harness();
      if (subscribed) h.links.subscribe();
      for (let i = 0; i < N; i++) {
        h.links.fromArgv(['exe', i % 2 ? LINK : `${LINK}?x`], i % 3 ? 'running' : 'launch');
        h.advance(1);
      }
      // 20 seconds: at most one accepted link per gap
      const bound = Math.ceil(N / JOIN_ACCEPT_GAP_MS) + 1;
      expect(h.shown()).toBeLessThanOrEqual(bound);
      expect(h.sent.length).toBeLessThanOrEqual(subscribed ? bound : 0);
      expect(h.scheduled()).toBeLessThanOrEqual(1);
      expect(h.maxPending()).toBeLessThanOrEqual(1);
      expect(h.logs.length).toBeLessThanOrEqual(JOIN_LOG_PER_MINUTE + 1);
    }
  });

  it('20,000 links from Windows at the same instant bring the window forward once', () => {
    const h = harness();
    for (let i = 0; i < N; i++) h.links.secondInstance(['exe', LINK]);
    expect(h.shown()).toBe(1);
    expect(h.logs).toHaveLength(1);
    expect(h.scheduled()).toBe(1);
    h.links.subscribe();
    expect(h.sent).toEqual([{ kind: 'join', text: TEXT, source: 'running' }]);
  });

  it('20,000 links from Windows over an hour log at most the per-minute cap each minute', () => {
    const h = harness();
    for (let i = 0; i < N; i++) {
      h.links.fromArgv(['exe', LINK], 'running');
      h.advance(180);
    }
    // each log window lasts a minute, so an hour holds at most 61 of them
    const windows = Math.floor((N * 180) / 60_000) + 1;
    expect(h.logs.length).toBeLessThanOrEqual(windows * (JOIN_LOG_PER_MINUTE + 1));
    expect(h.shown()).toBeLessThanOrEqual(Math.ceil((N * 180) / JOIN_ACCEPT_GAP_MS) + 1);
    expect(h.maxPending()).toBeLessThanOrEqual(1);
  });

  it('20,000 links from a web page in the Browser panel reach nothing', () => {
    const h = harness();
    h.links.subscribe();
    for (let i = 0; i < N; i++) {
      h.links.fromWebContent();
      h.advance(50);
    }
    // the probe's 50 ms loop, for 1000 seconds
    expect(h.shown()).toBe(0);
    expect(h.sent).toEqual([]);
    expect(h.scheduled()).toBe(0);
    expect(h.logs.length).toBeLessThanOrEqual(Math.ceil((N * 50) / 60_000) + 1);
    expect(new Set(h.logs)).toEqual(new Set([JOIN_WEB_LINE]));
  });

  it('20,000 links from the app\'s own page never bring the window forward', () => {
    const h = harness();
    h.links.subscribe();
    for (let i = 0; i < N; i++) { h.links.fromUrl(LINK, 'app-page'); h.advance(1); }
    expect(h.shown()).toBe(0);
    expect(h.sent.length).toBeLessThanOrEqual(Math.ceil(N / JOIN_ACCEPT_GAP_MS) + 1);
    expect(h.logs.length).toBeLessThanOrEqual(JOIN_LOG_PER_MINUTE + 1);
  });
});

describe('join links: routing inside the app (S1, fix pass)', () => {
  const origin = 'http://127.0.0.1:4872';
  const ports = [4870, 4871, 4872, 4873, 4874];
  it('a join link in a page is never internal or external, whatever its shape', () => {
    for (const raw of [LINK, `${LINK}?x`, `LATTICE-ASPECT://anything`, `${JOIN_SCHEME}:`, `${PREFIX}${'A'.repeat(5000)}`, `${PREFIX}\u0000`]) {
      expect(urlAction(raw, origin), raw.slice(0, 40)).toBe('join');
      expect(isJoinScheme(raw)).toBe(true);
    }
    expect(urlAction(`${origin}/x`, origin)).toBe('internal');
    expect(urlAction('https://example.com/', origin)).toBe('external');
    expect(urlAction('lattice-aspects://join/x', origin)).toBe('deny');
    expect(urlAction('agentic-os://join/x', origin)).toBe('deny');
    expect(urlAction(`https://example.com/?u=${LINK}`, origin)).toBe('external');
    expect(isJoinScheme(undefined)).toBe(false);
    expect(isJoinScheme(` ${LINK}`)).toBe(false);
  });

  it('the app\'s page: its origin loads, a join link goes to the join handler only, an external one to the opener only', () => {
    const route = (url: string) => {
      const joined: string[] = [], opened: string[] = [];
      const verdict = appNavigation(url, origin, { join: (u) => joined.push(u), external: (u) => opened.push(u) });
      return { verdict, joined, opened };
    };
    expect(route(`${origin}/projects`)).toEqual({ verdict: 'allow', joined: [], opened: [] });
    for (const raw of [LINK, `LATTICE-ASPECT://join/${TEXT}`, `${LINK}?x`]) expect(route(raw)).toEqual({ verdict: 'blocked', joined: [raw], opened: [] });
    expect(route('https://example.com/')).toEqual({ verdict: 'blocked', joined: [], opened: ['https://example.com/'] });
    for (const raw of ['file:///C:/Windows/System32/cmd.exe', 'ms-settings:', 'lattice-aspects://join/x', 'javascript:alert(1)']) expect(route(raw)).toEqual({ verdict: 'blocked', joined: [], opened: [] });
  });

  it('the Browser panel: a join link in any shape is refused as a join link, never loaded and never reported with its text', () => {
    for (const raw of [LINK, `LATTICE-ASPECT://join/${TEXT}`, `${JOIN_SCHEME}:`, `${PREFIX}lsi2.A`, `${LINK}?x`]) expect(browserNavigation(raw, ports), raw.slice(0, 30)).toBe('join');
    expect(browserNavigation('https://example.com/', ports)).toBe('allow');
    expect(browserNavigation('http://localhost:5173/', ports)).toBe('allow');
    for (const raw of ['http://127.0.0.1:4871/', 'file:///C:/x', 'agentic-os://join/x', 'lattice-aspects://join/x']) expect(browserNavigation(raw, ports), raw).toBe('block');
  });

  it('does not replace another app or register on an ambiguous owner check or test launch', () => {
    expect(joinLinkRegistration({ packaged: true, profile: true, channel: 'v2', env: 'register' })).toBe(false);
    let calls = 0;
    const register = () => { calls++; return true; };
    expect(joinHandlerState({ ours: () => false, owner: () => 'Lattice Aspect', register })).toBe('other');
    expect(joinHandlerState({ ours: () => { throw new Error('unknown'); }, owner: () => '', register })).toBe('unavailable');
    expect(joinHandlerState({ ours: () => true, owner: () => '', register })).toBe('here');
    expect(calls).toBe(0);
    expect(joinHandlerState({ ours: () => calls > 0, owner: () => '', register })).toBe('here');
    expect(calls).toBe(1);
    expect(joinHandlerState({ ours: () => false, owner: () => '' })).toBe('unavailable');
  });

  it('registers in the installed app, not in a development run unless asked', () => {
    expect(joinLinkRegistration({ packaged: true, profile: false, env: undefined })).toBe(true);
    expect(joinLinkRegistration({ packaged: true, profile: true, env: undefined })).toBe(false);
    expect(joinLinkRegistration({ packaged: false, profile: false, env: undefined })).toBe(false);
    expect(joinLinkRegistration({ packaged: false, profile: false, env: 'yes' })).toBe(false);
    expect(joinLinkRegistration({ packaged: false, profile: false, env: 'register' })).toBe(true);
    expect(joinLinkRegistration({ packaged: true, profile: false, env: 'off' })).toBe(false);
  });

  it('declares the scheme for the installer without moving the installed identity', () => {
    const builder = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'electron-builder.json'), 'utf8')) as { appId: string; productName: string; executableName: string; protocols: Array<{ name: string; schemes: string[] }> };
    expect(builder.protocols).toEqual([{ name: 'Lattice Aspect join link', schemes: [JOIN_SCHEME] }]);
    expect(builder.appId).toBe('local.lattice.agentic-os');
    expect(builder.productName).toBe('Lattice Aspect');
    expect(builder.executableName).toBe('Agentic OS');
  });
});
