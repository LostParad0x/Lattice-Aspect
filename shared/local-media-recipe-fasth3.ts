import type { Recipe } from './local-media-recipes.js';
import { MINIMAX_H3_FORM, MINIMAX_H3_TERMS } from './local-media-recipe-h3.js';

/**
 * FastH3, text to video with its own sound (2026-12-26): FastVideo's eight-step version of MiniMax H3, beside MiniMax H3 itself
 * (local-media-recipe-h3.ts).
 *
 * The graph is this project's own data, written from the wiring of ComfyUI's FastH3 template with its values unchanged; the
 * first and last picture that template can take are both optional, and are left out here. Every node is a core ComfyUI node
 * (read in 0.46.0; the ones MiniMax H3 does not use are in every release from 0.38.0), so no custom node is needed. The eight
 * steps are the model's own, so there is no turbo LoRA. What each part does:
 *
 *   models      1 the model, 2 its two time shifts, 3 the attention ComfyUI's own kernels do on an NVIDIA or AMD card (ComfyUI
 *               uses PyTorch's by itself where they are not there), 4 the sparse attention it was trained with (a tenth of the
 *               blocks), 5 the text encoder, 6 the video VAE, 7 the audio VAE
 *   the frame   8 the size from an aspect ratio and a megapixel target, a multiple of 32, 9 the length in seconds, 10 seconds to
 *               frames at 24 fps, rounded up to the model's 17k + 5 grid
 *   the prompt  11 the prompt encoded, with the empty latent of that size and length
 *   sampling    12 the seed, 13 res_multistep, 14 the simple schedule in eight steps, 15 the guider, 16 the run
 *   the result  17 the frames decoded, 18 the sound decoded, 19 both made into a video at 24 fps, 20 saved under ComfyUI's
 *               output folder as studio/FastH3_<n>.mp4
 *
 * Its files are the ones that template names, with the Hub's sizes and hashes at the commit below. The text encoder and the two
 * VAEs are byte for byte the ones of MiniMax H3's smaller set, so a PC that has those downloads the model alone.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const REPO = 'FastVideo/FastVideo-FastH3-Comfy', COMMIT = '5ede997751425f6c397cd8665c02a51ffd9d32c1';
const src = (path: string) => ({ repo: REPO, commit: COMMIT, path });
const MODEL = 'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors', TEXT = 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors';
const VIDEO_VAE = 'minimax_h3_video_vae_int8_convrot.safetensors', AUDIO_VAE = 'minimax_h3_audio_vae_fp32.safetensors';

export const FASTH3_T2V: Recipe = {
  id: 'fasth3-t2v',
  name: 'FastH3 · text to video',
  model: 'FastH3',
  kind: 'video',
  summary: 'MiniMax H3 made faster: a video with its own sound, in eight steps.',
  needs: { line: 'a 16 GB graphics card and 64 GB of RAM (RAM estimated)', vramGiB: 16, ramGiB: 64 },
  measuredMinVramGiB: 15.2,
  measuredVendors: ['nvidia'],
  measuredCards: 'a 16 GB NVIDIA card',
  measuredRecord: 'docs/research/measurements/video-16gb-2026-12-27.md',
  measured: 'A 5-second draft with sound took under a minute on a 16 GB card. Larger sizes were not run.',
  comfy: '0.38.0',
  publisher: {
    name: 'FastVideo', repo: REPO, url: `https://huggingface.co/${REPO}`,
    licence: 'MiniMax-H3 Community License', licenceUrl: 'https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE', terms: MINIMAX_H3_TERMS, form: MINIMAX_H3_FORM,
  },
  frame: { multiple: 32 },
  files: [
    { name: MODEL, folder: 'diffusion_models', role: 'the video model', bytes: 22_128_378_696, sha256: '0922785978dc9bfe1adf27d8b291b0ca763f9f165f882e6cb297c72fbb6deda8', at: [{ node: '1', input: 'unet_name' }], source: src(`diffusion_models/${MODEL}`) },
    { name: TEXT, folder: 'text_encoders', role: 'the text encoder', bytes: 15_687_142_551, sha256: '35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6', at: [{ node: '5', input: 'clip_name' }], source: src(`text_encoders/${TEXT}`) },
    { name: VIDEO_VAE, folder: 'vae', role: 'the video VAE', bytes: 2_811_065_184, sha256: '52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e', at: [{ node: '6', input: 'vae_name' }], source: src(`vae/${VIDEO_VAE}`) },
    { name: AUDIO_VAE, folder: 'vae', role: 'the audio VAE', bytes: 605_254_808, sha256: '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48', at: [{ node: '7', input: 'vae_name' }], source: src(`vae/${AUDIO_VAE}`) },
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '11', input: 'prompt' }, maxChars: 6000, placeholder: 'Describe what you want: the scene, how the camera moves, and what it sounds like.' },
    { id: 'seconds', kind: 'range', label: 'Length', at: { node: '9', input: 'value' }, number: 'float', min: 2, max: 15, step: 1, default: 5, unit: 's', hint: 'Longer takes longer and needs more memory.' },
    {
      id: 'shape', kind: 'choice', label: 'Shape', default: 'wide', options: [
        { id: 'wide', label: 'Wide', hint: '16:9', ratio: [16, 9], sets: [{ node: '8', input: 'aspect_ratio', value: '16:9 (Widescreen)' }] },
        { id: 'tall', label: 'Tall', hint: '9:16', ratio: [9, 16], sets: [{ node: '8', input: 'aspect_ratio', value: '9:16 (Portrait Widescreen)' }] },
        { id: 'square', label: 'Square', hint: '1:1', ratio: [1, 1], sets: [{ node: '8', input: 'aspect_ratio', value: '1:1 (Square)' }] },
      ],
    },
    {
      id: 'size', kind: 'choice', label: 'Size', default: 'draft', hint: 'Larger takes longer and needs more memory.', options: [
        { id: 'draft', label: 'Draft', megapixels: 0.2, sets: [{ node: '8', input: 'megapixels', value: 0.2 }] },
        { id: 'standard', label: 'Standard', megapixels: 0.4, sets: [{ node: '8', input: 'megapixels', value: 0.4 }] },
        { id: 'large', label: 'Large', megapixels: 0.9, sets: [{ node: '8', input: 'megapixels', value: 0.9 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '12', input: 'noise_seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'UNETLoader', inputs: { unet_name: MODEL, weight_dtype: 'default' } },
    '2': { class_type: 'MiniMaxH3SigmaShift', inputs: { shift_video: 10, shift_audio: 3, model: link('1') } },
    '3': { class_type: 'ModelAttentionBackend', inputs: { attention: 'comfy kitchen attention', model: link('2') } },
    '4': { class_type: 'BlockSparseAttention', inputs: { selection: 'vsa', 'selection.keep_percent': 10, start_percent: 0.2, end_percent: 1, dense_blocks: '', min_tokens: 12288, extra_tokens: 256, sink_conditioning: 'exact_kv_and_rows', verbose: false, model: link('3') } },
    '5': { class_type: 'CLIPLoader', inputs: { clip_name: TEXT, type: 'minimax', device: 'default' } },
    '6': { class_type: 'VAELoader', inputs: { vae_name: VIDEO_VAE } },
    '7': { class_type: 'VAELoader', inputs: { vae_name: AUDIO_VAE } },
    // the frame
    '8': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '16:9 (Widescreen)', megapixels: 0.2, multiple: 32 } },
    '9': { class_type: 'PrimitiveFloat', inputs: { value: 5 } },
    '10': { class_type: 'ComfyMathExpression', inputs: { expression: 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17', 'values.a': link('9') } },
    // the prompt and the empty latent of that size and length
    '11': { class_type: 'MiniMaxH3ImageToVideo', inputs: { prompt: '', width: link('8', 0), height: link('8', 1), length: link('10', 1), clip: link('5'), vae: link('6') } },
    // sampling
    '12': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
    '13': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'res_multistep' } },
    '14': { class_type: 'BasicScheduler', inputs: { scheduler: 'simple', steps: 8, denoise: 1, model: link('4') } },
    '15': { class_type: 'BasicGuider', inputs: { model: link('4'), conditioning: link('11', 0) } },
    '16': { class_type: 'SamplerCustomAdvanced', inputs: { noise: link('12'), guider: link('15'), sampler: link('13'), sigmas: link('14'), latent_image: link('11', 1) } },
    // the result
    '17': { class_type: 'VAEDecode', inputs: { samples: link('16'), vae: link('6') } },
    '18': { class_type: 'VAEDecodeAudio', inputs: { samples: link('16'), vae: link('7') } },
    '19': { class_type: 'CreateVideo', inputs: { fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none', images: link('17'), audio: link('18') } },
    '20': { class_type: 'SaveVideo', inputs: { filename_prefix: 'studio/FastH3', format: 'auto', 'format.codec': 'auto', codec: 'auto', video: link('19') } },
  },
};
