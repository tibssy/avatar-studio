# TinyASR — corresponding source and build information

The optional **Live** on-device speech detection feature uses **TinyASR** and
its **tinylid** spoken-language detector under the **GNU General Public License
v3.0 or later**. This project is also distributed under GPL-3.0-or-later (see
the repository root `LICENSE`).

## Shipped WebAssembly binaries

- `public/tinyasr/tinyasr.wasm` — SHA-256 `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7`
- `public/tinyasr/tinyasr-relaxed.wasm` — SHA-256 `02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d`

They are unmodified copies of `web/tinyasr.wasm` and
`web/tinyasr-relaxed.wasm` from the upstream TinyASR commit:

- Commit: `39021c5372df3d311c9968583c60331e03ab097b` (2026-12-23)
- Source tree: <https://github.com/dkaraush/tinyasr/tree/39021c5372df3d311c9968583c60331e03ab097b>
- Source archive: <https://github.com/dkaraush/tinyasr/archive/39021c5372df3d311c9968583c60331e03ab097b.tar.gz>
- License: <https://github.com/dkaraush/tinyasr/blob/39021c5372df3d311c9968583c60331e03ab097b/LICENSE>
  (GPL-3.0-or-later; a copy ships in `public/tinyasr/LICENSE`)

Upstream builds these from `web/wasm` via `web/build.sh`:

```bash
# From the TinyASR commit above, with Rust's wasm32-unknown-unknown target installed
cd web
./build.sh
# emits web/tinyasr.wasm and web/tinyasr-relaxed.wasm
```

Only the two single-threaded builds are shipped by this project. The upstream
`tinyasr-mt*.wasm` multi-threaded builds are not used.

## Runtime model files (Hugging Face `TelegramMessenger/TinyASR`)

The Live feature fetches these unmodified upstream model files at runtime from
Hugging Face `TelegramMessenger/TinyASR` at revision
`0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239` under `models/`
(`https://huggingface.co/TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239/models/`),
caching them in the browser Cache API (`avatar-studio-models-v1`).
The Hugging Face model-card metadata declares Apache-2.0 for the repository;
the upstream TinyASR source/WASM license is GPL-3.0-or-later (see above).

| File | Upstream path in the same commit | SHA-256 | License |
| --- | --- | --- | --- |
| `en-ru-uk.tzf.gz` | `models/en-ru-uk.tzf.gz` | `5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53` | GPL-3.0-or-later |
| `hu-fi-et.tzf.gz` | `models/hu-fi-et.tzf.gz` | `1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353` | GPL-3.0-or-later |
| `tinylid.bin.gz` | `models/tinylid.bin.gz` | `3c5a84e8ef21c8245f07a9fe1f3ea2c0bf1366b2a2db7ecc26668d491ecf8e79` | GPL-3.0-or-later |
| `tinypar.tpar.gz` | `models/tinypar.tpar.gz` | `e8b35212b43fd673de7fd86ced813fe44a2b126132a52b1c394d227e04917f4c` | GPL-3.0-or-later |
| `silero_vad.onnx.gz` | `models/silero_vad.onnx.gz` | `4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13` | MIT (Silero VAD) |

Model hub: <https://huggingface.co/TelegramMessenger/TinyASR>

## Written offer for corresponding source

Corresponding source for the TinyASR binaries and model files is available from
the upstream repository at the exact commit and paths listed above, at no
charge. This project's own source code is in this public repository
(<https://github.com/tibssy/avatar-studio>). If you need a copy or have
questions, open an issue at <https://github.com/tibssy/avatar-studio/issues>.
