import type { UsageSwitchOn } from '@shared/usage-pace';
import { switchOnText } from './usage-pace-view';

/**
 * A provider with no current reading whose reading is switched off (upgrade plan 3.5): one line saying how to switch it
 * on, with the exact text to paste (Claude's statusLine entry) or the config key (Codex), and a copy button for the paste.
 * The app switches neither on: both are the owner's own settings. Styled by ide-frame.css (.fr-usage-switch).
 */
export function SwitchOn({ name, s }: { name: string; s: UsageSwitchOn }) {
  const exact = s.paste ?? s.configKey;
  return (
    <p className="fr-usage-switch" role="note" title={switchOnText(s)}>
      <span>{name}: {s.text}</span>
      {exact ? <code>{exact}</code> : null}
      {s.paste ? <button className="btn ghost sm" onClick={() => void navigator.clipboard?.writeText(s.paste!).catch(() => undefined)} aria-label={`Copy the ${s.source} entry`}>Copy</button> : null}
    </p>
  );
}
