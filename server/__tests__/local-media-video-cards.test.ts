import { describe, expect, it } from 'vitest';
import { RECIPES, bytesText, cardFirst, defaultValues, matchFiles, recipeBytes, recipeGraph, recipeProblems, resolveRecipeForCard, shownValues, sizeOf, type MediaCardInfo, type Recipe } from '../../shared/local-media-recipes.js';
import { WAN_22_5B_T2V as WAN } from '../../shared/local-media-recipe-wan.js';
import { LTX_23_T2V as LTX } from '../../shared/local-media-recipe-ltx.js';
import { H3_SMALL_FILES, MINIMAX_H3_T2V as H3 } from '../../shared/local-media-recipe-h3.js';
import { openingPick } from '../../client/src/panels/CreativeStudio.js';

/** The video models for a 16 GB card (the owner, 2026-12-26). */

const card = (gb: number, vendor: 'amd' | 'nvidia'): MediaCardInfo => ({ name: `${vendor} ${gb}`, vendor, memoryBytes: gb * 1024 ** 3, source: 'hardware' });
const order = (c: MediaCardInfo | null | undefined, kind = 'video') => cardFirst(RECIPES.map((r) => resolveRecipeForCard(r, c))).filter((r) => r.kind === kind).map((r) => `${r.id} ${r.fit?.status ?? '-'}`);
const at = (r: Recipe, over: Record<string, unknown>) => ({ ...defaultValues(r), prompt: 'A lighthouse at dusk.', ...over }) as ReturnType<typeof defaultValues>;

describe('video on a 16 GB card', () => {
  it('Wan 2.2 5B and LTX-2.3 hold to the recipe rules, each file with its size, SHA-256 and pinned source', () => {
    for (const r of [WAN, LTX]) {
      expect(recipeProblems(r)).toEqual([]);
      for (const f of r.files) expect([f.name, !!f.bytes, !!f.sha256, !!f.source]).toEqual([f.name, true, true, true]);
    }
    expect([bytesText(recipeBytes(WAN)), bytesText(recipeBytes(LTX))]).toEqual(['18.1 GB', '42.7 GB']);
  });

  it('the first video model a person sees is one that ran on a card like theirs', () => {
    // his RTX 4080 SUPER reads 15.99 GiB: all but LTX-2.5 ran there (2026-12-27); MiniMax H3, in its smaller files, comes after the ones in their own
    expect(order(card(15.99, 'nvidia'))).toEqual(['wan-22-5b-t2v measured', 'ltx-23-t2v measured', 'kandinsky-6-lite-t2v measured', 'fasth3-t2v measured', 'minimax-h3-t2v measured', 'ltx-25-t2v unmeasured']);
    expect(order(card(32, 'amd'))).toEqual(['minimax-h3-t2v measured', 'ltx-23-t2v measured', 'wan-22-5b-t2v unmeasured', 'kandinsky-6-lite-t2v unmeasured', 'fasth3-t2v unmeasured', 'ltx-25-t2v unmeasured']);
    expect(order(card(32, 'nvidia'))[0]).toBe('wan-22-5b-t2v measured');
    // no record fits: the ones the card has room for first, then the smallest card's; of two alike, the smaller download
    expect(order(card(16, 'amd'))).toEqual(['wan-22-5b-t2v unmeasured', 'kandinsky-6-lite-t2v unmeasured', 'minimax-h3-t2v unmeasured', 'fasth3-t2v unmeasured', 'ltx-23-t2v unmeasured', 'ltx-25-t2v unmeasured']);
    expect(order(card(12, 'nvidia'))).toEqual(['wan-22-5b-t2v unmeasured', 'kandinsky-6-lite-t2v unmeasured', 'minimax-h3-t2v unmeasured', 'fasth3-t2v unmeasured', 'ltx-23-t2v unmeasured', 'ltx-25-t2v unmeasured']);
    expect(order(null)[0]).toBe('wan-22-5b-t2v unmeasured');
    // nobody asked about a card: the list as it is written
    expect(order(undefined)).toEqual(['minimax-h3-t2v -', 'wan-22-5b-t2v -', 'ltx-23-t2v -', 'kandinsky-6-lite-t2v -', 'ltx-25-t2v -', 'fasth3-t2v -']);
  });

  it('Creative Studio opens on video for a 16 GB NVIDIA card, and still on a picture where no video model was measured', () => {
    const opens = (c: MediaCardInfo) => openingPick({ recipes: cardFirst(RECIPES.map((r) => resolveRecipeForCard(r, c))).map((recipe) => ({ recipe })), results: [], card: c } as unknown as Parameters<typeof openingPick>[0]);
    expect(opens(card(16, 'nvidia'))).toBeUndefined(); // the first video model: the page's own default
    expect(opens(card(12, 'nvidia'))).toEqual({ kind: 'image', recipe: 'z-image-turbo' });
  });

  it('says which cards the record is from', () => {
    const note = (r: Recipe, c: MediaCardInfo) => resolveRecipeForCard(r, c).fit?.note;
    expect(resolveRecipeForCard(WAN, card(16, 'nvidia')).measured).toBe('A 3-second draft took about a minute on a 16 GB card; 5 seconds at 720p took under 4 minutes.');
    expect(note(WAN, card(32, 'amd'))).toBe('Not measured on an AMD card yet (Wan 2.2 5B was measured on a 16 GB NVIDIA card). Our one test on an AMD card came out with wrong colours.');
    expect(note(LTX, card(16, 'amd'))).toBe("Estimated for a 16 GB card, but not yet measured on 16 GB (LTX-2.3's full files were measured on a 16 GB NVIDIA card and a 32 GB AMD card).");
    expect(note(WAN, card(12, 'nvidia'))).toContain('only run on a 16 GB NVIDIA card');
  });

  it('MiniMax H3 takes its smaller files below 32 GB, says measured on a 16 GB NVIDIA card alone, and keeps the larger ones where they are', () => {
    // the owner, 2026-12-26
    const h3 = resolveRecipeForCard(H3, card(15.99, 'nvidia'));
    expect(h3.files).toEqual(H3_SMALL_FILES);
    expect(bytesText(recipeBytes(h3))).toBe('37.0 GB');
    expect(['1', '2', '5', '6', '7'].map((n) => Object.values(h3.graph[n]!.inputs)[0])).toEqual(['minimax_h3_fl2va_pruned_w6a8.safetensors', 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors', 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'minimax_h3_video_vae_int8_convrot.safetensors', 'minimax_h3_audio_vae_fp32.safetensors']);
    expect(h3.needs?.line).toBe('a 16 GB graphics card and 64 GB of RAM (RAM estimated)');
    expect([h3.measured, h3.fit?.status, h3.fit?.record]).toEqual(['A 5-second video with sound took about 2 minutes on a 16 GB card.', 'measured', 'docs/research/measurements/video-16gb-2026-12-27.md']);
    const other = resolveRecipeForCard(H3, card(16, 'amd'));
    expect([other.measured, other.fit?.status]).toEqual([undefined, 'unmeasured']);
    expect(other.fit?.note).toBe('Not measured on a card like yours yet. Uses the 37 GB smaller file set, which needs ComfyUI 0.38 or newer; ComfyUI keeps what the card has no room for in RAM, so 64 GB of RAM is a good size for it. Try Draft and a short length first.');
    // the model that has a record keeps its files, and one who already has the larger set keeps using it
    expect(resolveRecipeForCard(H3, card(32, 'amd'))).toMatchObject({ files: H3.files, fit: { status: 'measured' } });
    const kept = resolveRecipeForCard(H3, card(16, 'nvidia'), (c) => c.files === H3.files);
    expect(kept.files).toBe(H3.files);
    expect(kept.fit).toMatchObject({ status: 'unmeasured', variant: 'The larger files (already in ComfyUI)' });
    // no sentence says it was measured on a card it was not run on
    for (const c of [card(6, 'nvidia'), card(12, 'nvidia'), card(16, 'amd'), card(24, 'nvidia'), null, { name: 'Intel Arc', vendor: 'intel', memoryBytes: 16 * 1024 ** 3, source: 'hardware' } as MediaCardInfo]) for (const has of [undefined, (r: Recipe) => r.files === H3.files]) {
      const r = resolveRecipeForCard(H3, c, has), said = `${r.needs?.line} ${r.fit?.note}`;
      expect(said).not.toMatch(/\(measured\)|has only measured|is measured|full-precision/i);
    }
  });

  it('the sizes and lengths are the ones that ran, on each model\'s own grid', () => {
    const wide = (r: Recipe, size: string) => { const s = sizeOf(r, at(r, { size, seed: 1 }))!; return `${s.width}x${s.height}`; };
    expect([wide(WAN, 'draft'), wide(WAN, 'standard')]).toEqual(['832x480', '1280x704']);
    expect([wide(LTX, 'draft'), wide(LTX, 'standard'), wide(LTX, 'large')]).toEqual(['768x448', '960x544', '1280x704']);
    expect([defaultValues(WAN).size, defaultValues(LTX).size, defaultValues(LTX).seconds]).toEqual(['draft', 'draft', 4]);
    expect(shownValues(WAN, at(WAN, { seed: 1 })).map((s) => `${s.label} ${s.value}`)).toEqual(['Length 3 s', 'Shape Wide · 16:9', 'Size Draft · 480p', 'Seed 1', 'Pixels 832 × 480']);
  });

  it('a run sets the description, length, size, seed and a file kept in a subfolder, and nothing else', () => {
    const { graph } = recipeGraph(LTX, at(LTX, { seconds: 5, size: 'standard', shape: 'tall', seed: 9 }), { 'ltx-2.3-22b-distilled-fp8.safetensors': 'ltx\\ltx-2.3-22b-distilled-fp8.safetensors' });
    expect(['1', '2', '3'].map((n) => graph[n]!.inputs.ckpt_name)).toEqual(Array(3).fill('ltx\\ltx-2.3-22b-distilled-fp8.safetensors'));
    expect([graph['7']!.inputs.text, graph['5']!.inputs.value, graph['4']!.inputs.megapixels, graph['4']!.inputs.aspect_ratio, graph['13']!.inputs.noise_seed]).toEqual(['A lighthouse at dusk.', 5, 0.5, '9:16 (Portrait Widescreen)', 9]);
    const changed = Object.keys(graph).filter((n) => JSON.stringify(graph[n]) !== JSON.stringify(LTX.graph[n]));
    expect(changed).toEqual(['1', '2', '3', '4', '5', '7', '13']);
    expect(matchFiles(LTX, { checkpoints: ['ltx\\ltx-2.3-22b-distilled-fp8.safetensors'], text_encoders: ['gemma_3_12B_it_fp8_scaled.safetensors'] }).readiness).toBe('ready');
  });
});
