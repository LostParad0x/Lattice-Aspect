import { useCallback, useEffect, useRef, useState } from 'react';
import { MODULE_RESTART, dependents, moduleLabel, type ModuleId, type ModuleSetting, type ModuleSettingsReport } from '@shared/modules';
import { useApp } from '../store';
import { wsApi } from './api';
import { SetGroup, SetNote, SetRow, Toggle } from './settings/rows';

/**
 * Settings › Modules (upgrade plan 5.2, docs/MODULES.md): every optional module with what it does, what turning it off
 * stops, and its switch. A switch is saved in data/config.json for the next start and says so: routes and background work
 * are set up when the service starts, so nothing changes until then, and the row says "Restart to apply" meanwhile.
 * Turning a module off that others need asks first and names them; the service turns them off with it. A module that is
 * switched on but did not start says why, in amber, and asks for no restart: nothing was changed. Through the remote door
 * the door and the gateway are not turned on (each opens a way in, so that is done on the PC), and turning the door off
 * says first that this device is cut off at the next start.
 */

/** The door and the gateway each open a way into the app: turned on only on the PC, never from a device through the door. */
const PC_ONLY: readonly ModuleId[] = ['remote', 'mcp-gateway'];
export const PC_ONLY_NOTE = 'You can only turn this on at the PC, because it opens a way into the app. It can’t be turned on from a remote device.';
export const DOOR_CUT_OFF = 'This device connects through remote access, so it’s cut off at the next start until remote access is turned on again at the PC.';
const DOOR_ROW = 'You’re connected through remote access. If you turn it off from here, this device is cut off at the next start, and only the PC can turn it back on.';

export function ModuleSettings({ focus }: { focus?: boolean }) {
  const toast = useApp((s) => s.toast);
  const confirm = useApp((s) => s.confirm);
  const [report, setReport] = useState<ModuleSettingsReport | { error: string }>();
  const [busy, setBusy] = useState<ModuleId>();
  const ref = useRef<HTMLElement>(null);
  const load = useCallback(() => wsApi.modules().then(setReport, (e: Error) => setReport({ error: e.message })), []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (focus && report) ref.current?.scrollIntoView({ block: 'start' }); }, [focus, report]);

  const set = async (m: ModuleSetting, on: boolean) => {
    if (!on) {
      const going = dependents(m.id).filter((d) => !('error' in (report ?? {})) && (report as ModuleSettingsReport).modules.find((x) => x.id === d)?.next);
      const also = going.length ? ` ${going.map(moduleLabel).join(' and ')} ${going.length === 1 ? 'needs' : 'need'} it and ${going.length === 1 ? 'goes' : 'go'} off too.` : '';
      const cut = m.id === 'remote' && (report as ModuleSettingsReport).viaDoor ? ` ${DOOR_CUT_OFF}` : '';
      if (!(await confirm(`Turn off ${m.label}?`, `${m.offStops}${also}${cut} ${MODULE_RESTART}`))) return;
    }
    setBusy(m.id);
    try {
      const out = await wsApi.setModule(m.id, on);
      setReport(out);
      toast(out.message, 'ok');
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(undefined);
    }
  };

  // Settings › Modules (2026-11-12): the page's lead says a change takes effect at the next start; the rest of what the
  // section's paragraph said is the note over the switches
  return (
    <section ref={ref} className="sw-modules" aria-label="Modules" data-setting="modules">
      <SetNote>A module that’s off doesn’t run and isn’t shown anywhere. Its data is kept for when you turn it back on. Your projects, conversations and agents are always on.</SetNote>
      {!report ? <SetNote>Reading the modules…</SetNote> : 'error' in report ? <SetNote tone="err">{report.error}</SetNote> : (
        <>
          {report.restartNeeded ? <div className="sw-banner warn">Restart Lattice Aspect to apply the changes marked below.</div> : null}
          <SetGroup>
            {report.modules.map((m) => <ModuleRow key={m.id} m={m} viaDoor={report.viaDoor} busy={!!busy} set={(on) => void set(m, on)} />)}
          </SetGroup>
        </>
      )}
    </section>
  );
}

/**
 * One module's row: its switch, what it does, and any line about its state (a failed start, waiting for a restart, the
 * door's own warnings). What off stops, what it needs and uses, and why a new install has it off are its detail.
 */
export function ModuleRow({ m, viaDoor, busy, set }: { m: ModuleSetting; viaDoor?: boolean; busy: boolean; set: (on: boolean) => void }) {
  const pcOnly = !!viaDoor && PC_ONLY.includes(m.id) && !m.next;
  const detail = (
    <>
      <p>Off: {m.offStops}</p>
      {!m.forcedOff && !m.next && (m.nextWhy === 'new-install' || m.nextWhy === 'opt-in') && m.newInstallNote ? <p>{m.newInstallNote}</p> : null}
      {m.id === 'remote' && m.next && !viaDoor ? <p>Even with this on, no device can connect until you turn it on under Remote access.</p> : null}
      {m.needs.length ? <p>Needs {m.needs.map(moduleLabel).join(' and ')}.</p> : null}
      {m.uses.length ? <p>{m.uses.map((u) => `Uses ${moduleLabel(u.id)} for ${u.part}. Without it, that part isn’t shown.`).join(' ')}</p> : null}
    </>
  );
  const notes = (
    <>
      {m.failed ? <p className="small sw-module-restart">It did not start: {m.failed.replace(/\.+$/, '')}. It stays off until you restart Lattice Aspect. Restart to try again.</p> : null}
      {m.forcedOff ? <p className="faint small">Off because AGENTIC_OS_MODULES_OFF names it.</p> : null}
      {pcOnly ? <p className="faint small">{PC_ONLY_NOTE}</p> : null}
      {m.id === 'remote' && m.next && viaDoor ? <p className="faint small">{DOOR_ROW}</p> : null}
    </>
  );
  const anyNote = !!m.failed || !!m.forcedOff || pcOnly || (m.id === 'remote' && m.next && !!viaDoor);
  return (
    <SetRow
      className="sw-module"
      data-module={m.id}
      name={
        <>
          {m.label}
          {!m.failed && m.on !== m.next ? <span className="sw-module-restart small"> · Restart to apply</span> : null}
        </>
      }
      hint={m.about}
      detail={detail}
      extra={anyNote ? notes : undefined}
    >
      {/* turning on is refused where the On button was disabled: switched off by the variable, or the door's and the
          gateway's switch through the door (PC_ONLY); turning off is always offered while it is on */}
      <Toggle label={m.label} checked={m.next} disabled={busy || (!m.next && (!!m.forcedOff || pcOnly))} title={pcOnly ? PC_ONLY_NOTE : undefined} onChange={(on) => set(on)} />
    </SetRow>
  );
}
