// Turns Nebula's benchmark of the owner's workstation card (2026-12-19 to 21) into the shipped ledger
// server/local/intelligence-nebula.ts, which Local models reads beside intelligence-shipped.ts.
//
//   node scripts/nebula-ledger.mjs <results.json> [licences.json]
//
// results.json: the run's result.json files as one list. licences.json: { "<owner/name>": { licence, licenceName } }, read
// from Hugging Face's public listing. What goes in: every verified run of a text model, one record for each window that
// loaded, with the medians of its repeats and no warm-up. What does not: the host's name, its paths and its other hardware;
// runs that were not verified; the supplementary team runs, which measure several requests at once; the embedding models,
// which have no reading or writing speed; and windows whose server ended before it was ready, since the runs do not say why.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [resultsFile, licencesFile] = process.argv.slice(2);
if (!resultsFile) { console.error('Say which results file: node scripts/nebula-ledger.mjs <results.json> [licences.json]'); process.exit(2); }
const results = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
const licences = licencesFile ? JSON.parse(fs.readFileSync(licencesFile, 'utf8')) : {};

const round = (n, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const median = (list) => { const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
/** The repeats at one prompt length as one row. */
const rows = (trials, depth) => {
  const by = new Map();
  for (const t of trials ?? []) if (!t.warmup && !t.error && t.decodeTokPerSec > 0) by.set(depth(t), [...(by.get(depth(t)) ?? []), t]);
  return [...by.values()].map((ts) => ({
    promptTokens: Math.round(median(ts.map((t) => t.actualPromptTokens ?? t.promptTokens))),
    prefillTokPerSec: round(median(ts.map((t) => t.prefillTokPerSec)), 1),
    decodeTokPerSec: round(median(ts.map((t) => t.decodeTokPerSec)), 1),
    ttftSeconds: round(median(ts.map((t) => t.ttftSeconds))),
  })).sort((a, b) => a.promptTokens - b.promptTokens);
};
const role = (name) => /mmproj/i.test(name) ? 'projector' : /dflash|dspark|draft/i.test(name) ? 'draft' : /(?:^|[-_/])mtp/i.test(name) ? 'mtp-head' : 'model';

const models = [], benchmarks = [], left = { unverified: 0, supplementary: 0, embedding: 0, windows: 0 };
for (const r of results) {
  if (!/^nebula-z8-run-v[12]$/.test(r.schemaVersion)) { left.supplementary++; continue; }
  if (r.status !== 'verified' || !r.verifiedFiles.every((f) => f.sha256VerifiedAgainstHfLfs)) { left.unverified++; continue; }
  const base = r.phases.startupAndBase;
  if (!base) { left.embedding++; continue; }
  const spec = /-(none|mtp|dflash|dspark)$/.exec(r.canonicalId)?.[1] ?? 'none';
  const modelId = `nb-${slug(r.canonicalId.replace(/-llama-cpp-(?:none|mtp|dflash|dspark)$/, '').replace('-gguf', ''))}`.slice(0, 70) + (spec === 'none' ? '' : `-${spec}`);
  const files = r.verifiedFiles.map((f) => ({ path: f.rfilename, role: role(f.rfilename), bytes: f.bytes, sha256: f.sha256 }));
  const main = files.find((f) => f.role === 'model') ?? files[0];
  const name = `${path.posix.basename(main.path).replace(/(?:-0+1-of-\d+)?\.gguf$/i, '').replace(new RegExp(`[-_.]${r.quantization}$`, 'i'), '').replace(/[-_]/g, ' ')} (${r.quantization})`;
  const at = r.recordedAtUtc.slice(0, 10), lic = licences[r.repo], native = base.logInfo?.ggufTrainCtx;
  const q = r.phases.qualityBattery ?? {}, thinking = q.expanded_3072_thinking_on?.summary ?? q.orig_caps_thinking_on?.summary, plain = q.orig_caps_thinking_off?.summary;
  const score = [thinking && `${thinking.passedTasks} of ${thinking.totalTasks} with thinking on`, plain && `${plain.passedTasks} of ${plain.totalTasks} with it off`].filter(Boolean).join(', ');
  const licence = lic?.licence === 'other' ? lic.licenceName ?? 'other' : lic?.licence;
  models.push({
    id: modelId, name, kind: 'text', source: { kind: 'huggingface', repo: r.repo, revision: r.revision }, fileSet: files,
    ...(base.logInfo?.ggufArchitecture ? { architecture: base.logInfo.ggufArchitecture } : {}), modalities: ['text'],
    ...(native ? { nativeContextTokens: native } : {}), quantization: r.quantization, downloadBytes: files.reduce((n, f) => n + f.bytes, 0),
    supportedRuntimes: ['llama-cpp'], ...(licence ? { licence: String(licence) } : {}), ...(lic ? { gated: !!lic.gated } : {}), lastVerifiedAt: at,
    ...(score ? { notes: [`Short work tasks answered right: ${score}. One task more or less is chance.`] } : {}),
  });
  const windows = [{ ...base, trials: undefined, measurements: rows(base.cloudMatchedSpeedTrials, (t) => t.depthTarget), loadSeconds: base.warmRestartSeconds }, ...(r.phases.longContext ?? []).map((l) => ({ ...l, measurements: rows(l.trials, (t) => t.targetTokens) }))];
  const made = new Map();
  for (const w of windows) {
    if (w.status !== 'ok' || !w.measurements.length) { left.windows++; continue; }
    // a short window is run in both phases: one record, with every row and what was read back
    const key = `${w.configuredCtx} ${w.kvType}`, twin = made.get(key);
    made.set(key, twin ? { ...twin, ...w, loadSeconds: twin.loadSeconds, readyTelemetry: twin.readyTelemetry ?? w.readyTelemetry, measurements: [...twin.measurements, ...w.measurements].sort((x, y) => x.promptTokens - y.promptTokens) } : w);
  }
  for (const w of made.values()) {
    const recall = w.maxExactRetrievalInputTokens;
    benchmarks.push({
      id: `${modelId}-${w.configuredCtx}-${slug(w.kvType)}`, modelId, repo: r.repo, revision: r.revision, quantization: r.quantization, fileName: main.path,
      hardware: { gpu: { name: 'AMD Radeon AI PRO R9700', vendor: 'amd', deviceId: '7551', vramGiB: 32, count: 1 }, os: { family: 'linux' } },
      runtime: { engine: 'llama-cpp', version: 'llama.cpp build 12977 (commit 1579b02545)', backend: 'rocm', execution: 'native', ...(w.logInfo?.offloadedLayers ? { gpuLayers: w.logInfo.offloadedLayers } : {}), kvCacheType: w.kvType, ...(spec === 'none' ? {} : { speculative: { method: spec } }) },
      context: { configuredTokens: w.configuredCtx, servedTokens: w.configuredCtx, ...(native ? { nativeMaxTokens: native } : {}) },
      outcome: { status: 'success', failureKind: 'none', summary: recall === undefined ? 'Loaded with every layer on the card and answered.' : recall > 0 ? `Five numbers hidden in the text were read back exactly, up to ${recall.toLocaleString('en')} tokens of it.` : 'It loaded and answered, and did not read back five numbers hidden in the text at any length tried.' },
      workload: { method: 'Lattice Aspect benchmark, December 2026', warmupExcluded: true },
      metrics: { ...(w.loadSeconds ? { loadSeconds: round(w.loadSeconds) } : {}), ...(w.readyTelemetry?.vramGiB ? { peakVramGiB: round(w.readyTelemetry.vramGiB), vramScope: 'whole-card' } : {}), measurements: w.measurements },
      provenance: { evidenceTier: 'first-party-local', confidence: 'high', sourceName: 'Lattice Aspect\'s own benchmark on an AMD Radeon AI PRO R9700', recordedAt: at, reproducible: true, measuredOnThisPc: false },
    });
  }
}
const doubled = (list) => list.map((x) => x.id).filter((id, i, all) => all.indexOf(id) !== i);
if (doubled(models).length || doubled(benchmarks).length) { console.error('Two entries share an id:', [...doubled(models), ...doubled(benchmarks)].slice(0, 5).join(', ')); process.exit(1); }

const json = JSON.stringify({ version: 1, models, benchmarks });
const file = path.join(root, 'server', 'local', 'intelligence-nebula.ts');
fs.writeFileSync(file, `/**
 * Lattice Aspect's own benchmark of ${models.length} model builds on an AMD Radeon AI PRO R9700 (32 GB), made by Nebula from 2026-12-19 to
 * 21 with llama.cpp's ROCm build on Linux. Written by scripts/nebula-ledger.mjs, which says what goes in and what stays
 * out; do not edit it by hand. Shown as measured on that card, never as measured on this PC.
 */
export const NEBULA_LEDGER_JSON = ${JSON.stringify(json)};
`);
console.log(`${models.length} models, ${benchmarks.length} records, ${Math.round(json.length / 1024)} KB; left out ${JSON.stringify(left)}`);
