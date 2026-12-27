import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { DocumentSession, type DocumentDraft } from '../session.js';
import { FEATURES, describeOps, generate, runOps, shrink, stats, type Feature, type Op } from './model.js';

/**
 * The model check of the document layer's invariant (model.ts says what it generates and checks; docs/collab/progress/
 * 4A.md, "Third fix pass", what it found). Each session is seeded, so a failure names its seed and a shortened list of
 * operations that still fails.
 *
 * Bounded in time: the full run stops after SEEDS sessions (3,000 of 80 steps) or BUDGET_MS (75 s), whichever comes first,
 * and fails if fewer than MIN_SEEDS ran (a machine that slow is not testing anything). The profiles run 1,000 sessions of
 * 60 steps with one family of operations each (25 s at most): the ones the review proved, which failed on the code
 * before the third fix pass. The regressions are the shortened lists the model found while this pass was being built.
 * MODEL_SEEDS, MODEL_STEPS, MODEL_BUDGET_MS, MODEL_SEED_FROM, MODEL_MAX_FAILURES and MODEL_STATS change a run by hand.
 */

const SEEDS = Number(process.env.MODEL_SEEDS ?? 3000);
const BUDGET_MS = Number(process.env.MODEL_BUDGET_MS ?? 75_000);
const MIN_SEEDS = Math.min(SEEDS, 1000);
const STEPS = Number(process.env.MODEL_STEPS ?? 80);

type RestoreFn = (s: DocumentSession, draft: DocumentDraft) => { status: string; result?: { update: Uint8Array } };
const restoreDraft: RestoreFn | null = typeof (DocumentSession.prototype as unknown as { restoreDraft?: unknown }).restoreDraft === 'function'
  ? (s, d) => (s as unknown as { restoreDraft(d: DocumentDraft): { status: string; result?: { update: Uint8Array } } }).restoreDraft(d)
  : null;

function sweep(name: string, features: ReadonlySet<Feature>, seeds: number, steps: number, budgetMs: number, minSeeds: number): void {
  const start = performance.now();
  for (const k of Object.keys(stats)) delete stats[k];
  let ran = 0;
  const failures: Array<{ seed: number; message: string }> = [];
  for (let seed = Number(process.env.MODEL_SEED_FROM ?? 1); seed <= seeds; seed++) {
    if (performance.now() - start > budgetMs) break;
    const ops = generate(seed, steps, features);
    const outcome = runOps(seed, ops, features, restoreDraft);
    ran++;
    if (outcome.failed) {
      failures.push({ seed, message: outcome.message });
      if (failures.length >= Number(process.env.MODEL_MAX_FAILURES ?? 3)) break;
    }
  }
  const ms = performance.now() - start;
  console.log(`[4A model] ${name}: ${ran} sessions of ${steps} steps in ${(ms / 1000).toFixed(1)} s, ${failures.length} failed`);
  if (process.env.MODEL_STATS) console.log(Object.entries(stats).sort().map(([k, v]) => `  ${k}: ${v}`).join('\n'));
  if (failures.length) {
    const first = failures[0]!;
    const small = shrink(first.seed, generate(first.seed, steps, features), features, restoreDraft);
    const report = [
      `${failures.length} of ${ran} sessions failed (${name}). First: seed ${first.seed}, ${first.message}`,
      `Shortened to ${small.ops.length} operations: ${small.outcome.message}`,
      describeOps(small.ops),
      `As data: ${JSON.stringify(small.ops)}`,
      ...failures.slice(1).map((f) => `seed ${f.seed}: ${f.message}`),
    ].join('\n');
    expect.fail(report);
  }
  expect(ran).toBeGreaterThanOrEqual(minSeeds);
}

describe('model check: the host\'s log is the truth, for every replica, through everything', () => {
  it(`all operations together, ${SEEDS} seeded sessions (or ${BUDGET_MS / 1000} s)`, { timeout: BUDGET_MS + 60_000 }, () => {
    sweep('all operations', new Set(FEATURES), SEEDS, STEPS, BUDGET_MS, MIN_SEEDS);
  });

  it('refused updates, further edits and draft restores (the first must-fix)', { timeout: 60_000 }, () => {
    sweep('refusals', new Set<Feature>(['refusals', 'restores', 'formats', 'loss', 'restarts']), 1000, 60, 25_000, 300);
  });

  it('copies of held text with altered fields, and restarts (the second must-fix)', { timeout: 60_000 }, () => {
    sweep('copies', new Set<Feature>(['copies', 'cuts', 'restarts', 'compaction']), 1000, 60, 25_000, 300);
  });

  it('right origins at or left of the origin, with compaction and joins (the third must-fix)', { timeout: 60_000 }, () => {
    sweep('right origins', new Set<Feature>(['refs', 'compaction', 'restarts']), 1000, 60, 25_000, 300);
  });

  it('the sequences the model found while this pass was built stay fixed', () => {
    for (const { seed, why, ops } of REGRESSIONS) {
      const outcome = runOps(seed, ops, new Set(FEATURES), restoreDraft);
      expect(outcome.failed, `seed ${seed} (${why}): ${outcome.message}`).toBe(false);
    }
  });
});

/** Shortened lists of operations that failed on intermediate versions of this pass, each with what it showed. */
const REGRESSIONS: Array<{ seed: number; why: string; ops: Op[] }> = [
  { seed: 4022, why: 'a right origin to the right of the origin, with text its writer had seen in between: a replica that integrated its own edit first disagreed', ops: [{ k: 'edit', a: [88560235, 862849648, 1043559892, 691249615, 7637217, 181800957, 1992662608, 1901078670] }, { k: 'edit', a: [353410575, 1608922207, 679443978, 1223802936, 2101735803, 789487061, 1088919744, 1082624344] }, { k: 'edit', a: [266129833, 2074391759, 420927829, 870062795, 1589149044, 1450246367, 1599172895, 1515339582] }, { k: 'format', a: [2034649460, 631817602, 291099629, 1650876600, 414762125, 1864085988, 687995688, 158595995] }, { k: 'hostile', a: [541205269, 383736051, 1486379392, 1106840447, 254137689, 308584912, 1299240767, 68256041] }] },
  { seed: 9267, why: 'a compaction dropped an accepted entry that built on this device\'s own unacknowledged text', ops: [{ k: 'edit', a: [1319171627, 275468929, 560466527, 2017434790, 1043664841, 1279420451, 2085142404, 1445520697] }, { k: 'delete', a: [1789788536, 944124087, 1801603913, 782016251, 1231258560, 806659410, 284996911, 1132908063] }, { k: 'edit', a: [1155529413, 1039788369, 243719051, 1944367383, 1719604159, 1579718226, 739078340, 666613321] }, { k: 'send', a: [303475006, 297083081, 696405973, 1331360691, 78847851, 203147104, 1141482105, 1491923462] }, { k: 'hostile', a: [179325142, 1194457488, 1375780295, 1605606702, 674727801, 1082771038, 2062538499, 541249399] }, { k: 'send', a: [2034290071, 2139878833, 179873770, 1409565676, 1116355401, 1769079994, 479460752, 1149102728] }, { k: 'deliver', a: [1011758668, 2033846486, 944889064, 787247516, 1315259140, 1609418150, 217618536, 1161560656] }, { k: 'deliver', a: [1534583505, 1630153542, 665306135, 1854835921, 527664656, 557186208, 849786490, 463273634] }, { k: 'undelete', a: [1668878415, 1545335322, 1753673638, 424753215, 264994212, 1938300607, 1121202844, 1490795069] }, { k: 'deliver', a: [999438782, 342035610, 1134356762, 411133627, 1841340608, 1590195135, 164798647, 266161838] }, { k: 'deliver', a: [1068819317, 1189813295, 985825678, 532889931, 1656185031, 1876422359, 1652324524, 36390833] }, { k: 'deliver', a: [1238539256, 1128835593, 772973717, 379454140, 1596477855, 694917575, 899772413, 1471915403] }, { k: 'compact', a: [654903201, 1367813090, 214093228, 51914364, 1346948939, 1117612514, 1123189829, 1085267863] }, { k: 'answer', a: [1251864637, 1527698573, 76426815, 1689568208, 33417700, 716044840, 1735077208, 1575011955] }] },
  { seed: 30, why: 'a compacted snapshot held an entry from above its own sequence and could not be loaded alone', ops: [{ k: 'edit', a: [1675038730, 638979647, 1403950466, 723983232, 1250195250, 2081774711, 1992307527, 611153376] }, { k: 'compact', a: [417600121, 1907810129, 995169814, 269425848, 1796093301, 87842413, 892410770, 1240356197] }, { k: 'delete', a: [893436975, 805233384, 1547993283, 2079309824, 829251284, 796852198, 1543529466, 171018695] }, { k: 'edit', a: [502149366, 418697331, 1774671184, 1300119507, 192837518, 2132793960, 1740897787, 1750494800] }, { k: 'send', a: [1129662138, 1384502447, 135660710, 1085782179, 851153480, 1834743314, 1375593985, 1758862172] }, { k: 'deliver', a: [1930702055, 17973657, 2089511548, 1372648197, 1096394919, 1291910173, 564013687, 869568567] }, { k: 'edit', a: [226042046, 79731578, 818644679, 60326654, 2037153324, 1864060, 1940311372, 41477584] }] },
  { seed: 106, why: 'a sync request named an update acknowledged above the cursor, so the host left it out of an older snapshot', ops: [{ k: 'edit', a: [1105411929, 1093779882, 362079516, 166589202, 2019846884, 755060149, 1832282345, 2043916038] }, { k: 'edit', a: [1441345944, 1996177164, 1418575143, 1197818359, 1706544751, 1155912842, 291665102, 254193971] }, { k: 'delete', a: [1833973310, 1192537726, 999731803, 152615408, 949581403, 520236267, 2126361754, 907287599] }, { k: 'send', a: [962241005, 1736384100, 2033828875, 1534456603, 1555551330, 589859671, 191849454, 426442039] }, { k: 'deliver', a: [713680489, 374161134, 308731334, 847324322, 893081916, 657145977, 1144917088, 2126116700] }, { k: 'edit', a: [930891874, 1155148025, 823065613, 1916612454, 1654845462, 2034530591, 852314363, 2097024195] }, { k: 'hostile', a: [27361583, 1961694832, 996983056, 449745975, 481672969, 494238556, 259190555, 929115619] }, { k: 'deliver', a: [925136486, 1987656954, 1522523943, 1808282253, 979853039, 573660932, 689574564, 1468626124] }, { k: 'deliver', a: [507875438, 1469770033, 557929453, 2091494722, 95550226, 1324534052, 1090888228, 1564220678] }, { k: 'undelete', a: [1708309397, 1158081067, 1489249150, 22611792, 975421526, 2079214559, 73911588, 1910516734] }, { k: 'send', a: [1736132531, 1166612022, 668761616, 927632266, 1208973373, 848774446, 539817025, 400406076] }, { k: 'deliver', a: [1164864069, 713002342, 1041502443, 1289321543, 363874739, 178086225, 894105513, 2013943610] }, { k: 'send', a: [198593045, 2026965760, 580628179, 823033934, 1736707754, 634684292, 537612513, 1062011690] }, { k: 'hostile', a: [1694591810, 1448317719, 336103175, 471281957, 765494453, 798777609, 1073641505, 388654866] }, { k: 'deliver', a: [1112555205, 946698315, 1818483706, 1325046417, 1748557103, 398003395, 113944596, 124760168] }, { k: 'deliver', a: [1565877641, 422133825, 1671313693, 1866596536, 1518548083, 248756120, 328487644, 246998597] }, { k: 'answer', a: [548681483, 1044616372, 586702225, 83988740, 1250424166, 258975778, 1554204130, 545534463] }, { k: 'deliver', a: [1969204697, 511006045, 1459738845, 1513667985, 1864248127, 1156599343, 973784665, 1883819997] }, { k: 'deliver', a: [1680700109, 540809895, 2141277373, 1497700049, 1081924666, 1887956248, 1543289561, 1957347398] }, { k: 'compact', a: [791481210, 630375944, 93284260, 578159337, 1862786524, 1652279969, 360960076, 307595485] }, { k: 'answer', a: [369821192, 26782568, 100675815, 1147913235, 1206157304, 164854401, 125384544, 719290877] }] },
];

