import type { Recipe, RecipeAddon } from './local-media-recipes.js';

/**
 * Kandinsky 6.0 Lite, text to video with its own sound (2026-12-26). the owner: "add LTX 2.5, FastH3 and Kandinsky 6.0 lite but
 * make sure we build in the add-ons to keep with the one-click setup".
 *
 * The first shipped recipe that needs a ComfyUI add-on: the publisher's own nodes, from the Comfy Registry. The press that
 * fetches the model files puts it in place too (server/local-media/addon.ts). The graph is this project's own data, written from
 * the wiring of the add-on's text to video workflow with its values for the distilled model unchanged (10 steps, guidance 1,
 * sound scale 0.417) but for one: the frames are decoded in tiles (2026-12-27). Decoded whole, as that workflow does, a 16 GB card
 * filled the PC's RAM in the last step and the memory guard ended ComfyUI; in tiles RAM did not move. Left out: the workflow's prompt rewriter (a 19 GB text model of its own) and its upscaler (a second add-on
 * and three more models). What each part does:
 *
 *   models      1 the model, 2 the two text encoders, 3 the video VAE, 4 the sound decoder and its vocoder
 *   the frame   5 the length in seconds, 6 seconds to frames at 24 fps and the one frame the model's grid starts with, 7 the empty
 *               video and sound
 *   the prompt  8 what happens and what it sounds like, 9 the workflow's negative (the distilled model does not read it)
 *   sampling    10 the run: ten steps
 *   the result  11 the frames decoded in tiles, 12 the sound decoded, 13 both made into a video at 24 fps, 14 saved under ComfyUI's output
 *               folder as studio/Kandinsky_6_Lite_<n>.mp4
 *
 * The model file is the publisher's, whose name says nothing (diffusion_pytorch_model.safetensors), so it is saved under one that
 * does. The add-on was read before it was named here (version 1.0.2, 62 files): it starts no program, reads its files with
 * weights_only on, and its one download route runs only from its own button in ComfyUI. It reads its sound files from
 * models/audio_vae of the ComfyUI it is in, a folder ComfyUI itself does not know. Sizes and hashes are the Hub's at the commits
 * below; config.json, which the Hub gives no SHA-256 for, was fetched, matched to the Hub's git hash and hashed here.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const MODEL = 'kandinsky-6.0-lite-distill-5s.safetensors', QWEN = 'qwen_2.5_vl_7b_fp8_scaled.safetensors', CLIP_L = 'clip_l.safetensors';
const VIDEO_VAE = 'hunyuan_video_vae_bf16.safetensors', SOUND = 'v1-44.pth', VOCODER = 'bigvgan_vocoder';
const HUNYUAN = { repo: 'Comfy-Org/Hunyuan-Video', commit: '533a43813f01517d9e624f9e824a85bb94094120' };
const BIGVGAN = { repo: 'nvidia/bigvgan_v2_44khz_128band_512x', commit: '95a9d1dcb12906c03edd938d77b9333d6ded7dfb' };

export const KANDINSKY_6_ADDON: RecipeAddon = {
  id: 'kandinsky6',
  name: 'Kandinsky 6',
  version: '1.0.2',
  publisher: 'kandinskylab',
  licence: 'MIT License',
  url: 'https://registry.comfy.org/publishers/kandinskylab/nodes/kandinsky6',
  zip: { url: 'https://cdn.comfy.org/kandinskylab/kandinsky6/1.0.2/node.zip', bytes: 2_204_011, sha256: '5ddf0bef14d0e571f8760403d270f2b1d6f9b6b10e56b8b707743c15751b7f80' },
  node: 'Kandinsky6Sampler',
  // its requirements.txt
  packages: ['einops>=0.8.0', 'huggingface-hub>=0.36.0', 'librosa>=0.10.2', 'loguru>=0.7.0', 'omegaconf>=2.3.0', 'pydantic>=2.11.0', 'pyyaml>=6.0.2', 'safetensors>=0.8.0'],
  packagesBytes: 100_000_000,
};

export const KANDINSKY_6_LITE_T2V: Recipe = {
  id: 'kandinsky-6-lite-t2v',
  name: 'Kandinsky 6.0 Lite · text to video',
  model: 'Kandinsky 6.0 Lite',
  kind: 'video',
  summary: 'A video with its own sound, from a description. The smallest download of the video models with sound.',
  needs: { line: 'a 16 GB graphics card and 32 GB of RAM (RAM estimated)', vramGiB: 16, ramGiB: 32 },
  measuredMinVramGiB: 15.2,
  measuredVendors: ['nvidia'],
  measuredCards: 'a 16 GB NVIDIA card',
  measuredRecord: 'docs/research/measurements/video-16gb-2026-12-27.md',
  measured: 'A 5-second video with sound took under 4 minutes on a 16 GB card.',
  comfy: '0.38.0',
  addons: [KANDINSKY_6_ADDON],
  publisher: {
    name: 'Kandinsky Lab', repo: 'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers', url: 'https://huggingface.co/kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers',
    licence: 'MIT License',
    terms: 'Two files it needs have terms of their own: the sound decoder (MMAudio) is CC BY-NC 4.0, which does not allow commercial use, and the licence of the video decoder (Tencent HunyuanVideo) does not apply in the European Union, the United Kingdom or South Korea.',
  },
  files: [
    { name: MODEL, folder: 'diffusion_models', role: 'the video and sound model', bytes: 6_381_599_096, sha256: 'b1b52668561d9138d93bb4da13c9999e615bf569be9f8cf65732d54652447f53', at: [{ node: '1', input: 'unet_name' }], source: { repo: 'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers', commit: '4c487e8b4aeeb9059e5a77905aa2ddb59ec28f81', path: 'transformer/diffusion_pytorch_model.safetensors', renamed: true } },
    { name: QWEN, folder: 'text_encoders', role: 'the text encoder', bytes: 9_384_670_680, sha256: 'cb5636d852a0ea6a9075ab1bef496c0db7aef13c02350571e388aea959c5c0b4', at: [{ node: '2', input: 'clip_name1' }], source: { repo: 'Comfy-Org/Qwen-Image', commit: '1f12b17be14c89b026c51a91d67c32f84bb047bc', path: `split_files/text_encoders/${QWEN}` } },
    { name: CLIP_L, folder: 'text_encoders', role: 'the second text encoder', bytes: 246_144_152, sha256: '660c6f5b1abae9dc498ac2d21e1347d2abdb0cf6c0c0c8576cd796491d9a6cdd', at: [{ node: '2', input: 'clip_name2' }], source: { ...HUNYUAN, path: `split_files/text_encoders/${CLIP_L}` } },
    { name: VIDEO_VAE, folder: 'vae', role: 'the video VAE', bytes: 492_984_198, sha256: 'e8f8553275406d84ccf22e7a47601650d8f98bdb8aa9ccfdd6506b57a9701aed', at: [{ node: '3', input: 'vae_name' }], source: { ...HUNYUAN, path: `split_files/vae/${VIDEO_VAE}` } },
    { name: SOUND, folder: 'audio_vae', role: 'the sound decoder', bytes: 1_221_942_998, sha256: 'ab6cc15dc31947675f75c950c41f4dcfd0d6d1817555ac871f809ec388e4651a', at: [{ node: '4', input: 'tod_vae' }], source: { repo: 'hkchengrex/MMAudio', commit: 'eb13a1a98fdbec91753775c57b074ccdfc60587c', path: `ext_weights/${SOUND}` } },
    { name: 'bigvgan_generator.pt', folder: 'audio_vae', sub: VOCODER, role: 'the vocoder', bytes: 489_041_291, sha256: 'd9fe7ec6bd0b44ed9d66973d5012d8181c1570b01e5c72df51973e241dccd357', at: [{ node: '4', input: 'bigvgan_dir' }], source: { ...BIGVGAN, path: 'bigvgan_generator.pt' } },
    { name: 'config.json', folder: 'audio_vae', sub: VOCODER, role: 'the vocoder\'s settings', bytes: 1_403, sha256: '65b7f487bfaf15256056a75f6667ef5f640214c981922a111927873705ea4ddb', at: [{ node: '4', input: 'bigvgan_dir' }], source: { ...BIGVGAN, path: 'config.json' } },
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '8', input: 'video_caption' }, maxChars: 4000, placeholder: 'Describe what you want: the scene, what happens and how the camera moves. Words to be spoken go between <S> and <E>.' },
    { id: 'sound', kind: 'text', label: 'Sound', at: { node: '8', input: 'audio_caption' }, default: '', long: true, maxChars: 2000, hint: 'What it sounds like: voices, music, noises. Can be left empty.' },
    { id: 'seconds', kind: 'range', label: 'Length', at: { node: '5', input: 'value' }, number: 'float', min: 2, max: 5, step: 1, default: 5, unit: 's', hint: 'The model is made for 5 seconds.' },
    {
      // the model's own size (864 x 480) and as many pixels in the other shapes, each side a multiple of 16
      id: 'shape', kind: 'choice', label: 'Shape', default: 'wide', options: [
        { id: 'wide', label: 'Wide', hint: '864 × 480', sets: [{ node: '7', input: 'width', value: 864 }, { node: '7', input: 'height', value: 480 }] },
        { id: 'tall', label: 'Tall', hint: '480 × 864', sets: [{ node: '7', input: 'width', value: 480 }, { node: '7', input: 'height', value: 864 }] },
        { id: 'square', label: 'Square', hint: '640 × 640', sets: [{ node: '7', input: 'width', value: 640 }, { node: '7', input: 'height', value: 640 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '10', input: 'seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'UNETLoader', inputs: { unet_name: MODEL, weight_dtype: 'default' } },
    '2': { class_type: 'DualCLIPLoader', inputs: { clip_name1: QWEN, clip_name2: CLIP_L, type: 'kandinsky5', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: VIDEO_VAE } },
    '4': { class_type: 'Kandinsky6AudioVAELoader', inputs: { tod_vae: SOUND, bigvgan_dir: VOCODER, mode: '44k', scaling_factor: 0.417 } },
    // the frame
    '5': { class_type: 'PrimitiveFloat', inputs: { value: 5 } },
    '6': { class_type: 'ComfyMathExpression', inputs: { expression: 'max(1, round(a)) * 24 + 1', 'values.a': link('5') } },
    '7': { class_type: 'Kandinsky6EmptyLatent', inputs: { width: 864, height: 480, length: link('6', 1), fps: 24, batch_size: 1 } },
    // the prompt
    '8': { class_type: 'Kandinsky6TextEncode', inputs: { video_caption: '', audio_caption: '', clip: link('2') } },
    '9': { class_type: 'Kandinsky6TextEncode', inputs: { video_caption: 'Static, 2D cartoon, cartoon, 2d animation, paintings, images, worst quality, low quality, ugly, deformed, walking backwards', audio_caption: '', clip: link('2') } },
    // sampling
    '10': { class_type: 'Kandinsky6Sampler', inputs: { seed: 0, steps: 10, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1, model: link('1'), positive: link('8'), negative: link('9'), latent_image: link('7') } },
    // the result
    '11': { class_type: 'VAEDecodeTiled', inputs: { tile_size: 256, overlap: 64, temporal_size: 64, temporal_overlap: 8, samples: link('10'), vae: link('3') } },
    '12': { class_type: 'Kandinsky6AudioVAEDecode', inputs: { audio_vae: link('4'), joint_latent: link('10') } },
    '13': { class_type: 'CreateVideo', inputs: { fps: 24, bit_depth: 8, color_space: 'sRGB', codec: 'none', images: link('11'), audio: link('12') } },
    '14': { class_type: 'SaveVideo', inputs: { filename_prefix: 'studio/Kandinsky_6_Lite', format: 'auto', 'format.codec': 'auto', codec: 'auto', video: link('13') } },
  },
};
