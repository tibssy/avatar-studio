#!/usr/bin/env bash
# Build a lightweight browser avatar from one portrait.
#
# Usage:
#   scripts/create_avatar.sh /path/to/portrait.jpg my-avatar
#   scripts/create_avatar.sh /path/to/portrait.jpg my-avatar /path/to/out.zip
# Output defaults to my_avatars/<name>.zip (gitignored). To publish it, copy it
# to public/avatars/<name>.zip and add an entry to public/avatars/manifest.json.
#
# Default engine is LAM-20K (best quality, ~80 s on CPU). Set ENGINE=omg to use
# OMG-Avatar LOD1 instead (~55 s on CPU).
#
# Requirements (auto-detects ../avatar-research or $HOME/VSCodeProjects/avatar-research;
# override with env vars):
#   OMG_DIR  OMG-Avatar checkout with ckpts/omg_ckpt.pt and assets/ (tracking + OMG engine)
#   OMG_PY   Python from the OMG-Avatar venv (tracking, and OMG engine)
#   LAM_DIR  LAM checkout with weights/assets (LAM engine only)
#   LAM_PY   Python from the LAM venv (LAM engine only)
#   ENGINE   lam (default) or omg
#   SCALE_MULT  Gaussian scale multiplier (default 1.0)
#   RIG_ZIP  LAM-format rig ZIP (default: assets/lam-sample.zip)
set -euo pipefail

IMAGE="${1:-}"
NAME="${2:-my-avatar}"
if [[ -z "$IMAGE" || ! -f "$IMAGE" ]]; then
  echo "Usage: $0 /path/to/portrait.jpg [avatar-name]" >&2
  exit 2
fi
if [[ ! "$NAME" =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "Avatar name must use lowercase letters, digits and hyphens (e.g. my-avatar)." >&2
  exit 2
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RESEARCH_ROOT="${AVATAR_RESEARCH_DIR:-}"
if [[ -z "$RESEARCH_ROOT" ]]; then
  for candidate in "$HOME/VSCodeProjects/avatar-research" "$HOME/avatar-research" "$ROOT/../avatar-research"; do
    if [[ -d "$candidate" ]]; then
      RESEARCH_ROOT="$candidate"
      break
    fi
  done
  RESEARCH_ROOT="${RESEARCH_ROOT:-$HOME/avatar-research}"
fi
OMG_DIR="${OMG_DIR:-$RESEARCH_ROOT/omg-avatar}"
OMG_PY="${OMG_PY:-$RESEARCH_ROOT/.venv-omg/bin/python}"
LAM_DIR="${LAM_DIR:-$RESEARCH_ROOT/lam}"
LAM_PY="${LAM_PY:-$RESEARCH_ROOT/.venv-lam/bin/python}"
ENGINE="${ENGINE:-lam}"
SCALE_MULT="${SCALE_MULT:-1.0}"
RIG_ZIP="${RIG_ZIP:-$ROOT/assets/lam-sample.zip}"
OUT_ZIP="${3:-$ROOT/my_avatars/$NAME.zip}"

if [[ ! -f "$RIG_ZIP" ]]; then
  echo "Rig ZIP not found at $RIG_ZIP (set RIG_ZIP)." >&2
  exit 1
fi
if [[ "$ENGINE" != "lam" && "$ENGINE" != "omg" ]]; then
  echo "ENGINE must be 'lam' or 'omg' (got '$ENGINE')." >&2
  exit 2
fi
if [[ ! -f "$OMG_DIR/ckpts/omg_ckpt.pt" ]]; then
  echo "OMG-Avatar checkout/checkpoint not found at $OMG_DIR (needed for tracking)." >&2
  echo "Set OMG_DIR (or AVATAR_RESEARCH_DIR) to your OMG-Avatar checkout (see docs/gaussian-avatar-lab.md)." >&2
  exit 1
fi
if [[ ! -x "$OMG_PY" ]]; then
  echo "OMG Python interpreter not found at $OMG_PY (set OMG_PY)." >&2
  exit 1
fi
if [[ "$ENGINE" == "lam" ]]; then
  if [[ ! -f "$LAM_DIR/model_zoo/lam_models/releases/lam/lam-20k/step_045500/model.safetensors" ]]; then
    echo "LAM-20K weights not found under $LAM_DIR (set LAM_DIR; see docs/gaussian-avatar-lab.md)." >&2
    exit 1
  fi
  if [[ ! -x "$LAM_PY" ]]; then
    echo "LAM Python interpreter not found at $LAM_PY (set LAM_PY)." >&2
    exit 1
  fi
fi

IMAGE_ABS="$(cd "$(dirname "$IMAGE")" && pwd)/$(basename "$IMAGE")"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/avatar-build.XXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$(dirname "$OUT_ZIP")"

echo "[1/3] Tracking portrait (CPU)…"
(
  cd "$OMG_DIR"
  CUDA_VISIBLE_DEVICES="" PYTHONPATH="$OMG_DIR${PYTHONPATH:+:$PYTHONPATH}" "$OMG_PY" "$ROOT/scripts/omg/track_portrait.py" \
    "$IMAGE_ABS" --out "$TMP_DIR/track.pt" --white-out "$TMP_DIR/white.png"
)

if [[ "$ENGINE" == "lam" ]]; then
  echo "[2/3] Reconstructing LAM-20K Gaussians (CPU, ~50–90 s)…"
  (
    cd "$LAM_DIR"
    CUDA_VISIBLE_DEVICES="" PYTHONPATH="$LAM_DIR${PYTHONPATH:+:$PYTHONPATH}" "$LAM_PY" "$ROOT/scripts/lam/export_lam_cpu.py" \
      --image "$TMP_DIR/white.png" --shape-tracked "$TMP_DIR/track.pt" --out "$TMP_DIR/lam.pt"
  )
  echo "[3/3] Packing lightweight browser bundle…"
  "$LAM_PY" "$ROOT/scripts/export_lam_bundle.py" \
    --lam "$TMP_DIR/lam.pt" \
    --rig-zip "$RIG_ZIP" \
    --name "$NAME" \
    --out "$OUT_ZIP" \
    --scale-mult "$SCALE_MULT" \
    --rotation-mode raw
else
  echo "[2/3] Reconstructing OMG-Avatar LOD1 head Gaussians (CPU, ~25–60 s)…"
  (
    cd "$OMG_DIR"
    CUDA_VISIBLE_DEVICES="" PYTHONPATH="$OMG_DIR${PYTHONPATH:+:$PYTHONPATH}" "$OMG_PY" "$ROOT/scripts/omg/export_omg_cpu.py" \
      --tracked "$TMP_DIR/track.pt" --sub 1 --out "$TMP_DIR/omg_sub1.pt"
  )
  echo "[3/3] Packing lightweight browser bundle…"
  "$OMG_PY" "$ROOT/scripts/export_omg_bundle.py" \
    --omg "$TMP_DIR/omg_sub1.pt" \
    --rig-zip "$RIG_ZIP" \
    --name "$NAME" \
    --out "$OUT_ZIP" \
    --scale-mult "$SCALE_MULT"
fi

echo
echo "Engine: $ENGINE"
echo "Ready:  $OUT_ZIP"
echo "Publish: copy to public/avatars/$NAME.zip and add it to public/avatars/manifest.json"
echo "Open:   http://127.0.0.1:5173/gaussian-lab.html?avatar=$NAME"
