# Third-party notices

## Lattice Aspect

The source code is covered by the GNU Affero General Public License, version 3 only, with the following additional
permission. See [LICENSE](LICENSE) for the full text.

Additional permission under GNU AGPL version 3 section 7

If you modify this Program, or any covered work, by linking or combining it with the Claude Agent SDK (the package
@anthropic-ai/claude-agent-sdk, or a later version of that library made available by its publisher), the licensors
of this Program grant you additional permission to convey the resulting work. The Claude Agent SDK is not part of
this Program and stays under its publisher's own terms, which this permission does not change. Corresponding Source
for a non-source form of such a combination must include the source code of this Program, and need not include the
source code of the Claude Agent SDK.

Lattice Aspect™ and the Lattice Aspect emblem are trademarks of the Lattice Aspect Authors. The licence above covers the
software, every copy of it. It does not grant any right to use the Lattice Aspect name or emblem, except to say truthfully
that your work is based on Lattice Aspect.

## Unified Agent System dependencies (2026-10-09)

Pinned unmodified runtime dependencies: @anthropic-ai/claude-agent-sdk 0.3.285, @anthropic-ai/sdk 0.132.1,
@modelcontextprotocol/sdk 1.32.3 and zod 4.6.7. Existing application schemas use zod/v3 compatibility exports.
The standalone Windows package includes the JavaScript Agent SDK. It excludes the SDK's optional Claude Code
platform packages. Lattice Aspect uses the copy of Claude Code the user installs separately.
The Agent SDK license states: "© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements
outlined here: https://code.claude.com/docs/en/legal-and-compliance." It is not labeled MIT here. SDK activation
is separately gated by its authentication/product-use terms; no new paid use was enabled.
The Anthropic API SDK, MCP SDK and Zod are MIT (Anthropic PBC; Anthropic PBC 2024; Colin McDonnell 2025).
Exact upstream license texts are retained in the installed dependencies. Libraries are called through supported interfaces; the native tool/model loops are not copied or modified.

## Existing notices

Lattice Aspect's npm dependencies keep their own licences (see `package-lock.json` and each package). This file covers code
adapted from other repositories into this one, and the Canvas's renderer, whose copyright notices are repeated here
because the minified bundle drops them.

## @xyflow/react (the Canvas, 2026-10-04)

- Package: `@xyflow/react` 12.12.0, pinned exactly in `package.json` and `package-lock.json`; with it `@xyflow/system`
  0.0.83, `classcat` 5.0.5 and `zustand` 4.5.7 (MIT), and `d3-drag`, `d3-zoom`, `d3-selection`, `d3-transition`,
  `d3-interpolate`, `d3-color`, `d3-dispatch`, `d3-timer` (ISC) and `d3-ease` (BSD-3-Clause).
- Used as a library only, its open-source core: the Canvas draws its own cards and lines (`client/src/canvas/`). No
  React Flow Pro code or Orgtree UI code is used; the Orgtree-style dotted, connectable canvas is a pattern, implemented
  independently.
- The small "React Flow" link the library can draw in a corner is turned off (`proOptions.hideAttribution`), because a
  link that navigates away does not belong in the app window; the credit is kept here instead.

```text
@xyflow/react, @xyflow/system — MIT License
Copyright (c) 2019-2025 webkid GmbH

classcat — MIT License, Copyright © Jorge Bucaran <https://jorgebucaran.com>
zustand — MIT License, Copyright (c) 2019 Paul Henschel

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

```text
d3-drag, d3-zoom, d3-selection, d3-transition, d3-interpolate, d3-dispatch, d3-timer — ISC License
Copyright 2010-2021 Mike Bostock
d3-color — ISC License
Copyright 2010-2022 Mike Bostock

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby
granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

```text
d3-ease — BSD 3-Clause License
Copyright 2010-2021 Mike Bostock
Copyright 2001 Robert Penner
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the
following conditions are met:
* Redistributions of source code must retain the above copyright notice, this list of conditions and the following
  disclaimer.
* Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following
  disclaimer in the documentation and/or other materials provided with the distribution.
* Neither the name of the author nor the names of contributors may be used to endorse or promote products derived from
  this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES,
INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF
THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## The spatial workspace (2026-10-08)

All pinned exactly in `package.json` and `package-lock.json`, used as libraries, unmodified:

- Docking: `dockview-react` 8.3.1 with `dockview-core` 8.4.1 (MIT). Only the open-source core is used; none of
  Dockview's paid features (layout history, smart guides, edge groups, drag-and-drop compass) are used or needed.
- Terminal: `@xterm/xterm` 6.0.0 and `@xterm/addon-fit` 0.11.0 (MIT) in the page; `node-pty` 1.1.0 (MIT) in the service,
  which ships Microsoft's ConPTY (`conpty.dll`, `OpenConsole.exe` 1.23.251008001, from Windows Terminal, MIT) and
  winpty (MIT; not used on this Windows build); `ws` 8.21.3 (MIT) for the terminal socket.
- Editor: `@codemirror/state` 6.7.5, `view` 6.43.12, `commands` 6.11.0, `language` 6.12.4, `search` 6.7.2,
  `autocomplete` 6.20.3, `lang-markdown` 6.5.2, `lang-javascript` 6.2.5, `lang-json` 6.0.2, `lang-css` 6.3.1,
  `lang-html` 6.4.12, `lang-python` 6.2.1; `@lezer/highlight` 1.2.3, `common` 1.5.2, `lr` 1.4.10, `markdown` 1.7.2;
  `style-mod`, `w3c-keyname`, `crelt`, `@marijn/find-cluster-break` (all MIT, Marijn Haverbeke and others).

```text
dockview-core, dockview-react — MIT License, Copyright (c) 2021 mathuo
@xterm/xterm — MIT License
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)
@xterm/addon-fit — MIT License, Copyright (c) 2019, The xterm.js authors
node-pty — MIT License
Copyright (c) 2012-2015, Christopher Jeffrey (https://github.com/chjj/)
Copyright (c) 2016, Daniel Imms (http://www.growingwiththeweb.com)
ConPTY (conpty.dll, OpenConsole.exe, from Windows Terminal) — MIT License, Copyright (c) Microsoft Corporation
winpty — MIT License, Copyright (c) 2011-2016 Ryan Prichard
ws — MIT License
Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com>
Copyright (c) 2013 Arnout Kazemier and contributors
Copyright (c) 2016 Luigi Pinca and contributors
CodeMirror (@codemirror/*) — MIT License, Copyright (C) 2018-2021 by Marijn Haverbeke <marijn@haverbeke.berlin> and others
Lezer (@lezer/*), style-mod, w3c-keyname, crelt, @marijn/find-cluster-break — MIT License,
Copyright (C) 2018 by Marijn Haverbeke <marijn@haverbeke.berlin> and others

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## Bundled UI fonts (@fontsource-variable/*, SIL OFL-1.1)

- Packages, resolved to `5.3.0` in `package-lock.json` and bundled unmodified into the client build as self-hosted
  variable fonts via Fontsource (`https://github.com/fontsource/font-files`):
  - `@fontsource-variable/inter` 5.3.0 (`https://fontsource.org/fonts/inter`, upstream `https://github.com/rsms/inter`) — SIL Open Font License 1.1 (`OFL-1.1`).
  - `@fontsource-variable/jetbrains-mono` 5.3.0 (`https://fontsource.org/fonts/jetbrains-mono`, upstream `https://github.com/JetBrains/JetBrainsMono`) — SIL Open Font License 1.1 (`OFL-1.1`).
  - `@fontsource-variable/outfit` 5.3.0 (`https://fontsource.org/fonts/outfit`, upstream `https://github.com/Outfitio/Outfit-Fonts`) — SIL Open Font License 1.1 (`OFL-1.1`).
- The fonts are redistributed unmodified as part of the application UI, never sold by themselves, and no Reserved Font
  Name is used on any modified font. Each package's upstream `LICENSE` file is also retained in `node_modules`.

```text
@fontsource-variable/inter 5.3.0:
Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) Inter-Italic[opsz,wght].ttf: Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)

@fontsource-variable/jetbrains-mono 5.3.0:
Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) JetBrainsMono-Italic[wght].ttf: Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)

@fontsource-variable/outfit 5.3.0:
Copyright 2021 The Outfit Project Authors (https://github.com/Outfitio/Outfit-Fonts)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## Rust crates in `native/lattice-process-broker` (Win32 custody broker, 2026-12-02)

- Pinned in `native/lattice-process-broker/Cargo.toml` and `native/lattice-process-broker/Cargo.lock`, audited offline by
  `scripts/licences.mjs` against the repository's unchanged allow-list, and linked into `lattice-process-broker.exe`
  (staged outside `app.asar` in `native-bin/` when built):
  - `tinyjson` 2.5.1 — MIT License, Copyright (c) 2019 rhysd (`https://github.com/rhysd/tinyjson`).
  - `windows-sys` 0.101.0 — MIT OR Apache-2.0, Copyright (c) Microsoft Corporation (`https://github.com/microsoft/windows-rs`).
  - `windows-link` 0.101.0 — MIT OR Apache-2.0, Copyright (c) Microsoft Corporation (`https://github.com/microsoft/windows-rs`).

## pdf.js and its data files (the Media panel's PDFs, 2026-10-27)

- Package: `pdfjs-dist` 6.4.299, pinned exactly in `package.json` and `package-lock.json`, used unmodified as a library:
  the modern build where the browser has what it needs, the legacy build otherwise (`client/src/panels/preview/pdf.ts`).
  Apache License 2.0, Copyright Mozilla Foundation; the full text ships with the build as `pdfjs/LICENSE` (the bundled
  script loses its notice) and is `node_modules/pdfjs-dist/LICENSE` in the source.
- Its data files are copied unmodified into the build under `pdfjs/` with each one's licence file beside it
  (`client/vite.config.ts`): Adobe's character maps (`cmaps/`, BSD-3-Clause, Copyright 1990-2009 Adobe Systems
  Incorporated); the standard fonts (`standard_fonts/`: Foxit's from PDFium, BSD-3-Clause, and Liberation Sans, GPL v2
  with the font exception, Red Hat); the image decoders (`wasm/`: OpenJPEG, BSD-2-Clause; PDFium's JBIG2 decoder,
  BSD-3-Clause; qcms, MIT, Mozilla and Marti Maria; Mozilla's builds of them under Apache 2.0, BSD-2-Clause and MIT);
  a colour profile (`iccs/`, CC0). pdf.js's scripting engine (`quickjs-eval`) is left out: no PDF's scripts run.
- `@napi-rs/canvas` 1.0.13 (MIT) comes with `pdfjs-dist` as an optional dependency for rendering in Node. Lattice Aspect
  installs it but does not use it.
- The 3D preview uses three.js (MIT, already a dependency): its `OrbitControls` and the copy of fflate 0.8.2 (MIT, Arjun
  Barrett) that three.js ships, for reading 3MF packages. The STL and 3MF readers are Lattice Aspect's own.

## sherpa-onnx (Voice talk's ears, 2026-11-17)

- Packages: `sherpa-onnx-node` 2.0.1 with its Windows binary package `sherpa-onnx-win-x64` 2.0.1, pinned exactly in
  `package.json` and `package-lock.json`, used unmodified as a library (`server/voice/talk/ears-sherpa.ts`). Apache
  License 2.0, the k2-fsa/sherpa-onnx authors (https://github.com/k2-fsa/sherpa-onnx; the npm packages carry no licence
  file, the licence is the repository's `LICENSE`). The other platforms' binary packages are optional dependencies npm skips on
  Windows. The binary package ships ONNX Runtime (`onnxruntime.dll`, `onnxruntime_providers_shared.dll`; MIT, Copyright
  Microsoft Corporation) beside the addon.
- Loaded on the ears' own worker thread when a talk call starts, and in-process when Kokoro-82M is used for speech
  synthesis (moving Kokoro onto its own worker thread is tracked as a post-landing follow-up); never loaded at the
  service's start or with the Voice talk module off.
- No model is bundled. The owner downloads and names in Settings the voice-activity model (Silero VAD,
  `silero_vad.onnx`, MIT, Silero Team), the speech-recognition model (NVIDIA's Parakeet TDT 0.6B v2 as converted to
  int8 ONNX by k2-fsa; NVIDIA publishes the model under CC-BY-4.0), and optionally the local CPU voice model
  (Kokoro-82M, below), from the k2-fsa/sherpa-onnx releases; each keeps its own licence where it is kept.

## Kokoro-82M and Lattice Aspect's English tech lexicon (Voice talk's local CPU voice, 2026-11-27)

- Model archive (downloaded by the user on press, never bundled in this repository):
  `kokoro-multi-lang-v1_0.tar.bz2` (349,886,476 bytes, SHA-256
  `60703707bc05ccd48d60e1eb723f38b07d6e474795a0b6a588d7220400e0f7a4`) from the `tts-models` release of
  https://github.com/k2-fsa/sherpa-onnx (`k2-fsa/sherpa-onnx`, Apache License 2.0), packaging the Kokoro-82M v1.0
  weights (`model.onnx`, `voices.bin`, `tokens.txt`) from https://huggingface.co/hexgrad/Kokoro-82M (Apache License
  2.0, Copyright hexgrad) and the English pronunciation lexicons (`lexicon-us-en.txt`, `lexicon-gb-en.txt`, Apache
  License 2.0 as distributed by k2-fsa/sherpa-onnx).
- Other files remaining in the unpacked archive folder (distributed under the same Apache License 2.0 release from
  `k2-fsa/sherpa-onnx`, unused by Lattice Aspect's English pipeline): `lexicon-zh.txt`, `dict/` (jieba Chinese word
  segmentation dictionary, MIT upstream in `fxsjy/jieba`), and `*.fst` (`date-zh.fst`, `number-zh.fst`, `phone-zh.fst`,
  Chinese text normalization rules).
- Excluded on purpose: the archive's `espeak-ng-data/` directory (GPL-3.0) is deleted during unpack before the folder
  is moved into place (`server/voice/setup-download.ts`), and `KokoroEngine` always passes `dataDir: ''` to
  `sherpa-onnx-node` (`server/voice/talk/speech/kokoro.ts`), so no GPL-3.0 code or data is kept on disk or loaded.
- Added lexicon file (authored in this repository): `server/voice/talk/speech/kokoro-tech-lexicon.ts` (written to
  `lexicon-tech-en.txt` beside `lexicon-us-en.txt` on download) is 100% original pronunciation data authored directly
  for Lattice Aspect under the repository's own licence, mapping English/technical words onto Kokoro-82M's
  114-symbol `tokens.txt` inventory. Zero entries were copied from `misaki` or `espeak-ng`.
- Supplemental English pronouncing dictionary (CMUdict, BSD-2-Clause, added 2026-11-28):
  `server/voice/talk/speech/kokoro-cmudict-en.txt` (1,914,205 bytes UTF-8 plain text; 71,874 US English entries absent
  from Kokoro's base US/GB lexicons, including regular English inflections such as `created`, `opened`, `opens`,
  `explained`, `mentioned`, `copied`, `denied`, `queried`) is derived from the Carnegie Mellon Pronouncing Dictionary
  (`https://github.com/cmusphinx/cmudict`, pinned commit `74790861f652b15e4ac49015a90074ad62a27690`, 2025-10-24), mapped
  from ARPABET onto Kokoro-82M's 114-symbol `tokens.txt` inventory.

```text
CMUdict (cmusphinx/cmudict) — BSD 2-Clause License
Copyright (C) 1993-2015 Carnegie Mellon University. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
   The contents of this file are deemed to be source code.

2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in
   the documentation and/or other materials provided with the
   distribution.

This work was supported in part by funding from the Defense Advanced
Research Projects Agency, the Office of Naval Research and the National
Science Foundation of the United States of America, and by member
companies of the Carnegie Mellon Sphinx Speech Consortium. We acknowledge
the contributions of many volunteers to the expansion and improvement of
this dictionary.

THIS SOFTWARE IS PROVIDED BY CARNEGIE MELLON UNIVERSITY ``AS IS'' AND
ANY EXPRESSED OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO,
THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
PURPOSE ARE DISCLAIMED.  IN NO EVENT SHALL CARNEGIE MELLON UNIVERSITY
NOR ITS EMPLOYEES BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## js-libp2p and Yjs (Shared projects, 2026-11-22)

- Packages, pinned exactly in `package.json` and `package-lock.json` and to be used unmodified as libraries
  (`docs/collab/ARCHITECTURE.md`, decisions 11 and 13): `libp2p` 3.5.1 with `@libp2p/tcp` 11.0.32, `websockets` 10.1.25,
  `noise` 17.0.7, `yamux` 8.0.7, `mdns` 12.0.36, `identify` 4.1.18, `circuit-relay-v2` 4.2.17, `dcutr` 3.0.32, `ping`
  3.1.17, `crypto` 5.2.0, `peer-id` 6.0.18 and `@multiformats/multiaddr` 13.0.3 (each Apache-2.0 OR MIT, Protocol Labs
  and the libp2p authors); `yjs` 13.6.33, `y-protocols` 1.0.7, `y-codemirror.next` 0.3.6 and `lib0` 0.2.119 (MIT, Kevin
  Jahns).
- With them, 80 packages they depend on: 45 more under Apache-2.0 OR MIT (the `@libp2p/*` internals, `it-*`,
  `uint8arrays`, `multiformats`, `datastore-core` and the like), 32 under MIT (among them `@noble/curves` and
  `@noble/ciphers`, `multicast-dns`, `dns-packet`, `p-queue`) and 3 under Apache-2.0 (`@chainsafe/as-chacha20poly1305`,
  `@chainsafe/as-sha256`, `cborg`). All 97 pass `scripts/licences.mjs`; none is beyond the plain permissive set, so none
  needs a notice of its own here. Most `@libp2p/*` packages and their helpers carry no licence file; they are used under
  MIT, whose text is at the end of this file ("Packages that carry no licence file").
- Loaded by the Shared projects engine process (the libp2p packages) and by the engine and the page (the Yjs packages),
  only while the `collaboration` module is on. They ship in the
  desktop installer and come with `npm ci` in a checkout.
- The self-hosted relay service (`services/collab-relay/`, its own `package.json` and `package-lock.json`, never started by
  the app) uses the same libp2p packages at the same versions, without `dcutr` and `mdns` and with `@libp2p/interface`
  3.4.0 (Apache-2.0 OR MIT); its lockfile holds 97 runtime packages (66 Apache-2.0 OR MIT, 28 MIT, 3 Apache-2.0), with
  overrides pinning `multiformats` 14.0.5, `ws` 8.21.3 and `netmask` 2.1.1. `scripts/licences.mjs` does not read that
  folder. Its Docker Compose deployment runs the images `node:22.20.0-alpine` (Node.js, MIT), `caddy:2.8.4-alpine`
  (Apache-2.0) and `coturn/coturn:4.6.3` (BSD-3-Clause), pinned by digest, used unmodified and not redistributed by this
  repository. Inventory: `docs/collab/RELEASE-NOTES.md`, "Dependency inventory".

## Orgtree

- Source: https://github.com/Maurdekye/orgtree, revision `c7b4fc628f0566870942c02103e96c493ccc48ad` (pinned; inspected
  read-only on 2026-10-04).
- Licence: MIT (below). Orgtree's own notices also credit claude-orgtree (V1) under the same MIT notice.
- Only the files below carry adapted code. Other ideas taken from Orgtree are patterns implemented independently; they
  are listed with their upstream paths in `docs/ORGTREE-INTEGRATION.md`.

| Lattice Aspect file | Upstream path | What was adapted | Local changes |
| --- | --- | --- | --- |
| `server/orchestration/fair-slots.ts` | `engine/backend/orgtree/turnslots.py` | The fair slot scheduler: FIFO per key, round robin across keys from the key served last, a live limit that never preempts, cancellation before admission, and handing on a slot granted and cancelled at once | TypeScript with promises and AbortSignal instead of a condition variable; `tryAcquire` for sends that must not queue or overtake; release closures that work once; waiter positions; keys are projects instead of organisations; default limit 4 instead of 16 |
| `server/__tests__/fair-slots.test.ts` | `tests/test_turnslots.py` | The admission-order harness, its FIFO and fairness cases and expected orders, and the two deliberately broken schedulers (newest first, key-blind) the checks must catch | Vitest; promise-driven instead of threads; extra cases for `tryAcquire`, release-once and positions |
| `server/orchestration/attention.ts` (vocabularies only) | `engine/backend/orgtree/failfix.py`, `failclass.py` | Claude Code's typed API error codes, Codex error codes, and limit and sign-in wording, with the rule that a typed code is never overridden by wording | Grouped as limit and sign-in sets; wording reduced to regular expressions |

```text
MIT License

Copyright (c) 2026 Maurdekye

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Hermes Live Voice (the voice worker, 2026-11-02)

- Source: https://github.com/Synero/hermes-live-voice, vendored at `vendor/hermes-live-voice/` from pull request #29's
  head `eab17c32ac8e352a1a3ba2ff426819d7afcfeb3b` (on upstream `main` `8bcddd53`), plus Lattice Aspect's own local patches in
  `vendor/hermes-live-voice/patches/` (nothing is posted upstream). Provenance and patch list:
  `vendor/hermes-live-voice/VENDOR.md`.
- Licence: MIT, Copyright (c) 2026 Synero (`vendor/hermes-live-voice/LICENSE`). Its `NOTICE.md` is kept unchanged.
- It bundles parts of hermes-talk (https://github.com/TheSmokeDev/hermes-talk, MIT, TheSmokeDev and contributors) in
  `vendor/hermes-live-voice/dashboard/talk_vendor/`, with their upstream headers.
- Lattice Aspect runs only its headless session worker (`dashboard/headless_stdio.py`) with Hermes's own Python. The Desktop
  renderer (`desktop/plugin.js`) is kept unchanged as reference for its tests and is never loaded.

## OpenQuota and TaskbarQuota (live usage readings, 2026-11-10)

- Sources: OpenQuota, https://github.com/deviffyy/openquota (Rust and Tauri, MIT), and TaskbarQuota,
  https://github.com/zioder/TaskbarQuota (C# and WinUI 3, MIT), each repository's `main` as read on 2026-11-10 through a
  web fetcher.
- What was taken: the method only. Where Claude Code, Codex and the Grok CLI keep their sign-in, the field the token is
  in, each provider's usage address, the headers it expects and the names of the fields in its answer. These facts are
  written as data in `server/platform/signin/specs.ts` and read by Lattice Aspect's own parsers in
  `server/platform/signin/readers.ts`.
- No code was copied from either app, so neither licence text is reproduced here; the credit is for the method.
- Left out on purpose: both apps renew a lapsed sign-in and OpenQuota writes the renewed one back into the tool's file;
  OpenQuota and TaskbarQuota send copied client headers (a Claude Code User-Agent, the Grok CLI's version headers);
  OpenQuota calls a Codex address that spends a reset credit; both read browser cookies and other apps' encrypted stores.
  Lattice Aspect does none of these (`server/platform/signin/core.ts`), with the exceptions of 2026-11-12 below.
- Taken again on 2026-11-12 (evening), from OpenQuota's source as fetched that day (`src-tauri/src/providers/grok`,
  `cursor`, `antigravity` and `credential_store.rs`, and `docs/providers/`), as an approach only, reimplemented in
  TypeScript (`server/platform/signin/specs.ts`, `readers.ts`, `core.ts`, `stores.ts`): where the Grok CLI, Cursor and
  Antigravity keep their sign-in (any entry's `key` in Grok's `auth.json`; the `cursorAuth/accessToken` row of Cursor's
  `state.vscdb`; the Windows generic credential `gemini:antigravity`, go-keyring's wrapping included), each provider's
  usage address, the headers it sends, the names of the fields in each answer, and how the answers map to pools.
  Reading Cursor's database (read-only) and Antigravity's credential are the two other stores this app now reads, both
  under the owner's rule of 2026-11-10 (`AGENTS.md` rule 3's exception). For Antigravity the request carries the
  User-Agent `antigravity`, as OpenQuota sends it. Still left out: every token renewal (for Antigravity OpenQuota embeds
  Google's client secret), writing anything back, Cursor's cookie-based dashboard reads, and Antigravity's fallback routes.
- Facts about Antigravity's quota answer, read on 2026-11-24 from two more open tools' public files, with no code
  taken: antigravity-panel (https://github.com/n2ns/antigravity-panel, `docs/QUOTA_DATA_MODEL.md`) and cockpit-tools
  (https://github.com/jlcodes99/cockpit-tools, `src/utils/antigravityQuotaWindows.json`): the bucket ids of the pools
  Gemini 4 Argon and Gemini 4 Carbon have, and the bucket fields `window`, `disabled` and `remainingAmount`
  (`server/platform/signin/readers.ts`, `parseAntigravityUsage`).
- Facts about the same route, read on 2026-11-24 from CC Switch's public files (https://github.com/farion1231/cc-switch,
  `src-tauri/src/services/agy_account/quota.rs` and `subscription_agy.rs`, their comments and test samples), with no
  code taken: that Google answers this route by the User-Agent and leaves the Gemini group out unless it carries
  `antigravity/cli/<version>`, that the daily host is the one agy's own usage is counted on, the names of the groups, and
  that agy answers `/usage` in a print run. What this app does with them is its own: its name first, agy's client mark
  after it with the version agy reported here (`server/platform/signin/core.ts`, `clientMark`).

## Beautiful UI (the managed conversation's turn, 2026-11-30)

- Source: https://github.com/slev12397/beautiful-ui, its `ThinkingState`, `ToolChips`, `ChatComposer` and `StatusPill`
  components as read on 2026-11-30.
- Licence: MIT, Copyright (c) 2026 Shane Levine (below).
- What was adapted: the anatomy and the motion of its ThinkingState, ToolChips and ChatComposer primitives, rebuilt in
  Lattice Aspect's own React and CSS (`client/src/agents/TurnParts.tsx`, `client/src/agents/turn.css`): a header button
  that opens and closes an agent's trace, a shimmer across the header's title while it works settling to a quiet title,
  the trace opening and closing by animating `grid-template-rows` from 0fr to 1fr with opacity on
  `cubic-bezier(0.23, 1, 0.32, 1)`, rows arriving with a short staggered rise, a chevron that turns, a row of small chips
  summing up the calls, the composer as one card with a borderless field, and a send key that presses in slightly; a
  status pill with a leading dot for the agent's state.
- What changed: Beautiful UI's components are scripted demos (timers and fixed content); here everything is driven by the
  real transcript (`client/src/agents/steps.ts`). The look is the theme's (the bridge names of `docs/THEMES.md`), with the
  workspace's glass and accent.
- Not taken: its stylesheet, colours, Tailwind classes, icons, sounds and packages. No file of it is in this repository.
- Its harness thread and ToolChips, again for the managed conversation (2026-12-01, `docs/UI-STANDARD.md`,
  "An agent's turn"), as read in its `ToolChips`, `ThinkingState`, `ChatComposer` and `PromptBar` primitives and its
  `IceCreamHarness` site component: the run of tool work as one quiet header line with a turning chevron ("4 tool calls,
  2 messages"); rows of a kind icon, a medium-weight sentence label and a chip in a recessed field; the icon crossfading to
  a chevron on hover; a row opening to a few detail lines behind a thin left rule; file chips under a hairline with added
  and removed counts, "+N more", and a diff previewed in a popover on hover or focus; the thread as a 720px reading column
  with the person's message as a soft bubble at the right; the composer floating over the thread with a fade above it and
  the thread padded by its measured height. Rebuilt in `client/src/agents/work.ts`, `steps.ts`, `TurnParts.tsx` and
  `turn.css`. What changed: its rows, chips and diffs are scripted; here every label, chip, count, line and time comes
  from the agent's recorded events, a figure the record does not hold is left out, and the person's message keeps its
  time, records and controls. Not taken: its Tailwind classes, colours, SVG icons and timers. No file of it is in this
  repository.
- Its foundation and atoms, across the app (UI package 1, 2026-11-30; `docs/UI-STANDARD.md`): from its `globals.css`
  foundation and its `Button`, `StatusPill`, `Switch`, `SegmentedControl`, `ProgressRing` and `Shimmer` atoms, as read
  on 2026-11-30, the standard was adapted into `client/src/styles/ide-refine.css` and `client/src/ui/` (`ProgressRing`,
  `Skeleton`): the house easing `cubic-bezier(0.23, 1, 0.32, 1)` and its durations by purpose (hover, press, toggle,
  expand, a short entrance with no exit), the press squash (0.96, 0.94 for icon keys), a 1px lit top edge on filled keys,
  disabled as half opacity with no response, the dot-in-pill status grammar, tabular numerals on figures, the switch's
  40 by 24 track with a 20px thumb, the segmented control's well and raised thumb, a thin spinner ring, a progress ring
  whose dash offset eases, the text shimmer and a skeleton sweep, and a centred empty state that steps by colour rather
  than weight. Rewritten in plain CSS and React on the theme's bridge names; its colours, fonts, corner scale, page
  hatch, sounds, Tailwind and class names are not taken, and no file of it is in this repository.
- Its GlideMenu, Search and SidebarNav primitives, across the app (UI package 2, 2026-11-30; `docs/UI-STANDARD.md`), as
  described in our inventory: the anatomy and motion of
  GlideMenu (one highlight layer per list, behind its rows, gliding by top and height over 220ms on the house curve and
  fading over 150ms, moved by keyboard focus as well as the pointer), rewritten as `client/src/ui/glide.ts` and used by
  the shared menu, the command palette, the navigation's places, Settings' categories and the session pickers; Search's
  behaviour (a results area that keeps its height, "nothing found" only from three letters, the matched words in the main
  colour at weight 600), rewritten as `client/src/ui/search.tsx`; the menu row anatomy shared by GlideMenu, SidebarNav
  and PromptBar's menus (one row height, a faint icon at one size, a medium-weight label, a faint right-aligned hint);
  and its short pop-in for overlays, which the new styled tooltips (`client/src/ui/tooltip.ts`) use. SidebarNav's
  collapse by clipping one fixed-width tree was read but not built (the navigation rail draws a different tree when
  collapsed; `docs/UI-STANDARD.md`, "Not yet standard"). Rewritten in plain CSS and React on the theme's bridge names; no
  file of it is in this repository.
- Its TextRow atom and its TaskRows, RecordsTable and FilterTable primitives, across the app (UI package 3, 2026-11-30;
  `docs/UI-STANDARD.md`, "Rows by kind" and "Tables"), as described in our inventory (`docs/research/beautiful-ui-inventory.md`,
  sections 1, 3 and 4): TextRow's label-left, value-right row at a 44px minimum with hairlines between rows; TaskRows'
  row anatomy (one height, a fixed leading slot, a medium-weight label that clips, a quiet figure with even digits); the
  table anatomy of RecordsTable and FilterTable (a faint medium-weight head at the smallest size that stays put where the
  table scrolls, 10px by 12px cells, hairlines between rows, a row hover on the house curve, figures right-aligned,
  a selected row tinted from the accent); and RecordsTable's selection affordance (a row's box quiet until the row is
  reached or any row is chosen, a head box with a mixed state, the chosen row tinted). Written as rules in
  `client/src/styles/ide-refine.css` laid over the app's existing row and table classes, and a callback-ref form of the
  glide (`useGlideRef`, `client/src/ui/glide.ts`). Not taken: FilterTable's vertical cell rules and its row-by-row
  collapse animation, RecordsTable's spreadsheet features (column popovers, resizing, sticky first column, the
  calculating cells), their colours and class names. No file of it is in this repository.
- Its ApprovalCard and RecommendationCard primitives, its EntityChip and ValuePill atoms and its TaskRows status ring,
  for the cards an agent asks or proposes with (slice 2 of the agent-work experience, 2026-12-01,
  `docs/UI-STANDARD.md`, "Decisions and questions"), as read in `ApprovalCard`, `RecommendationCard`, `EntityChip`,
  `ValuePill`, `Button` and `TaskRows` and described in our inventory (`docs/research/beautiful-ui-inventory.md`,
  sections 3 and 4): the question as the card's heading; options as full-width rows whose mark is a ring that fills (a
  rounded square with a tick where several may be chosen), the fill step on hover and a slight squash on press; a free
  answer as one more row ("Something else…"); one question at a time with a foot of a rolling "1/3" counter between
  Previous and Next at the left and Skip and Continue at the right, a single-choice pick moving on by itself after a beat,
  and the card's height easing between questions; a recommendation as a question heading over one sentence with the named
  thing as a monogram chip and the key value as a tinted pill, and a foot with a three-bar meter and its words at the left
  and Alternatives and the primary action at the right, Alternatives opening the other options as rows and a pick
  promoting one to the recommendation; a step's number in a small ring. Rebuilt in plain React and CSS in
  `client/src/agents/components/` (`QuestionCard.tsx`, `ChoiceRows.tsx`, `RequestFace.tsx`, `RequestCard.tsx`,
  `PlanReviewCard.tsx`, `ModelChoiceFace.tsx`, `AppActionCard.tsx`, `components.css`) and `client/src/ui/`
  (`EntityChip.tsx`, `ValuePill.tsx`, `Meter.tsx`, `StepRing.tsx`, `motion.ts`, rules in `styles/ide-refine.css`). What
  changed: their content and timers are scripted; here every heading, option, figure, judgement and press is the record's
  and keeps the app's own rules (what is sent, who approves what, what waits for a press); the meter draws only a fit
  judgement the card already holds; every question and candidate stays in the page. Not taken: the close mark, the sent
  pill and Start over, the stack's sliding transform, their Tailwind classes, colours, SVG icons and labels. No file of
  it is in this repository.
- Its TaskRows and ContextCards primitives and its harness's side pane, for the conversation's side panel (slice 3 of the
  agent-work experience, 2026-12-01; `docs/UI-STANDARD.md`, "The side panel, tasks and sources"), as read in
  `TaskRows`, `ContextCards`, `StatusPill` and the `IceCreamHarness` site component and described in our inventory
 : a 360px pane of its own beside the thread's reading
  column with a 44px header holding its title, Previous and Next and a close mark, a body that scrolls by itself, and the
  pane arriving beside the answer that produced it; tasks as 44px capsules with a check disc or a numbered ring at the
  left, a medium-weight label that clips, a tinted state pill and a turning chevron, a capsule's corner easing as it opens
  by its grid rows, rows arriving 80ms apart; retrieved sources as a count line and cards with a titled bar, a quiet
  figure at the right and a source chip with a type badge, cards arriving 100ms apart; the pane sliding in on
  `cubic-bezier(0.16, 1, 0.3, 1)`. Rebuilt in plain React and CSS in `client/src/panels/side-work.ts`, `WorkSide.tsx`,
  `ConversationTabs.tsx` and `side-panel.css`, and `client/src/agents/side-context.ts` with a pointer line in
  `TurnParts.tsx`. What changed: their rows, chunks and timers are scripted; here each capsule is a step of the agent's
  recorded plan and each card a file Live Activity recorded, a figure, sub-row, excerpt or size the record does not hold
  is left out, and the pane opens by itself once, never while the person types, and stays closed once they close it. Not
  taken: the pane's more button and loader, the Capsules / List switch, their Tailwind classes, colours, SVG icons and
  labels. No file of it is in this repository.
- Its DiffTable and CodeBlock primitives and its harness's main pane with the chat docked beside it, for the work view
  (slice 4 of the agent-work experience, 2026-12-01, "File changes", `docs/UI-STANDARD.md`, "The work view
  and changes"), as read in `DiffTable`, `CodeBlock`, `RecordsTable`, `FilterTable` and the `IceCreamHarness` site
  component and described in our inventory: the work as
  the main pane in a card of its own with the chat docked at its right in a 400px column; a card with a titled bar and a
  hint that rows toggle, a faint header row, rows tinted in the danger colour for a removal and the ok colour for an
  addition while they are in, with a small box at their right that fills when included, and a foot with the plain count
  at the left and a primary "Apply N changes" at the right whose count follows the ticks and whose digits roll; a diff
  in one line-number gutter with a hairline (a removed line keeps its old number, others the new one), removed and added
  lines tinted with a 3px bar at their left, hatched for a removal; the pane taking its place while the thread eases on
  `cubic-bezier(0.16, 1, 0.3, 1)`. Rebuilt in plain React and CSS in `client/src/panels/changes-work.ts`,
  `work-apply.ts`, `WorkChanges.tsx`, `ConversationTabs.tsx` and `work-view.css` (with the conversation grid in
  `side-panel.css`), and a line under the run in `client/src/agents/TurnParts.tsx`. What changed: their rows, diff and
  timers are scripted; here each row is a file of a teammate's integration manifest or of the agent's recorded edits,
  with only the figures the record holds; a tick sends nothing, and "Integrate N changes" runs the Changes inspector's own
  integration step for exactly the ticked selection; per-hunk ticks appear only where that step supports hunks; the view
  opens by itself once, never while the person types, and stays closed once they close it. Not taken: CodeBlock's syntax
  colouring, word-level change marks and Copy key, DiffTable's applied pill, their Tailwind classes, colours, SVG icons
  and labels. No file of it is in this repository.

```text
MIT License

Copyright (c) 2026 Shane Levine

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Packages that carry no licence file (2026-12-27)

These npm packages are in the desktop installer unmodified, and their publishers put no licence file in them. The licence
is the one each names in its `package.json`, and the text is given here instead.

- Under MIT (most are offered under Apache-2.0 or MIT, and MIT is chosen here). Copyright: the authors named in each
  package's `package.json` and repository, among them the js-libp2p, multiformats and js-stores contributors, Alex Potsides,
  Alan Shaw, Jacob Heun, Vladimir Krivosheev, Standard Webhooks, and lynweklm@gmail.com (`@napi-rs/canvas`):
  `@libp2p/circuit-relay-v2` 4.2.17, `@libp2p/crypto` 5.2.0, `@libp2p/dcutr` 3.0.32, `@libp2p/identify` 4.1.18,
  `@libp2p/interface` 3.4.0, `@libp2p/interface-internal` 3.2.2, `@libp2p/logger` 6.2.16, `@libp2p/mdns` 12.0.36,
  `@libp2p/multistream-select` 7.0.32, `@libp2p/noise` 17.0.7, `@libp2p/peer-collections` 7.0.32, `@libp2p/peer-id`
  6.0.18, `@libp2p/peer-record` 9.0.19, `@libp2p/peer-store` 12.0.32, `@libp2p/ping` 3.1.17, `@libp2p/tcp` 11.0.32,
  `@libp2p/utils` 7.4.5, `@libp2p/websockets` 10.1.25, `@libp2p/yamux` 8.0.7, `@multiformats/dns` 1.0.15,
  `@multiformats/multiaddr` 13.0.3, `@multiformats/multiaddr-matcher` 3.0.2, `@multiformats/multiaddr-to-uri` 12.0.0,
  `@napi-rs/canvas-win32-x64-msvc` 1.0.13, `abort-error` 1.0.2, `any-signal` 4.2.0, `datastore-core` 12.0.1,
  `interface-datastore` 10.0.1, `interface-store` 8.0.0, `it-all` 3.0.11, `it-drain` 3.0.12, `it-filter` 3.1.6,
  `it-length-prefixed` 11.0.1, `it-map` 3.1.6, `it-merge` 3.0.15, `it-parallel` 3.0.16, `it-peekable` 3.0.10,
  `it-pushable` 3.2.4, `it-queue` 1.1.4, `it-queueless-pushable` 2.0.5, `it-reader` 7.0.0, `it-sort` 3.0.11,
  `it-stream-types` 2.0.4, `it-take` 3.0.11, `lazy-val` 1.0.5, `libp2p` 3.5.1, `main-event` 1.0.5, `mortice` 3.3.1,
  `progress-events` 1.1.0, `protons-runtime` 7.1.2, `race-event` 1.6.1, `race-signal` 2.0.2, `standardwebhooks` 1.1.1,
  `uint8-varint` 3.0.0, `uint8arraylist` 3.0.2, `uint8arrays` 6.1.1, `weald` 1.1.3.
- Under Apache License 2.0: `sherpa-onnx-node` 2.0.1 and `sherpa-onnx-win-x64` 2.0.1, the k2-fsa/sherpa-onnx authors (The
  next-gen Kaldi team).

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS
```
