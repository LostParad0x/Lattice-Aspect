import {
  BOOLEAN_CAPABILITY_KEYS,
  CONFINEMENT_MODES,
  PROVIDER_LIFECYCLES,
  assertCapabilitiesNotWidened,
  assertProviderId,
  assertSessionVisibility,
  driverKeyFor,
  type BooleanCapabilityKey,
  type ConfinementMode,
  type LocalSubBackend,
  type ProviderCapabilities,
  type ProviderDriver,
  type ProviderId,
  type ProviderSession,
  type RuntimeDriverKey,
  type SessionOpenSpec,
} from './contract.js';

interface CapabilityValidationRule {
  readonly driverMethod?: keyof Pick<ProviderDriver, 'forkSession' | 'rewindSession' | 'compactSession' | 'renameTitle' | 'respondControl'>;
  readonly sessionMethod?: keyof Pick<ProviderSession, 'fork' | 'rewind' | 'compact' | 'renameTitle' | 'respondControl'>;
  /** Other capability flag(s) that MUST also be `true` whenever this flag is `true`. */
  readonly requiresCapabilities?: readonly BooleanCapabilityKey[];
}

/**
 * Exhaustive startup & live-session validation rules covering ALL 17 boolean capability flags
 * in `ProviderCapabilities` (`BOOLEAN_CAPABILITY_KEYS`), enforced by `Record<BooleanCapabilityKey, ...>`.
 */
export const CAPABILITY_VALIDATION_RULES: Readonly<Record<BooleanCapabilityKey, CapabilityValidationRule>> = {
  streaming: {},
  cooperativeStop: {},
  interactiveApprovals: { driverMethod: 'respondControl', sessionMethod: 'respondControl' },
  interactiveQuestions: { driverMethod: 'respondControl', sessionMethod: 'respondControl' },
  hostTools: {},
  mcpGating: {},
  mcpReadOnly: { requiresCapabilities: ['mcpGating'] },
  attachments: {},
  directImages: { requiresCapabilities: ['attachments'] },
  toolPictures: { requiresCapabilities: ['hostTools'] },
  nativeTitleSync: { driverMethod: 'renameTitle', sessionMethod: 'renameTitle' },
  ephemeralHelperMode: {},
  backgroundTasks: {},
  subagents: {},
  fork: { driverMethod: 'forkSession', sessionMethod: 'fork' },
  rewind: { driverMethod: 'rewindSession', sessionMethod: 'rewind' },
  compact: { driverMethod: 'compactSession', sessionMethod: 'compact' },
};

const VALID_CAPABILITY_KEYS = new Set<string>([...BOOLEAN_CAPABILITY_KEYS, 'confinementModes']);

function validateCapabilitiesShape(caps: ProviderCapabilities, label: string): void {
  if (!caps || typeof caps !== 'object') {
    throw Object.assign(new Error(`${label}: capabilities object is required.`), { code: 'INVALID_CAPABILITIES' });
  }
  const rec = caps as unknown as Record<string, unknown>;
  for (const key of BOOLEAN_CAPABILITY_KEYS) {
    if (typeof rec[key] !== 'boolean') {
      throw Object.assign(
        new Error(`${label}: capability '${key}' must be declared as a boolean (got ${typeof rec[key]}).`),
        { code: 'INVALID_CAPABILITIES', capability: key },
      );
    }
  }
  for (const key of Object.keys(rec)) {
    if (!VALID_CAPABILITY_KEYS.has(key)) {
      throw Object.assign(
        new Error(`${label}: unknown capability key '${key}'.`),
        { code: 'INVALID_CAPABILITIES', capability: key },
      );
    }
  }
  for (const key of BOOLEAN_CAPABILITY_KEYS) {
    const rule = CAPABILITY_VALIDATION_RULES[key];
    if (caps[key] && rule.requiresCapabilities) {
      for (const reqCap of rule.requiresCapabilities) {
        if (!caps[reqCap]) {
          throw Object.assign(
            new Error(`${label}: capability '${key}:true' requires '${reqCap}:true'.`),
            { code: 'INVALID_CAPABILITIES', capability: key, requiredCapability: reqCap },
          );
        }
      }
    }
  }
  if (!Array.isArray(caps.confinementModes) || caps.confinementModes.length === 0) {
    throw Object.assign(
      new Error(`${label}: capabilities.confinementModes must declare at least one supported confinement mode.`),
      { code: 'INVALID_CAPABILITIES' },
    );
  }
  const seenModes = new Set<string>();
  for (const mode of caps.confinementModes) {
    if (!(CONFINEMENT_MODES as readonly string[]).includes(mode)) {
      throw Object.assign(
        new Error(`${label}: unknown confinement mode '${String(mode)}'.`),
        { code: 'INVALID_CAPABILITIES' },
      );
    }
    if (seenModes.has(mode)) {
      throw Object.assign(
        new Error(`${label}: duplicate confinement mode '${mode}'.`),
        { code: 'INVALID_CAPABILITIES' },
      );
    }
    seenModes.add(mode);
  }
}

/**
 * Startup validation across ALL 17 declared capability flags + `confinementModes`:
 * - Verifies every flag in `BOOLEAN_CAPABILITY_KEYS` is explicitly declared as a boolean and satisfies cross-flag invariants.
 * - Throws immediately if a driver declares any method-backed capability (`fork`, `rewind`, `compact`,
 *   `nativeTitleSync`, `interactiveApprovals`, `interactiveQuestions`) as `true` without implementing its method.
 */
export function validateDriverRegistration(driver: ProviderDriver): RuntimeDriverKey {
  const id = assertProviderId(driver.id, 'provider driver');
  if (!(PROVIDER_LIFECYCLES as readonly string[]).includes(driver.lifecycle)) {
    throw Object.assign(
      new Error(`Driver '${id}' declared invalid lifecycle '${String(driver.lifecycle)}'.`),
      { code: 'INVALID_LIFECYCLE' },
    );
  }
  if (typeof driver.openSession !== 'function') {
    throw Object.assign(
      new Error(`Driver '${id}' must implement openSession(spec).`),
      { code: 'INVALID_DRIVER' },
    );
  }
  if (driver.localBackend !== undefined && id !== 'local') {
    throw Object.assign(
      new Error(`Driver '${id}' cannot declare localBackend '${driver.localBackend}' (only 'local' uses localBackend).`),
      { code: 'INVALID_DRIVER' },
    );
  }

  const key = driverKeyFor(id, driver.localBackend);
  validateCapabilitiesShape(driver.capabilities, `Driver '${key}'`);

  const missing: string[] = [];
  for (const cap of BOOLEAN_CAPABILITY_KEYS) {
    const rule = CAPABILITY_VALIDATION_RULES[cap];
    if (rule.driverMethod && driver.capabilities[cap] && typeof driver[rule.driverMethod] !== 'function') {
      missing.push(`${cap}:true requires driver.${rule.driverMethod}()`);
    }
  }
  if (missing.length > 0) {
    throw Object.assign(
      new Error(`Driver '${key}' failed startup capability validation: ${missing.join('; ')}.`),
      { code: 'CAPABILITY_UNIMPLEMENTED', driverKey: key, missing },
    );
  }
  return key;
}

/** Validates a live session returned by a driver: may narrow capabilities, never widen, and must implement all declared methods. */
export function validateLiveSession(driver: ProviderDriver, session: ProviderSession): void {
  const key = driverKeyFor(driver.id, driver.localBackend);
  if (typeof session.dispatchTurn !== 'function' || typeof session.cancelTurn !== 'function' || typeof session.close !== 'function') {
    throw Object.assign(
      new Error(`Session '${session.sessionId}' (${key}) must implement dispatchTurn(), cancelTurn(), and close().`),
      { code: 'INVALID_SESSION', driverKey: key, sessionId: session.sessionId },
    );
  }
  validateCapabilitiesShape(session.capabilities, `Session '${session.sessionId}' (${key})`);
  assertCapabilitiesNotWidened(driver.capabilities, session.capabilities);

  const missing: string[] = [];
  for (const cap of BOOLEAN_CAPABILITY_KEYS) {
    const rule = CAPABILITY_VALIDATION_RULES[cap];
    if (
      rule.sessionMethod
      && rule.driverMethod
      && session.capabilities[cap]
      && typeof session[rule.sessionMethod] !== 'function'
      && typeof driver[rule.driverMethod] !== 'function'
    ) {
      missing.push(`${cap}:true requires session.${rule.sessionMethod}() or driver.${rule.driverMethod}()`);
    }
  }
  if (missing.length > 0) {
    throw Object.assign(
      new Error(`Session '${session.sessionId}' (${key}) failed capability validation: ${missing.join('; ')}.`),
      { code: 'CAPABILITY_UNIMPLEMENTED', driverKey: key, sessionId: session.sessionId, missing },
    );
  }
}

export interface RegisterDriverOptions {
  readonly replace?: boolean;
}

/**
 * Executable, startup-validated registry of v3 provider drivers.
 * - Permanently refuses retired `'cursor'` fail-closed (`RETIRED_BACKEND`).
 * - First-class support for `'persistent'`, `'pooled'`, and `'per-turn'` lifecycles.
 * - Throws immediately on any unimplemented declared capability.
 * - Enforces capability narrowing (never widening) on live sessions.
 */
export class ProviderRegistry {
  private readonly drivers = new Map<RuntimeDriverKey, ProviderDriver>();

  register(driver: ProviderDriver, options: RegisterDriverOptions = {}): RuntimeDriverKey {
    const key = validateDriverRegistration(driver);
    if (this.drivers.has(key) && !options.replace) {
      throw Object.assign(
        new Error(`Provider driver '${key}' is already registered.`),
        { code: 'DRIVER_ALREADY_REGISTERED', driverKey: key },
      );
    }
    this.drivers.set(key, driver);
    return key;
  }

  unregister(provider: ProviderId, localBackend?: LocalSubBackend): boolean {
    const id = assertProviderId(provider);
    return this.drivers.delete(driverKeyFor(id, localBackend));
  }

  has(provider: ProviderId, localBackend?: LocalSubBackend): boolean {
    const id = assertProviderId(provider);
    const exact = driverKeyFor(id, localBackend);
    return this.drivers.has(exact) || (id === 'local' && localBackend !== undefined && this.drivers.has('local'));
  }

  get(provider: ProviderId, localBackend?: LocalSubBackend): ProviderDriver | undefined {
    const id = assertProviderId(provider);
    const exact = driverKeyFor(id, localBackend);
    return this.drivers.get(exact) ?? (id === 'local' && localBackend !== undefined ? this.drivers.get('local') : undefined);
  }

  require(provider: ProviderId, localBackend?: LocalSubBackend): ProviderDriver {
    const id = assertProviderId(provider);
    const driver = this.get(id, localBackend);
    if (!driver) {
      const key = driverKeyFor(id, localBackend);
      throw Object.assign(
        new Error(`No v3 provider driver registered for '${key}'.`),
        { code: 'PROVIDER_NOT_REGISTERED', driverKey: key },
      );
    }
    return driver;
  }

  list(): readonly ProviderDriver[] {
    return [...this.drivers.values()];
  }

  keys(): readonly RuntimeDriverKey[] {
    return [...this.drivers.keys()];
  }

  capabilitiesOf(provider: ProviderId, localBackend?: LocalSubBackend): ProviderCapabilities | undefined {
    return this.get(provider, localBackend)?.capabilities;
  }

  supportsConfinement(provider: ProviderId, mode: ConfinementMode, localBackend?: LocalSubBackend): boolean {
    const caps = this.capabilitiesOf(provider, localBackend);
    return Boolean(caps && caps.confinementModes.includes(mode));
  }

  async openSession(spec: SessionOpenSpec): Promise<ProviderSession> {
    const provider = assertProviderId(spec.provider);
    assertSessionVisibility(spec.visibility, spec.visibility === 'durable' ? 'user-conversation' : 'helper-run');
    const driver = this.require(provider, spec.localBackend);
    if (spec.visibility === 'ephemeral-helper' && !driver.capabilities.ephemeralHelperMode) {
      throw Object.assign(
        new Error(`Provider '${driverKeyFor(provider, spec.localBackend)}' does not support ephemeral-helper visibility.`),
        { code: 'EPHEMERAL_HELPER_UNSUPPORTED' },
      );
    }
    if (!driver.capabilities.confinementModes.includes(spec.confinement)) {
      throw Object.assign(
        new Error(`Provider '${driverKeyFor(provider, spec.localBackend)}' does not support confinement mode '${spec.confinement}'.`),
        { code: 'CONFINEMENT_UNSUPPORTED', confinement: spec.confinement },
      );
    }
    const session = await driver.openSession({ ...spec, provider });
    validateLiveSession(driver, session);
    return session;
  }

  async disposeAll(): Promise<void> {
    const list = [...this.drivers.values()];
    this.drivers.clear();
    for (const driver of list) {
      await driver.dispose?.().catch(() => undefined);
    }
  }
}
