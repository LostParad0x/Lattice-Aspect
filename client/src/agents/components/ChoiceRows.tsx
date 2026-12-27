import type { ReactNode } from 'react';
import { Check } from 'lucide-react';

/**
 * The form elements a question is answered with (2026-11-25, docs/COMPONENTS.md, "The request card's face"): the question
 * as a fieldset's legend with its hint, and its options as real radio rows (or checkbox rows when several may be picked),
 * with the person's own words as one more row. Shared by the question component (QuestionCard), the in-turn request card
 * (RequestCard) and the plan review's choices, so all draw the same elements from the same styles (components.css,
 * `cq-*`). They only draw: what a pick means, and what is sent, belongs to each card.
 *
 * Since 2026-12-01 (slice 2, docs/UI-STANDARD.md "Decisions and questions"; after Beautiful UI's ApprovalCard, MIT,
 * THIRD_PARTY_NOTICES.md) each row is a full-width row whose real input is drawn as a ring that fills when chosen (a
 * rounded square with a tick where several may be chosen), and the own answer is a row in the same list, "Something
 * else…", that is a text field when focused. The inputs, their names, ids and handlers are as before.
 */
export interface ChoiceOption { label: ReactNode; detail?: string }
/** The own-answer row: whether it is chosen, its words, what a change to either does, and the most characters it takes
 * (the question component's 2,000; none for a request, whose text box before had no cap). */
export interface OwnAnswer { checked: boolean; text: string; onCheck: (on: boolean) => void; onText: (value: string) => void; maxLength?: number }

/** A question's fieldset: the question as its legend, the hint under it (also what describes the group), then its rows.
 * An empty hint draws none (the question card leaves out what its rings already show: slice 2 review, 2026-12-01). */
export function QuestionFieldset({ question, hint, hintId, disabled, children }: { question: ReactNode; hint: string; hintId: string; disabled: boolean; children: ReactNode }) {
  return <fieldset className="cq-fieldset" disabled={disabled} aria-describedby={hint ? hintId : undefined}>
    <legend className="cq-question">{question}</legend>
    {hint ? <p className="cmp-note" id={hintId}>{hint}</p> : null}
    {children}
  </fieldset>;
}

/** The ring a row's input is drawn as: the real input, and a tick over it where several may be chosen. */
function Mark({ multiple, children }: { multiple: boolean; children: ReactNode }) {
  return <span className="cq-mark">{children}{multiple ? <Check className="cq-tick" size={11} strokeWidth={3} aria-hidden /> : null}</span>;
}

/** The option rows, by place, and the own-answer row when the question takes one; one `name` groups a question's inputs. */
export function ChoiceRows({ name, multiple, options, checked, onToggle, own }: { name: string; multiple: boolean; options: readonly ChoiceOption[]; checked: (i: number) => boolean; onToggle: (i: number, on: boolean) => void; own?: OwnAnswer }) {
  const type = multiple ? 'checkbox' : 'radio';
  return <div className="cq-options">
    {options.map((o, i) => <label key={i} className="cq-option">
      <Mark multiple={multiple}><input type={type} name={name} checked={checked(i)} onChange={(e) => onToggle(i, e.currentTarget.checked)} /></Mark>
      <span className="cq-option-text"><span className="cq-label">{o.label}</span>{o.detail ? <span className="cq-detail">{o.detail}</span> : null}</span>
    </label>)}
    {own ? <div className="cq-option own">
      <Mark multiple={multiple}><input type={type} name={name} id={`${name}-own`} checked={own.checked} onChange={(e) => own.onCheck(e.currentTarget.checked)} /></Mark>
      <span className="cq-option-text">
        <label className="cq-label sr-only" htmlFor={`${name}-own`}>Your own answer</label>
        <textarea className="cq-other" rows={1} maxLength={own.maxLength} value={own.text} aria-label="Your own answer, in your words" placeholder="Something else…" onChange={(e) => own.onText(e.currentTarget.value)} />
      </span>
    </div> : null}
  </div>;
}
