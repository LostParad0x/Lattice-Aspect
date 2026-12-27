import { createHash } from 'node:crypto';
import type { ContextManifest } from '../../../shared/unified.js';

/** Context/2 hashes every JSON field except the digest itself, with sorted object keys, preserved
 * array order and JSON omission semantics. Unknown extra metadata is covered, never ignored. */
export function contextHash(manifest: ContextManifest): string {
  const canonical = (value: any): any => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().filter(k => value[k] !== undefined).map(k => [k, canonical(value[k])])) : value;
  const { submittedHash: _digest, ...content } = manifest;
  return createHash('sha256').update('agentic-context-manifest/2\n').update(JSON.stringify(canonical(content))).digest('hex');
}
