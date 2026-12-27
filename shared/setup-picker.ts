import { folderNameProblem } from './starters.js';

export type PickerKind = 'folder' | 'git';
export type PickerPlaceGroup = 'project' | 'quick' | 'drive';
export interface PickerEntry { name: string; path: string; file?: true }
export interface PickerPlace { label: string; path: string; group: PickerPlaceGroup }
export interface PickerCrumb { label: string; path: string }
export interface PickerListing {
  current?: string;
  parent?: string;
  limited?: true;
  entries: PickerEntry[];
  places?: PickerPlace[];
  breadcrumbs?: PickerCrumb[];
  hiddenSystem?: number;
}

export function pickerNameProblem(name: string): string | undefined {
  if (!name.trim() || name.length > 255 || /[\\/]/.test(name) || name.startsWith('.')) return 'Enter one folder name of 1 to 255 characters, starting with a letter, number or other visible character.';
  if (name !== name.trim() || /^(?:conin\$|conout\$|clock\$)(?:\.|$)/i.test(name)) return 'Choose a folder name without surrounding spaces or a reserved device name.';
  return folderNameProblem(name);
}
