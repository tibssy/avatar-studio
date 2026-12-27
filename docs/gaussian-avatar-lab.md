# Gaussian Avatar Live — lightweight 3DGS avatars

`/gaussian-lab.html` is **Gaussian Avatar Live** (topbar: **Avatar Live**): a **lightweight, orbitable 3D Gaussian head avatar** generated offline from one portrait and rendered/animated entirely in a static web page. The public deployment is this app only, served at the site root. (Research notes in this repository still use the name Gaussian Avatar Lab; editing tools live in Gaussian Avatar Studio.)

## Current avatar and manifest

| URL | Generator | Splats | Bundle | Notes |
| --- | --- | --- | --- | --- |
| `/gaussian-lab.html` (Pages `/`) | **LAM-20K + jaw/likeness refinement** | 20,018 | **4.1 MB** | **Default.** `elf-me-01-refined.zip` ("Elf me 01"), built from the project author's own transformed portrait; corrected chin/jaw proportions |
| `?avatar=<id>` | Manifest entry | 20,018 | ~4 MB | Selects an entry from `public/avatars/manifest.json`; unknown ids fall back to `default` |

`public/avatars/manifest.json` is the avatar registry:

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

Manifest entries may also include `background` (`{ "mode": "studio" }`, `{ "mode": "gradient", "from": "#rrggbb", "to": "#rrggbb" }`, or `{ "mode": "image", "url": "https://…", "ghost": { "enabled": true, "radius": 16, "blur": 10, "margin": 0 } }`), `lighting` (`{ color, intensity, brightness, x, y, z }`) and `transform` (`{ position: { x, y, z }, scale, orientation: { yaw, pitch, roll }, ghost?: { enabled, transparency, edgeAmount, innerRadius, feather }, talkText?: string }`, position in scene metres around default framing, orientation in degrees applied around the head centre, optional avatar ghost effect and Talk phrase) presets; the app applies them when the avatar loads, before URL overrides (`?ghost=1`, `?transparency=0..100`, `?ghostAmount=0..100`, `?ghostInner=metres`, `?ghostFeather=metres`). Image `ghost` values are percentages of the smaller viewport side: `radius` rounds the mask corners (0–50), `blur` softens the inward alpha fade (0–30), and `margin` insets the image from the frame (0–30). The runtime fetches the manifest at startup and resolves `url` against the Vite base path; absolute `https://` URLs are also accepted. To add another avatar, build/refine its ZIP into `public/avatars/<id>.zip`, add a manifest entry (and change `default` if wanted), and re-run the tests. For multiple avatars served from a database later, return the same JSON shape from an API and point the manifest fetch in `src/gaussian-lab.ts` at it — no renderer changes are needed. `scripts/stage-pages.mjs` refuses to publish any avatar ZIP not declared in the manifest, so personal bundles stay out of the Pages artifact.

All entries share the same runtime:

- **Renderer:** `@myned-ai/gsplat-flame-avatar-renderer` 1.4.0 — WebGL2 3DGS, WASM radix sort, FLAME/ARKit GPU skinning.
- **Rig:** `skin.glb` from the LAM sample ZIP — 20,018-vertex FLAME mesh, 262-bone skeleton, 51 ARKit morph targets; `animation.glb` supplies 12 baked clips (idle + speak variants).
- **Tracking:** MediaPipe Face Landmarker, **lazily loaded only when the camera starts**: face landmarks, blendshapes, and facial transformation matrix (head pose). **Track face** drives eyes + slight head movement toward the user's face position; **Copy face emotion** independently copies calibrated facial expressions, head turns/tilts, and eye movement. Both toggles share one camera stream.
- **UI:** **Track face**, **Copy face emotion**, **Recenter**, **Live** (on-device speech detection with TinyASR + Silero VAD and tinylid auto language detection/correction), **Chat** (on-device local LLM chat with Liquid AI LFM3-1.7B / LFM2.5 fallback models from Hugging Face), Idle motion, Smile, Talk, Blink, Reset view, wheel zoom, mobile layout. Dragging on the public page turns only the **head** (neck/head bones) while the camera and body stay stationary; the embedded Studio scene preview keeps orbit controls for inspecting transforms. The public page intentionally has **no background or lighting editing controls** — visitors only interact with the avatar.
- **Backgrounds:** Studio (default dark studio), Gradient or Image presets are configured by an admin in the **Studio Editor** and applied automatically when the avatar loads. Backgrounds are rendered inside the WebGL scene via `scene.background`; preset images are cropped to cover the viewport and dimmed/vignetted for readability. Image presets can enable **Ghost edges**: a rounded-rectangle alpha mask with a smooth inward fade (controlled by radius, blur and margin) composites the image over the dark studio backdrop so its edges dissolve like the avatar's Gaussian splat silhouette. The public page has no background picker or local upload UI.
- **Lighting:** configured by an admin in the Studio Editor (color, brightness 55–160%, intensity 0–100%, 3D X / Y / Z position 0–100%) and applied automatically on load; there are no lighting controls on the public page. Lighting has two layers:
  - **Dynamic face relighting:** the splat vertex shader is patched at runtime with four uniforms (`uLightPos`, `uLightColor`, `uLightIntensity`, `uHeadCenter`). Each Gaussian gets a pseudo-normal from its skinned world position relative to the head centre; the shader applies Lambert diffuse + distance attenuation + ambient, so moving the light changes shading across the actual avatar face (not just a screen overlay). Z places the light in front of or behind the head, producing front key light or back/rim light.
  - **Scene key light:** a non-interactive `screen` radial highlight and `multiply` falloff shadow over the canvas, plus a CSS `brightness()` filter. The highlight tightens/brightens as Z moves forward and broadens/dims as Z moves behind.
- **Disclosure:** a plain-text “AI Generated” badge, a non-commercial research notice and a link to `notices.html` are always visible (desktop and mobile). `notices.html`, `LICENSE` and `THIRD_PARTY_NOTICES.md` ship in the Pages artifact. No OMG-Avatar asset or watermark PNG is included.
- **Identity:** the default “Elf me 01” avatar is built from the project author's own transformed portrait (source photo not distributed). The NASA public-domain portrait remains only as a test fixture for the background upload / fake-camera tests.

Screenshots from the automated test are in `test-artifacts/lab-*.png`.

## How creation works

Avatar creation is offline; the web page is static and never trains in-browser.

```text
portrait.jpg
   │
   ▼
OMG tracker (CPU): face crop + matte on white + FLAME shape code   [~20 s]
   │
   ├──► LAM-20K CPU forward (default) ──► 20,018 raw Gaussians       [~50 s]
   │         │
   │         ▼
   │    scripts/export_lam_bundle.py ──► my_avatars/<name>.zip      [4.07 MB]
   │
   └──► OMG-Avatar LOD1 CPU recon (ENGINE=omg, dev-only) ──► 20,018 Gaussians [~25 s]
             │
             ▼
        scripts/export_omg_bundle.py ──► my_avatars/<name>.zip     [3.80 MB]
```

Publishable avatars are copied to `public/avatars/<id>.zip` and declared in `public/avatars/manifest.json`. The rig source lives in `assets/lam-sample.zip`; personal bundles and source photos stay in the gitignored `my_avatars/` directory.

### One-command builder

```bash
# from this repo; default engine is LAM-20K; output goes to my_avatars/<name>.zip
scripts/create_avatar.sh /path/to/your-portrait.jpg my-avatar

# optional explicit output path
scripts/create_avatar.sh /path/to/your-portrait.jpg my-avatar /path/to/out.zip

# OMG-Avatar LOD1 instead (dev-only; no OMG assets are shipped)
ENGINE=omg scripts/create_avatar.sh /path/to/your-portrait.jpg my-avatar

# to publish: copy my_avatars/my-avatar.zip -> public/avatars/my-avatar.zip,
# add it to public/avatars/manifest.json, then open
# http://127.0.0.1:5173/gaussian-lab.html?avatar=my-avatar
```

The script needs the external research checkouts/venvs (not committed here). It auto-detects `$HOME/VSCodeProjects/avatar-research`, `$HOME/avatar-research`, or `../avatar-research`; override the root with `AVATAR_RESEARCH_DIR` or individual paths with:

| Variable | Default | Used for |
| --- | --- | --- |
| `AVATAR_RESEARCH_DIR` | auto-detected | Root containing `omg-avatar/`, `lam/`, `.venv-omg/`, `.venv-lam/` |
| `OMG_DIR` | `$AVATAR_RESEARCH_DIR/omg-avatar` | Tracking (+ OMG engine) |
| `OMG_PY` | `$AVATAR_RESEARCH_DIR/.venv-omg/bin/python` | Tracking (+ OMG engine) |
| `LAM_DIR` | `$AVATAR_RESEARCH_DIR/lam` | LAM-20K engine |
| `LAM_PY` | `$AVATAR_RESEARCH_DIR/.venv-lam/bin/python` | LAM-20K engine |
| `ENGINE` | `lam` | `lam` or `omg` |
| `SCALE_MULT` | `1.0` | Gaussian scale multiplier |
| `RIG_ZIP` | `assets/lam-sample.zip` | LAM-format rig source for exported ZIPs |

The default `public/avatars/elf-me-01-refined.zip` was built with this pipeline and then refined; the NASA portrait was used only for the earlier sample demo and test fixtures.

### Best source photo

- Sharp, front-facing, well-lit portrait; neutral or relaxed expression.
- No sunglasses or hands covering the face; head fills roughly 40–60% of the frame.
- Only use a photo of yourself or one you have permission to use.
- The tracker crops to the face and shoulders; the mouth/eyes are reconstructed, while clothing beyond the neck is a soft Gaussian cloud.
- If tracking fails, the builder exits with a clear “No face detected” error — try a tighter, more frontal crop.

## Per-avatar jaw/likeness refinement

Raw LAM-20K faces tend to have a long/heavy lower face and jaw/chin proportions that differ from the source photo. `scripts/refine_avatar.py` adds an offline refinement stage that works on any avatar ZIP:

```bash
# dev server must be running (http://127.0.0.1:5173)
$AVATAR_RESEARCH_DIR/.venv-omg/bin/python scripts/refine_avatar.py \
  --zip my_avatars/my-avatar.zip \
  --source my_avatars/source-portrait.png \
  --out my_avatars/my-avatar-refined.zip

# copy to public/avatars/, add to manifest, then open ?avatar=my-avatar-refined
```

What it does:

1. Measures 68-point facial proportions on the source portrait and on neutral front renders of the avatar (Playwright + `face-alignment`).
2. Optimizes five smooth canonical-space deformation parameters:
   - `s_mid` — vertical scale between the eye line and mouth
   - `s_low` — vertical scale below the mouth (chin length)
   - `sx_face` — cheek/upper-face width
   - `sx_jaw` — jaw width
   - `sx_chin` — chin width
3. Rewrites only `offset.ply` x/y/z; the rig, attributes, animation clips and 52 ARKit channels are untouched, so the refined ZIP loads exactly like any other avatar.

Typical run: **~2–3 minutes per avatar on CPU** (about 20–30 renders, ~5 s each). The optimizer starts from both the untouched avatar and a data-driven ratio guess, then runs coordinate descent.

Options:

- `--extra photo2.jpg --extra photo3.jpg` — average the target proportions over more reference photos of the same person.
- `--params "s_mid=0.95,s_low=0.94,sx_face=1.02,sx_jaw=1.08,sx_chin=1.08"` — apply manual values without optimizing.
- `--params "... ,chin_forward=0.01"` — optional chin forward/back shift in metres (manual; not optimized automatically because that needs a side view).
- `--max-evals 32` — search budget.
- A report with target/initial/final ratios and parameters is written next to the output as `<out>.json`.

The default published avatar is `elf-me-01-refined.zip`; older personal examples are archived outside `public/` in `my_avatars/`.

**Limits:** this is a 2.5D proportion correction, not a new identity reconstruction. It fixes lower-face length, chin/jaw width and midface proportions measured from front landmarks; it cannot recover texture detail or true 3D profile depth that the one-shot model never saw. Side-view profile correction needs a real 3D profile loss with side photos/video (future work). It also depends on the dev server and Playwright being available.

## Rig and coordinate mapping (important)

The browser renderer builds each splat center as:

```text
center = rig_bind_vertex + ply_xyz + morph_targets(weights)
world  = LBS(center, 262-bone skeleton)
```

The renderer anchors **one Gaussian per rig vertex**. Both LAM-20K and OMG-Avatar LOD1 produce 20,018 Gaussians in the same subdivided-FLAME vertex order as the rig, so no remeshing is needed. The subtle part is the PLY offset space:

- The rig's bind mesh is the LAM sample's shaped FLAME mesh plus a constant world offset (about `[-0.0003, 1.6701, 0.0412] m`).
- **LAM-20K:** LAM's `offset` is relative to that identity's shaped FLAME vertices. `export_lam_bundle.py` writes `lam_offset + (lam_query_points − rig_canonical_vertices)`, so `rig_bind_vertex + ply_xyz` equals LAM's canonical Gaussian position in bind space.
- **OMG-Avatar:** OMG head Gaussians sit exactly at the identity's canonical FLAME vertices, so `export_omg_bundle.py` writes `(omg_canonical_vertices + rig_offset − rig_bind_vertices)`, i.e. the identity-shape delta from the rig mesh.
- **Fixed bug:** an earlier OMG export wrote the absolute OMG vertex coordinates as PLY offsets. Because the renderer adds the rig vertex, that double-counted the FLAME template, inflated the head and forced a 3× scale hack to hide the resulting gaps. Fixing the offset space shrank the avatar to the correct size, made 1.0× native scales crisp, and moved the default camera from `z=1.0` to `z=0.62`. Existing custom avatars built before this fix should be rebuilt to get the improved proportions and sharpness.

Attribute mapping:

| PLY field | LAM-20K | OMG-Avatar LOD1 |
| --- | --- | --- |
| `x, y, z` | `offset + (query_points − rig_canonical)` | `canonical_verts + rig_offset − rig_vertices` |
| `f_dc_0..2` | `shs[:, 0, :3]` (sigmoid RGB) | `colors[:, :3]` (sigmoid RGB) |
| `opacity` | `logit(clamp(opacity, 1e-4, 1−1e-4))` | same |
| `scale_0..2` | `log(scaling)` | `log(scales / 5.0)` |
| `rot_0..3` | LAM `rotation` **as-is** `(x, y, z, w)` | identity `(0, 0, 0, 1)` |

Notes:

- LAM's rotation tensor is already in the `(x, y, z, w)` order consumed by this renderer. Converting it from `wxyz` visibly spikes the shoulders; using it raw produces clean hair/clothing. (`export_lam_bundle.py` defaults to `--rotation-mode raw`; `wxyz` and `identity` remain available for debugging.)
- OMG's rotation head is effectively identity: upstream calls `F.normalize(rot)` with the default `dim=1`, collapsing quaternions to ~1e-4 and producing axis-aligned covariance in its rasterizer.
- Both exporters use scale multiplier **1.0**. Larger values blur the face once offsets are correct.

## Research setup (what the builder expects)

### OMG-Avatar (tracker + optional OMG engine)

- Checkout: `$HOME/avatar-research/omg-avatar` with `ckpts/omg_ckpt.pt`, `assets/`, and `data/videos/obama`.
- Venv: `$HOME/avatar-research/.venv-omg` (Python 3.12, PyTorch 2.4.1+cu121, PyTorch3D 0.7.8, custom `diff_gaussian_rasterization_32d`).
- The local **Quadro M4000 8 GB (CC 5.2)** hung the GPU during the stock `inference.py` model load; the process could not be killed and needs a reboot to clear. All scripts here run the model on CPU with `CUDA_VISIBLE_DEVICES=""`. A cloud GPU is still required for OMG's neural-upsampled video output.
- Scripts: `scripts/omg/track_portrait.py` (crop + matte + FLAME shape code, optional `--white-out`), `scripts/omg/export_omg_cpu.py` (raw LOD1 reconstruction + canonical/template vertices).

### LAM-20K (default quality engine)

- Checkout: `$AVATAR_RESEARCH_DIR/lam`.
- Weights: `model_zoo/lam_models/releases/lam/lam-20k/step_045500/{config.json,model.safetensors}` (2.2 GiB, from `3DAIGC/LAM-20K`).
- Assets: `pretrained_models/human_model_files` (from `3DAIGC/LAM-assets` → `LAM_human_model.tar`).
- Venv: `$HOME/avatar-research/.venv-lam` (Python 3.12, PyTorch 2.4.1, PyTorch3D 0.7.8, diffusers, accelerate, safetensors, etc.).
- CPU-only raw-inference patches in the research checkout (not upstream):
  - Removed `@torch.compile` on the two forward paths.
  - DINOv2 wrapper defaults to `pretrained=False` because the 2.2 GiB checkpoint already contains all encoder weights.
  - Optional `diff_gaussian_rasterization` import in `gs_renderer.py` (rendering is not used).
  - CPU fallback in `FlameHead.get_subdivider`.
  - `flame2023.pkl` converted to plain NumPy arrays to remove the Python-3.12-incompatible `chumpy` dependency.
- `scripts/lam/export_lam_cpu.py` runs DINOv2-L/14 + 10-layer transformer + Gaussian head on CPU in ~50 s and dumps the 20,018 Gaussians, query points and template points.
- LAM's own FLAME tracker and Blender/OpenAvatarChat export were **not** needed: the OMG tracker provides the 512 px white-background crop and FLAME shape code, and the browser ZIP is packed directly with `scripts/export_lam_bundle.py`.

## Browser runtime

- `src/gaussian-lab.ts` owns the renderer, OrbitControls, procedural idle/talk/smile/blink, camera loop and HUD.
- `src/lib/avatarTracking.ts` is dynamically imported on the first camera start; it loads MediaPipe with `outputFaceBlendshapes: true` and `outputFacialTransformationMatrixes: true` (GPU delegate, CPU fallback) and computes a mirrored face center + scale from the landmarks, ARKit blendshape scores, and head pose angles (radians, YXZ) from the facial transformation matrix. Initial page load does not pay for MediaPipe.
- **Render cap:** the renderer self-driven loop is throttled to **60 fps by default** (even on high-refresh displays; the topbar `60 FPS` pill/toggle switches live between 60 and 30, and `?fps=30` starts in low-power mode). Animation weights, ARKit smoothing and OrbitControls damping still update on `requestAnimationFrame`, while skinning/morph upload/rasterization only run at the capped rate. `window.__gaussianLab.getRenderStats()` exposes the target, rendered frame count and recent actual FPS, and `setTargetFps(n)` changes it programmatically. The old duplicate `renderer.render()` call after scene setup was removed so only one throttled loop runs.
- OrbitControls is attached manually because the renderer package's built-in controls are disabled upstream. On the public page camera rotation is disabled: pointer drag drives manual neck/head bone yaw/pitch so the body stays stationary (wheel zoom still works; Reset view recentres both camera and head). In embedded Studio previews orbit rotation stays enabled to inspect the avatar. Orbit is limited to roughly ±26° yaw and −14°/+9° pitch because one-shot geometry smears at profile views.
- **Camera toggles:** **Track face** and **Copy face emotion** are independent toggles sharing one video stream. Starting either acquires the camera (and lazily loads MediaPipe); turning one off leaves the stream running for the other; turning both off stops the stream, hides the preview and resets calibration. **Recenter** is enabled only while Track face is calibrated. On Android Chrome the face landmarker uses the **CPU delegate first** because MediaPipe's GPU delegate can initialize and then fail during inference or lose its WebGL context; desktop still tries GPU first. If a GPU delegate throws while detecting or produces no detections after 6 s, the lab automatically rebuilds the landmarker on CPU and resets calibration. `getTrackingState()` reports `delegate`, `detectErrors`, `detectError` and video readiness for diagnostics; interface errors are also shown in the status line. `?mpDelegate=cpu|gpu` overrides the delegate choice.
- **Camera face-following:** the preview is mirrored, so landmark x is flipped (`1 - rawCenterX`) before comparing with the calibrated neutral. For the first 800 ms the average face center becomes the neutral baseline; after that, smoothed offsets (dead zone 0.012, full deflection ~0.14/0.12 frame units) drive two things:
  - **Eyes:** the renderer's camera-anchored gaze callback (`getGazeOffset`) receives `{ yawDeg, pitchDeg }` offsets (up to ±18° yaw / ±12° pitch; positive yaw = viewer's right, positive pitch = up). The renderer solves the eye rotation against the current head pose and writes the 8 `eyeLook*` morph channels; with Track face off or the camera stopped the offset decays to `{0, 0}`, keeping eye contact with the camera.
  - **Head:** the same target drives a slight turn on `neckLower` / `neckUpper` / `head` (max ~±0.11 rad yaw / ±0.07 rad pitch; rig convention +yaw = viewer's right, +pitch = down). No roll or user head-rotation copying.
  - **Recenter:** enabled once tracking is calibrated; sets the current smoothed face position as the new neutral baseline and zeroes the follow offsets (or restarts calibration if the face is momentarily lost). The status line shows `recentered` briefly.
  - **Face lost / stop:** smoothed follow offsets decay to zero, easing eyes and head back to camera center; turning off both toggles disables Recenter and resets calibration.
- **Copy face emotion:** when enabled, MediaPipe blendshape scores are calibrated over ~800 ms against the user's current neutral expression (baseline average), dead-zoned (0.05), gained (1.25) and smoothed (`0.36` per detected frame) before being applied to the ARKit expression weights. Head pose from MediaPipe's facial transformation matrix is calibrated over the same window and mirrored onto the neck/head bones (yaw gain 0.85, pitch 0.8, roll 0.55, smoothed over 12/s). The `eyeLook*` blendshape channels are also applied; while Copy face emotion is active the renderer's camera look-at callback returns null so those copied eye channels are not overwritten. It is independent of Track face, calibrates again each time it is toggled on, and sits underneath the manual Smile / Talk / Blink / Idle overlays (`max` combination). Manual expressions remain available when it is off.
- **Background/lighting internals:** the renderer package only draws `viewer.threeScene` when it has a visible child, so a tiny empty `Group` anchor is added to make `threeScene.background` render behind the splat mesh. The background texture is a `CanvasTexture` sized to the viewport aspect; Gradient/Studio URLs can be opened directly with `?bg=gradient&from=%230b1220&to=%231d4ed8` or `?bg=studio`. Lighting can be shared with `?lightColor=%23ffb36b&lightIntensity=0.5&brightness=1.1&lightX=70&lightY=25&lightZ=68`.
- **Base-path aware / GitHub Pages:** Vite `base` comes from `PAGES_BASE` (set by `.github/workflows/deploy-pages.yml` from `actions/configure-pages`). Runtime asset URLs (manifest, avatar ZIPs, MediaPipe WASM, landmarker model) resolve against `import.meta.env.BASE_URL` / `document.baseURI`. `scripts/stage-pages.mjs` copies `dist/` to `dist-pages/`, serves the lab as root `index.html`, copies `LICENSE` and `THIRD_PARTY_NOTICES.md`, adds `.nojekyll`, and refuses avatar ZIPs not listed in the manifest. The staged artifact is ~125 MB: lab runtime, MediaPipe, TinyASR WASM runtime, ONNX Runtime Web for Transformers.js (model weights fetched at runtime), fonts, one avatar ZIP, notices/licence files — no personal avatars, source photos, weights, ffmpeg or old mesh POC.
- **Manual expression buttons:** Smile drives `mouthSmile*`, `cheekSquint*`, `eyeSquint*`, `mouthDimple*`, `mouthUpperUp*`, `mouthStretch*`; Talk cycles six viseme presets into `jawOpen`/`mouthFunnel`/`mouthPucker`/… and switches the rig state to `Responding`; Blink pulses `eyeBlink*` (held for at least 3 frames so low-fps devices still show it); Idle motion adds a slow blink and micro head sway.
- **Blink / eyeball occlusion:** each avatar ZIP carries `iris_occlusion.json` (two index ranges per eye: the FLAME base eyeball vertices plus their split-vertex copies in the LAM/OMG 20k mesh). The renderer fades those splats out as `eyeBlinkLeft` / `eyeBlinkRight` close, so the opaque eyelids hide the eyeballs instead of letting them show through. `scripts/iris_occlusion.py` computes the ranges from `skin.glb`'s connected components and is run by both exporters, the refiner and the one-command builder; existing ZIPs can be patched in place with `python scripts/iris_occlusion.py --zip public/avatars/*.zip`. UIKA rigs have no native FLAME eyeballs (their visible eyes are baked onto main-head splats), so the UIKA exporter instead writes an `eye_recolor` block into `iris_occlusion.json` (551 eye-coloured splat indices grouped by eye plus a skin tone sampled from their neighbourhood) and synthesises `eyeLook*` morph translation for the visible eye region (smooth falloff so lids stay put). The lab's `installEyeRecolor()` vertex-shader patch mixes those eye splats toward that local skin tone as `eyeBlink*` closes, preventing a translucent eyelid/iris stripe while leaving LAM/OMG iris fading untouched.
- **Local LLM chat (LFM on Hugging Face):** the **Chat** button opens a compact chat panel (`src/lib/llm/llmClient.ts`, `src/lib/llm/llmWorker.ts`) using `@huggingface/transformers` 4.3.2 in a module Worker. Official LiquidAI ONNX exports are fetched on demand from Hugging Face and cached in the browser's Cache API: **LFM3-1.7B** (`LiquidAI/LFM3-1.7B-ONNX`; q4f16 on WebGPU, q4 when the adapter lacks `shader-f16`; 1.73B, 256K context) is the primary model; **LFM2.5-1.2B** (`LiquidAI/LFM2.5-1.2B-Instruct-ONNX`; q4 WebGPU) and **LFM2.5-350M** (`LiquidAI/LFM2.5-350M-ONNX`; q4 WebGPU / q4f32 WASM) are fallbacks. Hardware WebGPU is detected at startup; without it, the UI selects LFM2.5-350M and loads the CPU/WASM `q4f32` graph (the larger exports use `GatherBlockQuantized`, which ORT Web's WASM backend does not implement). `scripts/copy-llm-assets.mjs` copies ONNX Runtime Web's WASM runtime into gitignored `public/llm/` so no CDN runtime is needed. Generation uses short 128-token replies, keeps the last 12 messages, streaming tokens via `TextStreamer`, and passes recommended sampling parameters (temperature 0.1, top-k 50, repetition penalty 1.05/1.1). LFM3's ONNX graph names the generation input `logits_to_keep`; the worker exposes that input through `forward_params` and supplies a shape-`[1]` int64 tensor, since Transformers.js only auto-handles `num_logits_to_keep`. LFM3 thinking is disabled via the chat template (`enable_thinking: false`). The chat is scope-limited to local text chat for now; it is not yet wired to Live STT, avatar mouth or TTS. Optional overrides: `?llmModel=`, `?llmBackend=auto|webgpu|wasm`, `?llmHost=`, or `VITE_LLM_MODEL_HOST`. Models are **LFM Open License v1.0**, separate from the project GPL.
- **TTS / lip sync:** avatar TTS is configured per avatar in the Studio Editor (`tts_engine`/`tts_voice`, engines `pocket`/`phonon`/`kokoro`/`off`; **Talk text** is an optional up-to-500-character phrase stored in `transform.talkText` and used for both Talk and **Test voice**, falling back to the built-in magic line when blank; **Test voice** calls `__gaussianLab.configurePreviewTts` + `__gaussianLab.testTtsVoice` on the embedded preview). `src/lib/mediapipeTts.ts` uses MediaPipe Tasks Text-to-Speech streaming with 24 kHz PCM chunks; model loading and synthesis run in `src/lib/mediapipe/mediapipeWorker.ts` (module Worker with an emscripten/importScripts loader shim) so the main thread stays free for lip-sync rendering at the configured 60/30 fps cap. PocketTTS-100M (firstChunk ~200 ms, ~5.2 s audio in ~2.3 s) and Phonon-31M (~1.9 s for ~6.2 s audio) run on CPU; measured main-thread `requestAnimationFrame` max gap during Pocket/Phonon speech was ~28 ms with no frames above 34 ms. Kokoro-82M uses WebGPU/CPU in the Worker (on the old Quadro M4000 its WebGPU vocoder still competes with the avatar's WebGL renderer during the initial synthesis burst). Mouth motion is non-native (audio-envelope + deterministic syllable shape), not phoneme-accurate. PocketTTS cloned voices (`clone:<id>`) are Kyutai voice-state `.safetensors` files uploaded in Studio; `src/lib/pocket/pocketWebgpuWorker.ts` loads them into the 4-bit ONNX WebGPU Pocket runner (`preferredOutputLocation: 'gpu-buffer'` keeps KV/Mimi state on GPU; streaming 80 ms frames). Local model bundles are gitignored under `my_avatars/`; MediaPipe audio WASM is copied into `public/mediapipe/audio/` and ONNX Runtime Web into `dist/assets` so the static build ships the runtimes without shipping model weights.
- **Live speech detection (STT):** the **Live** button requests the microphone, captures it through an AudioWorklet (`src/lib/tinyasr/tinyasrClient.ts`) that resamples to 16 kHz mono in 40 ms chunks, records the chunks for replay, and posts audio to a module Worker (`src/lib/tinyasr/tinyasrWorker.ts`) running TinyASR WASM (`public/tinyasr/tinyasr-relaxed.wasm` with `tinyasr.wasm` fallback). The worker always loads **Silero VAD** (`silero_vad.onnx.gz`) and passes it required to `tinyasr_load()`, loads `tinylid.bin.gz` spoken-language identification, lazily loads the selected language model (`en-ru-uk.tzf.gz` or `hu-fi-et.tzf.gz`) plus optional `tinypar.tpar.gz`, and returns TinyASR streaming events (`partial`/`commit`/`replace`). **Auto language detection/correction** mirrors the TinyASR web demo: the client filters recorded audio to speech, runs tinylid at 1/2/5/10/20 s of speech with confidence thresholds `0.85/0.75/0.6/0.6/0.6` (and a final check at Stop from `0.4` when unsure), and when a new language is confidently detected posts a `replay` message. The worker loads that language's model and replays all recorded chunks into a fresh TinyASR session, resetting the transcript and re-emitting corrected events; the starting language comes from localStorage (`tinyasr.lang`) or `navigator.language`, falling back to English. The panel only displays the local state (**Loading… / Listening… / Speech detected**), language badge/confidence and live transcript; nothing is sent to a server and the feature is not connected to avatar speech, TTS or replies yet. The worker runs single-threaded, so it works without COOP/COEP isolation (including GitHub Pages); `tinyasr_set_threads`/multi-thread helpers are not used. Local models stay gitignored under `my_avatars/tinyasr/` (copy `en-ru-uk.tzf.gz`, `hu-fi-et.tzf.gz`, `tinylid.bin.gz`, `silero_vad.onnx.gz`, `tinypar.tpar.gz` from the TinyASR `models/` folder) and are served at `/__local-models/tinyasr/`; production builds read `VITE_TINYASR_MODEL_BASE` (public `tts-models/tinyasr/` bucket). TinyASR, tinylid and the models are **GPL-3.0-or-later**; Silero VAD is MIT.
- **Lightweight defaults:** one 4.1 MB avatar ZIP, 20k splats, ~125 MB staged Pages artifact including MediaPipe vision/audio WASM, ONNX Runtime Web WASM (PocketTTS + Transformers.js) and the TinyASR WASM runtime; no TTS model weights, no TinyASR model weights and no LFM model weights (all fetched at runtime when used). The only server-side service is Supabase for the optional admin/manifest; the app falls back to the static manifest when it is unavailable. Local dev without a Studio TTS setting uses `VITE_TTS_ENGINE=pocket` / `VITE_TTS_VOICE=alba`; production builds only speak when an avatar has a manifest `tts` config (or `?tts=` is passed).

## Supabase admin + dynamic manifest

- **Migrations:** `supabase/migrations/0001_avatars.sql` creates `public.avatars` (id slug PK, label, subtitle, url, storage_path, is_default, published, sort_order, timestamps), `public.admins`, `public.is_admin()`, `public.get_avatar_manifest()`, `public.set_default_avatar(text)`, RLS policies and the public `avatars` storage bucket (25 MB limit, ZIP mime types, admin-only writes). A partial unique index guarantees at most one default avatar. `0002_avatar_appearance.sql` adds `background jsonb` (default `{"mode":"studio"}`) and `lighting jsonb` (default `{color:"#fff4e6",intensity:0.28,brightness:1.0,x:32,y:22,z:68}`) and updates `get_avatar_manifest()` to include both fields. `0003_avatar_favorites_backgrounds_thumbnails.sql` adds `is_favorite` (multiple favorites allowed, no uniqueness constraint) and `thumbnail_url`, creates public-read/admin-write storage buckets `backgrounds` (10 MB, png/jpeg/webp) and `thumbnails` (5 MB, jpeg/png), and includes `favorite` + `thumbnail_url` in the manifest. `0004_avatar_transform.sql` adds `transform jsonb` (default `{position:{x:0,y:0,z:0},scale:1,orientation:{yaw:0,pitch:0,roll:0}}`) and includes it in the manifest RPC. `0005_avatar_tts_voices.sql` adds `tts_engine text` (default `pocket`) and `tts_voice text` (default `alba`) to `public.avatars`, creates `public.pocket_voices` (`id`, `label`, `url`, `storage_path`; admin-only writes) plus the public-read/admin-write `pocket-voices` storage bucket (25 MB, `.safetensors`/octet-stream), and updates `get_avatar_manifest()` to include per-avatar `tts: { engine, voice }` and top-level `pocketVoices: [{ id, label, url }]`. `0006_avatar_jobs.sql` creates `public.avatar_jobs` (admin-managed queued portrait jobs with `avatar_id`, `label`, `subtitle`, `mode` in `hybrid-80k|lam-20k`, `status`, `source_path`, `published`, `result_url`, `error`, timestamps), and the private admin-write `portraits` storage bucket (10 MB, JPEG/PNG/WebP) for source images. `0007_avatar_job_modes.sql` expands the mode check to also allow `omg-20k` and `omg-80k` (and includes `uika-82k` for fresh setups); `0008_avatar_job_uika_mode.sql` adds `uika-82k` for already-applied 0007 databases; `0009_avatar_job_lam80k_mode.sql` adds `lam-80k`; `0010_avatar_job_morph_modes.sql` adds the `lam-20k-reduced`, `lam-80k-reduced` and `uika-82k-reduced` 30-morph variants; `0011_tts_models_bucket.sql` creates the public `tts-models` bucket for deployed TTS model files (also used for the `tinyasr/` speech/VAD assets).
- **Portrait creation worker:** Studio inserts a queued `avatar_jobs` row after uploading the portrait to `portraits`. `scripts/avatar-worker.mjs` (`npm run worker` / `--once`) uses a local `SUPABASE_SERVICE_ROLE_KEY` (never shipped to the browser) to claim jobs, download the portrait, invoke `scripts/omg/test_omg_80k.py` (`--mode hybrid --verts 80k`, `--mode lam --verts 20k`, `--mode lam --verts 80k`, `--mode omg --verts 80k`, `--mode omg --verts 20k` or `--mode uika`, which tracks with OMG, runs UIKA CPU inference in `.venv-lam` and exports via `scripts/uika/export_uika_rigged.py`; LAM/UIKA reduced variants add `--morph-names app` and full variants use `--morph-names all`), upload the resulting ZIP to the public `avatars` bucket, upsert the avatar row with mode-based subtitle, remove the source portrait after success, and mark the job `done`/`error`. Studio polls `avatar_jobs` every 3 seconds, shows only currently queued/running jobs, reloads avatars on completion, and generates missing published thumbnails via the lab iframe.
- **Public manifest:** `src/gaussian-lab.ts` calls `POST /rest/v1/rpc/get_avatar_manifest` with the publishable key when `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are configured (3.5 s timeout, `cache: 'no-store'`). The RPC returns `{ default, avatars: [{ id, label, subtitle, url, background, lighting, transform, tts }], pocketVoices: [{ id, label, url }] }` for published rows; entries are validated/normalized client-side (Pocket cloned voices resolve as `clone:<id>`). If Supabase is unconfigured, empty, or unreachable the lab falls back to `public/avatars/manifest.json`, then the built-in default. `__gaussianLab.manifestSource` reports `supabase` or `static`.
- **Applying appearance presets & transform:** after the renderer loads, `applyAvatarAppearance()` resets to lab defaults, applies the selected avatar's `background` (Studio, Gradient From/To, or Image URL with optional `ghost` settings) and `lighting` (color, intensity, brightness, X/Y/Z), then applies URL params (`?bg=`, `?from=`, `?to=`, `?lightColor=`, `?lightIntensity=`, `?brightness=`, `?lightX=`, `?lightY=`, `?lightZ=`) as overrides before `applyLighting()` and `renderBackground()`. A preset Image URL is loaded CORS-safe asynchronously; failures fall back to Studio. `applyAvatarTransform()` applies the avatar's position (metres), scale (0.3–2) and yaw/pitch/roll orientation (degrees, YXZ) around the head centre by transforming the `SplatMesh` model matrix (the renderer bakes splat centers in texture space and applies that matrix in the vertex shader), then refreshes transforms. `getBackground()` reports `from`/`to` and the applied `ghost` settings; `getAvatarTransform()` / `setAvatarTransform()` expose the transform for the Studio preview and tests. **Avatar ghosting** is installed as a vertex-shader patch (`uAvatarOpacity`, `uAvatarGhostEnabled`, `uAvatarGhostAmount`, `uAvatarGhostInner`, `uAvatarGhostFeather`): it multiplies splat alpha by the global opacity and fades alpha radially in local head XY coordinates from `innerRadius` over `feather` (with `edgeAmount` controlling outer transparency). `getGhost()` and `setAvatarGhost()` expose the current settings for the Editor preview and tests; the settings are stored in `transform.ghost` so no schema migration is required.
- **Studio page:** `admin.html` + `src/admin.ts` (Gaussian Avatar Studio) uses `@supabase/supabase-js` Auth magic links (`signInWithOtp`, redirect back to `admin.html`), checks `rpc('is_admin')`, and lists/manages `public.avatars` as a **card grid**. It can also queue a portrait creation job (avatar ID/label, `Hybrid 80k`, `LAM 20k`/`LAM 80k`/`UIKA 82k` in full 51-morph or reduced 30-morph variants, `OMG 80k` or `OMG 20k`, JPEG/PNG/WebP max 10 MB, published flag): the portrait uploads to the private `portraits` bucket and a queued `avatar_jobs` row is inserted; only currently queued/running jobs render in the card and poll every 3s, reloading avatars and generating a thumbnail when a published job completes. Each card shows a square thumbnail (`thumbnail_url`, 512×512 JPEG generated from the real lab renderer via a hidden same-origin lab iframe — `src/thumbnails.ts` — refreshed after upload/publish/editor save; rendered with `crossorigin="anonymous"` so the COEP dev server can load Supabase Storage images), an editable-in-place name and subtitle (`change` on blur/Enter saves; Escape reverts), one **Editor** (pencil) icon opening `/editor.html?avatar=<id>`, and a **favorite star** toggle (`is_favorite`; multiple allowed); plus open-in-Avatar-Live, publish/unpublish, up/down reorder and delete actions. Uploads are validated with JSZip (`offset.ply`, `skin.glb`, `animation.glb`, `vertex_order.json`, max 25 MB) before `storage.from('avatars').upload('<id>.zip', file, { upsert: true })`; the public URL is stored on the row with a `?v=<timestamp>` cache-buster (replacements use the same storage path) and a thumbnail is generated if published.

- **Editor (`/editor.html?avatar=<id>`):** renamed Studio editor protected by the same admin session/`is_admin()` check. It fetches only the avatar row metadata (no JSZip, no `offset.ply`/`skin.glb` parsing or editable splat mesh) and embeds `gaussian-lab.html?embed=1&avatar=<id>&previewUrl=<row.url>` in an iframe. The embedded lab hides its chrome, loads the row's actual URL even when unpublished (the URL is passed as `previewUrl` only in embed mode), keeps orbit controls for inspection, and exposes `__gaussianLab.setSceneAppearance(background, lighting, ghost)`, `__gaussianLab.setAvatarTransform(transform)` and `__gaussianLab.configurePreviewTts(...)` so the Editor can live-preview Studio/Gradient/Image presets, uploaded background images with Ghost edges (radius/blur/margin), lighting controls, avatar position (X/Y/Z metres), size (scale 30–200%) and orientation (yaw/pitch/roll degrees), avatar transparency/ghost edges, and TTS voices using the real lab renderer/shader. Saving uploads any pending background image to `backgrounds`, updates only `background`/`lighting`/`transform`/`tts_engine`/`tts_voice` on the avatar row (avatar ghost settings live in `transform.ghost`), and refreshes the thumbnail if published. The header also **Set as default** (RPC `set_default_avatar`; removed from cards), links to the **avatar sculpt editor** via **Edit avatar** (`/avatar-editor.html?avatar=<id>`), and to Gaussian Avatar Live.
- **Editor TTS & cloned voices sidebar:** loads `public.pocket_voices`, renders **Avatar voice** Engine/Voice selectors (PocketTTS includes built-in + uploaded cloned voices as `clone:<id>`), **Test voice** (plays the unsaved selection through the preview lab) and **Refresh cloned voices**. The **PocketTTS cloned voices** section lives in this right sidebar: its upload form validates `.safetensors` headers (`transformer.layers.{0..5}.self_attn/cache`, float32 `[2,1,frames,16,64]`, max 25 MB), uploads to the `pocket-voices` bucket at `<id>.safetensors`, upserts `public.pocket_voices` with a versioned public URL, and lists uploaded voices with delete actions.
- **Auth/redirect setup:** Supabase Auth → URL Configuration has Site URL `https://tibssy.github.io/avatar-studio/` and redirect URLs `https://tibssy.github.io/avatar-studio/admin.html` and `http://127.0.0.1:5173/admin.html`. The admin user must be listed in `public.admins`.
- **Build config:** `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` come from `.env.local` locally and GitHub Actions repository variables in the Pages workflow. The publishable/anon key is public; RLS enforces writes. Never ship the `service_role` key.
- **Avatar sculpt editor (`/avatar-editor.html?avatar=<id>`):** linked from the Editor's **Edit avatar** top-bar button and protected by the same Supabase admin session/`is_admin()` check; this is the heavy editor that downloads and parses the avatar ZIP for rig-safe splat sculpting. It is sculpt-only: background, lighting, ghost-edge, image, transform, voice and cloned-voice controls live exclusively in the Editor (`editor.html`, linked from its sidebar). Saving rebuilds/uploads the edited ZIP and updates the row's `url` (with a new `?v=<timestamp>` cache-buster) and `storage_path` only, then refreshes the thumbnail asynchronously. Loads the avatar row, downloads its ZIP, parses `offset.ply` and the bind-pose POSITION accessor from `skin.glb`, and renders a lightweight sorted browser splat preview (OrbitControls + Points shader) with `rig_bind + offset` world centers. Brushes select the front surface within a depth reach using screen-space radius/falloff:
  - **Elevate** pushes selected splats along their outward radial normal (`0.11 m/s × strength`; Alt inverts inward);
  - **Push** translates a patch in the camera view plane (right/up vectors × world-pixels at the captured depth);
  - **Smooth** blends selected splats toward the average of up to 8 precomputed spatial neighbours (0.04 m radius);
  - **Flatten** projects selected splats toward their weighted average plane;
  - **Face width** slider (80–120%) scales facial splat X positions around the head centre (`x *= 1 + (scale - 1) * weight(y)`), with full weight through the face (y 1.55–1.74 m) and smoothstep falloff to zero at 1.49 m (neck) and 1.80 m (hat top); acts on the current edited centers and is captured in undo/redo snapshots, baked into `offset.ply` on save, then reset to 100%;
  - **Blur** (`7` / `B`) — continuous front-surface brush that increases all three Gaussian scale logs (clamped to `[-12, log(0.08 m)]`) and updates the preview point size; Alt inverts to sharpen. Scale logs are saved into `offset.ply` `scale_0..2` and included in undo/redo/reset.
  - **Transparent** (`8` / `T`) — front-surface step brush that reduces opacity by the **Fade step** slider (1–20%, default 5%) weighted by the brush falloff per dab; pointer-down applies one dab and dragging applies further dabs spaced every `max(5, 0.25 * radius)` px, so a click or short stroke fades by only a few percent per step. Opacity logits are saved into `offset.ply`; the Strength control is disabled while Depth reach remains active.
  - **Eraser** (`6` / `E`) — screen-space brush that selects every splat whose projected center is inside the brush circle (all depths, radius + depth/strength controls disabled), sets its opacity logit to `-30` and preview opacity to 0 (`opacity = sigmoid(raw)`); drag segments interpolate samples every `max(4, 0.35 * radius)` px, and undo/redo snapshots carry centers, opacity logits and scale logs;
  - **Orbit**, radius (10–180 px), strength (5–100%), depth reach (1.5–20 cm); right-drag orbit/wheel zoom work in every brush mode; undo/redo up to 24 snapshots, reset to last saved state.
  - `buildEditedZip()` copies the original `offset.ply` and rewrites only edited rows (`centers − rigBind` at the PLY x/y/z offsets), leaves untouched rows byte-identical, and repacks all other ZIP members unchanged (`skin.glb`, `animation.glb`, `vertex_order.json`, `iris_occlusion.json`) under a folder matching the storage filename. **Save to database** uploads to Supabase Storage (`upsert`), appends a fresh `?v=<timestamp>` cache-buster to the public URL so Avatar Live reloads the new ZIP, and updates the row's `url`/`storage_path`; **Download ZIP** exports locally. The preview is an approximation; the lab's full renderer remains the source of truth. The editor cannot add/remove vertices/topology or rig new body parts.
- **Tests:** `tests/lab-smoke.mjs` forces the static manifest fallback (offline deterministic) and verifies the public page has no background/lighting editing controls. `tests/pages-smoke.mjs` builds with a fake Supabase URL/key, mocks `get_avatar_manifest` via Playwright route interception, asserts the public app uses `manifestSource === 'supabase'`, applies the mocked avatar's gradient background + lighting preset, and exposes no scene controls, verifies `admin.html`/`editor.html`/`avatar-editor.html` are staged, the admin login page and single Editor link per card, mocks an authenticated admin session to verify cards, thumbnail crossorigin, inline edits and portrait-create job queueing (private `portraits` upload + `avatar_jobs` insert + recent jobs rendering), uploads a cloned voice in the Editor sidebar, verifies the set-default RPC and Editor header's Edit avatar link to `/avatar-editor.html`, opens the Editor for an unpublished avatar to verify its embedded real lab preview applies gradient/lighting/image/ghost and position/size/orientation transform changes plus avatar transparency/ghost edges, TTS voice selection, and that saving PATCHes only `background`/`lighting`/`transform`/`tts_engine`/`tts_voice` (plus uploads the background image). `tests/editor-smoke.mjs` mocks Supabase auth/storage, opens `/avatar-editor.html`, confirms the sculpt editor exposes no background/lighting controls or background uploads, exercises Elevate/Smooth/Flatten/Push, Blur (scale enlargement + undo/redo + saved scale fields), Transparent (5% fade step + repeat fade + undo/redo + saved opacity), the eraser (full-depth screen selection, opacity logit write, undo/redo, saved opacity rows), the face-width slider (widen/slim, undo/redo/reset, saved offset rows), undo/redo/reset, saves, checks the row update is limited to `url`/`storage_path` with a versioned `?v=` URL, validates the uploaded ZIP structure and unchanged rig `skin.glb`, and confirms only edited PLY rows changed.

## Quality gate (updated after the LAM-20K pass)

**Passed:**

- The default `elf-me-01-refined.zip` (LAM-20K + jaw/likeness refinement) loads with 20,018 splats, correct proportions and a ~4 MB bundle; it is the only avatar served by Gaussian Avatar Live.
- The FLAME rig's ARKit morph targets animate correctly (smile, jaw/talk, blink, neck turns all work); with `iris_occlusion.json` present, closed eyelids fully cover the eyeballs.
- The **Live** on-device speech-detection flow loads TinyASR + required Silero VAD from a synthetic fake microphone in both lab and Pages smoke tests, shows **Speech detected** + transcript, stops cleanly, and the staged Pages artifact includes the TinyASR WASM runtime with its GPL license; the worker still runs single-threaded on non-isolated Pages.
- Camera face-position following (eyes + slight head movement, calibrated neutral, Recenter, direction signs with a moving fake-camera feed), independent Copy face emotion sharing the camera, manual expressions, head-turn drag with fixed camera/body, wheel zoom/reset, absence of main-page scene controls, notices/watermark, mobile layout and the lazy MediaPipe load all pass the automated smoke test.
- `tests/lab-smoke.mjs` and `tests/pages-smoke.mjs` exercise the **Live** button with a synthetic fake microphone (`tests/fixtures/stt-speech.wav`), assert loading of Silero VAD + tinylid + TinyASR models, and verify the **Speech detected** state, language badge and transcript; the lab test also starts with a `hu-HU` locale + English speech to verify tinylid realises English, loads `en-ru-uk`, replays the recording and corrects the transcript (`hu → en`). Pages also verifies the WASM request from the `/avatar-studio/tinyasr/` subpath. These assertions skip with a warning when the gitignored local TinyASR models are absent; `tests/stt-model-server.mjs` serves them offline.
- `tests/pages-smoke.mjs` verifies the staged Pages artifact under `/avatar-studio/`: root lab, manifest/avatar, notices/licence files, watermark/disclosure, and MediaPipe/model/avatar requests all stay under the subpath; staging refuses undeclared avatar ZIPs and checks the staged TinyASR and ONNX Runtime Web (`llm/`) assets.
- `tests/lab-smoke.mjs` also opens the **Chat** panel and exercises it with a deterministic fake Worker (replacing `window.Worker` after the avatar loads, so the real renderer worker is unaffected): it verifies the three LFM model options, WebGPU-aware default selection (LFM3-1.7B when a hardware WebGPU adapter is mocked; LFM2.5-350M fallback without WebGPU), load progress → Ready, streaming mock reply, message rendering and Unload. Real Transformers.js inference was also verified locally against the official ONNX exports: LFM3-1.7B q4 (WebGPU/software adapter), LFM2.5-1.2B q4 (WebGPU/software adapter), LFM2.5-350M q4 (WebGPU) and LFM2.5-350M q4f32 (CPU/WASM), including token streaming; real GPU f16 performance remains device-dependent.

**Remaining limits:**

- LAM-20K is **one-shot**; large head/body turns and side/back views still smear because the back of the head is not modelled. Studio orientation/yaw and orbit preview ranges are intentionally bounded/hand-tuned.
- LAM-20K is still a 512-class generator with 20k splats; it is not photoreal at extreme close-up, and clothing beyond the shoulders is a soft cloud.
- Local LLM chat is scope-limited to local text chat (not yet wired to Live STT, avatar lip sync or TTS). LFM3-1.7B and LFM2.5-1.2B require WebGPU (LFM2.5-350M has the CPU/WASM `q4f32` fallback); LFM models are not officially trained for Hungarian (supported languages are English plus a limited multilingual set), and their **LFM Open License v1.0** is separate from the project GPL (free under $10M revenue, attribution/license notice required when redistributing models). Real WebGPU f16 speed/memory depends on the device GPU.
- Live STT is scope-limited to speech detection + live transcript + automatic spoken-language switching among the hosted model pairs (`en/ru/uk`, `hu/fi/et`; single-threaded WASM); it is not wired to avatar lip sync, replies, local LLM or TTS. Add more models by uploading the model `.gz` to the bucket and extending `TINYASR_MODELS` / `TINYASR_MODEL_OF` in `src/lib/tinyasr/protocol.ts`. TinyASR is **GPL-3.0-or-later**, and the project/combined app is distributed under **GPL-3.0-or-later**; corresponding source, exact upstream commit, build steps and model checksums are in `public/tinyasr/SOURCE.md`. The demo stays non-commercial because the LAM/FLAME avatar assets remain non-commercial. Silero VAD is required for TinyASR and the worker refuses to load the model without it.
- TTS lip sync is **non-native** (audio-envelope + deterministic syllable shape), not phoneme-accurate. MediaPipe models expose word timestamps but not phoneme durations; a future improvement is moving MediaPipe CPU synthesis into a Worker and/or keeping a timestamped phoneme path if exact lip sync becomes required.
- Cloned PocketTTS voices require WebGPU for the 4-bit ONNX Pocket runner and match the current Kyutai voice-state safetensors format (`transformer.layers.*.self_attn/cache`); older bare `audio_prompt` safetensors and other model sizes are rejected.
- Model bundles (~65 MB PocketTTS WebGPU, ~84 MB Phonon, ~156 MB Pocket, ~282 MB Kokoro) are gitignored under `my_avatars/` and not shipped in the Pages artifact; configure `VITE_MEDIAPIPE_MODEL_BASE` / `VITE_POCKET_WEBGPU_MODEL_BASE` for deployment. Models larger than the 50 MB storage object limit are uploaded as `<file>.partNNN` chunks with a `<file>.parts.json` manifest; `mediapipeWorker.ts` and `pocketWebgpuWorker.ts` try the single-file URL first and transparently fall back to fetching and concatenating the chunks.
- OMG-Avatar's neural upsampler (`StyleUNetLight`) only refines 2D frames and is not part of the orbitable avatar. OMG LOD1 remains available only as an optional dev-only comparison (`ENGINE=omg`); no OMG preset, checkpoint or asset is shipped in the repo or on the Pages site.
- The local Quadro M4000 is still hung from the OMG CUDA attempt; CPU builds work, and cloud GPU is needed for any full-GPU training/inference.

## Licensing, watermark and deployment

- **Project code / combined app:** **GNU GPL v3.0 or later** (`LICENSE`); Copyright (c) 2026 avatar-studio contributors. Third-party components remain under their own licenses; avatar bundles and LAM/FLAME-derived assets are non-commercial and not covered by the GPL.
- **LAM-20K / LAM_WebRender:** code Apache-2.0; the repo's `LICENSE_WEIGHT` is **CC BY-NC 4.0** (Hugging Face model-card metadata lists CC BY 4.0 — treat as non-commercial/research-only until clarified). FLAME is non-commercial. The avatar is a modified derived work (jaw/likeness offset refinement, iris-occlusion metadata, runtime relighting); attribution and changes are listed on `public/notices.html` and `THIRD_PARTY_NOTICES.md`.
- **OMG-Avatar:** academic research only, non-commercial. Only optional dev tooling remains in `scripts/`; the OMG preset, checkpoint, watermark PNG and generated OMG avatar are not shipped in the public repo or Pages site.
- **LAM sample rig** (`assets/lam-sample.zip`; `skin.glb`, `animation.glb`, `vertex_order.json` from `aigc3d/LAM_WebRender`): LAM weights CC BY-NC 4.0, FLAME non-commercial. The rig is bundled inside avatar ZIPs, including the default.
- **Renderer:** `@myned-ai/gsplat-flame-avatar-renderer` MIT, built on Three.js, `@mkkellogg/gaussian-splats-3d` and `gaussian-splat-renderer-for-lam`. MediaPipe Apache-2.0; fonts OFL 1.1.
- **TinyASR (Live STT):** runtime + models **GPL-3.0-or-later** (`public/tinyasr/LICENSE`, from `dkaraush/tinyasr` commit `39021c5372df3d311c9968583c60331e03ab097b`), matching the project license; corresponding source/build/model checksums are in `public/tinyasr/SOURCE.md`. Silero VAD is MIT.
- **Local LLM models (Chat):** Liquid AI LFM3-1.7B / LFM2.5-1.2B / LFM2.5-350M ONNX exports are downloaded on demand from Hugging Face and are not redistributed in this repository; they are licensed under **LFM Open License v1.0** (separate from GPL-3.0-or-later; free under $10M revenue, commercial licence required above). `@huggingface/transformers` is Apache-2.0 and ONNX Runtime Web is MIT.
- **Visible disclosure:** plain-text “AI Generated” badge (no OMG PNG), non-commercial research notice and `notices.html` link are shown at all viewport sizes, including mobile.
- **Public Pages scope:** Gaussian Avatar Live only at site root, default `elf-me-01-refined` avatar only, no avatar creation UI, no personal avatars/source photos/weights/ffmpeg/old mesh POC. Public repo `.gitignore` keeps `my_avatars/` (photos and unpublished bundles) out of git. `scripts/stage-pages.mjs` enforces the avatar manifest allowlist.
- **Test media:** NASA portrait of Neil Armstrong is public domain (Wikimedia Commons); `tests/fixtures/stt-speech.wav` is synthetic TTS speech. Used only in tests, not loaded by the deployed app.
- **Future multiple avatars:** the manifest is the single registry boundary. When moving to a database/API, keep the `{ default, avatars: [{ id, label, url, subtitle }] }` response shape and point the fetch in `src/gaussian-lab.ts` at the API; absolute `https://` asset URLs are supported.

Do not ship these non-commercial weights or generated assets in a commercial product without replacing them with appropriately licensed components. This is a good-faith summary, not legal advice.
