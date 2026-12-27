import type { Scene } from './types';
import { chromeScene } from './chrome';
import { homeScene } from './home';
import { issuesScene } from './issues';
import { conversationScene } from './conversation';
import { controlsScene } from './controls';
import { codeScene } from './code';
import './scenes.css';

/**
 * Theme Studio's preview scenes, in the order the studio lists them (docs/THEMES.md; the contract is ./types.ts). Each is
 * a stretch of the real interface drawn from sample data with the app's own class names, so a theme that leaves part of
 * the app unreadable shows it here first. scenes.css only lays them out.
 */
export const SCENES: Scene[] = [chromeScene, homeScene, issuesScene, conversationScene, controlsScene, codeScene];

export type { Scene, SceneProps } from './types';
