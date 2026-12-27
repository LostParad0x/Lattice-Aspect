import type { ReactNode } from 'react';
import type { CompiledTheme } from '@shared/themes';

/**
 * A preview scene of Theme Studio: a stretch of the real interface drawn from sample data, inside the studio's preview
 * (a `.th-scope` element carrying the edited theme's properties, so the scene takes the draft and nothing else does).
 * A scene is inert: it reads no store, calls no service, opens nothing and starts nothing. It uses the app's own class
 * names, so styling a theme cannot reach shows here as it would in the app.
 */
export interface SceneProps {
  /** The edited theme, compiled: for the few things that take colours in script (code, terminal). */
  compiled: CompiledTheme;
  /** The preview is showing its narrow width (a phone or a slim floating panel). */
  narrow: boolean;
}

export interface Scene {
  id: 'chrome' | 'home' | 'issues' | 'conversation' | 'controls' | 'code';
  label: string;
  /** One line under the scene's name: what it shows. */
  about: string;
  render: (props: SceneProps) => ReactNode;
}
