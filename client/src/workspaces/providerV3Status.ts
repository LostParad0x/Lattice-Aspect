import type { NativeHostsStatusInfo, ProviderV3StatusInfo } from '../api';

export const OFF_PROVIDER_V3_STATUS: ProviderV3StatusInfo = {
  enabled: false,
  active: false,
  routing: 'off',
  registeredDrivers: [],
  activeSessionCount: 0,
  unknownTurnCount: 0,
};

const V3_DISABLE_HINT = 'Diagnostic switch: --no-provider-v3';

export interface ProviderV3Display {
  readonly label: string;
  readonly tone: 'ok' | 'bad' | 'warn' | 'off';
  readonly detail?: string;
  readonly title: string;
  readonly showInStatusBar: boolean;
  readonly statusBarLabel: string;
  readonly statusBarHelp?: string;
}

export function resolveProviderV3Status(nativeHosts: NativeHostsStatusInfo | undefined): ProviderV3StatusInfo | undefined {
  return nativeHosts ? (nativeHosts.providerV3 ?? OFF_PROVIDER_V3_STATUS) : undefined;
}

export function describeProviderV3(status: ProviderV3StatusInfo | undefined, error?: string): ProviderV3Display | null {
  if (!status) {
    if (!error) return null;
    return {
      label: 'Unavailable',
      tone: 'off',
      title: `Lattice Aspect couldn't check its agent connections: ${error}`,
      showInStatusBar: false,
      statusBarLabel: '',
    };
  }
  const drivers = status.registeredDrivers.length;
  const counts = [
    drivers > 0 ? `${drivers} AI tool${drivers === 1 ? '' : 's'}` : '',
    status.activeSessionCount > 0 ? `${status.activeSessionCount} in use` : '',
    status.unknownTurnCount > 0 ? `${status.unknownTurnCount} repl${status.unknownTurnCount === 1 ? 'y needs' : 'ies need'} review` : '',
  ].filter(Boolean).join(' · ');
  const driverList = drivers > 0 ? `Drivers: ${status.registeredDrivers.join(', ')}.` : '';
  if (status.routing === 'error') {
    const why = status.error ?? status.fallbackReason ?? 'initialization failed';
    return {
      label: 'Not working',
      tone: 'bad',
      detail: why,
      title: [`Provider V3 error (${status.routing}): ${why}`, driverList, V3_DISABLE_HINT].filter(Boolean).join('\n'),
      showInStatusBar: true,
      statusBarLabel: 'Agents unavailable',
      statusBarHelp: 'Lattice Aspect could not start the service that sends messages to agents.',
    };
  }
  if (status.enabled && status.routing !== 'off') {
    const phase = status.routing === 'live-v3-facade' ? 'Working' : status.routing === 'ready-v3-facade' ? 'Ready' : 'Standing by';
    const tone = status.unknownTurnCount > 0 ? 'warn' : 'ok';
    return {
      label: phase,
      tone,
      ...(counts ? { detail: counts } : {}),
      title: [`Provider V3 is on (${status.routing}).`, counts, driverList, V3_DISABLE_HINT].filter(Boolean).join('\n'),
      showInStatusBar: status.unknownTurnCount > 0,
      statusBarLabel: status.unknownTurnCount === 1 ? '1 reply needs review' : `${status.unknownTurnCount} replies need review`,
      statusBarHelp: 'Some messages have no confirmed result. Check the conversations before sending again.',
    };
  }
  return {
    label: 'Working (older connection)',
    tone: 'off',
    title: 'Provider V3 is off. Agents run through the legacy v1 adapters.',
    showInStatusBar: false,
    statusBarLabel: '',
  };
}
