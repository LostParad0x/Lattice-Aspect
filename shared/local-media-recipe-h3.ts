import type { Recipe, RecipeFile } from './local-media-recipes.js';

/**
 * Creative Studio's first recipe (2026-11-22): MiniMax H3, text to video, with its turbo LoRA (8 steps).
 *
 * The graph is this project's own data, written from the wiring of the owner's working text-to-video workflow (its API form,
 * captured from his ComfyUI on 2026-11-22, ran in 60 s for 2 seconds at 0.2 megapixels on his 32 GB card). Node ids are our
 * own numbering; every node is a core ComfyUI node (0.42.1), so no custom node is needed. What each part does:
 *
 *   models      1 the diffusion model, 2 the turbo LoRA over it, 3 "turbo on", 4 the model the sampler uses (2 when turbo
 *               is on, else 1), 5 the text encoder (CLIPLoader, type minimax), 6 the video VAE, 7 the audio VAE
 *   the frame   8 the size from an aspect ratio and a megapixel target (snapped to a multiple of 24), 9 the length in seconds,
 *               10 seconds to frames at 24 fps, rounded up to the model's 17k + 5 frame grid
 *   the prompt  11 the prompt encoded, with the empty audio-video latent of that size and length (no first or last frame)
 *   sampling    12 20 steps, 13 8 steps, 14 the steps used (13 when turbo is on), 15 the seed, 16 res_multistep, 17 the
 *               simple schedule, 18 the guider, 19 the sampler
 *   the result  20 the frames decoded, 21 the sound decoded, 22 both made into a video at 24 fps, 23 saved under
 *               ComfyUI's output folder as studio/MiniMax_H3_<n>.mp4
 *
 * Its files, sizes and hashes are the ones known on 2026-11-22: the publisher's for three of them; the diffusion model's and
 * the LoRA's sizes as their files on the owner's PC measure, with no hash known for those two.
 *
 * Their sources (2026-11-23, for Creative Studio's Download the missing files): Comfy-Org/MiniMax-H3 at the commit below,
 * read from the Hub's own file list that day (public, not gated): all five files are there by these names, each the size
 * above, and the three hashes above match the list's. The two without a hash here are checked against the list's SHA-256 at
 * that commit when they are downloaded (server/local-media/fetch.ts); none is written into this recipe, since those two were
 * never hashed from the owner's own files.
 *
 * The smaller set (2026-12-26), for a card under 32 GB. the owner: "it should run on a 16gb card provided it has enough Ram". The
 * publisher's 6-bit video model, 4-bit text encoder and 8-bit video VAE, 37.0 GB in place of 55.9, in the same graph. ComfyUI's
 * own text to video template loads that encoder and that VAE, and its guide says to step the video model down a size when card
 * memory is tight, since moving parts to RAM costs more (docs.comfy.org/tutorials/video/minimax/minimax-h3, read that day; the
 * 6-bit file needs ComfyUI 0.38, and 0.46.0 loads its format, w6a8_int8). Sizes and hashes are the Hub's own at the commit
 * below. Run on one card so far, a 16 GB NVIDIA one (2026-12-27), so only a card like it says measured.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const REPO = 'Comfy-Org/MiniMax-H3', COMMIT = '4b53a35191437de05370da548e59aeabe2a5a09a';
const src = (path: string) => ({ repo: REPO, commit: COMMIT, path });

const AUDIO_VAE: RecipeFile = { name: 'minimax_h3_audio_vae_fp32.safetensors', folder: 'vae', role: 'the audio VAE', bytes: 605_254_808, sha256: '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48', at: [{ node: '7', input: 'vae_name' }], source: src('vae/minimax_h3_audio_vae_fp32.safetensors') };
const TURBO: RecipeFile = { name: 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors', folder: 'loras', role: 'the turbo LoRA', bytes: 1_956_193_000, at: [{ node: '2', input: 'lora_name' }], source: src('loras/minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors') };

/** What a person should know of MiniMax's licence before using it (its text, read 2026-12-26); FastH3 is under it too. */
export const MINIMAX_H3_TERMS = 'A company with more than $20 million in yearly revenue needs MiniMax\'s written permission for commercial use, and a commercial product made with it has to show the name MiniMax H3. In the United States, the European Union, the United Kingdom and South Korea, get MiniMax\'s permission first with';
/** Its form for those four, linked on MiniMax's own model page ("Application form"). the owner, 2026-12-26. */
export const MINIMAX_H3_FORM = Object.freeze({ words: 'its request form', url: 'https://platform.minimax.io/h3-license' });

/** The smaller file set, for a card under 32 GB. */
export const H3_SMALL_FILES: readonly RecipeFile[] = [
  { name: 'minimax_h3_fl2va_pruned_w6a8.safetensors', folder: 'diffusion_models', role: 'the video model', bytes: 15_983_746_636, sha256: 'ac746a2e41628ab25afd44d2b22a7fab8d7e66cd07a01bf89ed9d74b0d3f0c35', at: [{ node: '1', input: 'unet_name' }], source: src('diffusion_models/minimax_h3_fl2va_pruned_w6a8.safetensors') },
  { name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', folder: 'text_encoders', role: 'the text encoder', bytes: 15_687_142_551, sha256: '35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6', at: [{ node: '5', input: 'clip_name' }], source: src('text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors') },
  { name: 'minimax_h3_video_vae_int8_convrot.safetensors', folder: 'vae', role: 'the video VAE', bytes: 2_811_065_184, sha256: '52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e', at: [{ node: '6', input: 'vae_name' }], source: src('vae/minimax_h3_video_vae_int8_convrot.safetensors') },
  AUDIO_VAE,
  TURBO,
];

export const MINIMAX_H3_T2V: Recipe = {
  id: 'minimax-h3-t2v',
  name: 'MiniMax H3 · text to video',
  model: 'MiniMax H3',
  kind: 'video',
  summary: 'A video with its own sound, from a description.',
  needs: { line: 'a 32 GB graphics card and 64 GB of RAM', vramGiB: 32, ramGiB: 64 },
  measuredMinVramGiB: 31.2,
  measuredVendors: ['amd'],
  measuredRecord: 'docs/LOCAL-MEDIA.md',
  publisher: { name: 'Comfy-Org', repo: 'Comfy-Org/MiniMax-H3', url: 'https://huggingface.co/Comfy-Org/MiniMax-H3', licence: 'MiniMax-H3 Community License', licenceUrl: 'https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE', terms: MINIMAX_H3_TERMS, form: MINIMAX_H3_FORM },
  measured: 'A 2-second draft took about a minute on a 32 GB card.',
  fullSet: 'larger files',
  variants: [
    {
      id: 'small-16gb',
      minVramGiB: 0,
      label: '6-bit model + 4-bit text encoder',
      measuredTier: false,
      untried: true,
      needs: { line: 'a 16 GB graphics card and 64 GB of RAM (estimated)', vramGiB: 16, ramGiB: 64 },
      measuredOn: { vendor: 'nvidia', minVramGiB: 15.2, maxVramGiB: 17.5, cards: 'one 16 GB NVIDIA card', record: 'docs/research/measurements/video-16gb-2026-12-27.md', needsLine: 'a 16 GB graphics card and 64 GB of RAM (RAM estimated)', measured: 'A 5-second video with sound took about 2 minutes on a 16 GB card.' },
      caution: (cardGb) => (cardGb >= 15
        ? `Not measured on a card like yours yet. Uses the 37 GB smaller file set, which needs ComfyUI 0.38 or newer; ComfyUI keeps what the card has no room for in RAM, so 64 GB of RAM is a good size for it. Try Draft and a short length first.`
        : `Not measured on a card like yours yet. Uses the 37 GB smaller file set, which needs ComfyUI 0.38 or newer; on ${cardGb} GB most of it has to sit in RAM, so it may be very slow or run out of memory. Try Draft and a short length first.`),
      files: [...H3_SMALL_FILES],
    },
  ],
  // the owner's 0.2-megapixel draft came out 592 × 336: the selector's 600 × 336, each side floored to 16 by the model
  frame: { multiple: 24, snap: 16 },
  files: [
    { name: 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors', folder: 'diffusion_models', role: 'the video model', bytes: 20_958_205_608, at: [{ node: '1', input: 'unet_name' }], source: src('diffusion_models/minimax_h3_fl2va_pruned_fp8_scaled.safetensors') },
    { name: 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', folder: 'text_encoders', role: 'the text encoder', bytes: 27_141_342_152, sha256: 'bc2ced0fbea64757fa9acddccfc0b3f4819d1dcf1da6c124d690d368be283923', at: [{ node: '5', input: 'clip_name' }], source: src('text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors') },
    { name: 'minimax_h3_video_vae_fp16.safetensors', folder: 'vae', role: 'the video VAE', bytes: 5_207_808_496, sha256: '7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522', at: [{ node: '6', input: 'vae_name' }], source: src('vae/minimax_h3_video_vae_fp16.safetensors') },
    AUDIO_VAE,
    TURBO,
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '11', input: 'prompt' }, maxChars: 6000, placeholder: 'Describe what you want: the scene, how the camera moves, and what it sounds like.' },
    // the model's trained range is about 5 to 15 seconds (124 to 362 frames); 2 seconds ran well on the owner's card
    { id: 'seconds', kind: 'range', label: 'Length', at: { node: '9', input: 'value' }, number: 'float', min: 2, max: 15, step: 1, default: 5, unit: 's', hint: 'Longer takes longer.' },
    {
      id: 'shape', kind: 'choice', label: 'Shape', default: 'wide', options: [
        { id: 'wide', label: 'Wide', hint: '16:9', ratio: [16, 9], sets: [{ node: '8', input: 'aspect_ratio', value: '16:9 (Widescreen)' }] },
        { id: 'tall', label: 'Tall', hint: '9:16', ratio: [9, 16], sets: [{ node: '8', input: 'aspect_ratio', value: '9:16 (Portrait Widescreen)' }] },
        { id: 'square', label: 'Square', hint: '1:1', ratio: [1, 1], sets: [{ node: '8', input: 'aspect_ratio', value: '1:1 (Square)' }] },
      ],
    },
    {
      id: 'size', kind: 'choice', label: 'Size', default: 'standard', hint: 'Larger takes longer and needs more memory.', options: [
        { id: 'draft', label: 'Draft', megapixels: 0.2, sets: [{ node: '8', input: 'megapixels', value: 0.2 }] },
        { id: 'standard', label: 'Standard', megapixels: 0.4, sets: [{ node: '8', input: 'megapixels', value: 0.4 }] },
        { id: 'large', label: 'Large', megapixels: 0.9, sets: [{ node: '8', input: 'megapixels', value: 0.9 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '15', input: 'noise_seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'minimax_h3_fl2va_pruned_fp8_scaled.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors', strength_model: 1, model: link('1') } },
    '3': { class_type: 'PrimitiveBoolean', inputs: { value: true } },
    '4': { class_type: 'ComfySwitchNode', inputs: { switch: link('3'), on_false: link('1'), on_true: link('2') } },
    '5': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_32b_minimax_h3_int8_convrot.safetensors', type: 'minimax', device: 'default' } },
    '6': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_fp16.safetensors' } },
    '7': { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' } },
    // the frame
    '8': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '16:9 (Widescreen)', megapixels: 0.4, multiple: 24 } },
    '9': { class_type: 'PrimitiveFloat', inputs: { value: 5 } },
    '10': { class_type: 'ComfyMathExpression', inputs: { expression: 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17', 'values.a': link('9') } },
    // the prompt and the empty latent of that size and length
    '11': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: '', width: link('8', 0), height: link('8', 1), length: link('10', 1), clip: link('5'), vae: link('6') } },
    // sampling
    '12': { class_type: 'PrimitiveInt', inputs: { value: 20 } },
    '13': { class_type: 'PrimitiveInt', inputs: { value: 8 } },
    '14': { class_type: 'ComfySwitchNode', inputs: { switch: link('3'), on_false: link('12'), on_true: link('13') } },
    '15': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
    '16': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'res_multistep' } },
    '17': { class_type: 'BasicScheduler', inputs: { scheduler: 'simple', steps: link('14'), denoise: 1, model: link('4') } },
    '18': { class_type: 'BasicGuider', inputs: { model: link('4'), conditioning: link('11', 0) } },
    '19': { class_type: 'SamplerCustomAdvanced', inputs: { noise: link('15'), guider: link('18'), sampler: link('16'), sigmas: link('17'), latent_image: link('11', 1) } },
    // the result
    '20': { class_type: 'VAEDecode', inputs: { samples: link('19'), vae: link('6') } },
    '21': { class_type: 'VAEDecodeAudio', inputs: { samples: link('19'), vae: link('7') } },
    '22': { class_type: 'CreateVideo', inputs: { fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none', images: link('20'), audio: link('21') } },
    '23': { class_type: 'SaveVideo', inputs: { filename_prefix: 'studio/MiniMax_H3', format: 'auto', 'format.codec': 'auto', codec: 'auto', video: link('22') } },
  },
};
