# Third-party notices

This repository contains Gaussian Avatar Live and the Gaussian Avatar Studio tooling (research notes use the name Gaussian Avatar Lab). Project **source code** and the combined distributed
application are licensed under the **GNU General Public License v3.0 or later** — see [LICENSE](LICENSE).
Copyright (c) 2026 avatar-studio contributors. The GPL matches the license of the
**TinyASR** runtime/models used by the optional Live speech-detection feature; corresponding
source/build details are in [public/tinyasr/SOURCE.md](public/tinyasr/SOURCE.md). The GPL does
**not** cover avatar bundles or LAM/FLAME-derived assets, which remain under their non-commercial
research terms, or third-party components, which remain under the licenses below.

## Bundled / deployed assets

| Component | Use | Licence | Source |
| --- | --- | --- | --- |
| `public/avatars/elf-me-01-refined.zip` | Default demo avatar ("Elf me 01"): 20,018 Gaussian splats generated offline with LAM-20K from the project author's own transformed portrait, jaw/likeness refined, plus iris-occlusion metadata | LAM code Apache-2.0; LAM weights **CC BY-NC 4.0** (HF card metadata lists CC BY 4.0 — conservatively treated as non-commercial); FLAME non-commercial; avatar derived from the author's own portrait | https://github.com/aigc3d/LAM / https://huggingface.co/3DAIGC/LAM-20K |
| Rig inside the avatar ZIP (`skin.glb`, `animation.glb`, `vertex_order.json`) | 20,018-vertex FLAME-compatible rig, 262-bone skeleton, ARKit morph targets, baked animation clips | LAM code Apache-2.0; LAM weights **CC BY-NC 4.0**; FLAME non-commercial | https://github.com/aigc3d/LAM_WebRender (`asset/arkit/p2-1.zip`) |
| `@myned-ai/gsplat-flame-avatar-renderer` 1.4.0 | WebGL2 3DGS + FLAME/ARKit avatar renderer | MIT | https://github.com/myned-ai/gsplat-flame-avatar-renderer |
| `three` 0.188.0 | 3D renderer and orbit controls | MIT | https://github.com/mrdoob/three.js |
| `jszip` 3.10.2 | Avatar ZIP unpacking (splat renderer + admin ZIP validation) | MIT | https://github.com/Stuk/jszip |
| `@supabase/supabase-js` 2.121.0 | Admin magic-link auth + Storage/Postgres client for `/admin.html` and dynamic manifest | MIT | https://github.com/supabase/supabase-js |
| `@mediapipe/tasks-vision` 1.5.0 | Face Landmarker runtime (WASM + JS) | Apache-2.0 | https://github.com/google-ai-edge/mediapipe |
| MediaPipe `face_landmarker` task bundle | Face detection, landmarks, blendshapes | Apache-2.0 | https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task |
| MediaPipe `canonical_face_model.obj` | Canonical mesh topology (development/legacy only; not loaded by the lab) | Apache-2.0 | https://github.com/google-ai-edge/mediapipe |
| `@fontsource-variable/inter` 5.3.2 | Inter variable font | SIL OFL 1.1 | https://github.com/rsms/inter |
| `@fontsource-variable/jetbrains-mono` 5.3.1 | JetBrains Mono variable font | SIL OFL 1.1 | https://github.com/JetBrains/JetBrainsMono |
| `public/tinyasr/tinyasr.wasm`, `public/tinyasr/tinyasr-relaxed.wasm` | TinyASR on-device streaming speech-recognition runtime (loaded in a module Worker by the optional Live button); corresponding source in `public/tinyasr/SOURCE.md` | **GPL-3.0-or-later** (license text at `public/tinyasr/LICENSE`) | https://github.com/dkaraush/tinyasr (commit `39021c5372df3d311c9968583c60331e03ab097b`) |
| Hugging Face `TelegramMessenger/TinyASR` `models/en-ru-uk.tzf.gz`, `models/hu-fi-et.tzf.gz`, `models/tinypar.tpar.gz` | TinyASR speech models (English/Russian/Ukrainian and Hungarian/Finnish/Estonian) + punctuation model, fetched on demand from Hugging Face (pinned revision, cached in the browser Cache API; not committed; upstream paths + checksums in `public/tinyasr/SOURCE.md`) | Upstream TinyASR **GPL-3.0-or-later** (HF model-card metadata declares Apache-2.0) | https://github.com/dkaraush/tinyasr / https://huggingface.co/TelegramMessenger/TinyASR |
| Hugging Face `TelegramMessenger/TinyASR` `models/tinylid.bin.gz` | TinyASR tinylid spoken-language identification model, fetched on demand from Hugging Face (pinned revision, cached) for automatic language detection/correction (not committed; checksum in `public/tinyasr/SOURCE.md`) | Upstream TinyASR **GPL-3.0-or-later** (HF model-card metadata declares Apache-2.0) | https://github.com/dkaraush/tinyasr / https://huggingface.co/TelegramMessenger/TinyASR |
| Hugging Face `TelegramMessenger/TinyASR` `models/silero_vad.onnx.gz` | Silero VAD v5/v6 speech-activity detector, required by TinyASR; fetched from Hugging Face at runtime (pinned revision, cached; not committed) | MIT | https://github.com/snakers4/silero-vad |
| `@huggingface/transformers` 4.3.2 | Browser inference runtime for Live's local LLM replies (loaded in a module Worker) | Apache-2.0 | https://github.com/huggingface/transformers.js |
| `onnxruntime-web` 1.31.0-dev (via Transformers.js; 1.30.0 direct) + `public/llm/ort-wasm-simd-threaded.asyncify.{wasm,mjs}` (build-generated, gitignored) | ONNX inference runtime for local LLMs and PocketTTS | MIT | https://github.com/microsoft/onnxruntime |
| `@wllama/wllama` 4.1.0 + `public/llm/wllama.wasm` (build-generated, gitignored) | Optional browser llama.cpp/ggml-WebGPU inference binding for the `llamacpp` LLM backend | MIT | https://github.com/ngxson/wllama |
| Google Gemini API (`generativelanguage.googleapis.com`, optional BYOK cloud backend) | Optional cloud LLM transport; no key or model bundled, user-supplied key stored only in browser storage and sent directly to Google | Google Gemini API terms and data-use policy (not bundled) | https://ai.google.dev/gemini-api/terms |
| Hugging Face `danyalmalik/Pocket-TTS-ONNX-WebGPU` (4-bit ONNX export, tokenizer/config, built-in `voice_alba.bin`) | PocketTTS-100M local voice for Talk/Live on the WebGPU engine (built-in **Alba** + hosted voice states + user-uploaded cloned `.safetensors` voices), fetched on demand from Hugging Face (pinned revision, cached; not committed) | **CC-BY-4.0** (Kyutai PocketTTS / `danyalmalik/Pocket-TTS-ONNX-WebGPU`; attribution required) | https://huggingface.co/danyalmalik/Pocket-TTS-ONNX-WebGPU · https://huggingface.co/kyutai/pocket-tts |
| Hugging Face `KevinAHM/pocket-tts-onnx` `onnx/english_2026-04/*` (`bundle.json`, `tokenizer.model`, `flow_lm_main_int8.onnx`, `flow_lm_flow_int8.onnx`, `mimi_decoder_int8.onnx`, `text_conditioner.onnx`) | PocketTTS-100M local voice for Talk/Live on the CPU/WASM engine (split int8 ONNX export; fetched on demand from Hugging Face, pinned revision, cached; not committed) | **CC-BY-4.0** (Kyutai PocketTTS / `KevinAHM/pocket-tts-onnx`; attribution required) | https://huggingface.co/KevinAHM/pocket-tts-onnx · https://huggingface.co/kyutai/pocket-tts |
| Supabase `tts-models/pocket-tts-cpu/voices/{alba,azelma,cosette,eponine,fantine,javert,jean,marius}.safetensors` (from `kyutai/pocket-tts-without-voice-cloning`) | 8 hosted built-in PocketTTS voice states used by both engines (fetched from Supabase Storage on demand, cached; not committed) | **CC-BY-4.0** voice-state repo; recordings: **CC0** (javert, marius), **CC-BY-4.0** (alba, azelma, eponine, fantine), **CC-BY-NC-4.0** (cosette, jean) — see voice attribution note below | https://huggingface.co/kyutai/pocket-tts-without-voice-cloning · https://huggingface.co/kyutai/tts-voices |
| Hugging Face `LiquidAI/LFM3-1.7B-ONNX`, `LiquidAI/LFM2.5-1.2B-Instruct-ONNX`, `LiquidAI/LFM2.5-350M-ONNX` | Local LLM models for Live voice replies (LFM3-1.7B primary; LFM2.5-1.2B / LFM2.5-350M fallbacks), fetched on demand from Hugging Face and cached in the browser; not committed or proxied by this site | **LFM Open License v1.0** (free under $10M annual revenue; commercial licence required above; weights not covered by project GPL) | https://huggingface.co/LiquidAI/LFM3-1.7B-ONNX · https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-ONNX · https://huggingface.co/LiquidAI/LFM2.5-350M-ONNX |
| Hugging Face `LiquidAI/LFM3-1.7B-GGUF`, `LiquidAI/LFM2.5-1.2B-Instruct-GGUF`, `LiquidAI/LFM2.5-350M-GGUF` | Optional `llamacpp` (wllama/ggml-WebGPU) GGUF Q4_K_M models for Live voice replies, fetched on demand from Hugging Face and cached in OPFS; not committed or proxied by this site | **LFM Open License v1.0** | https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF · https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF · https://huggingface.co/LiquidAI/LFM2.5-350M-GGUF |

## Development-only tools (not part of the deployed site)

| Component | Use | Licence | Source |
| --- | --- | --- | --- |
| LAM-20K weights / code | Offline avatar generator | Code Apache-2.0; weights **CC BY-NC 4.0** (treat as non-commercial); FLAME non-commercial | https://github.com/aigc3d/LAM |
| OMG-Avatar checkpoint / code | Optional offline generator (`ENGINE=omg`) and face tracker used by the builder; no OMG preset, checkpoint or asset is shipped in this repo or on the site | Academic research only, non-commercial | https://github.com/JianqiangRen/OMG-Avatar |
| `vite` 8.4.5, `typescript` 7.1.2, `playwright` 1.66.1, `@types/node`, `@types/three` | Build/test tooling | MIT / Apache-2.0 | respective upstream projects |
| `face-alignment` (via external research venv) | Offline 68-point facial measurement in `scripts/refine_avatar.py` | BSD-3-Clause | https://github.com/1adrianb/face-alignment |

## Test media

`tests/fixtures/source-portrait.jpg` and the derived `tests/fixtures/face-clip*.mp4` use the NASA
portrait of Neil Armstrong, a work of the U.S. federal government and therefore in the public
domain. Source: https://commons.wikimedia.org/wiki/File:Neil_Armstrong_pose.jpg.
`tests/fixtures/stt-speech.wav` is synthetic locally generated neural-TTS speech used as a fake
microphone feed for the live speech-detection smoke test; it is not a recording of a person. Test
fixtures are not loaded by the deployed application.

## Notes

- **LFM Open License v1.0 (Live local LLM).** Liquid AI's LFM3/LFM2.5 models are published under a
  separate open-weight license, not GPL/MIT. They may be used free of charge (including
  commercially) by organizations under $10M annual revenue; larger organizations need a separate
  commercial license. If you redistribute the weights, include the LFM license and attribution.
  These models are downloaded from Hugging Face at runtime and are not bundled in this repository;
  they are not covered by the project's GPL-3.0-or-later license.

- **PocketTTS (Talk/Live TTS).** Local speech synthesis uses the 4-bit ONNX WebGPU export
  `danyalmalik/Pocket-TTS-ONNX-WebGPU` and the split int8 CPU ONNX export
  `KevinAHM/pocket-tts-onnx`, both derived from Kyutai's PocketTTS-100M. The model files are
  fetched on demand from pinned Hugging Face revisions and cached in the browser Cache API; they
  are not committed to this repository. They are licensed under **CC-BY-4.0** and require
  attribution to Kyutai and the respective ONNX export authors. The 8 built-in voice states are from
  `kyutai/pocket-tts-without-voice-cloning` (`languages/english_2026-04/embeddings/`):
  - **alba** — Alba MacKenna, "casual" (Alba MacKenna voice act, **CC-BY-4.0**)
  - **azelma** — VCTK `p303_023_enhanced.wav` (**CC-BY-4.0**; VCTK, https://datashare.ed.ac.uk/handle/10283/3443)
  - **cosette** — Expresso `ex04-ex02_confused_001_channel1_499s.wav` (**CC-BY-NC-4.0**; https://speechbot.github.io/expresso/)
  - **eponine** — VCTK `p262_023_enhanced.wav` (**CC-BY-4.0**)
  - **fantine** — VCTK `p244_023_enhanced.wav` (**CC-BY-4.0**)
  - **javert** — Unmute Voice Donation "Butter.wav" (**CC0**; https://unmute.sh/voice-donation)
  - **jean** — EARS `p010/freeform_speech_01_enhanced.wav` (**CC-BY-NC-4.0**; https://sp-uhh.github.io/ears_dataset/)
  - **marius** — Unmute Voice Donation "Selfie.wav" (**CC0**)
  The voice files stay hosted on Supabase Storage under `tts-models/pocket-tts-cpu/voices/`
  and are fetched on demand and cached in the browser Cache API. Because cosette and jean are **CC-BY-NC-4.0** (non-commercial), this
  hosting is appropriate only for this non-commercial research demo; replace those voice files
  with commercial-compatible voices before commercial use. Cloned voices are user-uploaded
  `.safetensors` files and are not distributed with this project.

- **Non-commercial research demo.** LAM-20K weights are CC BY-NC 4.0 per the repository's
  `LICENSE_WEIGHT` (the Hugging Face model-card metadata lists CC BY 4.0; treat as non-commercial
  until clarified). FLAME is non-commercial. OMG-Avatar is academic research only. Do not ship
  these non-commercial weights or derived avatars in a commercial product without replacing them
  with appropriately licensed components.
- **GPL-3.0-or-later (project + TinyASR).** The project source and combined distributed app are
  GPL-3.0-or-later (`LICENSE`), matching the TinyASR WASM runtime, tinylid language detector and
  model files (`public/tinyasr/LICENSE`). The project repo is public and the exact TinyASR
  upstream commit `39021c5372df3d311c9968583c60331e03ab097b`, build script, model
  paths/checksums and written source offer are in `public/tinyasr/SOURCE.md`. The shipped TinyASR
  WASM binaries are unmodified upstream builds; the served speech/punctuation/language-detection
  models are unmodified upstream files. Silero VAD is MIT (separate terms).
- **Attribution / changes.** The default avatar is generated with LAM-20K and then modified by
  `scripts/refine_avatar.py` (jaw/likeness canonical-space offset warp) and
  `scripts/iris_occlusion.py` (blink occlusion metadata). Dynamic face relighting is applied at
  runtime by the project's shader patch.
- **Avatar privacy.** The source portrait used to build `elf-me-01-refined.zip` is not distributed.
  The avatar is labelled "AI Generated" and the demo displays a non-commercial research disclosure
  and a link to the notices page at all times.
- **No personal avatars.** Personal avatar bundles and source photos live outside `public/` in
  `my_avatars/` (gitignored) and are never part of the deployed site. `scripts/stage-pages.mjs`
  refuses to publish avatar ZIPs not declared in `public/avatars/manifest.json`.
- **Removed legacy pieces.** The original mesh POC and ffmpeg.wasm fallback are archived locally
  and are not part of the public lab build or GitHub Pages artifact. The OMG-Avatar watermark PNG
  was replaced with a plain text "AI Generated" badge so no OMG asset is shipped.
