import { useId } from 'react';
import { MARK_FULL, MARK_SMALL, type MarkArt } from './mark-art';

/**
 * The Lattice Aspect mark (the ribbon mark, 2026-11-23): three ribbons woven round a four-point star, drawn from the
 * same sources as every icon (brand/, written into mark-art.ts by scripts/brand-assets.mjs).
 *
 * - `size` is its width and height in CSS pixels; the mark sits in a square.
 * - `variant`: 'color' is the fixed artwork, the same in every theme (a theme never recolours the mark, as it never
 *   recolours an agent's hue). 'mono' is the weave alone in the text colour around it (`currentColor`), for a surface
 *   where the colours would not hold.
 * - `art`: which drawing. Left out, it is the small one (fuller ribbons, plain light) up to 48 px and the full one above.
 * - `title` names it for a screen reader when no text beside it does. Left out, the mark is decoration (aria-hidden):
 *   beside the product's name, or inside a control that is labelled by what it does.
 *
 * It never moves. Several can be on a page: each takes its own ids. The colour artwork goes in as markup: it is a
 * constant made at build time from the brand's own files, never anything a person or an agent wrote.
 */
export function LatticeMark({ size = 28, variant = 'color', art, title, className }: { size?: number; variant?: 'color' | 'mono'; art?: 'full' | 'small'; title?: string; className?: string }) {
  const id = `lm${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const a: MarkArt = (art ?? (size <= 48 ? 'small' : 'full')) === 'small' ? MARK_SMALL : MARK_FULL;
  const named = title ? ({ role: 'img', 'aria-label': title } as const) : ({ 'aria-hidden': true } as const);
  const box = { className: className ? `lattice-mark ${className}` : 'lattice-mark', width: size, height: size, viewBox: a.viewBox, focusable: false, ...named } as const;
  if (variant === 'mono') {
    return (
      <svg {...box}>
        <defs>
          <mask id={`${id}w`} maskUnits="userSpaceOnUse" x={0} y={0} width={512} height={512}>
            {a.weave.map((d, i) => (
              <path key={i} d={d} fill="white" stroke="black" strokeWidth={a.gap} strokeLinejoin="round" paintOrder="stroke" />
            ))}
          </mask>
        </defs>
        <rect x={0} y={0} width={512} height={512} fill="currentColor" mask={`url(#${id}w)`} />
      </svg>
    );
  }
  return <svg {...box} dangerouslySetInnerHTML={{ __html: a.markup.split('__ID__').join(id) }} />;
}
