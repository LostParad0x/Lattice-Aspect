import { z } from 'zod/v3';
import { ATTACHMENT_ID_RE } from '../attachments.js';
import { COLLAB_LIMITS } from './limits.js';
import { deviceIdSchema, personIdSchema, type DeviceId, type PersonId } from './ids.js';
import { signedStatementSchema } from './protocol.js';

/**
 * Shared projects, package 1D: what the page sends to and gets from the identity routes (/api/collab/identity/...,
 * server/collab/identity/routes.ts). Nothing here imports a Node module, because the page imports it too. Nothing here
 * ever carries a private key: the routes return public ids, labels, states and the codes a person pastes between their
 * own installations; the one route that returns key material returns it encrypted, as the backup file.
 *
 * Names and avatars are labels a person can change. Authorisation never uses them (docs/collab/ARCHITECTURE.md,
 * decision 7).
 */

/** A backup passphrase is at least this long: the backup file may be copied anywhere, so its passphrase is all that guards it. */
export const IDENTITY_PASSPHRASE_MIN = 12;
export const IDENTITY_PASSPHRASE_MAX = 1024;
/** The core refuses a backup file above 64 KiB (server/collab/core/backup.ts); the upload, in base64, is bounded to that. */
export const IDENTITY_BACKUP_MAX_BYTES = 64 * 1024;
/** A device code is short (about 65 characters); a delegation code carries one delegation and at most 16 revocations. */
export const IDENTITY_DEVICE_CODE_MAX = 200;
export const IDENTITY_DELEGATION_CODE_MAX = 80 * 1024;
/** Revocations a delegation code carries, so the device importing it can tell a revoked delegation from a good one. */
export const IDENTITY_CODE_REVOCATIONS = 16;
/** The largest request body an identity route reads (fix pass): a delegation code or a backup file, with room to spare. */
export const IDENTITY_BODY_MAX = 128 * 1024;

// ---------------------------------------------------------------- names

/**
 * A name other people will read later, and that is placed in agent prompts (fix passes, 2026-11-22). Refused:
 *
 * - control characters and line breaks, and a broken surrogate;
 * - the characters that reverse or reorder text (bidi controls, which can make a name read as something else);
 * - tag characters (U+E0000 to U+E007F), which draw nothing and can carry a whole hidden sentence into a prompt, and the
 *   interlinear annotation characters (U+FFF9 to U+FFFB), which hide text the same way;
 * - private-use and unassigned code points (noncharacters included), which show differently, or not at all, from one
 *   system to the next;
 * - every format character and every default-ignorable code point (zero-width spaces and joiners, the soft hyphen,
 *   variation selectors, fillers), with two exceptions that emoji need: a zero-width joiner between two emoji (as in a
 *   family or a rainbow flag) and a text or emoji variation selector (U+FE0E, U+FE0F) right after a character that can be
 *   an emoji (a heart, a keycap digit). The cost, decided here: a zero-width non-joiner some Persian and Indic spellings
 *   use is refused (the name reads the same without it), and so are ideographic variation selectors and the tag
 *   sequences of subdivision flags such as England's;
 * - a combining mark with no character before it, and more than four marks on one character (enough for Vietnamese,
 *   Hebrew points and Indic vowel signs; a tower of marks only spills over the text around it);
 * - a name with no letter, digit or emoji.
 *
 * Third fix pass (2026-11-22), decided here:
 *
 * - the braille blank (U+2800) and the object replacement character (U+FFFC) are refused: each draws a blank or a box
 *   and passes for no name at all;
 * - a text or emoji variation selector (U+FE0E, U+FE0F) is kept only after an emoji base (an Extended_Pictographic
 *   character such as a heart), or after a digit, # or * that a keycap mark (U+20E3) then follows; "1" with U+FE0F and
 *   nothing after it is refused, since it draws the same as "1";
 * - styled letters and digits are refused, found by folding each one with NFKC for the check only (what is kept is
 *   NFC): a letter or digit whose fold is a different Latin, Greek or Cyrillic letter or an ordinary digit
 *   (mathematical bold and italic, full-width, circled, superscript, ligatures, black-letter). Those are the forms that
 *   pass for another name written in ordinary letters. A fold into another script is kept (Thai sara am, half-width
 *   katakana, Arabic presentation forms), and so are the ordinal letters a and o (U+00AA, U+00BA) of "Mª José";
 * - a name that mixes alphabets within one word ("Tоny" with a Cyrillic о) is NOT refused, since a real person may have
 *   such a name: mixesScripts() says so, and the identity routes carry it as a `mixedScript` hint for the page to show
 *   ("this name mixes alphabets").
 *
 * Kept in NFC, trimmed, at most `max` code points; the marks are counted on the NFC form, which is the one kept. The
 * ranges are built from code point numbers and property names, so this file holds no invisible character itself.
 */
const hex = (n: number) => `\\u{${n.toString(16)}}`;
const charClass = (...items: Array<number | [number, number]>) => `[${items.map((i) => (Array.isArray(i) ? `${hex(i[0])}-${hex(i[1])}` : hex(i))).join('')}]`;
const CONTROLS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const BROKEN_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const BIDI_CONTROLS = new RegExp(charClass(0x061c, 0x200e, 0x200f, [0x202a, 0x202e], [0x2066, 0x2069]), 'u');
const HIDDEN_TEXT = new RegExp(charClass([0xe0000, 0xe007f], [0xfff9, 0xfffb]), 'u');
const PRIVATE_OR_UNASSIGNED = /[\p{Co}\p{Cn}]/u;
const INVISIBLE = /^[\p{Cf}\p{Default_Ignorable_Code_Point}]$/u;
const ZWJ = 0x200d;
const PRESENTATION = new Set([0xfe0e, 0xfe0f]);
const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const SKIN_TONE = /^\p{Emoji_Modifier}$/u;
const MARK = /^\p{M}$/u;
const BASE = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;
/** Third fix pass: the braille blank and the object replacement character, which draw a blank or a box. */
const BLANK_PLACEHOLDERS = new RegExp(charClass(0x2800, 0xfffc), 'u');
/** A digit, # or *, which is an emoji only as a keycap: followed by U+FE0F and the keycap mark U+20E3. */
const KEYCAP_BASE = /^[0-9#*]$/;
const KEYCAP = 0x20e3;
/** A letter or digit, the only characters the styled-form check looks at. */
const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;
/** What a styled form folds into: Latin, Greek or Cyrillic letters and ordinary digits (see the third fix pass above). */
const LOOKALIKE_FOLD = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}\s]+$/u;
/** The ordinal letters a and o, which Spanish and Portuguese names are written with ("Mª José"), are not styled forms. */
const ORDINALS = new Set([0xaa, 0xba]);
/** The most combining marks one character may carry. */
export const LABEL_MARKS_MAX = 4;

/** Whether the invisible character at `i` is one an emoji needs there (see above); every other one is refused. */
function emojiNeeds(chars: string[], i: number): boolean {
  const c = chars[i]!.codePointAt(0)!;
  if (PRESENTATION.has(c)) {
    // after an emoji base, or inside a keycap (a digit, # or *, the selector, then U+20E3); never after a plain digit,
    // where it changes nothing a person can see (third fix pass)
    if (i === 0) return false;
    const before = chars[i - 1]!;
    return PICTOGRAPHIC.test(before) || (KEYCAP_BASE.test(before) && chars[i + 1]?.codePointAt(0) === KEYCAP);
  }
  if (c !== ZWJ) return false;
  // the emoji before the joiner, past its presentation selector and skin tone, and the emoji right after it
  let j = i - 1;
  while (j >= 0 && (PRESENTATION.has(chars[j]!.codePointAt(0)!) || SKIN_TONE.test(chars[j]!))) j -= 1;
  return j >= 0 && PICTOGRAPHIC.test(chars[j]!) && i + 1 < chars.length && PICTOGRAPHIC.test(chars[i + 1]!);
}

export type LabelCheck = { ok: true; value: string } | { ok: false; message: string };

/** A styled letter or digit (third fix pass): its NFKC fold, used for this check only, is another ordinary letter or digit. */
function styledForm(ch: string): boolean {
  if (!LETTER_OR_DIGIT.test(ch) || ORDINALS.has(ch.codePointAt(0)!)) return false;
  const folded = ch.normalize('NFKC');
  return folded !== ch && LOOKALIKE_FOLD.test(folded);
}

export function cleanLabel(raw: string, max: number = COLLAB_LIMITS.label): LabelCheck {
  if (typeof raw !== 'string') return { ok: false, message: 'A name is text.' };
  if (CONTROLS.test(raw) || BROKEN_SURROGATE.test(raw)) return { ok: false, message: 'A name cannot contain control characters or line breaks.' };
  if (BIDI_CONTROLS.test(raw)) return { ok: false, message: 'A name cannot contain characters that reverse or reorder the text around them.' };
  const value = raw.normalize('NFC').trim();
  if (HIDDEN_TEXT.test(value)) return { ok: false, message: 'A name cannot contain hidden tag or annotation characters.' };
  if (PRIVATE_OR_UNASSIGNED.test(value)) return { ok: false, message: 'A name cannot contain private-use or unassigned characters.' };
  if (BLANK_PLACEHOLDERS.test(value)) return { ok: false, message: 'A name cannot contain blank or placeholder characters, such as the braille blank or the object replacement character.' };
  const chars = [...value];
  let marks = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (INVISIBLE.test(ch)) {
      if (!emojiNeeds(chars, i)) return { ok: false, message: 'A name cannot contain invisible characters, other than the joiners inside an emoji.' };
      // a variation selector is a mark in Unicode, but it belongs to its emoji and is not counted as one
      continue;
    }
    if (styledForm(ch)) return { ok: false, message: 'A name cannot use styled letters or digits (mathematical bold or italic, full-width, circled, superscript and the like). Type it in ordinary letters.' };
    if (!MARK.test(ch)) { marks = 0; continue; }
    if (i === 0) return { ok: false, message: 'A name cannot start with an accent or other combining mark.' };
    marks += 1;
    if (marks > LABEL_MARKS_MAX) return { ok: false, message: `A name can have at most ${LABEL_MARKS_MAX} accents or marks on one character.` };
  }
  if (!BASE.test(value)) return { ok: false, message: 'A name needs at least one letter, digit or emoji.' };
  if (chars.length > max) return { ok: false, message: `A name is at most ${max} characters.` };
  return { ok: true, value };
}

/**
 * The alphabets the mixed-alphabet hint tells apart (third fix pass). Han, kana, Hangul and Bopomofo are one group, since
 * Japanese and Korean words mix them as a matter of course. A letter of a script not listed counts as "another" script.
 */
const SCRIPT_GROUPS: ReadonlyArray<readonly [string, RegExp]> = [
  ['CJK', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u],
  ...['Latin', 'Greek', 'Cyrillic', 'Armenian', 'Georgian', 'Cherokee', 'Hebrew', 'Arabic', 'Syriac', 'Thaana', 'Devanagari', 'Bengali', 'Gurmukhi',
    'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Thai', 'Lao', 'Tibetan', 'Myanmar', 'Khmer', 'Mongolian', 'Ethiopic',
    'Canadian_Aboriginal', 'Tifinagh', 'Coptic', 'Glagolitic', 'Runic', 'Ogham', 'Vai', 'Lisu', 'Osage'].map((name) => [name, new RegExp(`\\p{Script=${name}}`, 'u')] as const),
];
const LETTER = /^\p{L}$/u;
const NO_SCRIPT = /^[\p{Script=Common}\p{Script=Inherited}]$/u;

function scriptOf(ch: string): string | null {
  if (!LETTER.test(ch) || NO_SCRIPT.test(ch)) return null;
  for (const [name, re] of SCRIPT_GROUPS) if (re.test(ch)) return name;
  return 'another';
}

/**
 * Whether a name mixes alphabets within one word (third fix pass), as "Tоny" with a Cyrillic о does: a hint for the page
 * to show plainly ("this name mixes alphabets"), never a refusal, since a real person may have such a name. Words are
 * split at spaces; only letters count (digits, punctuation and marks belong to no alphabet). Checked on the NFKC fold.
 */
export function mixesScripts(name: string): boolean {
  if (typeof name !== 'string') return false;
  for (const word of name.normalize('NFKC').split(/\s+/u)) {
    const seen = new Set<string>();
    for (const ch of word) {
      const script = scriptOf(ch);
      if (script) seen.add(script);
      if (seen.size > 1) return true;
    }
  }
  return false;
}

/** What a stored label shows as (third fix pass): its value cleaned for display, and the hints the page shows beside it. */
export interface LabelDisplay { value: string | null; needsNewName: boolean; mixedScript: boolean }

const CONTROLS_ALL = new RegExp(CONTROLS.source, 'gu');
const BROKEN_SURROGATE_ALL = new RegExp(BROKEN_SURROGATE.source, 'g');
const BIDI_ALL = new RegExp(BIDI_CONTROLS.source, 'gu');

/** Every character cleanLabel refuses taken out, styled forms folded: what a name kept under earlier rules shows as. */
function strippedForDisplay(raw: string, max: number): string {
  const chars = [...raw.replace(BROKEN_SURROGATE_ALL, '').replace(CONTROLS_ALL, ' ').replace(BIDI_ALL, '').normalize('NFKC')];
  const out: string[] = [];
  let marks = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (HIDDEN_TEXT.test(ch) || PRIVATE_OR_UNASSIGNED.test(ch) || BLANK_PLACEHOLDERS.test(ch)) continue;
    if (INVISIBLE.test(ch)) { if (emojiNeeds(chars, i)) out.push(ch); continue; }
    if (MARK.test(ch)) { if (out.length > 0 && ++marks <= LABEL_MARKS_MAX) out.push(ch); continue; }
    marks = 0;
    out.push(ch);
  }
  return [...out.join('').trim()].slice(0, max).join('');
}

/**
 * A label as it is shown (third fix pass). A label kept in the identity file under earlier, looser rules is never changed
 * or dropped by the service: the stored value stays exactly as it is until the person gives a new one. What is shown is
 * that value when today's rules accept it; otherwise the same value with every refused character taken out and styled
 * letters folded, marked `needsNewName` (null when nothing usable is left). `mixedScript` as mixesScripts says.
 */
export function displayLabel(stored: string | null | undefined, max: number = COLLAB_LIMITS.label): LabelDisplay {
  if (typeof stored !== 'string') return { value: null, needsNewName: false, mixedScript: false };
  const checked = cleanLabel(stored, max);
  if (checked.ok) return { value: checked.value, needsNewName: false, mixedScript: mixesScripts(checked.value) };
  const salvaged = cleanLabel(strippedForDisplay(stored, max), max);
  const value = salvaged.ok ? salvaged.value : null;
  return { value, needsNewName: true, mixedScript: value !== null && mixesScripts(value) };
}

/** A name as the routes take it: checked and normalised by cleanLabel (the error never quotes it). */
export const safeLabelSchema = z.string().max(COLLAB_LIMITS.label * 4).transform((v, ctx) => {
  const checked = cleanLabel(v);
  if (!checked.ok) { ctx.addIssue({ code: 'custom', message: checked.message }); return z.NEVER; }
  return checked.value;
});

/** An avatar is an attachment's id (shared/attachments.ts), nothing that could be fetched or read as a path or address. */
export const avatarSchema = z.string().regex(ATTACHMENT_ID_RE, 'not an attachment id').nullable();

// ---------------------------------------------------------------- requests

const base64Schema = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'not base64').max(Math.ceil(IDENTITY_BACKUP_MAX_BYTES / 3) * 4);

/**
 * The identity a replacing request was shown (fix pass): the person and device ids the page read from the state, sent
 * back. A request that replaces an identity (fresh, restore, prepare-device, recover-device) is refused unless these
 * match what is on disk now; for a damaged file they are what could be read from it (null when nothing could).
 *
 * Third fix pass: for a `blocked` state, `blocked` is the state's `blocked.entry`, sent back unchanged. It names exactly
 * the entry the page showed (where it is, what it is, and which entry on disk), so a confirm given for one blocker never
 * replaces something else, and a confirm with no `blocked` never replaces a blocked entry.
 */
export const IDENTITY_BLOCKED_ENTRY_RE = /^[A-Za-z0-9_-]{43}$/;
export const identityConfirmSchema = z.object({
  personId: personIdSchema.nullable(),
  deviceId: deviceIdSchema.nullable(),
  blocked: z.string().regex(IDENTITY_BLOCKED_ENTRY_RE, 'not a blocked entry').optional(),
}).strict();
export type IdentityConfirm = z.infer<typeof identityConfirmSchema>;

/** POST /api/collab/identity/create: a new person on this device. Only when nothing is set up yet. */
export const identityCreateSchema = z.object({
  displayName: safeLabelSchema,
  avatar: avatarSchema.optional(),
  deviceLabel: safeLabelSchema.optional(),
}).strict();

/** POST /api/collab/identity/prepare-device: this installation as another device of a person set up elsewhere. */
export const identityPrepareDeviceSchema = z.object({
  displayName: safeLabelSchema.optional(),
  deviceLabel: safeLabelSchema.optional(),
  confirm: identityConfirmSchema.optional(),
}).strict();

/** POST /api/collab/identity/profile: the labels only. */
export const identityProfileSchema = z.object({
  displayName: safeLabelSchema.optional(),
  avatar: avatarSchema.optional(),
  deviceLabel: safeLabelSchema.optional(),
}).strict().refine((v) => v.displayName !== undefined || v.avatar !== undefined || v.deviceLabel !== undefined, 'nothing to change');

/** POST /api/collab/identity/fresh: a new person replaces the one here; the old public identity is kept as retired. */
export const identityFreshSchema = z.object({
  displayName: safeLabelSchema,
  avatar: avatarSchema.optional(),
  deviceLabel: safeLabelSchema.optional(),
  confirm: identityConfirmSchema.optional(),
}).strict();

/** POST /api/collab/identity/backup: the passphrase is used once, for this file, and kept nowhere. */
export const identityBackupSchema = z.object({
  passphrase: z.string().min(IDENTITY_PASSPHRASE_MIN, `A backup passphrase is at least ${IDENTITY_PASSPHRASE_MIN} characters.`).max(IDENTITY_PASSPHRASE_MAX),
}).strict();

/** POST /api/collab/identity/restore: the backup file in base64 and its passphrase. */
export const identityRestoreSchema = z.object({
  file: base64Schema,
  passphrase: z.string().min(1).max(IDENTITY_PASSPHRASE_MAX),
  displayName: safeLabelSchema.optional(),
  deviceLabel: safeLabelSchema.optional(),
  confirm: identityConfirmSchema.optional(),
}).strict();

/** POST /api/collab/identity/recover-device: a new key for this device, signed by the person key that is still readable. */
export const identityRecoverDeviceSchema = z.object({ deviceLabel: safeLabelSchema.optional(), confirm: identityConfirmSchema }).strict();

/** POST /api/collab/identity/devices/authorise: the code the other installation shows. */
export const identityAuthoriseSchema = z.object({ code: z.string().trim().min(1).max(IDENTITY_DEVICE_CODE_MAX), label: safeLabelSchema.optional() }).strict();

/** POST /api/collab/identity/devices/import/preview: who issued a delegation code, before anything is kept. */
export const identityImportPreviewSchema = z.object({ code: z.string().trim().min(1).max(IDENTITY_DELEGATION_CODE_MAX) }).strict();

/** POST /api/collab/identity/devices/import: the code again, and the person the preview showed and the owner accepted. */
export const identityImportSchema = z.object({ code: z.string().trim().min(1).max(IDENTITY_DELEGATION_CODE_MAX), personId: personIdSchema }).strict();

/** POST /api/collab/identity/devices/revoke */
export const identityRevokeSchema = z.object({ deviceId: deviceIdSchema }).strict();

/** POST /api/collab/identity/lock: drops the keys this service holds in memory; the next use reads them again. */
export const identityLockSchema = z.object({}).strict();

/**
 * POST /api/collab/identity/raise-floor/preview (second fix pass): step one of answering a host's `floor-too-low`. The
 * person-signed revocation the host carried (the engine's event hands it on); the answer (IdentityFloorPreview) says what
 * a re-issue would do and changes nothing. PC only, beside the step it prepares.
 */
export const identityFloorPreviewSchema = z.object({ statement: signedStatementSchema }).strict();

/** The digest a floor preview returns: base64url of a SHA-256. */
export const FLOOR_DIGEST_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * What the person confirms for a raise (second fix pass): the person and device the preview showed, and its `digest` of
 * the exact floor and the exact devices that lose access. Refused when either changed in between.
 */
export const identityFloorConfirmSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, digest: z.string().regex(FLOOR_DIGEST_RE, 'not a floor digest') }).strict();
export type IdentityFloorConfirm = z.infer<typeof identityFloorConfirmSchema>;

/**
 * POST /api/collab/identity/raise-floor (package 2D's fix pass; second fix pass): step two, the person confirms
 * re-issuing above the floor a host relies on. `statement` as in the preview; `confirm` is the preview's `confirm`, sent
 * back unchanged. PC only, as every change that uses the person key.
 */
export const identityRaiseFloorSchema = z.object({ statement: signedStatementSchema, confirm: identityFloorConfirmSchema }).strict();

// ---------------------------------------------------------------- answers

/**
 * What the page shows. `none`: nothing set up. `pending`: this installation made a device key and waits for a delegation
 * from the installation that holds the person key. `ready`: usable. `unreadable`: the keys are there but this Windows
 * sign-in cannot read them (as after a Windows reset). `partial`: one of the two keys can be read and the other cannot.
 * `blocked` (second fix pass): the identity file has stayed unreadable past a few tries over a few seconds, for a reason
 * that will not pass by itself (a folder or other entry in its place, or Windows refusing the read); `blocked` says what
 * and where, and the same confirmed replacements as a damaged file move that entry aside. A passing failure (Windows did
 * not answer, a file held open) is never a state: the route answers 503 BUSY.
 *
 * Third fix pass: a passing failure is BUSY only within its bound (IDENTITY_BLOCKED_AFTER: a few reads over a few
 * seconds), for the identity file and each key file alike. `held`: a file has stayed held open by another program, or
 * Windows has not answered a decrypt, past that bound. The key in it may be fine, so nothing is offered but `retry` (look
 * again, after closing the program `problems` names); every replacing route answers 503 BUSY while it lasts. A key file
 * Windows keeps refusing (EPERM, EACCES) past the bound is `unreadable`, with which key and the code in `problems`.
 */
export type IdentityState = 'none' | 'pending' | 'ready' | 'unreadable' | 'partial' | 'blocked' | 'held';
export const IDENTITY_STATES: readonly IdentityState[] = ['none', 'pending', 'ready', 'unreadable', 'partial', 'blocked', 'held'];

/**
 * What stands where the identity file should be. `not-a-file`: a folder or another entry is at `path`, the identity
 * file's place. `refused`: a regular file Windows keeps refusing to let Lattice Aspect read; `code` is the refusal (EACCES,
 * EPERM, EIO and the like). Third fix pass: `folder`: a folder on the way (`collab` or `collab/identity`) is not a folder,
 * or cannot be read; the identity service never moves anything outside its own folder, so nothing is offered but
 * `retry` once it is fixed there. `path` is relative to Lattice Aspect's data folder, with forward slashes (never an
 * absolute path). `entry` names this exact blocker (its place, what it is and which entry on disk) for the confirm.
 */
export interface IdentityBlocked { reason: 'not-a-file' | 'refused' | 'folder'; path: string; code: string; entry: string }

/** `person`: this installation holds the person key and authorises devices. `device`: it holds only its device key. */
export type IdentityRole = 'person' | 'device';

/**
 * One key as this service found it. `mismatch`: it decrypts, but to a key other than the identity file names. `held`
 * (third fix pass): its file has stayed held open, or Windows has not answered its decrypt, past the bound.
 */
export type IdentityKeyState = 'readable' | 'unreadable' | 'missing' | 'mismatch' | 'not-held' | 'held';

/**
 * The explicit ways out of a state, by the route that takes each. Nothing is recovered automatically. `retry` (third fix
 * pass): look again (GET /api/collab/identity), which changes nothing; offered for `held` and for a `blocked` folder.
 */
export type IdentityRecovery = 'restore' | 'fresh' | 'recover-device' | 'prepare-device' | 'retry';

/**
 * Hints beside a name (third fix pass). `needsNewName`: the name was kept under earlier rules that today's refuse; the
 * stored name is left exactly as it is until the person gives a new one, and what is shown is it with the refused
 * characters taken out. `mixedScript`: one word of the name mixes alphabets, as "Tоny" with a Cyrillic о: shown plainly
 * ("this name mixes alphabets"), never refused, since a real person may have such a name.
 */
export interface IdentityLabelHint { needsNewName?: true; mixedScript?: true }

export interface IdentityProfile {
  displayName: string | null;
  avatar: string | null;
  /** Third fix pass: about `displayName`, as IdentityLabelHint says. */
  needsNewName?: true;
  mixedScript?: true;
}

/** Third fix pass: which file a read problem is about. */
export type IdentityFileKind = 'identity' | 'person-key' | 'device-key';

/**
 * Third fix pass: how a read of the identity file or of a key file failed, one row of the failure table
 * (docs/collab/progress/1D.md, "Third fix pass"). `missing`: not there. `held`: in use, a sharing or lock violation.
 * `denied`: Windows refuses it (EPERM, EACCES). `io`: unreadable for another reason. `not-a-file`: a folder or another
 * entry in its place. `folder`: a folder on the way is the problem. `damaged`: it reads but is not what it should be.
 * `unanswered`: Windows did not answer the decrypt. `decrypt-refused`: this Windows sign-in cannot decrypt it.
 * `mismatch`: it decrypts to another key than the identity file names.
 */
export type IdentityReadFailure = 'missing' | 'held' | 'denied' | 'io' | 'not-a-file' | 'folder' | 'damaged' | 'unanswered' | 'decrypt-refused' | 'mismatch';

/** Third fix pass: one file that could not be used, and why. `path` is relative to Lattice Aspect's data folder. */
export interface IdentityReadProblem { file: IdentityFileKind; path: string; failure: IdentityReadFailure; code: string | null }

/** An identity this installation had before a fresh start or a restore of another person: memberships it held will not know the new one. */
export interface RetiredIdentity { personId: PersonId; deviceId: DeviceId | null; retiredAt: number; reason: 'fresh' | 'restore' | 'prepare-device' }

export interface IdentityStatus {
  state: IdentityState;
  role: IdentityRole | null;
  /** For a damaged identity file, what could still be read from it (null when nothing could). */
  personId: PersonId | null;
  deviceId: DeviceId | null;
  /**
   * The person's comparison code (four groups of four), derived from the person's public key: the same code every
   * installation of this person shows, so a person can check a delegation comes from their own identity before importing it.
   */
  fingerprint: string | null;
  profile: IdentityProfile | null;
  deviceLabel: string | null;
  /** Third fix pass: hints about `deviceLabel` (IdentityLabelHint). */
  deviceLabelHint?: IdentityLabelHint;
  keys: { person: IdentityKeyState; device: IdentityKeyState } | null;
  /** Third fix pass: each file that could not be used and why, for every state but `none`, `pending` and `ready`. */
  problems?: IdentityReadProblem[];
  /** One plain sentence for `unreadable`, `partial`, `pending`, `blocked`, `held` and a file this build must not change. */
  note?: string;
  /** This device's code, for a device that waits for (or holds) a delegation: the other installation pastes it. */
  deviceCode: string | null;
  recovery: IdentityRecovery[];
  /** Whether a replacing request needs `confirm` with this state's `personId` and `deviceId`. */
  confirmNeeded: boolean;
  retired: RetiredIdentity[];
  /** Set when the identity file was written by a newer version: nothing here changes it. */
  readOnly?: string;
  /** Set for `blocked`: what stands in the identity file's place, and where. */
  blocked?: IdentityBlocked;
  createdAt: number | null;
  lastBackupAt: number | null;
}

export type IdentityDeviceStatus = 'authorised' | 'revoked' | 'expired' | 'invalid';

export interface IdentityDevice {
  deviceId: DeviceId;
  label: string | null;
  /** Third fix pass: hints about `label` (IdentityLabelHint). */
  labelHint?: IdentityLabelHint;
  thisDevice: boolean;
  status: IdentityDeviceStatus;
  delegationSeq: number;
  issuedAt: number | null;
  revokedAt: number | null;
}

export interface IdentityDevices {
  role: IdentityRole | null;
  personId: PersonId | null;
  devices: IdentityDevice[];
  /** The highest revocation sequence this person issued from here (0 for none): what a project catches up from. */
  revocationSeq: number;
}

export interface IdentityAuthoriseResult { device: IdentityDevice; delegationCode: string; devices: IdentityDevices }

/** What an import would bind this device to, before anything is kept. */
export interface IdentityImportPreview {
  personId: PersonId;
  /** Compare it with the code the installation holding the identity shows (its status's `fingerprint`). */
  fingerprint: string;
  deviceId: DeviceId;
  delegationSeq: number;
  /**
   * The display name the issuing installation put beside the code. Unsigned and unverified: a label the other person
   * chose, shown only here and never taken into this device's profile.
   */
  offeredName: string | null;
  /** Third fix pass: `mixedScript` when the offered name mixes alphabets within one word. */
  offeredNameHint?: IdentityLabelHint;
}

export interface IdentityRestoreResult {
  status: IdentityStatus;
  restored: {
    personId: PersonId;
    /** Whether the backup is of the identity this installation already named. */
    samePerson: boolean;
    /** The device key this installation had before, which the restore does not authorise. */
    previousDeviceId: DeviceId | null;
    previousDeviceAuthorised: false;
    message: string;
  };
}

export interface IdentityRecoverDeviceResult { status: IdentityStatus; previousDeviceId: DeviceId; message: string }

export interface IdentityRevokeResult { revoked: DeviceId; revocationSeq: number; devices: IdentityDevices }

/**
 * Step one of answering a host's `floor-too-low` (second fix pass): what a re-issue above the floor would do. Nothing is
 * changed by it.
 */
export interface IdentityFloorPreview {
  /** The floor in the person-signed statement, verified here. */
  floor: number;
  /** This device's delegation is already at or above that floor: there is nothing to raise (`raise-floor` answers ALREADY_ABOVE). */
  satisfied: boolean;
  personId: PersonId;
  deviceId: DeviceId;
  /** This device's delegation sequence now. */
  delegationSeq: number;
  /** The other devices of this person that would lose access, by id (empty when satisfied). */
  devicesVoided: DeviceId[];
  /** The same devices, with the label each was authorised under, for the page to name them. */
  voided: Array<{ deviceId: DeviceId; label: string | null }>;
  /** What `raise-floor` needs back unchanged; null when satisfied. Stale once the floor or the devices that lose access change. */
  confirm: IdentityFloorConfirm | null;
}

/**
 * The codes an identity route refuses with beyond the app's usual ones (FORBIDDEN, BAD_REQUEST, CONFIRM_REQUIRED,
 * READ_ONLY, MODULE_OFF, TOO_LARGE, UNAVAILABLE, UNSUPPORTED). The message beside each code is a sentence for the page.
 * BUSY (503) is a passing failure: nothing was changed, and the same request may be sent again. ALREADY_ABOVE (409): the
 * floor a host carried is already met by this device's delegation, so nothing was changed. BLOCKED (409): the entry in
 * the identity file's place could not be moved aside, or (third fix pass) a folder on its way is the problem, so nothing
 * was changed. Third fix pass: CONFIRM_STALE (409): what is on disk at the moment of the change is no longer the identity
 * or the entry the person confirmed (a blocked file that reads again, another identity in its place), so nothing was
 * replaced; look again and confirm what is shown. CHANGED_ELSEWHERE (409): the identity file changed on disk since the
 * change began (another Lattice Aspect on the same data folder, perhaps), so nothing was written; look again.
 */
export const IDENTITY_ERROR_CODES = [
  'ALREADY_SET_UP', 'NOT_SET_UP', 'KEYS_UNREADABLE', 'NO_PERSON_KEY', 'NOT_A_DEVICE', 'BUSY',
  'WRONG_PASSPHRASE', 'BACKUP_DAMAGED', 'NOT_A_BACKUP', 'BACKUP_TOO_NEW', 'BACKUP_INCONSISTENT',
  'BAD_CODE', 'OWN_DEVICE', 'WRONG_PERSON', 'WRONG_DEVICE', 'STALE_DELEGATION', 'DELEGATION_REVOKED', 'DELEGATION_INVALID',
  'UNKNOWN_DEVICE', 'ALREADY_REVOKED', 'TOO_MANY_DEVICES', 'NOT_RECOVERABLE', 'KEY_FILE_EXISTS', 'NOT_AVAILABLE',
  'ALREADY_ABOVE', 'BLOCKED', 'CONFIRM_STALE', 'CHANGED_ELSEWHERE',
] as const;
export type IdentityErrorCode = (typeof IDENTITY_ERROR_CODES)[number];
