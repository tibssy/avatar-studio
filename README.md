# avatar-studio — Gaussian Avatar Live

**Live demo:** https://tibssy.github.io/avatar-studio/

**Gaussian Avatar Live** (topbar: **Avatar Live**) is a lightweight, orbitable **3D Gaussian head
avatar** rendered and animated entirely in a static web page. **20,018 splats**, a **~4 MB** avatar
ZIP, 52 ARKit blendshapes, live camera **face-position following** (Track face: eyes + slight head
movement, with a Recenter icon button) and **facial-expression copying** (Copy face), manual
smile (auto-clears after 5 s)/talk/blink icon controls with idle motion always on, an optional **Live** hands-free on-device voice toggle (TinyASR + Silero VAD streaming speech recognition with tinylid auto language detection, a local Liquid AI LFM LLM — LFM3-1.7B with LFM2.5 fallbacks, loaded on demand from Hugging Face via WebGPU/WASM — and a chunked local TTS reply streamed into the left chat log and the avatar's voice), a compact Live/call dock with model selector and download indicator, head-turn drag + wheel zoom (camera/body stay stationary), mobile layout, and an
always-visible "AI Generated" badge with non-commercial research disclosure. Background and lighting
presets are configured in **Gaussian Avatar Studio** and applied automatically — the public page only
exposes avatar interaction, not scene editing.

The browser runtime is fully static: no backend, no uploads and no CDN-hosted runtime. Optional
on-device models are downloaded on demand from Hugging Face (STT/TTS/LLM) and Supabase Storage
(PocketTTS voices), then cached by the browser. Avatar creation happens offline on CPU/GPU via scripts. Detailed pipeline, reproduction commands, rig/offset mapping and
quality gate: [docs/gaussian-avatar-lab.md](docs/gaussian-avatar-lab.md).

> **Research demo — non-commercial use only.** The demo uses LAM-20K (CC BY-NC 4.0) and a
> FLAME-derived rig (non-commercial). The default avatar is an AI-generated 3D reconstruction, not a
> photo/video of the person. See [Licensing](#licensing) and [public/notices.html](public/notices.html).

## Current avatar

The deployed app serves published avatars from Supabase Studio and lets visitors switch between
them with the **Avatar** selector in the bottom call group on the public page. The default static fallback is **Elf me 01**
(`public/avatars/elf-me-01-refined.zip`), built offline with LAM-20K from the project author's own
transformed portrait, then jaw/likeness refined (`scripts/refine_avatar.py`) and given blink/eyeball
occlusion metadata (`scripts/iris_occlusion.py`). Source photos are not distributed.

When Supabase is unavailable, avatars are resolved from the static manifest,
`public/avatars/manifest.json`:

```json
{
  "default": "elf-me-01-refined",
  "avatars": [
    {
      "id": "elf-me-01-refined",
      "label": "Elf me 01",
      "url": "avatars/elf-me-01-refined.zip",
      "subtitle": "LAM-20K · elf-me-01 refined · 20,018 Gaussians · 4.1 MB ZIP"
    }
  ]
}
```

`?avatar=<id>` selects a published manifest entry; unknown ids fall back to `default`. Only avatars
declared in the manifest are shipped in the static Pages artifact — `scripts/stage-pages.mjs`
refuses undeclared ZIPs in `public/avatars/`.

Unpublished Supabase avatars are hidden from the selector and public manifest. Each unpublished
avatar has a private bearer link (`gaussian-lab.html?share=<token>`) that opens it without login;
links are generated/revoked from Gaussian Avatar Studio. See [Private avatar links](#private-avatar-links).

## Camera face following & expression copying

The camera has two independent toggle buttons that share one video stream; the stream starts when
either is turned on and stops when both are off:

- **Track face** follows **where your face is in the frame** (landmarks; no expression copying).
  During the first ~0.8 s the app averages your neutral face position, then:
  - moving left/right/up/down makes the avatar's **eyes** look toward your position (renderer
    camera-anchored gaze, up to ~±18° yaw / ±12° pitch);
  - the **head** follows with a slight turn (about ±6° yaw / ±4° pitch) across the neck/head bones;
  - the **Recenter** icon button sets your current face position as the new neutral center;
  - if the face is lost or Track face is turned off, gaze/head ease back to center.
- **Copy face** mirrors the user's facial expressions (MediaPipe blendshapes), head
  turns/tilts (facial transformation matrix), and eyeball movement (`eyeLook*` channels) onto the
  avatar. Expressions are calibrated against a neutral face captured when it is switched on; Track
  face is not required, and manual **Smile/Happy**, **Sad**, **Angry**, **Surprised**, **Curious**,
  **Warm** (each auto-clears after 5 s), **Talk**, **Blink** and always-on idle motion overlays
  still work on top; **Talk** plays the avatar's configured TTS voice. The test controls (Copy
  face, Smile, Sad, Angry, Surprised, Curious, Warm, Talk, Blink, then Recenter/Reset view) are
  compact icon buttons with tooltips; Track face, Live, model selector and download indicator form
  the bottom-center call group. Android Chrome uses the MediaPipe
  CPU delegate first (desktop tries GPU first) and both automatically fall back to CPU if GPU
  detection fails; `?mpDelegate=cpu|gpu` overrides the delegate.

## Live voice conversation (on-device STT → local LLM → TTS)

The HUD is grouped by function and kept out of the avatar's way: the **Avatar Live** brand bubble
(with the grouped **Ready in … s** badge) sits top left; the icon-only test controls (**Copy face**,
**Smile/Happy**, **Sad**, **Angry**, **Surprised**, **Curious**, **Warm** — each with a 5 s
auto-clear — **Talk**, **Blink**, then **Recenter** and **Reset view**) sit top center;
**WebGL2 · 3DGS** and **60 FPS** sit top right (no splat count; the manual cap toggles 30/60
and idle/listening rendering automatically drops to 24 fps to save GPU while active Live turns and
interactions stay at the manual cap; `?perf=1` shows a small frame/long-task debug overlay). The bottom-center call
group holds the **Track face** and **Live** icon buttons, the published **Avatar** selector, the
heart **Like** button with count (visible for Supabase-hosted published avatars), the LLM model selector
(LFM3-1.7B / LFM2.5-1.2B / LFM2.5-350M plus the optional Gemini 3.5 Flash-Lite BYOK option), the Gemini
key-panel button (shown when Gemini is selected), the download/progress indicator, and an **Unload model**
icon button (disabled until a model is loaded/loading; click to release the local model or cancel a
download). The shortened status
bubble (`Idle motion on · drag to turn head · scroll to zoom` when idle, with full text in its
tooltip) sits bottom left, with the disclosure and watermark bottom right. On narrower screens the top groups
stack compactly and the call row stays centered above the footer. Press **Live** to start a
hands-free on-device conversation:

- **Streaming STT:** TinyASR (`public/tinyasr/tinyasr.wasm`, with a relaxed-SIMD build tried first
  and standard WASM fallback) runs in a module Worker (`src/lib/tinyasr/tinyasrWorker.ts`);
  `src/lib/tinyasr/tinyasrClient.ts` captures the microphone through an AudioWorklet that resamples
  to 16 kHz mono. The left **Live speech** panel shows a thin microphone-level line and the current
  turn's transcript, which clears after each completed turn (history stays in the chat log).
  Microphone audio stays on the device and is never uploaded.
- **Silero VAD end-of-utterance auto-send:** the worker requires Silero VAD (`silero_vad.onnx`) and
  emits TinyASR `partial`/`eou`/`commit`/`replace` events. The client marks a pending end-of-turn
  when `eou` confidence is above 0.5, then sends only the newly committed words on the
  following `commit` (partial refreshes between `eou` and `commit` do not cancel it). Replayed history after a language switch and manual Stop
  never trigger a send.
- **Local LLM + left chat log:** the utterance goes to the selected Liquid AI LFM model running in
  a Transformers.js module Worker (`src/lib/llm/llmWorker.ts`, `src/lib/llm/llmClient.ts`). Models
  are hosted on Hugging Face and downloaded/cached in the browser on demand; nothing is sent to a
  server and no weights are committed to this repository. User and streamed assistant replies appear
  as Markdown-rendered chat bubbles (with the current avatar's name above replies) under the
  transcript in the left panel. Pressing Live starts downloading the selected model if needed, and
  the download indicator reports progress, readiness or errors; the selected model is always
  re-synced before loading; changing the selector unloads the current model and loads the new
  choice when Live is active. Streaming chat repaints are coalesced to animation frames and update
  only the changed message bubble so avatar animation stays responsive during WebGPU generation.
  Turning Live off ends the conversation: the model history is cleared and the left speech/chat
  panel is hidden until the next Live session.
- **Streaming TTS reply:** streamed tokens are accumulated into sentence-boundary (or 180-character
  whitespace) `tts` segments and queued to the active PocketTTS player (WebGPU or CPU; one of the
  8 built-in voices or a cloned `.safetensors` voice). Pressing Live starts preloading the active
  PocketTTS model in parallel with the LLM, so the first reply does not wait for TTS download/init; preload failure
  retries on speak with the existing procedural fallback. Segments synthesize sequentially while
  audio is scheduled gaplessly; the player fires `onEnd` only after every queued segment finishes
  playing. With TTS **Off**, the avatar uses its silent procedural mouth fallback while the reply
  streams. Existing avatar TTS engine/voice configuration and manual Talk behavior are unchanged.
- **Full-duplex barge-in + browser echo cancellation:** Live keeps the microphone listening while
  the model is thinking or TTS is speaking. Capture starts in processed mode with
  `echoCancellation: true`, `noiseSuppression: true` and `autoGainControl: true`; a fast RMS speech
  onset gate in `TinyAsrLiveClient` fires `onSpeechStart` after ~120 ms of loud input. Speaking
  during a reply immediately cancels the local LLM generation (Transformers.js
  `InterruptableStoppingCriteria`; the model stays loaded and partial assistant history is kept),
  stops/cancels the TTS queue and active audio, returns to listening, and lets that utterance
  become the next turn (the `commit`/`eou` path also interrupts as a fallback). Browser AEC is the
  primary guard against self-triggering; headphones are still recommended for speakers. Pass
  `?bargeIn=0` to restore the previous half-duplex mute-during-reply behavior. Pressing Live off (or
  Talk) stops capture and cancels speech; errors show in the left panel and listening resumes
  without breaking manual Talk.
- **Auto language detection/correction:** the worker loads TinyASR's **tinylid** spoken-language
  detector (`tinylid.bin.gz`). While speaking, it checks the speech heard so far at 1, 2, 5, 10 and
  20 s (with decreasing confidence thresholds, matching the TinyASR web demo). When it is
  confident in another language, the client loads that language's model and replays the recorded
  audio into a fresh session, so the existing transcript is re-recognized and corrected. The
  starting language resets on every Live session from the browser language (or a fixed client
  language), falling back to English; detected languages stay session-local and are not persisted,
  while an unsure verdict at Stop can still switch from 40% confidence.
  Supported model pairs currently hosted: **English/Russian/Ukrainian** (`en-ru-uk.tzf.gz`) and
  **Hungarian/Finnish/Estonian** (`hu-fi-et.tzf.gz`).
- **Model assets:** TinyASR models are gitignored under `my_avatars/tinyasr/` for local dev
  (served at `/__local-models/tinyasr/`): `en-ru-uk.tzf.gz` (~32 MiB), `hu-fi-et.tzf.gz` (~36 MiB),
  `tinylid.bin.gz` (~3.7 MiB), `silero_vad.onnx.gz` (~1.9 MiB) and optional `tinypar.tpar.gz`
  (~0.7 MiB punctuation); copy them from the TinyASR `models/` directory. Production builds
  download them on demand from the pinned Hugging Face `TelegramMessenger/TinyASR` revision
  (`models/` folder) and cache them in the browser Cache API (`avatar-studio-models-v1`);
  `VITE_TINYASR_MODEL_BASE` remains an optional self-hosted override.
- **LFM models (Liquid AI official ONNX exports):**
  - **LFM3-1.7B** (`LiquidAI/LFM3-1.7B-ONNX`) — primary, ~1.4 GB q4f16 on WebGPU (or q4 fallback on adapters without `shader-f16`). Recommended on a 4 GB GPU.
  - **LFM2.5-1.2B** (`LiquidAI/LFM2.5-1.2B-Instruct-ONNX`) — medium fallback, ~855 MB q4 on WebGPU.
  - **LFM2.5-350M** (`LiquidAI/LFM2.5-350M-ONNX`) — light fallback, ~300 MB q4 on WebGPU or ~490 MB `q4f32` on CPU/WASM. Selected automatically when hardware WebGPU is unavailable.
- **Emotion tags (prompt + parser + expression sync):** requests for **LFM3-1.7B** and
  **LFM2.5-1.2B** append a fixed emotion instruction to the per-avatar/default system prompt asking
  the model to start every sentence (including later sentences) with one tag from `[neutral]`,
  `[happy]`, `[sad]`, `[angry]`, `[surprised]`, `[curious]`, `[warm]`, followed by a complete
  sentence (with examples, exact-tag rules and a `[neutral]` fallback). **LFM2.5-350M** receives
  only a short spoken-only instruction (no emotion tags; forbid stage directions/actions) because
  local checks showed it often emitted tags alone or plain untagged sentences. It also has its
  standalone parenthetical stage-direction lines (for example `(softly, almost a pause)`) stripped
  from streaming/final chat and TTS output; inline or numeric parentheticals are preserved. The
  streaming parser (`src/lib/llm/emotionTags.ts`) strips valid and invented tag-like tokens before
  chat/TTS, buffers partial `[tag]` tokens and candidate stage-direction lines across deltas,
  handles case/whitespace variants, preserves Markdown links, and exposes per-message parsed cues
  in LLM state plus sentence segments. `src/lib/llm/emotionExpression.ts` maps each tag to ARKit
  blendshape presets (the angry preset combines lowered brows, narrowed eyes, nose sneer and a
  pressed/frowning mouth); preset weights crossfade exponentially (attack 5.5/s, release 3.2/s)
  so manual buttons and Live sentence changes ease between expressions instead of snapping.
  Streaming TTS queue items carry each sentence's emotion and the players
  sample the active segment against the Web Audio output timeline (`currentTime - outputLatency`),
  so the avatar expression switches when that sentence's audio actually starts (PocketTTS
  WebGPU/CPU; TTS-off/fallback follows segment pushes). Chat rendering and the TTS segmenter
  also strip defensively so tags are never spoken. Real local CPU q4 checks of the improved
  instruction: LFM2.5-1.2B and LFM3-1.7B mostly follow the sentence-start format with no invalid
  tags (continuation sentences are still occasionally untagged); the tiny LFM2.5-350M model remains
  unreliable and is excluded.
- **LLM runtime and fallback:** `@huggingface/transformers` 4.3.2 runs in a module Worker;
  ONNX Runtime Web's WASM runtime is synced into gitignored `public/llm/` by
  `scripts/copy-llm-assets.mjs` so no CDN runtime is required. Models are cached in the browser's
  Cache API; first load downloads the selected model from Hugging Face (`llmHost` /
  `VITE_LLM_MODEL_HOST` can override the Hub URL). Hardware WebGPU is detected at startup;
  LFM3-1.7B and LFM2.5-1.2B require WebGPU (their WebGPU exports are used), while LFM2.5-350M also
  has a CPU/WASM-friendly `q4f32` export and is used automatically when WebGPU is unavailable.
  `?llmModel=lfm3-1.7b|lfm2.5-1.2b|lfm2.5-350m|gemini-3.5-flash-lite`,
  `?llmBackend=auto|webgpu|wasm|gemini` and `?llmHost=` are available for testing; `?llmBackend=webgpu`
  accepts software WebGPU adapters for local experiments. The optional `?llmBackend=llamacpp`
  (aliases `wllama`, `llama.cpp`) backend runs the official GGUF exports through `@wllama/wllama`
  4.1.0 (llama.cpp compiled to WASM with the ggml WebGPU backend); models are cached in OPFS,
  warming up the prompt cache after load, and `?llamaGpuLayers=`, `?llamaBatch=`, `?llamaUbatch=`,
  `?llamaContext=`, `?llamaWarmup=0` and `?llamaVerbose=1` are available for experiments. The optional
  **Gemini cloud backend** (selector: `Gemini 3.5 Flash-Lite · BYOK`) is free-tier **bring-your-own-key
  only**: the user pastes their own Gemini API key from Google AI Studio, stored only in this
  browser's `localStorage` and sent directly to `generativelanguage.googleapis.com` (never to this
  site's server). It validates the key via `/v1beta/openai/models` and streams
  `/v1beta/openai/chat/completions` SSE through the same emotion-tag/stage-direction parser, chat
  log, TTS and cancellation path. The key panel has a Forget button; only the transcript is sent to
  Google while Gemini is selected (local STT/TTS stay on-device). There is no project-owned Gemini
  key or proxy in the repository.
- **Gemini cloud BYOK:** selecting Gemini sends chat transcripts and the user's API key directly to Google's Generative Language API (`generativelanguage.googleapis.com`). The key is stored in local browser storage only and can be forgotten from the key panel; free-tier rate limits and Google's API/data terms apply. No Gemini key is bundled or proxied by this repository.
- **Licenses:** TinyASR, tinylid and their models are **GPL-3.0-or-later**; LFM models are under the
  **LFM Open License v1.0**, separate from the project's GPL-3.0-or-later (free under $10M annual
  revenue; commercial license required above; include the LFM license/attribution when
  redistributing weights; weights are fetched from Hugging Face at runtime and not redistributed
  here). LFM models are not officially trained for Hungarian (English plus a limited multilingual
  set). See `public/tinyasr/LICENSE`, `public/tinyasr/SOURCE.md`, `THIRD_PARTY_NOTICES.md` and
  `notices.html`.

## Voice (TTS)

Each avatar selects a **PocketTTS engine and voice** in the Studio **Editor**
(`/editor.html?avatar=<id>`) and can click **Test voice** to hear the unsaved selection on the live
preview:

| Engine | Runtime | Voices |
|---|---|---|
| **PocketTTS-100M (WebGPU)** | ONNX Runtime Web WebGPU Worker | 8 hosted built-in voices (`alba` default) + uploaded cloned `.safetensors` voices |
| **PocketTTS-100M (CPU)** | ONNX Runtime Web WASM Worker (split int8 graph) | 8 hosted built-in voices (`alba` default) + uploaded cloned `.safetensors` voices |
| **Off** | — | procedural silent mouth motion |

Both engines share the streaming player in `src/lib/pocketWebgpuTts.ts`; model loading and
synthesis run in dedicated module Workers (`src/lib/pocket/pocketWebgpuWorker.ts` for WebGPU and
`src/lib/pocket/pocketCpuWorker.ts` for CPU/WASM). The WebGPU worker runs the 4-bit
`danyalmalik/Pocket-TTS-ONNX-WebGPU` export; the CPU worker runs the split int8
`KevinAHM/pocket-tts-onnx` English bundle (`flow_lm_main_int8`, `flow_lm_flow_int8`,
`mimi_decoder_int8`, `text_conditioner`) on ONNX Runtime Web's WASM provider. Both stream 24 kHz /
80 ms PCM frames gaplessly through Web Audio and drive the avatar's non-native (audio-envelope)
mouth animation. Built-in voices are Kyutai `pocket-tts-without-voice-cloning`
`languages/english_2026-04/embeddings/*.safetensors` voice states: `alba`, `azelma`, `cosette`,
`eponine`, `fantine`, `javert`, `jean` and `marius`.

Per-avatar `tts: { engine, voice }` settings come from the Supabase manifest; local dev without a
Studio setting falls back to `VITE_TTS_ENGINE` / `VITE_TTS_VOICE`. `?tts=pocket|pocket-cpu|off`
and `?voice=` override for testing. The CPU engine can be selected explicitly as `pocket-cpu`; it
needs no WebGPU adapter.

PocketTTS cloned voices use the current Kyutai `pocket-tts export-voice` voice-state `.safetensors`
format (`transformer.layers.*.self_attn/cache`, float32 KV cache). Upload them in the Editor's
**PocketTTS cloned voices** sidebar (`/editor.html?avatar=<id>`; stored in the public
`pocket-voices` bucket, max 25 MB); they appear as `clone:<id>` voices in the **Avatar voice**
selector and are synthesized locally by either PocketTTS Worker. Use **Refresh cloned voices** if
the Editor was already open while uploading.

Local model assets stay gitignored under `my_avatars/` and are served in dev via
`/__local-models/...` (`pocket-tts-webgpu/`, `pocket-tts-cpu/`). Production builds download the
WebGPU model on demand from pinned Hugging Face `danyalmalik/Pocket-TTS-ONNX-WebGPU` and the CPU
model from pinned Hugging Face `KevinAHM/pocket-tts-onnx` (`onnx/english_2026-04/`), caching both
in the browser Cache API (`avatar-studio-models-v1`); `VITE_POCKET_WEBGPU_MODEL_BASE` /
`VITE_POCKET_CPU_MODEL_BASE` remain optional self-hosted overrides. Built-in and cloned voices
stay on Supabase Storage: the 8 built-in voice states live under
`tts-models/pocket-tts-cpu/voices/<name>.safetensors` (derived from `VITE_SUPABASE_URL`, override
with `VITE_POCKET_VOICES_BASE`) and are fetched on demand per selected voice; uploaded cloned
voices use the `pocket-voices` bucket as before. The GitHub Pages workflow only needs the Supabase
URL/key. Voice files are cached in the same Cache API bucket. The CPU Worker reads the bundle's
`tokenizer.model` directly (SentencePiece parser in `PocketTokenizer`). MediaPipe TTS is not used;
only the face-tracking vision WASM is synced into `public/mediapipe/wasm/` (gitignored, generated by
`scripts/copy-mediapipe-assets.mjs`). For local dev, place the English split int8 ONNX bundle files
(including `tokenizer.model`) in `my_avatars/pocket-tts-cpu/` and the 8
`languages/english_2026-04/embeddings/*.safetensors` files in `my_avatars/pocket-tts-cpu/voices/`.

### Adding more avatars

Avatars can be managed from the deployed **`/admin.html`** page (Supabase-backed), or manually
through the static manifest:

1. Build/refine the avatar ZIP (keep personal/source photos and unpublished bundles in
   `my_avatars/`, which is gitignored).
2. Upload it via `/admin.html` (recommended), **or** copy it to `public/avatars/<id>.zip` and add an
   entry to `public/avatars/manifest.json` (update `default` if desired).
3. Re-run `pnpm test` and deploy.

The runtime needs `{ default, avatars: [{ id, label, url, subtitle, background?, lighting?, transform?, tts? }], pocketVoices? }`
where `background` is `{ "mode": "studio" }`, `{ "mode": "gradient", "from": "#...", "to": "#..." }`
or `{ "mode": "image", "url": "https://…", "ghost": { "enabled": true, "radius": 16, "blur": 10, "margin": 0 } }`,
`lighting` is `{ color, intensity, brightness, x, y, z }`, optional `transform` is
`{ position: { x, y, z }, scale, orientation: { yaw, pitch, roll }, voiceFx?, voiceFxParams? }`
(positions in scene metres, orientation in degrees, applied around the head centre; `voiceFx` is
`none`, `glados`, `robot`, `elf` or `custom`, with slider parameters in `voiceFxParams` when custom),
and optional `tts` is
`{ engine: "pocket" | "pocket-cpu" | "off", voice: "alba" }` (the 8 built-in voices are
`alba`, `azelma`, `cosette`, `eponine`, `fantine`, `javert`, `jean`, `marius`; Pocket cloned voices
use `voice: "clone:<pocket-voice-id>"`). `pocketVoices` lists uploaded cloned voices
`[{ id, label, url }]`. It first asks Supabase for the published manifest (`get_avatar_manifest` RPC)
and falls back to the static `public/avatars/manifest.json` when Supabase is not configured, empty,
or unreachable. Absolute `https://` URLs are accepted for `url` and `pocketVoices[].url`, so assets
can live in Supabase Storage or any CDN.

### Avatar likes and visitor counters

Published avatars can be liked from the lab HUD (one like per browser per avatar, toggleable). Likes and
visits use a random UUID stored in `localStorage['avatar-studio.visitor-id']`; no IP, email or account is
stored. Supabase `0013_avatar_engagement.sql` creates `avatar_likes` / `avatar_views` and RPCs
`toggle_avatar_like`, `get_avatar_likes`, and `record_avatar_view`; `get_avatar_manifest()` includes
`likes`, `visitors`, and `views`. The public page records a view once per page load (skipped for static,
embedded and thumbnail-preview loads) and calls `record_avatar_view` with the private share token for
unlisted links. Studio admin cards show heart (likes) and eye (unique visitors) badges with total views in
the tooltip. Likes are public-only; the like button is hidden on private share links.

## Private avatar links

The **publish** toggle controls public visibility:

- **Published** avatars appear in `get_avatar_manifest()` and the public **Avatar** selector; their
  ZIP, background image and thumbnail live in the public `avatars`, `backgrounds` and `thumbnails`
  buckets.
- **Unpublished** avatars are hidden from the manifest/selector. Their files are copied to the
  private `avatar-private` Supabase Storage bucket under `<share_token>/…` and removed from the public
  buckets. The **Unlisted** card in Studio shows a link icon to copy or generate
  `gaussian-lab.html?share=<token>`, and a revoke icon to invalidate it. Revoking clears the token
  without changing the public/private state; clicking the link icon again generates a new token and
  moves the private objects to the new path. Anyone with the link can open the avatar without an
  account.
- Opening a private link calls the `get_shared_avatar` RPC, then mints 15-minute signed URLs for the
  exact private objects (Storage RLS checks the token in the object path). The private page stops
  requesting new URLs as soon as the token is revoked/rotated; already-issued signed URLs expire
  within 15 minutes. Private pages send `noindex,nofollow` / `no-referrer`.
- Publishing an unpublished avatar copies the private files back to the public buckets (with new
  `?v=` cache-busters), clears the share token and deletes the private copies.

## Gaussian Avatar Studio (Supabase admin)

The static `/admin.html` page (**Gaussian Avatar Studio**) uses **Supabase Auth (magic link), Postgres and Storage**:

- sign in with the admin email (one-time magic link);
- **Create avatar from portrait:** choose an avatar ID/label, a build mode —
  **Hybrid 80k** (OMG 80k face + LAM eyes/hat/long ears, ~85k splats), **LAM 20k**
  (LAM-only, 20,018 splats), **LAM 80k** (LAM 20k upsampled to 79,936 splats), **OMG 80k** or
  **OMG 20k** (OMG-only 79,936 / 20,018 splats), or **UIKA 82k** (UIKA-only, ~82k active splats);
  LAM 20k, LAM 80k and UIKA 82k each have a full 51-ARKit-morph mode and a reduced 30-morph variant —
  and upload a JPEG/PNG/WebP portrait (max 10 MB). The browser stores the
  portrait in the private `portraits` bucket and inserts a queued row into `public.avatar_jobs`.
  Run the local worker (`npm run worker`, or `node scripts/avatar-worker.mjs --once`) with the OMG/LAM/UIKA
  Python environments and a `SUPABASE_SERVICE_ROLE_KEY` in `.env.local` (never `VITE_`): it claims the
  job, runs `scripts/omg/test_omg_80k.py` (portraits with alpha are first flattened onto
  white so transparent PNGs use the intended visible image and EXIF orientation),
  uploads the result ZIP to the public `avatars` bucket
  (or the private `avatar-private` bucket when the job is unpublished), upserts the avatar row and
  marks the job done/error. The Studio polls job status, shows only queued/running
  jobs, and refreshes the thumbnail when a published job completes. Source portraits are removed from
  the private bucket after a successful build;
- **Avatar cards grid:** each existing avatar is shown as a card with a **512×512 thumbnail**
  (stored in the public `thumbnails` bucket, auto-generated from the real lab renderer, auto-refreshed
  after upload/editor save; loaded CORS-safe for the COEP dev server), an **editable-in-place name**
  (and subtitle), one **Editor** (pencil) icon → `/editor.html?avatar=<id>` — the Studio editor for
  background, lighting, **avatar position / size / orientation**, **TTS engine/voice & voice test**,
  **PocketTTS cloned voices** upload/delete and **Set as default** (previews through the real lab
  renderer; no ZIP extraction or editable splat mesh); a **favorite star** (multiple avatars can be
  favorites — stored as `is_favorite`, exposed as `favorite` in the manifest for a future favorites
  shelf); plus open-in-Avatar-Live, publish/unpublish, reorder, private-link copy/revoke (for
  unpublished avatars) and delete actions;
- upload pre-built avatar ZIPs (validated for `offset.ply`, `skin.glb`, `animation.glb`,
  `vertex_order.json`, max 25 MB): published uploads go to the public `avatars` bucket, unpublished
  uploads go directly to the private `avatar-private` bucket with a generated share token;
- in the **Editor**, choose the avatar's **TTS engine** (`PocketTTS-100M (WebGPU)`,
  `PocketTTS-100M (CPU)` or `Off`), **Voice** (one of the 8 built-in voices or cloned) and
  optional **Voice effect** (`None`, `GLaDOS-inspired`, `Robot`, `Elf` or `Custom`), optionally set
  the **Talk text** phrase spoken when Talk is pressed (max 500 chars; leave blank for the neutral
  default greeting), then use **Test voice** to synthesize the current phrase on the embedded live
  preview before saving `tts_engine`/`tts_voice` with the scene presets (`talkText`, `voiceFx`,
  `voiceFxParams` and `llmSystemPrompt` are stored in `transform`); the voice effects are native Web
  Audio processing (ring modulation, feedback comb, soft saturation/bit-crush, EQ, compression and a
  short synthetic room tail) applied to PocketTTS playback with no external service; the Custom
  preset exposes sliders for ring mix/rate, comb mix/feedback/delay/motion, saturation, bit crush,
  presence boost, room mix and low/high cut, with **Copy preset to Custom** to start from an
  existing preset; the
  **Live assistant behavior** panel also has a per-avatar **System message** textarea (max 1000
  chars, stored in `transform.llmSystemPrompt`; blank uses the default prompt) that defines how the
  avatar acts during Live voice conversations;
- in the Editor sidebar, upload **PocketTTS cloned voices** as `.safetensors` voice-state files
  (validated for current Kyutai `transformer.layers.*.self_attn/cache` tensors, max 25 MB) to the
  public `pocket-voices` bucket; uploaded voices are listed and deletable, and appear as
  `clone:<id>` choices in the **Avatar voice** selector for PocketTTS avatars;
- in the Editor, configure **per-avatar default background and lighting presets**: Studio,
  Gradient (From/To + swatches) or **uploaded background image** (stored in the public
  `backgrounds` bucket — or `avatar-private` for unpublished avatars — max 10 MB) — optionally with **Ghost edges** (radius, blur, margin) that fade the image
  edges to transparency like the avatar's Gaussian splat silhouette — plus light color, brightness,
  intensity and X/Y/Z position; also set the avatar's **position** (X/Y/Z scene metres), **size**
  (scale 30–200%) and **orientation** (yaw/pitch/roll) around the head centre; use **Set as default**
  in the Editor header (the default control was removed from cards); the **Avatar transparency &
  ghost edges** panel sets whole-avatar **Transparency** and an optional ghost silhouette fade
  (Edge fade, Opaque radius, Feather) rendered by the lab's avatar vertex shader;
- open the **avatar sculpt editor** (`/avatar-editor.html?avatar=<id>`, linked from **Edit avatar** in
  the Editor header) to edit existing Gaussian splats with MeshMixer-style brushes (**Elevate**, **Push**,
  **Smooth**, **Flatten**, **Blur**, **Transparent** and **Eraser**); Blur enlarges splat scales (Alt
  sharpens) and Transparent fades opacity by a configurable small **Fade step** percentage per dab:
  - **Face width** slider (80–120%) stretches or slims facial splats horizontally around the head
    centre — lower for slimmer cheeks/jaw, higher for a rounder face — with a soft falloff into the
    neck and top of the hat, integrated with undo/redo/reset and saved into `offset.ply`;
  - **Elevate** — hold to raise the surface along its outward normal (hold **Alt** to press inward);
  - **Push** — press on a patch and drag it across the view plane;
  - **Smooth** — relax/smooth neighbouring splats;
  - **Flatten** — pull a patch toward its average plane;
  - **Eraser** (`6` / `E`) — hold and drag to erase splats under the brush circle through the
    visible depth by setting their opacity logit to hidden; radius follows the brush radius and
    erasures participate in undo/redo/reset and are written to `offset.ply`;
  - brush radius, strength and front-surface depth reach controls; right-drag orbits, wheel zooms;
  - undo/redo (24 steps), reset to last loaded/saved state, download edited ZIP, and **Save changes**
    (rebuilds `offset.ply` only, preserves rig/animation/ARKit/iris metadata, uploads
    to Supabase Storage and updates the avatar URL with a new `?v=` cache-buster so Avatar Live and
    its HTTP cache immediately load the replaced ZIP); background, lighting and transform controls
    live exclusively in the Editor;
  - edits are rig-safe (same 20,018 anchors/order; the rig mesh is never modified) and cannot add
    new geometry or hands — the editor preview is a lightweight browser Gaussian approximation,
    while Avatar Live uses the full renderer;
- **Gaussian Avatar Live** (the public page) loads the manifest from Supabase and applies the
  selected avatar's background and lighting preset automatically. It has no background/lighting
  editing controls: visitors only interact with the avatar. URL params (`?bg=...&lightColor=...`)
  can still override the preset for shared links, and the static `manifest.json` stays as a fallback.

Setup (apply new migrations to the `avatar-studio` project; documented for reproductions):

1. Create a Supabase project and run `supabase/migrations/0001_avatars.sql` through
   `0013_avatar_engagement.sql` in the SQL Editor (in order). They create `public.avatars` (including `background`/`lighting`/`transform`/like/visitor counters
   presets, `is_favorite`, `thumbnail_url`, `tts_engine`, `tts_voice`, `background_path`,
   `thumbnail_path` and `share_token`), `public.pocket_voices`, `public.avatar_jobs` and
   `public.admins`, RLS policies, the `get_avatar_manifest()`, `get_shared_avatar(text)`,
   `set_default_avatar()` and `can_read_shared_avatar_asset()` functions, the public `avatars`,
   `backgrounds`, `thumbnails` and `pocket-voices` buckets with admin-only writes, and the private
   `portraits` and `avatar-private` buckets.
2. Create the admin user in **Authentication → Users** and grant admin access:
   ```sql
   insert into public.admins (user_id)
   select id from auth.users where email = 'your-admin-email@example.com'
   on conflict do nothing;
   ```
3. Configure Auth redirect URLs:
   - `https://<user>.github.io/<repo>/admin.html`
   - `http://127.0.0.1:5173/admin.html`
4. Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env.local` for local dev and as
   GitHub repository variables (Settings → Secrets and variables → Actions → Variables) for Pages
   builds. Use the publishable/anon key in the browser — never the `service_role` key. For the local
   portrait-creation worker only, add `SUPABASE_SERVICE_ROLE_KEY` to your local `.env.local` (never
   prefix it with `VITE_` and never add it to the browser build) and run `npm run worker`.

Security notes: the publishable key is public by design; RLS restricts avatar writes and storage
uploads to users listed in `public.admins`. Portrait creation stores source photos temporarily in the
private `portraits` bucket for the local worker and removes them after a successful build. Published
avatar ZIPs, background images and thumbnails are public because the app is public; unpublished avatar
assets live in the private `avatar-private` bucket and are reachable only through a revocable bearer
link and short-lived signed URLs. A private link is a capability URL: anyone who receives it can open
that avatar until it is revoked. Keep the non-commercial/AI-generated notices.
If Supabase env vars are missing, `/admin.html` shows a setup message and Avatar Live uses the static
manifest.

## Run locally

Requirements: Node `^20.19.0 || >=22.12.0` and pnpm.

```bash
pnpm install
pnpm dev
# http://127.0.0.1:5173/gaussian-lab.html
```

Build, stage the Pages artifact and run smoke tests:

```bash
pnpm build          # production build into dist/ (public app + Studio pages)
pnpm stage:pages    # minimal Pages artifact in dist-pages/ (Avatar Live at index.html, ~125 MB)
pnpm test           # emotion-tag parser + public app + Pages + editor smoke tests (headless Chromium)
```

`tests/emotion-tags-smoke.mjs` first verifies tag parsing/stripping directly: canonical and
case/whitespace tags, invented and truncated tags, Markdown-link preservation, exhaustive
chunk-split streaming, TTS-safe output and ARKit presets. `pnpm test:lab` covers avatar load,
static manifest fallback, notices/watermark, manual
expressions, hands-free on-device speech with a synthetic fake microphone (TinyASR + required
Silero VAD + tinylid auto language correction; skipped with a warning when the gitignored local
models are absent), VAD end-of-utterance auto-send to a deterministic mocked local-LLM worker,
streamed assistant bubbles in the left chat log, half-duplex STT pause/resume, sentence
segmentation into deterministic mocked PocketTTS WebGPU/CPU workers (8 built-in voices including
Marius and cloned voices), ARKit expression presets and TTS segment-start emotion synchronization,
the Live row model
selector/download indicator (mocked WebGPU primary and WASM/no-WebGPU fallback), head-turn drag
with fixed camera/body, wheel zoom/reset, absence of main-page scene editing controls, fake-camera
face-position following (moving-face feed + direction signs + Recenter), independent Copy face
emotion sharing the camera, and mobile layout. `pnpm test:pages` builds with
`PAGES_BASE=/avatar-studio/`, stages `dist-pages/`, serves it under that subpath and verifies the
lab root, mocked Supabase manifest, published-avatar selector, private `?share=<token>` pages,
admin unpublish/share/revoke controls, avatar ZIP, notices, admin login/config state,
watermark/disclosure and MediaPipe/model subpath requests. `pnpm test:editor` mocks Supabase
auth/storage and verifies brush edits, undo/redo/reset, rig-preserving ZIP repack and save.

## Deploying to GitHub Pages

**Live deployment:** https://tibssy.github.io/avatar-studio/

The repo includes `.github/workflows/deploy-pages.yml`:

1. Push the repo to GitHub (default branch `main`).
2. In **Settings → Pages**, set **Source** to **GitHub Actions**.
3. The workflow builds the app with the Pages base path from `actions/configure-pages`, stages
   only the runtime + manifest-declared avatars + notices/licence files, and deploys the
   artifact. Site root serves Gaussian Avatar Live (`index.html`).

The staged artifact contains no personal avatars, no source photos, no model weights, no ffmpeg,
and no old mesh POC. It includes MediaPipe WASM/model, TinyASR WASM runtime (`tinyasr/` with its
GPL license), ONNX Runtime Web for Transformers.js (`llm/`), fonts, one avatar ZIP, `notices.html`,
`LICENSE`, `THIRD_PARTY_NOTICES.md`, and `.nojekyll` (~125 MB total).

Local Pages simulation:

```bash
PAGES_BASE=/avatar-studio/ pnpm build && pnpm stage:pages
# dist-pages/ is served at /avatar-studio/ — pnpm test:pages automates this check
```

## Offline avatar creation

> Python tooling (`*.py`), virtual environments, source photos and personal avatar bundles are
> intentionally gitignored and stay local-only. The public repo tracks the web runtime, manifest,
> tests, deployment workflow, docs and the default publishable avatar.

```bash
# from this repo; default engine is LAM-20K (~80 s on CPU)
scripts/create_avatar.sh /path/to/portrait.jpg my-avatar
# output ZIP is written under my_avatars/ (or pass an explicit path as third arg)

# optional jaw/likeness refinement (needs dev server + external research venv)
/path/to/avatar-research/.venv-omg/bin/python scripts/refine_avatar.py \
  --zip my_avatars/my-avatar.zip --source /path/to/portrait.jpg \
  --out my_avatars/my-avatar-refined.zip
```

Then copy the publishable ZIP to `public/avatars/` and add it to the manifest. See
[docs/gaussian-avatar-lab.md](docs/gaussian-avatar-lab.md) for builder details, source-photo tips,
refinement, rig mapping, research checkouts and limitations. The OMG-Avatar engine remains available
as an optional dev-only comparison (`ENGINE=omg`), but no OMG assets or presets are shipped.

## Project layout

```text
gaussian-lab.html              Gaussian Avatar Live public page (topbar: Avatar Live; built as Pages index.html)
admin.html                     Gaussian Avatar Studio page (magic link, uploads, cards, manifest editing)
editor.html                    Studio Editor (background/lighting/voice/transform presets, TTS + cloned voices, default toggle)
avatar-editor.html             Studio avatar sculpt editor (Elevate/Push/Smooth/Flatten brushes, undo/redo, save ZIP)
public/
  avatars/manifest.json        avatar registry (default + entries)
  avatars/elf-me-01-refined.zip default avatar bundle
  models/                      MediaPipe face_landmarker.task + canonical mesh
  mediapipe/wasm/              synced from @mediapipe/tasks-vision (gitignored)
  llm/                         ONNX Runtime Web WASM runtime for Transformers.js (build-generated, gitignored)
  tinyasr/                     TinyASR WASM runtime + GPL license + corresponding-source/build info (models fetched at runtime)
  notices.html                 deployed licensing/disclosure page
src/
  gaussian-lab.ts              renderer, face-follow tracking, expressions, lighting, backgrounds, manifest
  gaussian-lab.css
  admin.ts                     Supabase magic-link auth, uploads, manifest editing
  admin.css
  editor.ts                    Studio Editor (embedded lab preview, scene/TTS/voice presets, cloned voices, default toggle)
  editor.css                   shared Editor/sculpt layout styles
  avatar-editor.ts             rig-aware Gaussian splat sculpt editor (preview, brushes, ZIP export/save)
  editor-shell.css             Editor-specific layout/voice sidebar overrides
  backgroundGhost.ts           shared ghost-edge background image mask + studio backdrop renderer
  avatarGhost.ts               shared per-avatar transparency/ghost-edge preset schema + normalization
  avatarTransform.ts           shared per-avatar position/size/orientation preset schema + normalization
  lib/avatarStorage.ts         private avatar bucket helpers, share tokens, signed URLs and object copy/remove
  lib/avatarEngagement.ts      anonymous visitor ID, avatar likes and visitor/view tracking RPCs
  thumbnails.ts                hidden-lab-iframe thumbnail capture for admin/Editor/avatar sculpt editor
  lib/avatarTracking.ts        lazy MediaPipe landmark + blendshape loader, face target (base-path aware)
  lib/pocketWebgpuTts.ts       PocketTTS streaming player for WebGPU/CPU workers (built-in + cloned voices), chunk scheduler + envelope mouth
  lib/pocket/                  PocketTTS WebGPU/CPU workers, model base resolver, pure-JS Unigram tokenizer, safetensors parser
  lib/ttsPlayback.ts           shared TTS stream types + audio-envelope mouth animation helpers
  lib/voiceFx.ts               native Web Audio robot/GLaDOS-inspired voice-effect chains + parser
  lib/tinyasr/                 live STT client (AudioWorklet 16 kHz resampler, tinylid language switch/replay), TinyASR WASM worker + protocol
  lib/llm/                     LLM client + Transformers.js worker, llama.cpp/wllama backend, Gemini BYOK and emotion parser (LFM3-1.7B / LFM2.5 models from Hugging Face)
  lib/ttsCatalog.ts            shared TTS engine/voice catalog for Avatar Live + Studio
scripts/
  stage-pages.mjs              minimal Pages artifact + avatar allowlist guard
  avatar-worker.mjs            local Option-A worker polling Supabase avatar_jobs (OMG/LAM/UIKA builds)
  copy-mediapipe-assets.mjs    syncs MediaPipe face-tracking vision WASM for dev/build
  copy-llm-assets.mjs          syncs ONNX Runtime Web + wllama/llama.cpp WASM runtimes into gitignored public/llm/
  create_avatar.sh             offline builder (LAM-20K default, OMG optional)
  export_lam_bundle.py         LAM ZIP exporter (local-only Python, gitignored)
  export_omg_bundle.py         OMG ZIP exporter (local-only Python, gitignored)
  refine_avatar.py             jaw/likeness refinement (local-only Python, gitignored)
  iris_occlusion.py            blink/eyeball occlusion metadata (local-only Python, gitignored)
  lam/, omg/, uika/            local-only Python reconstruction helpers (gitignored)
  refine/                      deterministic refinement renderer + landmarks
tests/
  emotion-tags-smoke.mjs       emotion-tag parser/stripper, streaming chunk-split + ARKit preset tests
  voice-fx-smoke.mjs           robot/GLaDOS Web Audio graph, filters, bypass and cleanup tests
  lab-smoke.mjs                full lab Playwright smoke test
  pages-smoke.mjs              subpath Pages staging smoke test
  editor-smoke.mjs             mock-Supabase sculpt editor test (brushes, undo/redo, ZIP save)
  stt-model-server.mjs         offline test helper serving gitignored TinyASR models
  fixtures/                    public-domain NASA test portrait/clips + synthetic TTS speech clip
supabase/migrations/0001_avatars.sql  Supabase schema, RLS, RPCs, storage bucket
supabase/migrations/0002_avatar_appearance.sql  per-avatar background/lighting presets
supabase/migrations/0003_avatar_favorites_backgrounds_thumbnails.sql  favorites, thumbnails, background image bucket
supabase/migrations/0004_avatar_transform.sql  per-avatar position/size/orientation transform + manifest field
supabase/migrations/0005_avatar_tts_voices.sql  per-avatar TTS engine/voice, PocketTTS cloned voices bucket/table + manifest fields
supabase/migrations/0006_avatar_jobs.sql  queued portrait creation jobs + private portraits storage bucket
supabase/migrations/0007_avatar_job_modes.sql  allow OMG-only 20k/80k job modes
supabase/migrations/0008_avatar_job_uika_mode.sql  allow UIKA 82k job mode
supabase/migrations/0009_avatar_job_lam80k_mode.sql  allow LAM 80k job mode
supabase/migrations/0010_avatar_job_morph_modes.sql  allow full/reduced 30-morph variants
supabase/migrations/0011_tts_models_bucket.sql  public tts-models storage bucket (hosted PocketTTS voices)
supabase/migrations/0012_private_avatar_links.sql  private avatar bucket, share tokens/RPC and signed-URL policies
supabase/migrations/0013_avatar_engagement.sql  anonymous browser likes/visits, RPCs and admin card counters
.github/workflows/deploy-pages.yml
docs/gaussian-avatar-lab.md
LICENSE                        GNU GPL v3.0 or later (combined app; third-party components remain under their own licenses)
THIRD_PARTY_NOTICES.md
```

## Licensing

- **Project source code / combined app:** **GNU GPL v3.0 or later** — see [LICENSE](LICENSE).
  Copyright (c) 2026 avatar-studio contributors. Third-party components remain under their own
  licenses below; the GPL-3.0-or-later license applies to the project code and the combined
  distributed application (including the TinyASR integration).
- **Default avatar / LAM-20K / LAM_WebRender / FLAME:** LAM code is Apache-2.0; LAM weights are
  **CC BY-NC 4.0** per the repo's `LICENSE_WEIGHT` (HF model-card metadata says CC BY 4.0; treat as
  non-commercial until clarified). FLAME is non-commercial. The avatar bundle is a modified derived
  work (jaw/likeness offset refinement, iris-occlusion metadata, runtime relighting shader); source
  portrait not distributed. These non-commercial avatar assets are **not** covered by the GPL
  license and keep the demo research/non-commercial. Attribution: [aigc3d/LAM](https://github.com/aigc3d/LAM),
  [3DAIGC/LAM-20K](https://huggingface.co/3DAIGC/LAM-20K),
  [aigc3d/LAM_WebRender](https://github.com/aigc3d/LAM_WebRender),
  [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).
- **Runtime components:** `@myned-ai/gsplat-flame-avatar-renderer` (MIT), Three.js (MIT), JSZip
  (MIT), MediaPipe (Apache-2.0), ONNX Runtime Web (MIT), `@huggingface/transformers` (Apache-2.0),
  `@wllama/wllama` (MIT), Inter/JetBrains Mono fonts (OFL 1.1). These are compatible with GPL-3.0-or-later and remain under
  their own licenses. The local PocketTTS-100M model bundles are downloaded under their own
  CC-BY-4.0 licences (`danyalmalik/Pocket-TTS-ONNX-WebGPU` and `KevinAHM/pocket-tts-onnx`, both
  derived from Kyutai PocketTTS; attribution required) and are gitignored, not committed. Built-in
  voice states come from `kyutai/pocket-tts-without-voice-cloning` (CC-BY-4.0 with per-voice
  CC0 / CC-BY-4.0 / CC-BY-NC-4.0 source recordings; see `THIRD_PARTY_NOTICES.md`). User-uploaded
  cloned voice `.safetensors` files are not part of the repository.
- **Local LLM models (Live voice conversation):** Liquid AI **LFM3-1.7B**, **LFM2.5-1.2B** and **LFM2.5-350M** ONNX
  exports (default Transformers.js backend) and official GGUF exports (optional `llamacpp`/wllama
  backend) are downloaded from their official Hugging Face repositories on demand and are not
  committed or redistributed by this repository. They are licensed under the **LFM Open License
  v1.0** (free to use for research and by organizations under $10M annual revenue; a separate
  commercial license is required above that; include the LFM license/attribution if redistributing
  model files). They are not covered by the project's GPL-3.0-or-later license. Transformers.js and
  ONNX Runtime Web are Apache-2.0 / MIT.
- **TinyASR (Live speech detection):** runtime, tinylid language detector and speech/punctuation
  models are **GPL-3.0-or-later**, matching the project license (`public/tinyasr/LICENSE`).
  Corresponding source, exact upstream commit, build steps and model checksums are documented in
  [public/tinyasr/SOURCE.md](public/tinyasr/SOURCE.md) (upstream
  [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) commit
  `39021c5372df3d311c9968583c60331e03ab097b`; models also at
  [TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR)). Silero VAD is MIT.
- **Not shipped:** OMG-Avatar checkpoint/preset/watermark asset, ffmpeg.wasm, personal avatars,
  source photos, TTS model weights/checkpoints. TinyASR's GPL runtime and models are used only by
  the optional Live feature and are documented in `public/tinyasr/`; OMG tooling in the repo is
  academic research-only, non-commercial.
- **Test fixtures:** NASA portrait of Neil Armstrong (public domain, Wikimedia Commons) and a
  synthetic TTS speech WAV for STT tests; not loaded by the deployed app. See
  [tests/fixtures/README.md](tests/fixtures/README.md).
- **Visible on the lab:** plain-text “AI Generated” badge, non-commercial research disclosure, and a
  link to [public/notices.html](public/notices.html) (deployed as `/notices.html`), plus
  `LICENSE`, `THIRD_PARTY_NOTICES.md` and `tinyasr/SOURCE.md` in the Pages artifact.

Do not use these non-commercial research weights, derived avatars or demo assets in a commercial
product without replacing them with appropriately licensed components. This is a good-faith
summary, not legal advice. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
