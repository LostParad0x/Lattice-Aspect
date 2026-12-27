import type { Recipe } from './local-media-recipes.js';

/**
 * Creative Studio's first picture recipe (2026-11-22): Z-Image Turbo, text to image, in 8 steps. The owner chose it: "Z-image-
 * Turbo is fine to start with".
 *
 * The graph is this project's own data, written from the wiring of ComfyUI's own Z-Image Turbo template as ComfyUI 0.42.1
 * gives it in API form (loaded into the owner's ComfyUI and taken with its own graphToPrompt on 2026-11-22). Node ids are our
 * own numbering; every node is a core ComfyUI node (0.42.1), so no custom node is needed. What each part does:
 *
 *   models      1 the diffusion model, 2 its sampling shift (3, the template's; ComfyUI 0.42.1 also writes its optional
 *               "sampling": "flow" in the API form, kept here), 3 the text encoder (CLIPLoader, type lumina2), 4 the VAE
 *   the prompt  5 the prompt encoded, 6 the same encoding zeroed as the negative (this model takes no negative prompt)
 *   the frame   7 the size from an aspect ratio and a megapixel target (a multiple of 16), 8 the empty latent of that size
 *   sampling    9 8 steps at cfg 1, res_multistep and the simple schedule (the template's values; a run sets only the seed)
 *   the result  10 the picture decoded, 11 saved under ComfyUI's output folder as studio/Z_Image_Turbo_<n>_.png
 *
 * The size is ResolutionSelector's (a core node, the one the Z-Image template beside it uses) rather than the Turbo
 * template's fixed 1024 x 1024, so a shape and a size are two plain choices; its multiple is 16, the empty latent's own step.
 * Standard is the template's default, 1024 x 1024 for a square.
 *
 * Its files are the ones the owner downloaded on 2026-11-22 from Comfy-Org/Z-Image-Turbo at the commit below, each checked
 * against its size and SHA-256 there; the Hub records the repository as Apache-2.0.
 */

const link = (node: string, output = 0): [string, number] => [node, output];
const REPO = 'Comfy-Org/Z-Image-Turbo', COMMIT = '6fc90a3b1b653e935a0d175e260736de25b84df5';
const VAE_FILE = { name: 'ae.safetensors', folder: 'vae' as const, role: 'the VAE', bytes: 335_304_388, sha256: 'afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38', at: [{ node: '4', input: 'vae_name' }], source: { repo: REPO, commit: COMMIT, path: 'split_files/vae/ae.safetensors' } };

/** Smaller file set from the same Comfy-Org/Z-Image-Turbo commit (2026-11-26, measured on 16 GB RTX 4080 SUPER): 8-bit
 * integer diffusion model + 4-bit mixed text encoder + same VAE (~10.0 GB on disk). */
export const Z_IMAGE_SMALL_FILES = Object.freeze([
  { name: 'z_image_turbo_int8_convrot.safetensors', folder: 'diffusion_models' as const, role: 'the image model (8-bit)', bytes: 6_201_001_296, sha256: 'be517ebd47c912a5626a588e1aeea43e6be4a43c0cdcd2b48a2a780d9f358635', at: [{ node: '1', input: 'unet_name' }], source: { repo: REPO, commit: COMMIT, path: 'split_files/diffusion_models/z_image_turbo_int8_convrot.safetensors' } },
  { name: 'qwen_3_4b_fp4_mixed.safetensors', folder: 'text_encoders' as const, role: 'the text encoder (4-bit)', bytes: 3_479_416_193, sha256: '7ca32dcf07dfe7692945d80fff86e3a74cb83c6206b9b223ac6836b939bb85d6', at: [{ node: '3', input: 'clip_name' }], source: { repo: REPO, commit: COMMIT, path: 'split_files/text_encoders/qwen_3_4b_fp4_mixed.safetensors' } },
  VAE_FILE,
]);

export const Z_IMAGE_TURBO: Recipe = {
  id: 'z-image-turbo',
  name: 'Z-Image Turbo · text to image',
  model: 'Z-Image Turbo',
  kind: 'image',
  summary: 'A picture from a description, in a few seconds.',
  // measured on a 32 GB R9700 (2026-11-22, a 1-megapixel picture; docs/LOCAL-MEDIA.md): ComfyUI's own figure for the card in
  // use peaked at 19.6 GiB (Windows' counters up to 25.3, as dynamic VRAM keeps what is free), and available RAM fell by at
  // most 7.5 GiB (at 2 megapixels); so a 24 GB card with room, and 32 GB of RAM (estimated). Not run on a 24 GB card or a 32 GB PC.
  needs: { line: 'a 24 GB graphics card and 32 GB of RAM (estimated)', vramGiB: 24, ramGiB: 32 },
  measuredMinVramGiB: 31.2,
  measuredVendors: ['amd'],
  measuredRecord: 'docs/LOCAL-MEDIA.md',
  measured: 'A picture took 6 seconds on a 32 GB card once its models were loaded, 18 the first time.',
  // Smaller-card variants (2026-11-26; docs/research/measurements/zimg-small-cards-2026-11-26.md): int8 + fp4_mixed measured
  // on a 16 GB RTX 4080 SUPER (~1.6–3.4 GiB spare, no spill at 0.5/1 MP, warm 1.5–4.6 s at 0.5/1 MP, cold 8–10 s at 1 MP,
  // 9–14 s at 2 MP; verified end-to-end on stock ComfyUI 0.46.0 NVIDIA portable with --enable-dynamic-vram --fast-disk).
  // Offered on all other cards below 24 GB (18–23 GB, AMD 16 GB, 8–12 GB, < 8 GB) as explicitly unmeasured; never refused.
  variants: [
    {
      id: 'small-16gb',
      minVramGiB: 15,
      measuredMaxVramGiB: 17.5,
      label: '8-bit model + 4-bit text encoder',
      measuredTier: true,
      measuredVendors: ['nvidia'],
      measuredRecord: 'docs/research/measurements/zimg-small-cards-2026-11-26.md',
      needs: { line: 'a 16 GB graphics card and about 24 GB of RAM (RAM estimated)', vramGiB: 16, ramGiB: 24 },
      measured: 'Measured on an NVIDIA 16 GB card (docs/research/measurements/zimg-small-cards-2026-11-26.md): 1.5 to 4.6 seconds warm at Draft/Standard (8 to 10 seconds first time), 9 to 14 seconds at Large.',
      files: [...Z_IMAGE_SMALL_FILES],
    },
    {
      id: 'small-unmeasured',
      minVramGiB: 0,
      label: '8-bit model + 4-bit text encoder (unmeasured)',
      measuredTier: false,
      needs: { line: 'a 16 GB graphics card (measured); untried on smaller cards', vramGiB: 16, ramGiB: 24 },
      caution: (cardGb) => (cardGb >= 10
        ? `Not measured on a ${cardGb} GB card yet. Uses the 10.0 GB small file set; ComfyUI may offload part of the text encoder to system RAM, making pictures slower or failing with out-of-memory at Large — try Draft or Standard first.`
        : cardGb >= 8
          ? `Not measured on ${cardGb === 8 ? 'an' : 'a'} ${cardGb} GB card yet. Uses the 10.0 GB small file set; on ${cardGb} GB ComfyUI will need to offload weights to system RAM, so runs may be slow or fail with out-of-memory — start at Draft (0.5 MP) and close other GPU apps.`
          : `Not measured on a ${cardGb} GB card yet. Uses the 10.0 GB small file set; on ${cardGb} GB ComfyUI will have to offload most weights to system RAM, so runs are likely to be very slow or fail with out-of-memory — start at Draft (0.5 MP) and close other GPU apps, or add a smaller workflow under Setup › Your own workflows.`),
      files: [...Z_IMAGE_SMALL_FILES],
    },
  ],
  publisher: { name: 'Comfy-Org', repo: REPO, url: `https://huggingface.co/${REPO}`, licence: 'Apache License 2.0' },
  picture: { load: '12', resize: '13', latent: '8', sampler: '9', vae: '4', frame: '7' },
  frame: { multiple: 16 },
  files: [
    { name: 'z_image_turbo_bf16.safetensors', folder: 'diffusion_models', role: 'the image model', bytes: 12_309_866_400, sha256: '2407613050b809ffdff18a4ac99af83ea6b95443ecebdf80e064a79c825574a6', at: [{ node: '1', input: 'unet_name' }], source: { repo: REPO, commit: COMMIT, path: 'split_files/diffusion_models/z_image_turbo_bf16.safetensors' } },
    { name: 'qwen_3_4b.safetensors', folder: 'text_encoders', role: 'the text encoder', bytes: 8_044_982_048, sha256: '6c671498573ac2f7a5501502ccce8d2b08ea6ca2f661c458e708f36b36edfc5a', at: [{ node: '3', input: 'clip_name' }], source: { repo: REPO, commit: COMMIT, path: 'split_files/text_encoders/qwen_3_4b.safetensors' } },
    VAE_FILE,
  ],
  controls: [
    { id: 'prompt', kind: 'prompt', label: 'Description', at: { node: '5', input: 'text' }, maxChars: 4000, placeholder: 'Describe what you want: the subject, the setting, the light and the style.' },
    {
      id: 'shape', kind: 'choice', label: 'Shape', default: 'square', options: [
        { id: 'square', label: 'Square', hint: '1:1', ratio: [1, 1], sets: [{ node: '7', input: 'aspect_ratio', value: '1:1 (Square)' }] },
        { id: 'wide', label: 'Wide', hint: '16:9', ratio: [16, 9], sets: [{ node: '7', input: 'aspect_ratio', value: '16:9 (Widescreen)' }] },
        { id: 'tall', label: 'Tall', hint: '9:16', ratio: [9, 16], sets: [{ node: '7', input: 'aspect_ratio', value: '9:16 (Portrait Widescreen)' }] },
      ],
    },
    {
      // 0.5, 1 and 2 megapixels: 720, 1024 and 1456 pixels a side for a square; Standard is the template's 1024 x 1024
      id: 'size', kind: 'choice', label: 'Size', default: 'standard', hint: 'Larger takes longer and needs more memory.', options: [
        { id: 'draft', label: 'Draft', megapixels: 0.5, sets: [{ node: '7', input: 'megapixels', value: 0.5 }] },
        { id: 'standard', label: 'Standard', megapixels: 1, sets: [{ node: '7', input: 'megapixels', value: 1 }] },
        { id: 'large', label: 'Large', megapixels: 2, sets: [{ node: '7', input: 'megapixels', value: 2 }] },
      ],
    },
    { id: 'seed', kind: 'seed', label: 'Seed', at: { node: '9', input: 'seed' } },
  ],
  graph: {
    // models
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'ModelSamplingAuraFlow', inputs: { shift: 3, sampling: 'flow', model: link('1') } },
    '3': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b.safetensors', type: 'lumina2', device: 'default' } },
    '4': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    // the prompt, and the same zeroed as the negative
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: link('3') } },
    '6': { class_type: 'ConditioningZeroOut', inputs: { conditioning: link('5') } },
    // the frame
    '7': { class_type: 'ResolutionSelector', inputs: { aspect_ratio: '1:1 (Square)', megapixels: 1, multiple: 16 } },
    '8': { class_type: 'EmptySD3LatentImage', inputs: { width: link('7', 0), height: link('7', 1), batch_size: 1 } },
    // sampling
    '9': { class_type: 'KSampler', inputs: { seed: 0, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1, model: link('2'), positive: link('5'), negative: link('6'), latent_image: link('8') } },
    // the result
    '10': { class_type: 'VAEDecode', inputs: { samples: link('9'), vae: link('4') } },
    '11': { class_type: 'SaveImage', inputs: { filename_prefix: 'studio/Z_Image_Turbo', images: link('10') } },
  },
};
