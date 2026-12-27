import { DIGEST_STATE_WORD, type Digest, type DigestEntry, type DigestState } from '@shared/digest';
import { NO_REPLY_RE } from '@shared/rooms';
import { agoFrom, digestCountWords, digestFigures, digestToShow, sinceWords } from './homeData';

/**
 * Home's "Since you were last here" (upgrade plan 2.5, 2026-11-10): one short line per thread that did something while the
 * owner was away, above the thread cards, shown only when there is something to show (digestToShow). Each line says its
 * state as a word, the figures that are known and when; the reason or the last thing it said under it. Clicking a line
 * opens that conversation, as a thread card does (a layout action); "Seen" moves the digest's start to now. No motion of
 * its own; the glass and the light under the pointer are Home's (home-glass.css).
 */

const TONE: Record<DigestState, string> = { working: 'busy', waiting: 'waits', failed: 'bad', quiet: 'idle', stopped: 'idle', finished: 'idle' };
const SOURCE_WORDS: Record<DigestEntry['source'], string> = {
  'app-turn': 'From the replies Lattice Aspect ran in it.',
  managed: 'From Lattice Aspect’s own record of this agent.',
  transcript: 'From its transcript. Lattice Aspect only watches this conversation, so this is all it can see.',
};

/** What it last said, unless that was only that it had nothing to add to a team message. */
const saidOf = (e: DigestEntry): string | undefined => (e.said && !NO_REPLY_RE.test(e.said.text.trim()) ? e.said.text : undefined);
/** A reply's first words as plain text: the list shows one line, so Markdown marks would only show as stray characters. */
export const plainLine = (text: string) => text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/(\*\*|__|`)/g, '').replace(/^\s*(#{1,6}|>|[-*+])\s+/gm, '').replace(/\s+/g, ' ').trim();

const hhmm = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The tooltip: everything the line holds, in full words. */
function entryTitle(e: DigestEntry, project: string | undefined): string {
  const lines = [`${e.title}${project ? ` · ${project}` : ''}`, `${DIGEST_STATE_WORD[e.state]} · last activity ${new Date(e.at).toLocaleString()}`];
  const figures = digestFigures(e);
  if (figures.length) lines.push(figures.join(' · '));
  if (e.why) lines.push(e.why);
  const said = saidOf(e);
  if (said) lines.push(`Last said: ${plainLine(said)}`);
  if (e.team) {
    if (e.team.changes.length) lines.push(`Files its replies changed in team ${e.team.name}: ${e.team.changes.join(', ')}${e.team.moreChanges ? ` and ${e.team.moreChanges} more` : ''}`);
    if (e.team.tests.length) lines.push(`Tests the agent says it ran (Lattice Aspect didn’t run them): ${e.team.tests.map((t) => `${t.command}: ${t.result}`).join('; ')}${e.team.moreTests ? ` and ${e.team.moreTests} more` : ''}`);
  }
  lines.push(SOURCE_WORDS[e.source], 'Click to open its conversation.');
  return lines.join('\n');
}

export function DigestView({ digest, clearedAt, names, now, onOpen, onSeen }: { digest?: Digest; clearedAt?: string; names: ReadonlyMap<string, string>; now: number; onOpen: (e: DigestEntry) => void; onSeen: () => void }) {
  const entries = digest ? digestToShow(digest, clearedAt) : [];
  if (!digest || !entries.length) return null;
  return (
    <section className="hm-digest hm-glass" aria-label="Since you were last here">
      <div className="hm-label">
        <h2>Since you were last here</h2>
        <span className="hm-count">{digestCountWords(entries)}</span>
        <span className="hm-from" title={`Everything after ${new Date(digest.since).toLocaleString()}${digest.sinceFrom === 'first' ? ' (no record of your last visit yet)' : ''}. Checked at ${hhmm(digest.checkedAt)}`}>{sinceWords(digest.since, now)}</span>
        <button className="hm-ghost hm-dg-seen" onClick={onSeen} title="Clear this list. The next one starts from now.">Seen</button>
      </div>
      <ul className="hm-list hm-dg-list" role="list">
        {entries.map((e) => {
          const project = e.projectId ? names.get(e.projectId) : undefined;
          const figures = digestFigures(e), said = saidOf(e);
          const line = e.why ?? (said ? plainLine(said) : undefined);
          return (
            <li key={e.key}>
              <button className={`hm-row hm-dg t-${TONE[e.state]}`} onClick={() => onOpen(e)} title={entryTitle(e, project)}>
                <span className="hm-dg-state"><i className={`fr-dot t-${TONE[e.state]}`} aria-hidden />{DIGEST_STATE_WORD[e.state]}</span>
                <span className="hm-row-text">
                  <span className="hm-row-name"><b>{e.title}</b>{project ? <span className="hm-dg-proj">{project}</span> : null}</span>
                  {line ? <span className="hm-row-sub"><em>{line}</em></span> : null}
                  {e.team && (e.team.changes.length || e.team.tests.length) ? (
                    <span className="hm-row-meta">
                      {e.team.changes.length ? `changed ${e.team.changes.slice(0, 3).join(', ')}${e.team.changes.length + e.team.moreChanges > 3 ? ` +${e.team.changes.length + e.team.moreChanges - 3}` : ''}` : ''}
                      {e.team.changes.length && e.team.tests.length ? ' · ' : ''}
                      {e.team.tests.length ? `tests it reported: ${e.team.tests[0]!.command} → ${e.team.tests[0]!.result}${e.team.tests.length + e.team.moreTests > 1 ? ` +${e.team.tests.length + e.team.moreTests - 1}` : ''}` : ''}
                    </span>
                  ) : null}
                </span>
                <span className="hm-dg-meta">
                  {figures.length ? <span>{figures.join(' · ')}</span> : null}
                  <time dateTime={e.at}>{agoFrom(e.at, now)}</time>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {digest.more ? <p className="hm-more">{digest.more} more not shown</p> : null}
    </section>
  );
}
