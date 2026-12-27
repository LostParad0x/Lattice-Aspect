import { clearScope } from './actions';
import { hideStrip, showStrip, stripShown } from './previewStrip';
import { themeHosts, useThemes } from './runtime';
import { clientLabel } from './scope';

/**
 * While the safe appearance is on (?theme=safe, or Ctrl+Alt+Shift+0), a strip in its own fixed colours says so and offers
 * the ways on: show the saved theme again, or clear this device's own theme choice. It deletes nothing else: the library,
 * the other scopes' choices and every other setting are left as they are.
 *
 * A preview started meanwhile takes the strip's place (one strip per window); when it ends, this strip comes back.
 */
export function startSafeStrip(): () => void {
  let on = false;
  const show = () => {
    const st = useThemes.getState();
    showStrip(document, {
      text: 'Safe appearance: Signal is shown. Your saved themes are unchanged.',
      actions: [
        {
          // "Clear the choice for Browser tabs", not "Clear browser tabs’s theme"
          label: `Clear the choice for ${clientLabel(st.payload?.profile)}`,
          run: () => void clearScope({ scope: 'client' }).then((o) => { if (o.ok) themeHosts.leaveSafe(); }),
        },
        { label: 'Show the saved theme', primary: true, run: () => themeHosts.leaveSafe() },
      ],
    });
  };
  const sync = () => {
    const safe = useThemes.getState().boot.safe;
    const previewing = !!themeHosts.of(document)?.view.previewing;
    if (safe !== on) {
      on = safe;
      // (a preview's strip, if one is up, is the preview's to take down)
      if (!on) return previewing ? undefined : hideStrip(document);
    }
    if (on && !previewing && !stripShown(document)) show();
  };
  sync();
  const offStore = useThemes.subscribe(sync);
  // a preview ending is a host apply, not a store change: look again then
  const offApply = themeHosts.onApply((doc) => { if (doc === document) sync(); });
  return () => { offStore(); offApply(); };
}
