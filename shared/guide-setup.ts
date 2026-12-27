import installer from './git-installer.json' with { type: 'json' };
import { SUPPORTED_TOOLS } from './setup.js';

export const GUIDE_SETUP_TARGETS = ['git', 'claude', 'codex', 'antigravity', 'grok', 'opencode', 'local-models', 'voice', 'local-media'] as const;
export type GuideSetupTarget = (typeof GUIDE_SETUP_TARGETS)[number];

export interface GuideSetupChoice {
  label: string;
  description: string;
  page?: string;
  panel?: 'voice' | 'local-models' | 'local-media';
}

export function guideSetupChoice(target: GuideSetupTarget): GuideSetupChoice {
  if (target === 'git') return { label: 'Set up Git for Windows', description: `The included package, when present, is ${installer.file} (${installer.bytes.toLocaleString('en-US')} bytes), published by ${installer.publisher}. Source: ${installer.source}. Windows Setup asks for the folder and options. Cancel there, or uninstall through Windows Settings. When the package is absent, the card opens the publisher’s website.` };
  if (target === 'local-models') return { label: 'Set up a local model', panel: target, description: 'Review the engine, model, download size and storage folder in Local models.' };
  if (target === 'voice') return { label: 'Set up voice', panel: target, description: 'Review voice components, missing downloads and the install folder in Voice. Starting a call is a separate choice.' };
  if (target === 'local-media') return { label: 'Set up pictures and video', panel: target, description: 'Review the engine and required files in Creative Studio before approving a download.' };
  const tool = target === 'opencode' ? { name: 'OpenCode', url: 'https://opencode.ai/docs/' } : SUPPORTED_TOOLS.find(t => t.key === target);
  if (!tool) throw new Error('Unknown guide setup target.');
  return { label: 'Set up ' + tool.name, page: tool.url, description: `Open ${tool.url} in your browser. The publisher lists the available packages there. Download size, install folder and uninstall options depend on the package you choose. This review runs no installer. The maker handles sign-in.` };
}
