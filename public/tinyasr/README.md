# TinyASR browser runtime

`tinyasr.wasm` and `tinyasr-relaxed.wasm` are unmodified prebuilt TinyASR
WebAssembly binaries (including the tinylid language detector) from
[dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) at commit
`39021c5372df3d311c9968583c60331e03ab097b` (model hub:
[TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR)).

TinyASR, tinylid and their models are licensed under the **GNU General Public
License v3.0 or later**, the same license as this project; see `LICENSE` in
this directory and the repository root. See `SOURCE.md` for the exact upstream
source, build steps, model checksums and written source offer.

The speech/LID/VAD assets (`en-ru-uk.tzf.gz`, `hu-fi-et.tzf.gz`,
`tinylid.bin.gz`, `silero_vad.onnx.gz`, `tinypar.tpar.gz`) are not committed
here. Production builds fetch them on demand from the pinned Hugging Face
revision of `TelegramMessenger/TinyASR` (`models/`) and cache them in the
browser Cache API (`avatar-studio-models-v1`). Local dev serves
`/__local-models/tinyasr/`, and `VITE_TINYASR_MODEL_BASE` remains an optional
self-hosted override.
