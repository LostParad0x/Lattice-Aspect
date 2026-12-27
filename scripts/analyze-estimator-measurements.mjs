// Offline reader of the estimator measurements (2026-11-24; the measurement plan, section 7). No GPU, no network: it reads
// docs/research/measurements/estimator-calibration-2026-11/runs.jsonl and prints the tables the results note uses.
//
//   node scripts/analyze-estimator-measurements.mjs [runs.jsonl]
//
// Definitions (GiB = 1024^3 bytes):
//   measured  = the card's dedicated memory at its peak during the run less the card's baseline just before the server
//               started (Windows' \GPU Adapter Memory(luid)\Dedicated Usage); procDed is the server process's own
//               \GPU Process Memory(pid)\Dedicated Usage peak, which leaves out the desktop's own changes on the 4080.
//   file      = the model file's bytes.
//   estKV     = the KV bytes the estimator charges today (shared/local-hardware.ts estimateFit, from the app's own header
//               reading: every attention layer it counts, the header's KV heads, the KV cache types).
//   residual  = measured - file - estKV (what the 1.0 GiB margin has to cover).
//   llama     = the buffers llama-server itself reported on the card (model, KV, recurrent state, compute), summed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] ?? path.join(HERE, '..', 'docs', 'research', 'measurements', 'estimator-calibration-2026-11', 'runs.jsonl');
const GIB = 1024 ** 3, MIB = 1024 ** 2;
const g = (b) => (b == null || Number.isNaN(b) ? '—' : (b / GIB).toFixed(2));
const all = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const runs = all.filter((r) => r.kind === 'run');
// measured is taken once the server is ready (the card's highest reading from then to the end of the run): a load without a
// memory map (-lm none) passes through a staging peak of up to about 1.3 GiB that is gone once it is ready. The raw peak
// stays in peakRawBytes.
for (const r of runs) {
  if (!r.samples?.length || r.baseline?.cardDedicated == null || r.loadSeconds == null) continue;
  const after = r.samples.filter((s) => s[0] >= r.loadSeconds * 1000 - 250).map((s) => s[1]);
  if (!after.length) continue;
  r.peakRawBytes = r.modelDedicatedBytes;
  r.modelDedicatedBytes = Math.max(...after) - r.baseline.cardDedicated;
  if (r.estimatorKvBytes != null) r.residualBytes = r.modelDedicatedBytes - r.model.bytes - r.estimatorKvBytes;
}
// spills: a run judged against a reference session keeps the runner's reading. Without one, the literal rule (shared up
// more than 256 MiB) also catches the host-visible memory a run uses as its window grows, or a load without a memory map
// keeps for its CPU-side tensors; on a card that drives no display and stayed under 90 % full, Windows had no reason to move
// anything, and dedicated memory grew by the KV buffer, so that flag is read as no spill (literalSpill keeps the flag).
for (const r of runs) {
  r.literalSpill = r.spilled;
  if (r.spilled && !r.spillBasis?.reference && r.card?.drivesDisplay === false && r.cardTotalBytes && r.peak?.cardDedicated < 0.9 * r.cardTotalBytes) r.spilled = false;
}
const sessions = all.filter((r) => r.kind === 'session');

/** llama-server's own buffers on the card, in bytes: model, KV, recurrent state (RS), compute; output/host buffers left out. */
function llamaBuffers(r) {
  const out = { model: 0, kv: 0, rs: 0, compute: 0 };
  for (const l of r.serverMemoryLines ?? []) {
    const m = /(Vulkan\d+|CUDA\d+|ROCm\d+)\s+(model|KV|RS|compute) buffer size\s*=\s*([\d.]+) MiB/i.exec(l);
    if (!m) continue;
    const k = m[2].toLowerCase() === 'model' ? 'model' : m[2].toUpperCase() === 'KV' ? 'kv' : m[2].toUpperCase() === 'RS' ? 'rs' : 'compute';
    out[k] += Number(m[3]) * MIB;
  }
  return out;
}
const decodeAt = (r, depth) => r.prompts?.find((p) => p.depth === depth)?.decodeTokPerSec ?? null;
const prefillAt = (r, depth) => r.prompts?.find((p) => p.depth === depth)?.prefillTokPerSec ?? null;
const shortName = (f) => f.replace(/\.gguf$/, '');
const flagText = (r) => `${r.flags.ctk}${r.flags.ctv !== r.flags.ctk ? `/${r.flags.ctv}` : ''} fa ${r.flags.fa}${r.flags.ub ? ` ub ${r.flags.ub}` : ''}`;

console.log(`# Estimator measurements: ${runs.length} run records, ${sessions.length} session records\n`);
for (const s of sessions) console.log(`- session ${s.session}: ${s.seconds} s, ${s.halted ? `HALTED: ${s.halted}` : 'not halted'}, servers left alive ${s.serversLeftAlive?.length ?? '?'}${s.occupant ? `, occupant ${s.occupant.model} at ${s.occupant.ctx}` : ''}`);

console.log('\n## Every run\n');
console.log('| Run | Card (drives a display) | Model | Window asked / served | KV, flags | Outcome | Baseline card GiB | Peak card ded. GiB | Measured GiB | Proc ded. GiB | Shared +MiB (proc/card) | Spilled | Offload | Decode tok/s @1.6K / 9.6K | Prefill @9.6K |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of runs) {
  if (r.outcome === 'skipped' || r.outcome === 'refused') { console.log(`| ${r.id} | ${r.card.name.replace(/NVIDIA GeForce |AMD Radeon AI PRO /, '')} | ${shortName(r.model.file)} | ${r.flags.ctx.toLocaleString('en-US')} / — | ${flagText(r)} | ${r.outcome}: ${r.why} | | | | | | | | | |`); continue; }
  console.log(`| ${r.id} | ${r.card.name.replace(/NVIDIA GeForce |AMD Radeon AI PRO /, '')} (${r.baseline?.drivesDisplay ?? r.card.drivesDisplay}) | ${shortName(r.model.file)} | ${r.flags.ctx.toLocaleString('en-US')} / ${r.servedWindow?.toLocaleString('en-US') ?? '—'} | ${flagText(r)} | ${r.outcome} | ${g(r.baseline?.cardDedicated)} | ${g(r.peak?.cardDedicated)} | ${g(r.modelDedicatedBytes)} | ${g(r.peak?.procDedicated)} | ${Math.round((r.procSharedDeltaBytes ?? 0) / MIB)} / ${Math.round((r.cardSharedDeltaBytes ?? 0) / MIB)} | ${r.spilled} | ${r.offloadedLayers ?? '—'} | ${decodeAt(r, 1600)?.toFixed(1) ?? '—'} / ${decodeAt(r, 9600)?.toFixed(1) ?? '—'} | ${prefillAt(r, 9600)?.toFixed(0) ?? '—'} |`);
}

console.log('\n## Residual against the estimator, and llama-server\'s own buffers\n');
console.log('| Run | Card | Window | KV | File GiB | estKV GiB | Measured GiB | Residual GiB | Proc-based residual GiB | llama: model / KV / RS / compute GiB | Measured − llama sum GiB |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|');
// spilled runs are left out: part of what they asked for went to shared memory, so the card's figure is short of it
for (const r of runs.filter((x) => x.outcome === 'loaded' && !x.spilled)) {
  const b = llamaBuffers(r), sum = b.model + b.kv + b.rs + b.compute;
  const procResidual = r.estimatorKvBytes != null ? r.peak.procDedicated - r.model.bytes - r.estimatorKvBytes : null;
  console.log(`| ${r.id} | ${r.card.name.includes('4080') ? '4080S' : 'R9700'} | ${r.flags.ctx.toLocaleString('en-US')} | ${r.flags.ctk} | ${g(r.model.bytes)} | ${g(r.estimatorKvBytes)} | ${g(r.modelDedicatedBytes)} | ${g(r.residualBytes)} | ${g(procResidual)} | ${g(b.model)} / ${g(b.kv)} / ${g(b.rs)} / ${g(b.compute)} | ${g(r.modelDedicatedBytes - sum)} |`);
}

// Term 2: dense long-context residual growth (Group B / A1 llama runs, f16, fa on, default or 512 ubatch)
console.log('\n## Term 2: long-context residual growth on the dense model\n');
for (const card of ['R9700', '4080']) {
  const dense = runs.filter((r) => r.outcome === 'loaded' && !r.spilled && r.model.architecture === 'llama' && r.card.name.includes(card) && r.flags.ctk === 'f16' && r.flags.fa === 'on' && (!r.flags.ub || r.flags.ub === 512) && !r.occupant);
  const at = (ctx) => dense.filter((r) => r.flags.ctx === ctx).map((r) => r.residualBytes);
  const r32 = at(32768)[0], r131 = at(131072)[0];
  if (r32 == null) { console.log(`- ${card}: no dense run at 32,768`); continue; }
  console.log(`- ${card}: residual at ${[4096, 32768, 65536, 131072].map((c) => `${c.toLocaleString('en-US')} = ${at(c).map(g).join(', ') || '—'}`).join('; ')} GiB`);
  if (r131 != null) { const d = (r131 - r32) / GIB; console.log(`  residual(131K) − residual(32K) = ${d.toFixed(3)} GiB → ${d > 0.35 ? 'over the 0.35 GiB justify threshold' : d <= 0.25 ? 'within the 0.25 GiB refute threshold' : 'between the thresholds (neither)'}`); }
}

// Term 3: hybrid intercept: q8_0 against f16 at 131K isolates the KV; the rest is the non-KV part
console.log('\n## Term 3: non-KV part from f16 against q8_0 at 131,072\n');
const byModel = new Map();
for (const r of runs.filter((x) => x.outcome === 'loaded' && !x.spilled && x.flags.ctx === 131072 && x.flags.fa === 'on' && (!x.flags.ub || x.flags.ub === 512) && !x.occupant && x.card.name.includes('R9700'))) {
  const k = r.model.file; if (!byModel.has(k)) byModel.set(k, {}); byModel.get(k)[r.flags.ctk] = r;
}
const ratio = 1 - (34 / 32) / 2; // the share of f16 KV bytes q8_0 saves
for (const [m, v] of byModel) {
  if (!v.f16 || !v.q8_0) { console.log(`- ${shortName(m)}: needs both f16 and q8_0 at 131,072 (have ${Object.keys(v).join(', ')})`); continue; }
  const kvF16 = (v.f16.modelDedicatedBytes - v.q8_0.modelDedicatedBytes) / ratio, nonKv = v.f16.modelDedicatedBytes - v.f16.model.bytes - kvF16;
  const b16 = llamaBuffers(v.f16), b8 = llamaBuffers(v.q8_0);
  console.log(`- ${shortName(m)} (${v.f16.model.architecture}): measured f16 ${g(v.f16.modelDedicatedBytes)}, q8_0 ${g(v.q8_0.modelDedicatedBytes)} GiB → KV(f16) from the difference ${g(kvF16)} GiB (estimator ${g(v.f16.estimatorKvBytes)}, llama-server KV buffer ${g(b16.kv)} / q8_0 ${g(b8.kv)}); non-KV above the file ${g(nonKv)} GiB (llama-server RS ${g(b16.rs)}, compute ${g(b16.compute)} / q8_0 compute ${g(b8.compute)})`);
}

// Group A: the same model and window on each card and condition, side by side
console.log('\n## Group A run for run\n');
const groupA = runs.filter((r) => r.group === 'A' && r.outcome !== 'skipped');
const keyOf = (r) => `${shortName(r.model.file)}|${r.flags.ctx}`;
const conds = [...new Set(groupA.map((r) => r.session))];
console.log(`| Model | Window | ${conds.map((c) => `${c}: model GiB / whole card GiB / shared +MiB`).join(' | ')} |`);
console.log(`|---|---|${conds.map(() => '---').join('|')}|`);
for (const k of [...new Set(groupA.map(keyOf))]) {
  const [m, ctx] = k.split('|');
  const cells = conds.map((c) => { const r = groupA.find((x) => x.session === c && keyOf(x) === k); return r ? `${g(r.modelDedicatedBytes)} / ${g(r.peak?.cardDedicated)} / ${Math.round(Math.max(r.procSharedDeltaBytes ?? 0, r.cardSharedDeltaBytes ?? 0) / MIB)}${r.spilled ? ' SPILLED' : ''}${r.outcome !== 'loaded' ? ` (${r.outcome})` : ''}` : '—'; });
  console.log(`| ${m} | ${Number(ctx).toLocaleString('en-US')} | ${cells.join(' | ')} |`);
}

// Term 1: where each ladder spilled, as a share of the card's memory
console.log('\n## Term 1: highest held and first spilled run of each ladder\n');
const ladders = new Map();
for (const r of runs.filter((x) => x.ladder && x.outcome !== 'skipped')) { const k = `${r.session} ${r.ladder}`; if (!ladders.has(k)) ladders.set(k, []); ladders.get(k).push(r); }
for (const [k, rs] of ladders) {
  const total = rs[0].card.name.includes('4080') ? (rs[0].baseline?.nvidiaTotalMiB ?? 16376) * MIB : rs[0].cardTotalBytes;
  const held = rs.filter((r) => r.outcome === 'loaded' && !r.spilled).at(-1), spill = rs.find((r) => r.spilled);
  const share = (r) => (r && total ? `${((r.peak.cardDedicated / total) * 100).toFixed(1)} %` : '—');
  console.log(`- ${k}: held up to ${held ? `${held.flags.ctx.toLocaleString('en-US')} at ${g(held.peak.cardDedicated)} GiB whole card (${share(held)} of ${g(total)} GiB; free left ${g(total - held.peak.cardDedicated)})` : 'nothing'}; ${spill ? `first spill at ${spill.flags.ctx.toLocaleString('en-US')}: whole card ${g(spill.peak.cardDedicated)} GiB (${share(spill)}), shared +${Math.round(Math.max(spill.procSharedDeltaBytes, spill.cardSharedDeltaBytes) / MIB)} MiB` : 'no spill'}`);
}
