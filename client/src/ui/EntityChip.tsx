/**
 * Decisions and questions (2026-12-01, slice 2 of the agent-work experience; adapted from Beautiful UI's EntityChip, MIT,
 * Copyright (c) 2026 Shane Levine, THIRD_PARTY_NOTICES.md): a named thing inside a sentence (a model, a folder, a
 * conversation) as a monogram disc and its name in a soft field pill. Softer than a status pill (no dot, no state) and not
 * a code token. The disc is in the accent wash, never a colour of its own (styles/ide-refine.css, `.ui-entity`).
 */

/** The disc's one character: the first letter or digit of the name's last part ("unsloth/Qwen3-8B" gives Q), else "?". */
export function monogramOf(name: string): string {
  const last = name.split(/[\\/]/).filter(Boolean).pop() ?? name;
  const ch = [...last].find((c) => /[\p{L}\p{N}]/u.test(c));
  return (ch ?? '?').toLocaleUpperCase();
}

export function EntityChip({ name, monogram, title, className }: { name: string; monogram?: string; title?: string; className?: string }) {
  return <span className={className ? `ui-entity ${className}` : 'ui-entity'} title={title}>
    <span className="ui-entity-disc" aria-hidden="true">{monogram ?? monogramOf(name)}</span>
    <span className="ui-entity-name">{name}</span>
  </span>;
}
