/**
 * The catalog's shipped entries (cockpit plan C1, 2026-11-21; shared/local-catalog.ts says the format). Plain data: it goes
 * through the same validator as a user's file when the service loads it, and a test asserts it yields no problem.
 *
 * Engines (C1): the release asset names were read from each publisher's release page on 2026-11-21; {tag} stands for the
 * release's tag. ComfyUI's portable builds carry no tag in their names. The container entry is the image gate G1 ran (plan,
 * "Gate results"): it listed the card, and no model was loaded in it. The two llama.cpp notes are what gate G2 found on that
 * PC.
 *
 * Starter models (2026-11-22; docs/LOCAL-MODELS.md §21): four public Apache-2.0 models, each with the profiles measured on
 * the owner's PC (plan section 7: "Yes, measure some"; the 27B is gate G2's own files, a clone of the public repository at
 * the commit named). Every figure is as the run gave it, neither rounded nor filled in. Each run names its card by PCI ids
 * so the page can tell a run made on a card this PC has.
 *
 * Estimates (2026-11-22; the owner: "we can also estimate numbers for models with valid benchmarks"): reported runs from
 * two published benchmarks, each read from its own GitHub text, each naming its hardware, llama.cpp commit, quantisation
 * and method. Two models ship on an estimate alone, their files the very ones the R9700 benchmark names (sizes, hashes
 * and revisions read from the Hub on 2026-11-22); Lattice Aspect has run neither. The Qwen3.5 9B profile also carries the
 * Arc Pro B70 benchmark's row beside its measured runs. An estimate is never shown as measured here.
 * Both of those models were then fetched through the app and measured on the R9700 the same day, so each estimate now
 * sits beside a measured run and no model is left on an estimate alone.
 *
 * Long windows (2026-11-22, docs/LOCAL-MODELS.md §21; the owner: local models at 32k context are "useless for real work
 * period"): every model is measured again at 131,072 and at its own maximum, asked for with -c 0 (262,144 for all but
 * gpt-oss 20B, whose own limit is 131,072; each model's contextTokens is the window the server gave). Each window is its
 * own profile beside the 32,768 one, which stays as the short choice. A run that went over its card is not offered as a
 * profile: it is a run marked spilled on the profile it would have been (the 4B at 262,144 and the 9B at both windows on
 * the 16 GiB RTX 4080 SUPER, which also carries the desktop; the 27B at 262,144 on the R9700, on its 131,072 profile since
 * it has no 262,144 one), which tells the window choice that window does not fit that card and is never headlined. Each
 * long profile's minVramGiB keeps a 16 GiB card to what held full speed there: the 4B at 131,072. The 4080's long-window
 * memory figures are the whole card's use.
 */

const LLAMA_HOME = 'https://github.com/ggml-org/llama.cpp';
const llama = { kind: 'llama-cpp', homepage: LLAMA_HOME, licence: 'MIT' } as const;
const llamaRelease = (asset: string, extraAssets?: string[]) => ({ kind: 'github-release', repo: 'ggml-org/llama.cpp', asset, ...(extraAssets ? { extraAssets } : {}) });
const comfy = { kind: 'comfyui', homepage: 'https://github.com/Comfy-Org/ComfyUI', licence: 'GPL-3.0' } as const;

// the starter models' runs: the owner's PC, llama.cpp's Vulkan build from winget, every layer on the card
const R9700 = { on: 'AMD Radeon AI PRO R9700 (32 GB), Windows 11', card: { vendor: 'amd', deviceId: '7551' } } as const;
const RTX4080S = { on: 'NVIDIA GeForce RTX 4080 SUPER (16 GB), Windows 11', card: { vendor: 'nvidia', deviceId: '2702' } } as const;
const OWN = { by: 'Lattice Aspect\'s own measurement on the owner\'s PC', build: 'llama.cpp build 12395 (winget, Vulkan)' } as const;
const ONE_RUN = 'Each figure is one run.';
const TOOL_CALL = 'A tool call came back correct.';
const WARM_UP = 'The first request\'s prefill figure is warm-up and is left out.';
const settings = (contextTokens: number) => ({ contextTokens, gpuLayers: 999, concurrentRequests: 1 });
// the long-window runs (2026-11-22): the 4080 SUPER carries the desktop, so its memory figure is the whole card's
const DESKTOP_4080 = 'The card also carried the desktop (about 3 to 6 GiB before the model loaded), so the memory figure is the whole card\'s use, not the model\'s alone.';
// a run that spilled over the 16 GiB 4080 SUPER with the desktop on it: its decode at the longer prompt, and the memory in
// use on the whole card while it ran
const SPILLED_4080 = (servedWindow: number, decodeTokPerSec: number, vramGiB: number) => ({ ...RTX4080S, at: '2026-11-22', ...OWN, servedWindow, vramGiB, spilled: true,
  speeds: [{ promptTokens: 9558, decodeTokPerSec }], notes: ['With the desktop on this 16 GiB card the window went over it: part of it ran from system memory, so it decoded slowly.', DESKTOP_4080] });
const hf = (repo: string, revision: string) => ({ kind: 'huggingface', repo, revision });

// the published benchmarks the estimates come from. llama-bench: ppN is prompt processing at N tokens (a prefill row at N);
// tg128 is 128 tokens generated from an empty prompt (the decode row at 0)
const TG128 = 'Decode is llama-bench\'s tg128: 128 tokens generated from an empty prompt, the row at 0 prompt tokens.';
const R9700_ROCM = {
  source: 'truelies444\'s R9700 benchmarks (GitHub)', url: 'https://github.com/truelies444/amd-radeon-ai-pro-r9700-llama-cpp-rocm-benchmarks',
  hardware: 'One AMD Radeon AI PRO R9700 (32 GB), Ryzen 9 7900X, Ubuntu 26.04', at: '2026-05-01', card: { vendor: 'amd', deviceId: '7551' },
  build: 'llama.cpp commit d77599234e, ROCm 7.2.2', method: 'llama-bench -ngl 99 -fa 1 -ctk q8_0 -ctv q8_0 -b 2048 -ub 512 -n 128, three repetitions, one card',
} as const;
const B70_SYCL = {
  source: 'PMZFX\'s Arc Pro B70 benchmarks (GitHub)', url: 'https://github.com/PMZFX/intel-arc-pro-b70-benchmarks',
  hardware: 'One Intel Arc Pro B70 (32 GB), Ryzen 5 9600X, Ubuntu 26.04', at: '2026-04-21',
  build: 'llama.cpp commit ec6f7a6a5c, SYCL', method: 'llama-bench pp512 and tg128, one card',
} as const;
const ROCM_NOT_VULKAN = 'Made with the ROCm build on Linux; this profile starts the Vulkan build on Windows.';
/** llama-bench's prompt-processing series and its tg128 as speed rows. */
const bench = (pp: Array<[number, number]>, tg128: number) => [...pp.map(([promptTokens, prefillTokPerSec]) => ({ promptTokens, prefillTokPerSec })), { promptTokens: 0, decodeTokPerSec: tg128 }];

export const SHIPPED_CATALOG = {
  version: 1,
  engines: [
    { id: 'llama-cpp-vulkan', name: 'llama.cpp server (Vulkan)', ...llama, notes: ['Runs AMD, NVIDIA and Intel cards.', 'Ran a Radeon AI PRO R9700 with nothing else installed (2026-11-21).'],
      native: { route: 'vulkan', binary: 'llama-server.exe', source: llamaRelease('llama-{tag}-bin-win-vulkan-x64.zip') } },
    { id: 'llama-cpp-cuda', name: 'llama.cpp server (CUDA)', ...llama, hardware: { vendor: 'nvidia' },
      native: { route: 'cuda', binary: 'llama-server.exe', source: llamaRelease('llama-{tag}-bin-win-cuda-13.5-x64.zip', ['cudart-llama-bin-win-cuda-13.5-x64.zip']) } },
    { id: 'llama-cpp-rocm', name: 'llama.cpp server (ROCm)', ...llama, hardware: { vendor: 'amd' },
      notes: ['Needs the AMD HIP SDK installed: this build looks for hipblas.dll, which it does not carry. Without it the server lists no card and says nothing (seen 2026-11-21).'],
      native: { route: 'rocm', binary: 'llama-server.exe', source: llamaRelease('llama-{tag}-bin-win-rocm-10.0-x64.zip') } },
    { id: 'llama-cpp-winget', name: 'llama.cpp server (winget)', ...llama,
      native: { route: 'vulkan', binary: 'llama-server.exe', source: { kind: 'winget', packageId: 'ggml.llamacpp' } } },
    { id: 'ollama', name: 'Ollama', kind: 'ollama', homepage: 'https://ollama.com/download/windows', licence: 'MIT',
      native: { route: 'own', binary: 'ollama.exe', source: { kind: 'installer-page', url: 'https://ollama.com/download/windows' } } },
    { id: 'comfyui-portable-nvidia', name: 'ComfyUI portable (NVIDIA)', ...comfy, hardware: { vendor: 'nvidia' },
      native: { route: 'cuda', binary: 'python.exe', source: { kind: 'github-release', repo: 'Comfy-Org/ComfyUI', asset: 'ComfyUI_windows_portable_nvidia.7z' } } },
    { id: 'comfyui-portable-amd', name: 'ComfyUI portable (AMD)', ...comfy, hardware: { vendor: 'amd' },
      native: { route: 'rocm', binary: 'python.exe', source: { kind: 'github-release', repo: 'Comfy-Org/ComfyUI', asset: 'ComfyUI_windows_portable_amd.7z' } } },
    { id: 'llama-cpp-rocm-container', name: 'llama.cpp server (ROCm container)', kind: 'llama-cpp', homepage: 'https://github.com/kyuz0/amd-r9700-ai-toolboxes',
      hardware: { vendor: 'amd', deviceIds: ['7551'] },
      container: {
        image: 'docker.io/kyuz0/amd-r9700-toolboxes@sha256:2d3d3e92fc47e621d8bf6efd1816d7751e183b493f5966eed4136629b91a604f',
        gpu: 'amd-wsl-bridge',
        bridge: { libdxcore: '/usr/lib64/libdxcore.so', librocdxg: '/opt/rocm/core/lib/librocdxg.so', didsConf: '/usr/share/rocdxg/dids.conf' },
        command: ['llama-server'],
        checked: 'Listed the Radeon AI PRO R9700 as ROCm0 through Docker Desktop on 2026-11-21. No model was loaded.',
      } },
  ],
  models: [
    { id: 'qwen35-4b-q4km', name: 'Qwen3.5 4B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', contextTokens: 262144, licence: 'Apache-2.0',
      source: hf('unsloth/Qwen3.5-4B-GGUF', 'e87f176479d0855a907a41277aca2f8ee7a09523'),
      files: [{ path: 'Qwen3.5-4B-Q4_K_M.gguf', role: 'model', bytes: 2740937888, sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' }] },
    { id: 'qwen35-9b-q4km', name: 'Qwen3.5 9B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', contextTokens: 262144, licence: 'Apache-2.0',
      source: hf('unsloth/Qwen3.5-9B-GGUF', '3885219b6810b007914f3a7950a8d1b469d598a5'),
      files: [{ path: 'Qwen3.5-9B-Q4_K_M.gguf', role: 'model', bytes: 5680522464, sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8' }] },
    { id: 'gpt-oss-20b-q4km', name: 'gpt-oss 20B (Q4_K_M)', kind: 'text', quantization: 'Q4_K_M', contextTokens: 131072, licence: 'Apache-2.0',
      source: hf('unsloth/gpt-oss-20b-GGUF', 'd449b42d93e1c2c7bda5312f5c25c8fb91dfa9b4'),
      files: [{ path: 'gpt-oss-20b-Q4_K_M.gguf', role: 'model', bytes: 11624759488, sha256: 'c27536640e410032865dc68781d80a08b98f8db5e93575919af8ccc0568aeb4f' }] },
    // the set fetched by default is the file with the MTP head and the vision projector; the file without the head is an
    // alternate, fetched only when asked (both are about 23 GB)
    { id: 'qwen38-27b-q6k-qkv8', name: 'Qwen3.8 27B (Q6_K, 8-bit attention projections)', kind: 'text', quantization: 'Q6_K', contextTokens: 262144, licence: 'Apache-2.0',
      source: hf('Frosty40/Qwen3.8-27B-GGUF', 'aa5f56c5538ad5794ac512cef086e095459b444e'),
      defaultRoles: ['model', 'projector'],
      files: [
        { path: 'Qwen3.8-27B-Q6_K-QKV8-MTP.gguf', role: 'model', bytes: 23183967552, sha256: '0e9a210bd50b2c057add16bb2a7388a3ac8d9c47de040b8b6c397a1417ec28fb' },
        { path: 'Qwen3.8-27B-Q6_K-QKV8.gguf', role: 'alternate', bytes: 22732646784, sha256: '6bd5285874c123c3a70d7517af1ae075d1d3bcb3e1da7ca03302434a3df90bb4' },
        { path: 'mmproj-Qwen3.8-27B-F16.gguf', role: 'projector', bytes: 927607008, sha256: 'cb0a71fe9b84af2552fc6260acf8e9773a29d115c683aba01c72a7ac537b212b' },
      ] },
    // the two models that ship on an estimate alone: the files the R9700 benchmark names. The projector comes only when asked
    { id: 'qwen36-35b-a3b-ud-q5km', name: 'Qwen3.6 35B A3B (UD-Q5_K_M)', kind: 'text', quantization: 'Q5_K_M', contextTokens: 262144, licence: 'Apache-2.0',
      source: hf('unsloth/Qwen3.6-35B-A3B-GGUF', 'a483e9e6cbd595906af30beda3187c2663a1118c'),
      notes: ['A mixture-of-experts model: about 3 billion of its 35 billion parameters are active for each token, so it decodes much faster than a dense model of its size.'],
      files: [
        { path: 'Qwen3.6-35B-A3B-UD-Q5_K_M.gguf', role: 'model', bytes: 26456194016, sha256: 'c13ce26253ea334df472bd8fbd2d6da66d8a41195c17f6fcbf44c4d20ece0932' },
        { path: 'mmproj-F16.gguf', role: 'projector', bytes: 899283680, sha256: '8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f' },
      ] },
    { id: 'gemma4-26b-a4b-ud-q5km', name: 'Gemma 4 26B A4B (UD-Q5_K_M)', kind: 'text', quantization: 'Q5_K_M', contextTokens: 262144, licence: 'Apache-2.0',
      source: hf('unsloth/gemma-4-26B-A4B-it-GGUF', 'c099eb48e663fd284577b04978a94ffccb261841'),
      notes: ['A mixture-of-experts model: about 4 billion of its 26 billion parameters are active for each token, so it decodes much faster than a dense model of its size.'],
      files: [
        { path: 'gemma-4-26B-A4B-it-UD-Q5_K_M.gguf', role: 'model', bytes: 21150365408, sha256: '769d386a69d43782321c1bad04d41d29a2e84b2c06e6a277cd99fd6265ec0e80' },
        { path: 'mmproj-F16.gguf', role: 'projector', bytes: 1193058784, sha256: '418a6d8723067cd712235facbbc5cba6c8fbbd413fc1292d2aace5a027d5a42f' },
      ] },
  ],
  profiles: [
    { id: 'qwen35-4b-32k', name: 'Qwen3.5 4B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'qwen35-4b-q4km', hardware: { minVramGiB: 6 }, settings: settings(32768), notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 3.0, servedWindow: 32768, vramGiB: 3.9,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 142.6 }, { promptTokens: 9558, prefillTokPerSec: 6464, decodeTokPerSec: 141.1 }], notes: [TOOL_CALL, WARM_UP] },
        { ...RTX4080S, at: '2026-11-22', ...OWN, loadSeconds: 6.1, servedWindow: 32768, vramGiB: 3.7,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 138.7 }, { promptTokens: 9558, prefillTokPerSec: 9477.2, decodeTokPerSec: 146.5 }], notes: [TOOL_CALL, WARM_UP] },
      ] },
    { id: 'qwen35-4b-131k', name: 'Qwen3.5 4B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'qwen35-4b-q4km', hardware: { minVramGiB: 9 }, settings: settings(131072), notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 4.5, servedWindow: 131072, vramGiB: 7.3,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 145.7 }, { promptTokens: 9558, prefillTokPerSec: 6263, decodeTokPerSec: 138.7 }], notes: [TOOL_CALL, WARM_UP] },
        { ...RTX4080S, at: '2026-11-22', ...OWN, loadSeconds: 4.5, servedWindow: 131072, vramGiB: 12.7,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 145.5 }, { promptTokens: 9558, prefillTokPerSec: 8942.4, decodeTokPerSec: 130.9 }], notes: [TOOL_CALL, WARM_UP, DESKTOP_4080] },
      ] },
    { id: 'qwen35-4b-262k', name: 'Qwen3.5 4B · 262,144 window', engine: 'llama-cpp-vulkan', model: 'qwen35-4b-q4km', hardware: { minVramGiB: 17 }, settings: settings(262144), notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 4.6, servedWindow: 262144, vramGiB: 11.5,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 145.2 }, { promptTokens: 9558, prefillTokPerSec: 6419.5, decodeTokPerSec: 136.5 }], notes: [TOOL_CALL, WARM_UP] },
        SPILLED_4080(262144, 53.9, 13.9),
      ] },
    { id: 'qwen35-9b-32k', name: 'Qwen3.5 9B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'qwen35-9b-q4km', hardware: { minVramGiB: 8 }, settings: settings(32768), notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 4.5, servedWindow: 32768, vramGiB: 6.2,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 93.3 }, { promptTokens: 9558, prefillTokPerSec: 4016.8, decodeTokPerSec: 90.2 }], notes: [TOOL_CALL, WARM_UP] },
        { ...RTX4080S, at: '2026-11-22', ...OWN, loadSeconds: 4.5, servedWindow: 32768, vramGiB: 6.0,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 92.6 }, { promptTokens: 9558, prefillTokPerSec: 6034.6, decodeTokPerSec: 88.5 }], notes: [TOOL_CALL, WARM_UP] },
      ],
      reported: { ...B70_SYCL, speeds: bench([[512, 2302]], 60.2),
        notes: [TG128, 'The source names the quantisation (Q4_K_M) and the size (5.3 GiB), which match this file; it does not name the repository.', 'Made with the SYCL build on Linux; this profile starts the Vulkan build on Windows.'] } },
    { id: 'qwen35-9b-131k', name: 'Qwen3.5 9B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'qwen35-9b-q4km', hardware: { minVramGiB: 17 }, settings: settings(131072), notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 6, servedWindow: 131072, vramGiB: 9.6,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 89.8 }, { promptTokens: 9558, prefillTokPerSec: 3882.1, decodeTokPerSec: 87.5 }], notes: [TOOL_CALL, WARM_UP] },
        SPILLED_4080(131072, 38.7, 13.3),
      ] },
    { id: 'qwen35-9b-262k', name: 'Qwen3.5 9B · 262,144 window', engine: 'llama-cpp-vulkan', model: 'qwen35-9b-q4km', hardware: { minVramGiB: 17 }, settings: settings(262144), notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 6, servedWindow: 262144, vramGiB: 13.7,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 91.4 }, { promptTokens: 9558, prefillTokPerSec: 3969.4, decodeTokPerSec: 87.8 }], notes: [TOOL_CALL, WARM_UP] },
        SPILLED_4080(262144, 31.3, 13.6),
      ] },
    { id: 'gpt-oss-20b-32k', name: 'gpt-oss 20B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'gpt-oss-20b-q4km', hardware: { minVramGiB: 16 }, settings: settings(32768), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 7.6, servedWindow: 32768, vramGiB: 11.6,
        speeds: [{ promptTokens: 1615, decodeTokPerSec: 181.9 }, { promptTokens: 9556, prefillTokPerSec: 5643.5, decodeTokPerSec: 178.3 }], notes: [TOOL_CALL] } },
    // asked for its maximum, gpt-oss 20B served 131,072: its own limit, so it has no 262,144 profile
    { id: 'gpt-oss-20b-131k', name: 'gpt-oss 20B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'gpt-oss-20b-q4km', hardware: { minVramGiB: 17 }, settings: settings(131072), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 10.6, servedWindow: 131072, vramGiB: 14.2,
        speeds: [{ promptTokens: 1615, decodeTokPerSec: 182.3 }, { promptTokens: 9556, prefillTokPerSec: 5578.8, decodeTokPerSec: 175.2 }],
        notes: [TOOL_CALL, WARM_UP, '131,072 is the model\'s own limit: asked for its maximum, the server gave 131,072.', 'A second run at 131,072 decoded at 185.1 and 173.3 tokens a second at the same two depths.'] } },
    { id: 'gpt-oss-20b-8k', name: 'gpt-oss 20B · 8,192 window', engine: 'llama-cpp-vulkan', model: 'gpt-oss-20b-q4km', hardware: { minVramGiB: 14 }, settings: settings(8192), notes: [ONE_RUN],
      measured: { ...RTX4080S, at: '2026-11-22', ...OWN, loadSeconds: 7.5, servedWindow: 8192, vramGiB: 10.8,
        speeds: [{ promptTokens: 1615, decodeTokPerSec: 176.2 }],
        notes: [TOOL_CALL, 'The card had about 3 GiB in use by the desktop; it stood at 14.1 of 16 GiB with the model loaded.', 'A longer window on this card was not tried.'] } },
    { id: 'qwen38-27b-mtp-32k', name: 'Qwen3.8 27B with MTP · 32,768 window', engine: 'llama-cpp-vulkan', model: 'qwen38-27b-q6k-qkv8', hardware: { minVramGiB: 28 }, settings: { ...settings(32768), speculative: { method: 'mtp' } },
      measured: { ...R9700, at: '2026-11-21', by: 'Proof run G2 of the cockpit plan', build: OWN.build, loadSeconds: 18.1, servedWindow: 32768, vramGiB: 23.8,
        speeds: [{ promptTokens: 1617, prefillTokPerSec: 743.1, decodeTokPerSec: 50.1 }, { promptTokens: 9558, prefillTokPerSec: 790, decodeTokPerSec: 47.7 }],
        notes: ['Without MTP, the plain file with its vision projector decoded at 24.7 and 24.3 tokens a second at the same two depths.', 'A tool call came back correct and a picture was read with the projector (on the run without MTP).', ONE_RUN] } },
    // its 262,144 run went over the 32 GiB card, so 131,072 is its long window and that run sits here, marked spilled;
    // minVramGiB 31, not 32.3 rounded up, since the R9700 it ran on reports 31.9 GiB
    { id: 'qwen38-27b-mtp-131k', name: 'Qwen3.8 27B with MTP · 131,072 window', engine: 'llama-cpp-vulkan', model: 'qwen38-27b-q6k-qkv8', hardware: { minVramGiB: 31 }, settings: { ...settings(131072), speculative: { method: 'mtp' } },
      notes: [ONE_RUN],
      measured: [
        { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 18.1, servedWindow: 131072, vramGiB: 30.8,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 52.3 }, { promptTokens: 9558, prefillTokPerSec: 790.5, decodeTokPerSec: 46.1 }],
          notes: [TOOL_CALL, WARM_UP, 'MTP drafted 266 tokens at the longer prompt and 166 were accepted.'] },
        { ...R9700, at: '2026-11-22', ...OWN, servedWindow: 262144, vramGiB: 31.3, spilled: true,
          speeds: [{ promptTokens: 1617, decodeTokPerSec: 23.2 }, { promptTokens: 9558, decodeTokPerSec: 20 }],
          notes: ['A 262,144 window went over this card (31.3 GiB in use of the R9700\'s 32): part of it ran from system memory, so it decoded slowly. The longer prompt\'s figure was written down as about 20.'] },
      ] },
    // the R9700 benchmark's single-card rows for exactly these files. Gemma was then fetched and measured (the owner:
    // "I've already given my ok to download the local model"), so its estimate sits beside a measured run
    { id: 'qwen36-35b-a3b-32k', name: 'Qwen3.6 35B A3B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'qwen36-35b-a3b-ud-q5km', hardware: { minVramGiB: 28 }, settings: settings(32768), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 15.1, servedWindow: 32768, vramGiB: 25.5,
        speeds: [{ promptTokens: 1617, decodeTokPerSec: 123.2 }, { promptTokens: 9558, prefillTokPerSec: 4474.1, decodeTokPerSec: 117.7 }],
        notes: [TOOL_CALL, WARM_UP, 'On its first start after the download the first request failed with nothing in the server\'s log; a second start ran every request.'] },
      reported: { ...R9700_ROCM, speeds: bench([[512, 2653.96], [1024, 2562.32], [2048, 2477.7], [4096, 2369.2], [8192, 2210.13], [16384, 1977.61], [32768, 1636.86]], 77.25), notes: [TG128, ROCM_NOT_VULKAN] } },
    { id: 'qwen36-35b-a3b-131k', name: 'Qwen3.6 35B A3B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'qwen36-35b-a3b-ud-q5km', hardware: { minVramGiB: 29 }, settings: settings(131072), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 21.1, servedWindow: 131072, vramGiB: 27.5,
        speeds: [{ promptTokens: 1617, decodeTokPerSec: 125 }, { promptTokens: 9558, prefillTokPerSec: 4365.7, decodeTokPerSec: 116.8 }], notes: [TOOL_CALL, WARM_UP] } },
    // minVramGiB 31, not 31.6 rounded up, since the R9700 it ran on reports 31.9 GiB
    { id: 'qwen36-35b-a3b-262k', name: 'Qwen3.6 35B A3B · 262,144 window', engine: 'llama-cpp-vulkan', model: 'qwen36-35b-a3b-ud-q5km', hardware: { minVramGiB: 31 }, settings: settings(262144), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 21.1, servedWindow: 262144, vramGiB: 30.1,
        speeds: [{ promptTokens: 1617, decodeTokPerSec: 124.2 }, { promptTokens: 9558, prefillTokPerSec: 4399.2, decodeTokPerSec: 118.6 }],
        notes: [WARM_UP, 'No tool call came back on this run: the answer ran out of its token allowance while the model was still reasoning. At 32,768 and 131,072 a tool call came back correct.'] } },
    { id: 'gemma4-26b-a4b-32k', name: 'Gemma 4 26B A4B · 32,768 window', engine: 'llama-cpp-vulkan', model: 'gemma4-26b-a4b-ud-q5km', hardware: { minVramGiB: 24 }, settings: settings(32768), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 12.1, servedWindow: 32768, vramGiB: 21.2,
        speeds: [{ promptTokens: 1619, decodeTokPerSec: 105.4 }, { promptTokens: 9560, prefillTokPerSec: 2828, decodeTokPerSec: 100.9 }],
        notes: [TOOL_CALL, WARM_UP, 'The first load from disk took 19.6 s. On that first start the first request failed with nothing in the server\'s log; a second start ran every request.'] },
      reported: { ...R9700_ROCM, speeds: bench([[512, 3079.41], [1024, 3003.94], [2048, 2795.09], [4096, 2667.01], [8192, 2463.88], [16384, 2173.67], [32768, 1781.85]], 74.26), notes: [TG128, ROCM_NOT_VULKAN] } },
    { id: 'gemma4-26b-a4b-131k', name: 'Gemma 4 26B A4B · 131,072 window', engine: 'llama-cpp-vulkan', model: 'gemma4-26b-a4b-ud-q5km', hardware: { minVramGiB: 25 }, settings: settings(131072), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 16.6, servedWindow: 131072, vramGiB: 23.3,
        speeds: [{ promptTokens: 1619, decodeTokPerSec: 108.7 }, { promptTokens: 9560, prefillTokPerSec: 2760.7, decodeTokPerSec: 103.6 }], notes: [TOOL_CALL, WARM_UP] } },
    { id: 'gemma4-26b-a4b-262k', name: 'Gemma 4 26B A4B · 262,144 window', engine: 'llama-cpp-vulkan', model: 'gemma4-26b-a4b-ud-q5km', hardware: { minVramGiB: 28 }, settings: settings(262144), notes: [ONE_RUN],
      measured: { ...R9700, at: '2026-11-22', ...OWN, loadSeconds: 16.6, servedWindow: 262144, vramGiB: 25.9,
        speeds: [{ promptTokens: 1619, decodeTokPerSec: 106 }, { promptTokens: 9560, prefillTokPerSec: 2768.9, decodeTokPerSec: 103.4 }], notes: [TOOL_CALL, WARM_UP] } },
  ],
};
