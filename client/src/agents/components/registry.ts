import { createElement, lazy, Suspense, type ComponentType } from 'react';
import type { ComponentView } from '@shared/components';
import { QuestionCard } from './QuestionCard';
import { AppActionCard } from './AppActionCard';
import { PlanReviewCard } from './PlanReviewCard';

/**
 * The renderers this build has for interactive components (2026-11-25, docs/COMPONENTS.md), by type. A view of a type not
 * here, or one this build cannot read whole (drawable false), is drawn as its text (ComponentText); model.ts DRAWN_TYPES
 * names the same types for the pure checks, and a test keeps the two equal.
 */
export interface RendererProps {
  view: Extract<ComponentView, { drawable: true }>;
  sessionId: string;
  /** The agent's name as the conversation shows it. */
  agentName: string;
  /** A newer view of this record (a reply's answer, or the record a refusal carried): the row keeps it until the snapshot has it. */
  onView: (view: ComponentView) => void;
  /** Puts a reply's text in the conversation's composer (never sends it). */
  onPutBackText: (text: string) => void;
  /** Why nothing can be sent from this conversation now (archived, or held by another front end), in plain words: the card is
   * read only and says so. */
  blocked?: string;
  /** Its answer's held message is one the conversation's Retry takes (retryableHold): the card points there. */
  retryHold?: boolean;
}
/** The Creative Studio result (Phase 2), loaded when the first one is drawn: it brings the Studio's parts and stylesheet. */
const StudioResultCard = lazy(() => import('./StudioResultCard'));
function StudioResult(props: RendererProps) {
  return createElement(Suspense, { fallback: createElement('div', { className: 'cmp-card cmp-missing', role: 'note' }, 'Loading the Creative Studio result…') }, createElement(StudioResultCard, props));
}
/** The model comparison / setup proposal card (Milestone 2, 2026-11-28), loaded lazily for both `model-choice` and `model-compare`. */
const ModelChoiceCard = lazy(() => import('./ModelChoiceCard'));
function ModelChoice(props: RendererProps) {
  return createElement(Suspense, { fallback: createElement('div', { className: 'cmp-card cmp-missing', role: 'note' }, 'Loading the model comparison card…') }, createElement(ModelChoiceCard, props));
}
export const RENDERERS: Readonly<Record<string, ComponentType<RendererProps>>> = Object.freeze({ question: QuestionCard, 'studio-result': StudioResult, 'plan-review': PlanReviewCard, 'app-action': AppActionCard, 'model-choice': ModelChoice, 'model-compare': ModelChoice });
