import type { Recipe, RecipeFile } from './local-media-recipes.js';

/**
 * LTX-2.5, text to video with its own sound (2026-12-26). the owner: "add LTX 2.5, FastH3 and Kandinsky 6.0 lite".
 *
 * The graph is this project's own data, written from the wiring of ComfyUI's LTX-2.5 text to video template (the distilled
 * model, two passes), with its values unchanged. Left out: the template's prompt rewriter, a second text model of its own, so
 * the model gets the words as they were typed. Every node is a core ComfyUI node (read in 0.46.0; the two the older LTX recipe
 * does not use are in every release from 0.38.0), so no custom node is needed. What each part does:
 *
 *   models      1 the model, 2 the text encoder, 3 the video VAE, 4 the audio VAE, 5 the upscaler between the passes
 *   the frame   6 the size from an aspect ratio and a megapixel target, a multiple of 64 since the first pass is made at half of
 *               it and the model works in steps of 32, 7 the length in seconds, 8 seconds to frames at 24 fps and the one frame
 *               the model's grid starts with, 9 and 10 half the width and half the height
 *   the prompt  11 the prompt encoded, 12 the template's negative, 13 both with the frame rate
 *   pass one    14 the empty video at half size, 15 the empty sound of the same length, 16 the two together, 17 the seed, 18 the
 *               sampler, 19 the distilled model's eight steps, 20 the guider (1 for both), 21 the run, 22 the two taken apart
 *   pass two    23 the video at twice the size, 24 with its sound again, 25 its three steps, 26 its own fixed noise, 27 the run,
 *               28 the two taken apart
 *   the result  29 the frames decoded in tiles, 30 the sound decoded, 31 both made into a video at 24 fps, 32 saved under
 *               ComfyUI's output folder as studio/LTX_2.5_<n>.mp4
 *
 * Its files are the ones that template names, in the publisher's own repository, with the Hub's sizes and hashes at the commit
 * below. Lightricks gives them only to a signed-in account that accepted its terms there (`gated`), so the press needs that
 * once (server/local-media/fetch.ts); copies of them elsewhere on the Hub are not used, since that would go around it.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const REPO = 'Lightricks/LTX-2.5', COMMIT = '69ecadd4932572caf956135d41cbcdbd697aa442';
const file = (folder: RecipeFile['folder'], name: string, role: string, bytes: number, sha256: string, node: string, input: string): RecipeFile =>
  ({ name, folder, role, bytes, sha256, at: [{ node, input }], source: { repo: REPO, commit: COMMIT, path: `${folder}/${name}`, gated: true } });
const MODEL = 'ltx-2.5-22b-distilled-transformer-comfy-int8-convrot.safetensors', TEXT = 'gemma4-12b-with-proj-ltx-2.5-comfy-int8-convrot.safetensors';
const VIDEO_VAE = 'ltx-2.5-video-vae-bf16.safetensors', AUDIO_VAE = 'ltx-2.5-audio-vae-bf16.safetensors', UPSCALER = 'ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors';

export const LTX_25_T2V: Recipe = {
  id: 'ltx-25-t2v',
  name: 'LTX-2.5 · text to video',
  model: 'LTX-2.5',
  kind: 'video',
  summary: 'A video with its own sound, from a description.',
  needs: { line: 'a 16 GB graphics card and 48 GB of RAM (estimated)', vramGiB: 16, ramGiB: 48 },
  untried: true,
  caution: 'ComfyUI keeps what the card has no room for in RAM. Try Draft and a short length first.',
  comfy: '0.38.0',
  publisher: {
    name: 'Lightricks', repo: REPO, url: `https://huggingface.co/${REPO}`,
    licence: 'LTX-2.x Community License', licenceUrl: 'https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2_x',
    terms: 'A company with $10 million or more in yearly revenue needs a paid licence from Lightricks for commercial use.',
  },
  frame: { multiple: 64 },
  files: [
    file('diffusion_models', MODEL, 'the video and sound model', 21_504_034_224, 'c4279eeff115cbeaca494bd2183e7d768c38fe85a184dc6afbb7159157c44334', '1', 'unet_name'),
    file('text_encoders', TEXT, 'the text encoder', 15_372_969_374, '6ce688a0aa98a5fa36a9f1e6c3f42152a498cc2b53ee8c15674c64244f91487f', '2', 'clip_name'),
    file('vae', VIDEO_VAE, 'the video VAE', 1_472_223_346, '847e14ca7f3355debca0cea4eaa24ac0fbcdf0061da054ac89ca638a869ddba3', '3', 'vae_name'),
    file('vae', AUDIO_VAE, 'the audio VAE', 364_866_540, 'c52733d37f6a7fb7949c3dc0fb468c6cb2169e4d836983a73babb9f0d54837a5', '4', 'vae_name'),
    file('latent_upscale_models', UPSCALER, 'the upscaler', 995_778_752, 'eb5a71fe4068ee87ccdb1c3aa635e547ca76bd2d30ae20ae889f2c325c0677e8', '5', 'model_name'),
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '11', input: 'text' }, maxChars: 6000, placeholder: 'Describe what you want: the scene, how the camera moves, and what it sounds like.' },
    { id: 'seconds', kind: 'range', label: 'Length', at: { node: '7', input: 'value' }, number: 'float', min: 2, max: 10, step: 1, default: 5, unit: 's', hint: 'Longer takes longer and needs more memory.' },
    {
      id: 'shape', kind: 'choice', label: 'Shape', default: 'wide', options: [
        { id: 'wide', label: 'Wide', hint: '16:9', ratio: [16, 9], sets: [{ node: '6', input: 'aspect_ratio', value: '16:9 (Widescreen)' }] },
        { id: 'tall', label: 'Tall', hint: '9:16', ratio: [9, 16], sets: [{ node: '6', input: 'aspect_ratio', value: '9:16 (Portrait Widescreen)' }] },
        { id: 'square', label: 'Square', hint: '1:1', ratio: [1, 1], sets: [{ node: '6', input: 'aspect_ratio', value: '1:1 (Square)' }] },
      ],
    },
    {
      // 768 x 448, 1024 x 576 and 1280 x 704 when wide; the last is the template's own size
      id: 'size', kind: 'choice', label: 'Size', default: 'draft', hint: 'Larger takes longer and needs more memory.', options: [
        { id: 'draft', label: 'Draft', megapixels: 0.32, sets: [{ node: '6', input: 'megapixels', value: 0.32 }] },
        { id: 'standard', label: 'Standard', megapixels: 0.58, sets: [{ node: '6', input: 'megapixels', value: 0.58 }] },
        { id: 'large', label: 'Large', hint: '720p', megapixels: 0.9, sets: [{ node: '6', input: 'megapixels', value: 0.9 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '17', input: 'noise_seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'UNETLoader', inputs: { unet_name: MODEL, weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: TEXT, type: 'ltxv', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: VIDEO_VAE } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: AUDIO_VAE } },
    '5': { class_type: 'LatentUpscaleModelLoader', inputs: { model_name: UPSCALER } },
    // the frame
    '6': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '16:9 (Widescreen)', megapixels: 0.32, multiple: 64 } },
    '7': { class_type: 'PrimitiveFloat', inputs: { value: 5 } },
    '8': { class_type: 'ComfyMathExpression', inputs: { expression: 'max(1, round(a)) * 24 + 1', 'values.a': link('7') } },
    '9': { class_type: 'ComfyMathExpression', inputs: { expression: 'a / 2', 'values.a': link('6', 0) } },
    '10': { class_type: 'ComfyMathExpression', inputs: { expression: 'a / 2', 'values.a': link('6', 1) } },
    // the prompt
    '11': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: link('2') } },
    '12': { class_type: 'CLIPTextEncode', inputs: { text: 'pc game, console game, video game, cartoon, childish, ugly', clip: link('2') } },
    '13': { class_type: 'LTXVConditioning', inputs: { frame_rate: 24, positive: link('11'), negative: link('12') } },
    // the first pass, at half the size
    '14': { class_type: 'EmptyLTXVLatentVideo', inputs: { width: link('9', 1), height: link('10', 1), length: link('8', 1), batch_size: 1 } },
    '15': { class_type: 'LTXVEmptyLatentAudio', inputs: { frames_number: link('8', 1), frame_rate: 24, batch_size: 1, audio_vae: link('4') } },
    '16': { class_type: 'LTXVConcatAVLatent', inputs: { video_latent: link('14'), audio_latent: link('15') } },
    '17': { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
    '18': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler_ancestral' } },
    '19': { class_type: 'ManualSigmas', inputs: { sigmas: '1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0' } },
    '20': { class_type: 'LTXVDualCFGGuider', inputs: { video_cfg: 1, audio_cfg: 1, model: link('1'), positive: link('13', 0), negative: link('13', 1) } },
    '21': { class_type: 'SamplerCustomAdvanced', inputs: { noise: link('17'), guider: link('20'), sampler: link('18'), sigmas: link('19'), latent_image: link('16') } },
    '22': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: link('21', 0) } },
    // the second, at the full size
    '23': { class_type: 'LTXVLatentUpsampler', inputs: { samples: link('22', 0), upscale_model: link('5'), vae: link('3') } },
    '24': { class_type: 'LTXVConcatAVLatent', inputs: { video_latent: link('23'), audio_latent: link('22', 1) } },
    '25': { class_type: 'ManualSigmas', inputs: { sigmas: '0.85, 0.7250, 0.4219, 0.0' } },
    '26': { class_type: 'RandomNoise', inputs: { noise_seed: 42 } },
    '27': { class_type: 'SamplerCustomAdvanced', inputs: { noise: link('26'), guider: link('20'), sampler: link('18'), sigmas: link('25'), latent_image: link('24') } },
    '28': { class_type: 'LTXVSeparateAVLatent', inputs: { av_latent: link('27', 0) } },
    // the result
    '29': { class_type: 'VAEDecodeTiled', inputs: { tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 16, samples: link('28', 0), vae: link('3') } },
    '30': { class_type: 'LTXVAudioVAEDecode', inputs: { samples: link('28', 1), audio_vae: link('4') } },
    '31': { class_type: 'CreateVideo', inputs: { fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none', images: link('29'), audio: link('30') } },
    '32': { class_type: 'SaveVideo', inputs: { filename_prefix: 'studio/LTX_2.5', format: 'auto', 'format.codec': 'auto', codec: 'auto', video: link('31') } },
  },
};
