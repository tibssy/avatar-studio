# TinyASR browser runtime

`tinyasr.wasm` and `tinyasr-relaxed.wasm` are the prebuilt TinyASR WebAssembly
runtime from [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr)
(commit `39021c5372df3d311c9968583c60331e03ab097b`), model hub
[TelegramMessenger/TinyASR](https://huggingface.co/TelegramMessenger/TinyASR).

TinyASR and its models are licensed under the **GNU General Public License
v3.0 or later**; see `LICENSE` in this directory. They are not covered by the
repository's MIT license.

The speech/VAD assets (`en-ru-uk.tzf.gz`, `silero_vad.onnx.gz`,
`tinypar.tpar.gz`) are not committed here. They are hosted in the public
`tts-models` Supabase bucket under `tinyasr/` and loaded at runtime through
`VITE_TINYASR_MODEL_BASE` (or `/__local-models/tinyasr/` during local dev).
