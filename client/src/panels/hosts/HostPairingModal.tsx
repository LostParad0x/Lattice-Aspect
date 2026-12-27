import { useState, type FormEvent } from 'react';
import { Lock, Plus, ShieldCheck, X } from 'lucide-react';
import type { HeadlessHostTransport } from '@shared/native-architecture-contracts';
import {
  HEADLESS_HOST_SECURITY_BOUNDARY,
  HEADLESS_HOST_TRANSPORTS,
  type PairHeadlessHostInput,
} from './types';

export interface HostPairingModalProps {
  readonly open: boolean;
  readonly busy?: boolean;
  readonly error?: string;
  readonly onClose: () => void;
  readonly onSubmit: (input: PairHeadlessHostInput) => Promise<void> | void;
}

export function parseAllowedRootsInput(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Explicit owner-confirmation dialog for pairing a standalone WP-6 headless execution host.
 * Never persists the pairing key in browser storage; requires explicit owner acknowledgement
 * of the zero-ambient-credential and allowlisted-roots security boundary before submitting.
 */
export function HostPairingModal({ open, busy = false, error, onClose, onSubmit }: HostPairingModalProps) {
  const [label, setLabel] = useState('');
  const [endpoint, setEndpoint] = useState('http://127.0.0.1:4890');
  const [pairingKey, setPairingKey] = useState('');
  const [rootsRaw, setRootsRaw] = useState('');
  const [transport, setTransport] = useState<HeadlessHostTransport>('stdio_loopback');
  const [tokenTtlSeconds, setTokenTtlSeconds] = useState('3600');
  const [confirmed, setConfirmed] = useState(false);
  const [validationError, setValidationError] = useState<string>();

  if (!open) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedLabel = label.trim();
    const trimmedEndpoint = endpoint.trim();
    const trimmedKey = pairingKey.trim();
    const allowedRoots = parseAllowedRootsInput(rootsRaw);
    const parsedTtl = Number(tokenTtlSeconds);

    if (!trimmedLabel) {
      setValidationError('Enter a host label.');
      return;
    }
    if (!trimmedEndpoint) {
      setValidationError('Enter a server address on this PC.');
      return;
    }
    if (!trimmedKey) {
      setValidationError('Enter the one-time pairing key from your protected environment variable or owner-only key file.');
      return;
    }
    if (allowedRoots.length === 0) {
      setValidationError('Specify at least one allowed worktree folder.');
      return;
    }
    if (!Number.isInteger(parsedTtl) || parsedTtl < 60 || parsedTtl > 7 * 24 * 60 * 60) {
      setValidationError('Session lifetime must be an integer between 60 and 604800 seconds.');
      return;
    }
    if (!confirmed) {
      setValidationError('Explicit owner confirmation is required before pairing a host.');
      return;
    }

    setValidationError(undefined);
    void onSubmit({
      label: trimmedLabel,
      endpoint: trimmedEndpoint,
      pairingKey: trimmedKey,
      allowedRoots,
      transport,
      tokenTtlSeconds: parsedTtl,
    });
  };

  return (
    <div className="hp-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="hp-dialog" role="dialog" aria-modal="true" aria-labelledby="hp-pair-title">
        <div className="hp-dialog-head">
          <h3 id="hp-pair-title" className="hp-dialog-title">
            <Lock size={15} aria-hidden /> Pair execution host
          </h3>
          <button type="button" className="btn sm" onClick={onClose} disabled={busy} aria-label="Close pairing dialog">
            <X size={14} aria-hidden />
          </button>
        </div>

        <p className="hp-note">
          Pairs a standalone <code className="hp-code">lattice-host</code> instance using Ed25519 challenge-response
          authentication with your explicit confirmation.
        </p>

        <div className="hp-banner" data-tone="info" role="note" aria-label="Protected one-time pairing key delivery">
          <Lock size={14} aria-hidden />
          <div>
            <strong>Protected one-time pairing key delivery:</strong> Start <code className="hp-code">lattice-host</code>{' '}
            using <code className="hp-code">--pairing-key-env</code> or <code className="hp-code">--pairing-key-file</code>{' '}
            with owner-only permissions (for example <code className="hp-code">chmod 600</code> on Linux/WSL or an owner-only
            ACL on Windows). Never pass pairing secrets directly on the command line or copy them into shell history or logs.
          </div>
        </div>

        <div className="hp-boundary-grid" aria-label="Pairing security boundary">
          {HEADLESS_HOST_SECURITY_BOUNDARY.map((item) => (
            <div key={item.id} className="hp-boundary-item">
              <span className="hp-boundary-label">{item.label}</span>
              <span className="hp-boundary-detail">{item.detail}</span>
            </div>
          ))}
        </div>

        {validationError || error ? (
          <div className="hp-banner" data-tone="danger" role="alert">
            <span>{validationError ?? error}</span>
          </div>
        ) : null}

        <form className="hp-form" onSubmit={handleSubmit}>
          <div className="hp-form-grid">
            <label className="hp-field">
              <span className="hp-label">Host label</span>
              <input
                type="text"
                className="hp-input"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="WSL2 Build Host"
                maxLength={120}
                required
                disabled={busy}
              />
            </label>

            <label className="hp-field">
              <span className="hp-label">Transport</span>
              <select
                className="hp-select"
                value={transport}
                onChange={(e) => setTransport(e.target.value as HeadlessHostTransport)}
                disabled={busy}
              >
                {HEADLESS_HOST_TRANSPORTS.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </label>

            <label className="hp-field hp-field-wide">
              <span className="hp-label">Server address on this PC</span>
              <input
                type="url"
                className="hp-input"
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                placeholder="http://127.0.0.1:4890"
                required
                disabled={busy}
              />
            </label>

            <label className="hp-field">
              <span className="hp-label">One-time pairing key (never saved)</span>
              <input
                type="password"
                className="hp-input"
                value={pairingKey}
                onChange={(e) => setPairingKey(e.target.value)}
                placeholder="One-time host pairing key"
                autoComplete="off"
                required
                disabled={busy}
              />
            </label>

            <label className="hp-field">
              <span className="hp-label">Session lifetime (seconds)</span>
              <input
                type="number"
                className="hp-input"
                min={60}
                max={604800}
                step={60}
                value={tokenTtlSeconds}
                onChange={(e) => setTokenTtlSeconds(e.target.value)}
                required
                disabled={busy}
              />
            </label>

            <label className="hp-field hp-field-wide">
              <span className="hp-label">Allowed worktree folders (one per line or comma-separated)</span>
              <textarea
                className="hp-textarea"
                value={rootsRaw}
                onChange={(e) => setRootsRaw(e.target.value)}
                placeholder="/srv/workspaces/project-root"
                required
                disabled={busy}
              />
            </label>
          </div>

          <label className="hp-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              disabled={busy}
            />
            <span>
              <ShieldCheck size={13} aria-hidden /> I explicitly confirm pairing this host with the allowed folders above,
              nothing forwarded from your notes folder, SSH keys or Secret Store, and explicitly allowed environment variables only.
            </span>
          </label>

          <div className="hp-dialog-foot">
            <button type="button" className="btn sm" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn primary sm" disabled={busy || !confirmed}>
              <Plus size={13} aria-hidden /> {busy ? 'Pairing…' : 'Confirm & pair host'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
