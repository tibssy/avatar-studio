/**
 * Minimal safetensors header reader/validator for PocketTTS cloned voice
 * states. Current Kyutai `export-voice` files store a per-layer attention KV
 * cache under `transformer.layers.<i>.self_attn/cache` with shape
 * `[2, 1, frames, 16, 64]` (float32).
 */

export interface SafetensorsHeaderEntry {
  dtype: string;
  shape: number[];
  data_offsets: [number, number];
}

export interface ParsedSafetensors {
  dataOffset: number;
  entries: Record<string, SafetensorsHeaderEntry>;
}

export interface PocketVoiceInfo {
  frames: number;
  layers: number;
}

export function parseSafetensorsHeader(buffer: ArrayBuffer): ParsedSafetensors {
  if (buffer.byteLength < 16) throw new Error('Safetensors file is too small.');
  const view = new DataView(buffer);
  const headerLengthBig = view.getBigUint64(0, true);
  if (headerLengthBig > 100_000_000n) throw new Error('Safetensors header is too large.');
  const headerLength = Number(headerLengthBig);
  const dataOffset = 8 + headerLength;
  if (dataOffset > buffer.byteLength) throw new Error('Safetensors header extends past end of file.');
  let header: unknown;
  try {
    const text = new TextDecoder().decode(new Uint8Array(buffer, 8, headerLength));
    header = JSON.parse(text);
  } catch {
    throw new Error('Safetensors header is not valid JSON.');
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new Error('Safetensors header is invalid.');
  }
  const entries: Record<string, SafetensorsHeaderEntry> = {};
  for (const [key, value] of Object.entries(header as Record<string, unknown>)) {
    if (key === '__metadata__') continue;
    if (!value || typeof value !== 'object') throw new Error(`Invalid safetensors entry: ${key}`);
    const raw = value as Record<string, unknown>;
    if (raw.dtype !== 'F32' && raw.dtype !== 'I64') {
      throw new Error(`Unsupported safetensors tensor dtype ${String(raw.dtype)} for ${key}.`);
    }
    if (!Array.isArray(raw.shape) || !raw.shape.every((dim) => Number.isInteger(dim) && dim >= 0)) {
      throw new Error(`Invalid safetensors shape for ${key}.`);
    }
    if (
      !Array.isArray(raw.data_offsets) ||
      raw.data_offsets.length !== 2 ||
      !raw.data_offsets.every((offset) => Number.isInteger(offset) && offset >= 0)
    ) {
      throw new Error(`Invalid safetensors data offsets for ${key}.`);
    }
    const offsets = raw.data_offsets as [number, number];
    if (offsets[1] < offsets[0] || dataOffset + offsets[1] > buffer.byteLength) {
      throw new Error(`Safetensors tensor out of bounds: ${key}`);
    }
    entries[key] = {
      dtype: String(raw.dtype),
      shape: raw.shape.map(Number),
      data_offsets: offsets,
    };
  }
  return { dataOffset, entries };
}

export function validatePocketVoiceSafetensors(
  buffer: ArrayBuffer,
  numLayers = 6,
  numHeads = 16,
  headDim = 64,
): PocketVoiceInfo {
  const { entries } = parseSafetensorsHeader(buffer);
  let frames = -1;
  for (let layer = 0; layer < numLayers; layer += 1) {
    const key = `transformer.layers.${layer}.self_attn/cache`;
    const entry = entries[key];
    if (!entry) throw new Error(`Missing PocketTTS voice cache tensor: ${key}`);
    if (entry.dtype !== 'F32') throw new Error(`PocketTTS voice cache must be float32: ${key}`);
    const shape = entry.shape;
    if (
      shape.length !== 5 ||
      shape[0] !== 2 ||
      shape[1] !== 1 ||
      shape[3] !== numHeads ||
      shape[4] !== headDim ||
      shape[2] <= 0
    ) {
      throw new Error(
        `PocketTTS voice cache ${key} must have shape [2, 1, frames, ${numHeads}, ${headDim}].`,
      );
    }
    const byteLength = entry.data_offsets[1] - entry.data_offsets[0];
    const expectedBytes = 2 * 1 * shape[2] * numHeads * headDim * 4;
    if (byteLength !== expectedBytes) throw new Error(`PocketTTS voice cache byte length mismatch: ${key}`);
    if (frames < 0) frames = shape[2];
    else if (shape[2] !== frames) throw new Error('PocketTTS voice cache layer frame counts differ.');
    const offsetEntry = entries[`transformer.layers.${layer}.self_attn/offset`];
    if (offsetEntry) {
      if (offsetEntry.dtype !== 'I64' || offsetEntry.shape.length !== 1 || offsetEntry.shape[0] !== 1) {
        throw new Error(`Invalid PocketTTS voice cache offset tensor for layer ${layer}.`);
      }
    }
    const padEntry = entries[`transformer.layers.${layer}.self_attn/pad`];
    if (padEntry) {
      if (padEntry.dtype !== 'I64' || padEntry.shape.length !== 1 || padEntry.shape[0] !== 1) {
        throw new Error(`Invalid PocketTTS voice cache pad tensor for layer ${layer}.`);
      }
    }
  }
  return { frames, layers: numLayers };
}
