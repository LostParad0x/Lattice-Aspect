import { useLayoutEffect, useRef } from 'react';
import { attachTooltips } from './tooltip';

/**
 * The styled tooltips' host for the document it is drawn in (UI package 2, ui/tooltip.ts): mounted once by the shell for
 * the main window. A workspace window and a panel window attach their own (`attachTooltips` in ownWindows.ts and
 * DockHost.tsx, beside the response layer), so each document has exactly one. It draws nothing itself.
 */
export function TooltipHost() {
  const anchor = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => attachTooltips(anchor.current?.ownerDocument ?? document), []);
  return <span ref={anchor} hidden />;
}
