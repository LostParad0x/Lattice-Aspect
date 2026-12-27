import type { Recipe } from './local-media-recipes.js';

/**
 * Wan 2.2 5B, text to video, for a 16 GB card (2026-12-26). the owner: "We need to find a model that works for video on a 16gb card
 * for the video workflow".
 *
 * The graph is this project's own data, written from the wiring of ComfyUI's Wan 2.2 5B template as it ran on a 16 GB RTX 4080
 * SUPER on 2026-11-30 (docs/research/measurements/video-16gb-2026-11-30.md), with its values unchanged. Node ids are our own
 * numbering; every node is a core ComfyUI node (checked against 0.46.0), so no custom node is needed. What each part does:
 *
 *   models      1 the diffusion model, 2 its sampling shift (8), 3 the text encoder (CLIPLoader, type wan), 4 the VAE
 *   the frame   5 the size from an aspect ratio and a megapixel target (a multiple of 32), 6 the length in seconds, 7 seconds to
 *               frames at 24 fps, plus the one frame the model's 4n + 1 grid starts with
 *   the prompt  8 the prompt encoded, 9 the negative the runs used, 10 the empty latent of that size and length
 *   sampling    11 20 steps at cfg 5, uni_pc and the simple schedule (a run sets only the seed)
 *   the result  12 the frames decoded in tiles, as in every one of those runs, 13 made into a video at 24 fps, 14 saved under
 *               ComfyUI's output folder as studio/Wan_2.2_5B_<n>.mp4. This model makes no sound.
 *
 * Its files, sizes and hashes are the Hub's own at the commit below (2026-12-26); the sizes are those of the files that ran.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const REPO = 'Comfy-Org/Wan-2.2', COMMIT = '5df3a4a3ed0628002308022198249dbbbd045d09';
const src = (path: string) => ({ repo: REPO, commit: COMMIT, path });

export const WAN_22_5B_T2V: Recipe = {
  id: 'wan-22-5b-t2v',
  name: 'Wan 2.2 5B · text to video',
  model: 'Wan 2.2 5B',
  kind: 'video',
  summary: 'A silent video from a description.',
  // 5 seconds at 720p took 8.9 GiB of RAM on a 61.5 GiB PC; not run on a PC with less
  needs: { line: 'a 16 GB graphics card and 32 GB of RAM (RAM estimated)', vramGiB: 16, ramGiB: 32 },
  measuredMinVramGiB: 15.2,
  measuredVendors: ['nvidia'],
  measuredCards: 'a 16 GB NVIDIA card',
  measuredRecord: 'docs/research/measurements/video-16gb-2026-11-30.md',
  // one AMD run (R9700, 720p, with --use-ck-attention, which this app does not set) finished with wrong colours
  makerNote: { amd: 'Our one test on an AMD card came out with wrong colours.' },
  publisher: { name: 'Comfy-Org', repo: REPO, url: `https://huggingface.co/${REPO}`, licence: 'Apache 2.0 licence' },
  measured: 'A 3-second draft took about a minute on a 16 GB card; 5 seconds at 720p took under 4 minutes.',
  frame: { multiple: 32 },
  files: [
    { name: 'wan2.2_ti2v_5B_fp16.safetensors', folder: 'diffusion_models', role: 'the video model', bytes: 9_999_658_848, sha256: '456f901338bd9eadbded3828b819109a9b68e8a525ca5cf8d0049a69fcfeca1e', at: [{ node: '1', input: 'unet_name' }], source: src('split_files/diffusion_models/wan2.2_ti2v_5B_fp16.safetensors') },
    { name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', folder: 'text_encoders', role: 'the text encoder', bytes: 6_735_906_897, sha256: 'c3355d30191f1f066b26d93fba017ae9809dce6c627dda5f6a66eaa651204f68', at: [{ node: '3', input: 'clip_name' }], source: src('split_files/text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors') },
    { name: 'wan2.2_vae.safetensors', folder: 'vae', role: 'the VAE', bytes: 1_409_400_960, sha256: 'e40321bd36b9709991dae2530eb4ac303dd168276980d3e9bc4b6e2b75fed156', at: [{ node: '4', input: 'vae_name' }], source: src('split_files/vae/wan2.2_vae.safetensors') },
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '8', input: 'text' }, maxChars: 6000, placeholder: 'Describe what you want: the scene, what moves, and how the camera moves.' },
    // the model's own length is 5 seconds (121 frames), the longest that was run
    { id: 'seconds', kind: 'range', label: 'Length', at: { node: '6', input: 'value' }, number: 'float', min: 2, max: 5, step: 1, default: 3, unit: 's', hint: 'Longer takes longer.' },
    {
      id: 'shape', kind: 'choice', label: 'Shape', default: 'wide', options: [
        { id: 'wide', label: 'Wide', hint: '16:9', ratio: [16, 9], sets: [{ node: '5', input: 'aspect_ratio', value: '16:9 (Widescreen)' }] },
        { id: 'tall', label: 'Tall', hint: '9:16', ratio: [9, 16], sets: [{ node: '5', input: 'aspect_ratio', value: '9:16 (Portrait Widescreen)' }] },
        { id: 'square', label: 'Square', hint: '1:1', ratio: [1, 1], sets: [{ node: '5', input: 'aspect_ratio', value: '1:1 (Square)' }] },
      ],
    },
    {
      // 832 x 480 and 1280 x 704 when wide, the two sizes that were run
      id: 'size', kind: 'choice', label: 'Size', default: 'draft', hint: 'Larger looks better and takes about four times as long.', options: [
        { id: 'draft', label: 'Draft', hint: '480p', megapixels: 0.38, sets: [{ node: '5', input: 'megapixels', value: 0.38 }] },
        { id: 'standard', label: 'Standard', hint: '720p', megapixels: 0.86, sets: [{ node: '5', input: 'megapixels', value: 0.86 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '11', input: 'seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'wan2.2_ti2v_5B_fp16.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'ModelSamplingSD3', inputs: { shift: 8, model: link('1') } },
    '3': { class_type: 'CLIPLoader', inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan', device: 'default' } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: 'wan2.2_vae.safetensors' } },
    // the frame
    '5': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '16:9 (Widescreen)', megapixels: 0.38, multiple: 32 } },
    '6': { class_type: 'PrimitiveFloat', inputs: { value: 3 } },
    '7': { class_type: 'ComfyMathExpression', inputs: { expression: 'max(1, round(a)) * 24 + 1', 'values.a': link('6') } },
    // the prompt and the empty latent of that size and length
    '8': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: link('3') } },
    '9': { class_type: 'CLIPTextEncode', inputs: { text: 'overexposed, static, blurred details, subtitles, style, artwork, painting, still frame, grayish overall, worst quality, low quality, JPEG compression residue, ugly, incomplete, extra fingers, poorly drawn hands, poorly drawn faces, deformed, disfigured, fused fingers, messy background, three legs, walking backwards', clip: link('3') } },
    '10': { class_type: 'Wan22ImageToVideoLatent', inputs: { width: link('5', 0), height: link('5', 1), length: link('7', 1), batch_size: 1, vae: link('4') } },
    // sampling
    '11': { class_type: 'KSampler', inputs: { seed: 0, steps: 20, cfg: 5, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1, model: link('2'), positive: link('8'), negative: link('9'), latent_image: link('10') } },
    // the result
    '12': { class_type: 'VAEDecodeTiled', inputs: { tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8, samples: link('11'), vae: link('4') } },
    '13': { class_type: 'CreateVideo', inputs: { fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none', images: link('12') } },
    '14': { class_type: 'SaveVideo', inputs: { filename_prefix: 'studio/Wan_2.2_5B', format: 'auto', 'format.codec': 'auto', codec: 'auto', video: link('13') } },
  },
};
