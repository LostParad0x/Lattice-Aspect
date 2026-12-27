import type { Recipe } from './local-media-recipes.js';

/**
 * LTX-2.3, text to video with its own sound, for a 16 GB card (2026-12-26), beside Wan 2.2 5B (local-media-recipe-wan.ts).
 *
 * The graph is this project's own data, written from the wiring of ComfyUI's LTX-2.3 template (its distilled model, 8 steps, one
 * pass) as it ran on a 16 GB RTX 4080 SUPER and a 32 GB Radeon AI PRO R9700 on 2026-11-30
 * (docs/research/measurements/video-16gb-2026-11-30.md), with its values unchanged. Node ids are our own numbering; every node is
 * a core ComfyUI node (checked against 0.46.0), so no custom node is needed. What each part does:
 *
 *   models      1 the checkpoint (the model and the video VAE), 2 the audio VAE and 3 the text encoder, both read with the same
 *               checkpoint
 *   the frame   4 the size from an aspect ratio and a megapixel target (a multiple of 32), 5 the length in seconds, 6 seconds to
 *               frames at 24 fps, plus the one frame the model's 8n + 1 grid starts with
 *   the prompt  7 the prompt encoded, 8 the negative the runs used, 9 both with the frame rate
 *   the latent  10 the empty video, 11 the empty sound of the same length, 12 the two together
 *   sampling    13 the seed, 14 the sampler, 15 the distilled model's own eight steps, 16 the guider (cfg 1), 17 the sampler run,
 *               18 the video and the sound taken apart
 *   the result  19 the frames decoded in tiles, 20 the sound decoded, 21 both made into a video at 24 fps, 22 saved under
 *               ComfyUI's output folder as studio/LTX_2.3_<n>.mp4
 *
 * Its files, sizes and hashes are the Hub's own at the commits below (2026-12-26); the sizes are those of the files that ran.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const CHECKPOINT = 'ltx-2.3-22b-distilled-fp8.safetensors', TEXT = 'gemma_3_12B_it_fp8_scaled.safetensors';

export const LTX_23_T2V: Recipe = {
  id: 'ltx-23-t2v',
  name: 'LTX-2.3 · text to video',
  model: 'LTX-2.3',
  kind: 'video',
  summary: 'A video with its own sound, from a description.',
  // a 4-second draft took 18.5 GiB of RAM on a 61.5 GiB PC beside the card's 16; not run on a PC with less
  needs: { line: 'a 16 GB graphics card and 48 GB of RAM (RAM estimated)', vramGiB: 16, ramGiB: 48 },
  measuredMinVramGiB: 15.2,
  measuredVendors: ['nvidia', 'amd'],
  measuredVendorMinVramGiB: { amd: 31.2 },
  measuredCards: 'a 16 GB NVIDIA card and a 32 GB AMD card',
  measuredRecord: 'docs/research/measurements/video-16gb-2026-11-30.md',
  publisher: {
    name: 'Lightricks', repo: 'Lightricks/LTX-2.3-fp8', url: 'https://huggingface.co/Lightricks/LTX-2.3-fp8',
    licence: 'LTX-2 Community License', licenceUrl: 'https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2',
    terms: 'A company with $10 million or more in yearly revenue needs a paid licence from Lightricks for commercial use. Its text encoder is Google\'s Gemma 3, under the Gemma Terms of Use.',
  },
  measured: 'A 4-second draft with sound took about 45 seconds on a 16 GB card. Larger sizes were only run on 32 GB.',
  frame: { multiple: 32 },
  files: [
    { name: CHECKPOINT, folder: 'checkpoints', role: 'the video and sound model', bytes: 29_531_884_062, sha256: 'd9646b6f2d5c42d337b23671634c43bfeece6989644f51b4a3aa088465ccd3b2', at: [{ node: '1', input: 'ckpt_name' }, { node: '2', input: 'ckpt_name' }, { node: '3', input: 'ckpt_name' }], source: { repo: 'Lightricks/LTX-2.3-fp8', commit: '91eda216f820e5ecb3d17dc9fe3b7cdaf56b587d', path: CHECKPOINT } },
    { name: TEXT, folder: 'text_encoders', role: 'the text encoder', bytes: 13_205_434_827, sha256: '60216ce97c01c3a8753c2dfd0a89fc76e16fbe446d1a32ef8f1b528ac8bae466', at: [{ node: '3', input: 'text_encoder' }], source: { repo: 'Comfy-Org/ltx-2', commit: 'ccde4ba417d7900669fd56dd292a883cee11ff37', path: `split_files/text_encoders/${TEXT}` } },
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '7', input: 'text' }, maxChars: 6000, placeholder: 'Describe what you want: the scene, how the camera moves, and what it sounds like.' },
    { id: 'seconds', kind: 'range', label: 'Length', at: { node: '5', input: 'value' }, number: 'float', min: 2, max: 10, step: 1, default: 4, unit: 's', hint: 'Longer takes longer and needs more memory.' },
    {
      id: 'shape', kind: 'choice', label: 'Shape', default: 'wide', options: [
        { id: 'wide', label: 'Wide', hint: '16:9', ratio: [16, 9], sets: [{ node: '4', input: 'aspect_ratio', value: '16:9 (Widescreen)' }] },
        { id: 'tall', label: 'Tall', hint: '9:16', ratio: [9, 16], sets: [{ node: '4', input: 'aspect_ratio', value: '9:16 (Portrait Widescreen)' }] },
        { id: 'square', label: 'Square', hint: '1:1', ratio: [1, 1], sets: [{ node: '4', input: 'aspect_ratio', value: '1:1 (Square)' }] },
      ],
    },
    {
      // 768 x 448, 960 x 544 and 1280 x 704 when wide, the sizes that were run (the first on 16 GB, the others on 32 GB)
      id: 'size', kind: 'choice', label: 'Size', default: 'draft', hint: 'Larger takes longer and needs more memory.', options: [
        { id: 'draft', label: 'Draft', megapixels: 0.32, sets: [{ node: '4', input: 'megapixels', value: 0.32 }] },
        { id: 'standard', label: 'Standard', megapixels: 0.5, sets: [{ node: '4', input: 'megapixels', value: 0.5 }] },
        { id: 'large', label: 'Large', hint: '720p', megapixels: 0.86, sets: [{ node: '4', input: 'megapixels', value: 0.86 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '13', input: 'noise_seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: CHECKPOINT } },
    '2': { class_type: 'LTXVAudioVAELoader', inputs: { ckpt_name: CHECKPOINT } },
    '3': { class_type: 'LTXAVTextEncoderLoader', inputs: { text_encoder: TEXT, ckpt_name: CHECKPOINT, device: 'default' } },
    // the frame
    '4': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '16:9 (Widescreen)', megapixels: 0.32, multiple: 32 } },
    '5': { class_type: 'PrimitiveFloat', inputs: { value: 4 } },
    '6': { class_type: 'ComfyMathExpression', inputs: { expression: 'max(1, round(a)) * 24 + 1', 'values.a': link('5') } },
    // the prompt
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: link('3') } },
    '8': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, out of focus, overexposed, underexposed, low contrast, washed out colors, excessive noise, grainy texture, poor lighting, flickering, motion blur, distorted proportions, unnatural skin tones, deformed facial features, mismatched lip sync, silent or muted audio, distorted voice, robotic voice, off-sync audio, AI artifacts.', clip: link('3') } },
    '9': { class_type: 'LTXVConditioning', inputs: { frame_rate: 24, positive: link('7'), negative: link('8') } },
    // the empty latent of that size and length, with its sound
    '10': { class_type: 'EmptyLTXVLatentVideo', inputs: { width: link('4', 0), height: link('4', 1), length: link('6', 1), batch_size: 1 } },
    '11': { class_type: 'LTXVEmptyLatentAudio', inputs: { frames_number: link('6', 1), frame_rate: 24, batch_size: 1, audio_vae: link('2') } },
    '12': { class_type: 'LTXVConcatAVLatent', inputs: { video_latent: link('10'), audio_latent: link('11') } },
    // sampling
    '13': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
    '14': { class_type: 'SamplerEulerAncestral', inputs: { eta: 0, s_noise: 1 } },
    '15': { class_type: 'ManualSigmas', inputs: { sigmas: '1., 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0' } },
    '16': { class_type: 'CFGGuider', inputs: { cfg: 1, model: link('1', 0), positive: link('9', 0), negative: link('9', 1) } },
    '17': { class_type: 'SamplerCustomAdvanced', inputs: { noise: link('13'), guider: link('16'), sampler: link('14'), sigmas: link('15'), latent_image: link('12') } },
    '18': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: link('17', 1) } },
    // the result
    '19': { class_type: 'VAEDecodeTiled', inputs: { tile_size: 768, overlap: 64, temporal_size: 4096, temporal_overlap: 64, samples: link('18', 0), vae: link('1', 2) } },
    '20': { class_type: 'LTXVAudioVAEDecode', inputs: { samples: link('18', 1), audio_vae: link('2') } },
    '21': { class_type: 'CreateVideo', inputs: { fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none', images: link('19'), audio: link('20') } },
    '22': { class_type: 'SaveVideo', inputs: { filename_prefix: 'studio/LTX_2.3', format: 'auto', 'format.codec': 'auto', codec: 'auto', video: link('21') } },
  },
};
