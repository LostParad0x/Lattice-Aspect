import { useEffect, useState } from 'react';
import { Copy, TerminalSquare } from 'lucide-react';
import type { ClaudeStatusLineSetup } from '@shared/platform';
import { useApp } from '../store';
import { platformApi } from './api';
import { useSignInUsage } from './hooks';
import { agoText } from './usage-view';

/**
 * Claude's current figure from its own status line (P4, 2026-11-05): the one statusLine entry to paste into Claude's
 * settings, with a copy button. Claude Code then hands its documented rate_limits to scripts/claude-statusline.mjs after
 * each update, and Usage and limits reads them as "Claude Code status line". Agentic OS never edits those settings.
 */
export function ClaudeStatusLineSection({ visible }: { visible: boolean }) {
  const [setup, setSetup] = useState<ClaudeStatusLineSetup>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!visible) return;
    let live = true;
    platformApi
      .claudeStatusLine()
      .then((s) => live && (setSetup(s), setError(undefined)))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [visible]);
  // whether Claude's live reading through its own sign-in is switched on, from the report the usage block reads too
  const { data: signIn } = useSignInUsage(visible);
  const live = !!signIn?.providers.find((p) => p.provider === 'claude')?.on;
  return <ClaudeStatusLineView setup={setup} error={error} now={Date.now()} live={live} />;
}

export function ClaudeStatusLineView({ setup, error, now, live = false }: { setup?: ClaudeStatusLineSetup; error?: string; now: number; live?: boolean }) {
  const toast = useApp((s) => s.toast);
  const copy = () => {
    if (!setup) return;
    if (!navigator.clipboard) return toast('The clipboard isn’t available here. Select the entry and copy it.', 'warn');
    void navigator.clipboard.writeText(setup.entry).then(
      () => toast('statusLine entry copied', 'ok'),
      () => toast('Couldn’t copy. Select the entry and copy it.', 'warn'),
    );
  };
  // while Claude's live reading is on (Settings › Usage) it is the reading that keeps the figure current: the status
  // line is not needed, and its paste is offered only once that reading is off (2026-11-10, a security review)
  if (live) {
    return (
      <section className="sy-sec pf-statusline" aria-label="Claude's usage from its status line">
        <h3>
          <TerminalSquare size={13} aria-hidden /> Claude’s usage from its status line
        </h3>
        <p className="pf-scope">
          Claude’s usage already comes live from Claude Code (Settings › Usage), so you don’t need the status line. Its entry shows here when live usage is off.
        </p>
      </section>
    );
  }
  return (
    <section className="sy-sec pf-statusline" aria-label="Claude's usage from its status line">
      <h3>
        <TerminalSquare size={13} aria-hidden /> Claude’s usage from its status line
      </h3>
      <p className="pf-scope">
        To see live usage, open Settings › Usage › Claude. You can turn it on there without installing Node.js or editing any files.
      </p>
      <p className="pf-scope">
        If you already use Node.js, you can instead paste this entry into your Claude settings (<code>~/.claude/settings.json</code>). It replaces your existing status line with the model and your 5-hour and weekly figures. The figures update after each Claude Code reply. Lattice Aspect never edits your Claude settings.
      </p>
      {error ? <p className="sy-bad">Couldn’t read the entry: {error}</p> : null}
      {!setup && !error ? <p className="faint">Reading…</p> : null}
      {setup ? (
        <>
          <pre className="pf-snippet" aria-label="statusLine entry">{setup.entry}</pre>
          <div className="pf-statusline-row">
            <button className="btn sm" onClick={copy}>
              <Copy size={12} aria-hidden /> Copy the entry
            </button>
            <span className={`tiny${setup.seenAt ? '' : ' faint'}`} role="status">
              {setup.seenAt ? `Last written ${agoText(setup.seenAt, now) ?? 'at an unknown time'}` : 'Not written yet. It appears after your next Claude Code reply once the entry is in place.'}
            </span>
          </div>
          <p className="faint tiny">
            Writes only the rate limits and the model’s name to <code>{setup.file}</code>. Nothing else Claude Code sends it is kept.
          </p>
        </>
      ) : null}
    </section>
  );
}
