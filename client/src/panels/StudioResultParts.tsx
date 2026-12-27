import type { ReactNode } from 'react';
import { Film, Image as ImageIcon } from 'lucide-react';
import { relTime } from '../components/ui';
import { secondsText } from '@shared/local-media-generate';
import type { RecipeKind } from '@shared/local-media-recipes';
import type { StudioItem } from '@shared/local-media-studio';
import './creative-studio.css';

/**
 * A Creative Studio result as it is drawn (Phase 2, component 2, WP4, 2026-11-25; docs/LOCAL-MEDIA.md, "Creative Studio"):
 * the parts the Studio's stage, its gallery tiles and its lightbox draw a run with, moved here so the conversation card
 * draws the same thing. Props only: no hook, no service call, nothing fetched; the Studio's markup is unchanged
 * (__tests__/studio-parts.test.ts compares it byte for byte with the markup from before the move).
 */

/** What a run makes, in the words the Studio uses. */
export const KIND_WORD: Record<RecipeKind, string> = { image: 'picture', video: 'video' };

export const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
/** A run's description in quotes, or, for an own workflow that takes none, its name. */
export const quote = (i: Pick<StudioItem, 'prompt' | 'recipeName'>, n: number) => (i.prompt ? `“${clip(i.prompt, n)}”` : i.recipeName);

/** The values a run used, as chips. */
export function Shown({ item }: { item: StudioItem }) {
  return (
    <ul className="cs-shown" aria-label="Settings used">
      {item.shown.filter((s) => !/(?:^|:)(?:noise_)?seed$/.test(s.id)).map((s) => <li key={s.id}><span>{s.label}</span> {s.value}</li>)}
    </ul>
  );
}

/** A run's picture or video, or, when its file is gone, what is missing. big: the stage and the lightbox (a video plays).
 * still: a big video that does not start by itself (the conversation card): paused on its first frame, with its controls. */
export function Media({ file, item, big, still }: { file?: StudioItem['files'][number]; item: StudioItem; big?: boolean; still?: boolean }) {
  if (!file?.url) {
    return (
      <div className="cs-media cs-missing" title={file?.path}>
        {item.kind === 'video' ? <Film size={big ? 28 : 18} aria-hidden /> : <ImageIcon size={big ? 28 : 18} aria-hidden />}
        <span>{file?.missing ?? 'No file to show.'}</span>
      </div>
    );
  }
  const label = `${KIND_WORD[item.kind]} of ${quote(item, 80)}`;
  if (file.kind === 'image') return <img className="cs-media" src={file.url} alt={label} loading="lazy" />;
  if (big && still) return <video className="cs-media" src={`${file.url}#t=0.1`} controls muted playsInline preload="metadata" aria-label={label} />;
  return big
    ? <video className="cs-media" src={file.url} controls autoPlay muted loop playsInline preload="auto" aria-label={label} />
    : <video className="cs-media" src={`${file.url}#t=0.1`} muted loop playsInline preload="metadata" aria-label={label} />;
}

const clockTime = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/**
 * A finished run's face, as the Studio's stage draws it: its media large, then its description, the settings it used and
 * how long it took, then whatever actions the caller passes as children. Props only, so the Studio's stage and the
 * conversation card draw the same thing; the frame around it (the stage's `cs-stage cs-done`, a card) is the caller's.
 * time: when it ended as the Studio says it ("5 min ago", the default, for a stage that draws again), or as a clock time
 * (a conversation card, which is not drawn again as time passes). still: a video that does not start by itself.
 */
export function ResultFace({ item, children, time = 'relative', still }: { item: StudioItem; children?: ReactNode; time?: 'relative' | 'clock'; still?: boolean }) {
  const media = item.files.find((f) => f.kind !== 'other');
  return (
    <>
      <Media file={media} item={item} big still={still} />
      <div className="cs-done-info">
        <p className="cs-quote">{quote(item, 320)}</p>
        <Shown item={item} />
        <p className="cs-made">{`Made in ${secondsText(item.seconds ?? 0)} by ${item.recipeName}${item.endedAt ? ` · ${time === 'clock' ? clockTime(item.endedAt) : relTime(item.endedAt)}` : ''}`}</p>
        {children}
      </div>
    </>
  );
}
