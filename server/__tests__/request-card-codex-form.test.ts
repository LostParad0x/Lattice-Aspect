import { describe, expect, it } from 'vitest';
import { elicitationAnswer, planElicitation, type ElicitationPlan } from '../agents/managed/codex-elicitation.js';
import { pickAfter, requestAnswers, type RequestPicks } from '../../client/src/agents/components/request-model.js';

/**
 * The request card's answer through Codex's form reader (review M2, 2026-11-25): the card sends a multiple choice as one
 * string, the labels joined by ", " (what typing them into the old text box sent), and codex-elicitation.ts splits it back
 * on "," to the listed values. A label holding a comma cannot round-trip (docs/COMPONENTS.md, known limits).
 */
const ask = (p: unknown) => { const plan = planElicitation(p, () => true); if (plan.kind !== 'ask') throw Error(plan.reason); return plan as Extract<ElicitationPlan, { kind: 'ask' }>; };
const form = (properties: Record<string, unknown>, required: string[]) => ({ serverName: 'docs', mode: 'form', message: 'Pick', threadId: 't1', requestedSchema: { type: 'object', properties, required } });

describe('a multiple choice through the Codex form reader', () => {
  it('splits the card\'s joined string back to the listed values, with the one-choice and text fields alongside', () => {
    const plan = ask(form({ checks: { type: 'array', items: { enum: ['typecheck', 'lint', 'tests'] } }, level: { type: 'string', enum: ['low', 'high'] }, note: { type: 'string' } }, ['checks', 'level']));
    const [checks, level, note] = ['checks', 'level', 'note'].map((id) => plan.questions.find((q) => q.id === id)!);
    expect(checks!.multiple).toBe(true);
    let picks: RequestPicks = {};
    picks = { ...picks, checks: pickAfter(checks!, picks.checks, { option: 2, on: true }) };
    picks = { ...picks, checks: pickAfter(checks!, picks.checks, { option: 0, on: true }) };
    picks = { ...picks, level: pickAfter(level!, picks.level, { option: 1, on: true }) };
    picks = { ...picks, note: pickAfter(note!, picks.note, { text: 'see the doc' }) };
    const answers = requestAnswers(plan.questions, picks);
    expect(answers.checks).toEqual([`${checks!.options[0]}, ${checks!.options[2]}`]);
    expect(elicitationAnswer(plan, { decision: 'answer', answers })).toEqual({ action: 'accept', content: { checks: ['typecheck', 'tests'], level: 'high', note: 'see the doc' }, _meta: null });
  });
});
