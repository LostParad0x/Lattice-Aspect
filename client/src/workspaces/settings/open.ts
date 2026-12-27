import { shellNavigator } from '../../store';
import { rememberCategory, type CategoryId } from './catalog';

/** Opens Settings on a page (2026-12-23): the navigator names only some pages, and Settings opens where it was left. */
export function openSettingsPage(page: CategoryId): boolean {
  const nav = shellNavigator();
  if (!nav) return false;
  rememberCategory(page);
  nav.openSettings();
  return true;
}
