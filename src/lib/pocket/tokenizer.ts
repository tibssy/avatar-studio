/**
 * Minimal browser tokenizer for PocketTTS.
 *
 * The bundled tokenizer.json is a SentencePiece Unigram model with a
 * "Prepend ▁" normalizer, Metaspace replacement, and byte fallback. Only the
 * pieces needed for browser inference are implemented here so the worker does
 * not need a 4 MB SentencePiece WASM runtime.
 */

export interface PocketTokenizerData {
  model: {
    type: string;
    unk_id?: number;
    byte_fallback?: boolean;
    vocab: Array<[string, number]>;
  };
}

function readProtoVarint(bytes: Uint8Array, start: number): [number, number] {
  let value = 0;
  let shift = 0;
  let pos = start;
  while (pos < bytes.length && shift <= 28) {
    const byte = bytes[pos];
    pos += 1;
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [value >>> 0, pos];
    shift += 7;
  }
  throw new Error('Invalid SentencePiece varint.');
}

function skipProtoField(bytes: Uint8Array, start: number, wireType: number): number {
  let pos = start;
  if (wireType === 0) {
    [, pos] = readProtoVarint(bytes, pos);
    return pos;
  }
  if (wireType === 1) return pos + 8;
  if (wireType === 2) {
    const [length, next] = readProtoVarint(bytes, pos);
    return next + length;
  }
  if (wireType === 5) return pos + 4;
  throw new Error(`Unsupported SentencePiece protobuf wire type ${wireType}.`);
}

/**
 * Parses a SentencePiece Unigram `tokenizer.model` ModelProto into the same
 * shape as `tokenizer.json` (pieces are stored in ID order). Only the piece
 * vocabulary and scores are needed by PocketTokenizer.
 */
export function parsePocketTokenizerModel(bytes: Uint8Array): PocketTokenizerData {
  const decoder = new TextDecoder();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vocab: Array<[string, number]> = [];
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, next] = readProtoVarint(bytes, pos);
    pos = next;
    const field = tag >>> 3;
    const wireType = tag & 7;
    if (field !== 1 || wireType !== 2) {
      pos = skipProtoField(bytes, pos, wireType);
      continue;
    }
    const [length, pieceStart] = readProtoVarint(bytes, pos);
    const pieceEnd = pieceStart + length;
    if (pieceEnd > bytes.length) throw new Error('Truncated SentencePiece entry.');
    let piece = '';
    let score = 0;
    let cursor = pieceStart;
    while (cursor < pieceEnd) {
      const [pieceTag, pieceNext] = readProtoVarint(bytes, cursor);
      cursor = pieceNext;
      const pieceField = pieceTag >>> 3;
      const pieceWire = pieceTag & 7;
      if (pieceField === 1 && pieceWire === 2) {
        const [pieceLength, textStart] = readProtoVarint(bytes, cursor);
        const textEnd = textStart + pieceLength;
        if (textEnd > pieceEnd) throw new Error('Truncated SentencePiece piece.');
        piece = decoder.decode(bytes.subarray(textStart, textEnd));
        cursor = textEnd;
      } else if (pieceField === 2 && pieceWire === 5) {
        if (cursor + 4 > pieceEnd) throw new Error('Truncated SentencePiece score.');
        score = view.getFloat32(cursor, true);
        cursor += 4;
      } else {
        cursor = skipProtoField(bytes, cursor, pieceWire);
        if (cursor > pieceEnd) throw new Error('Invalid SentencePiece entry.');
      }
    }
    vocab.push([piece, score]);
    pos = pieceEnd;
  }
  if (!vocab.length) throw new Error('SentencePiece tokenizer model is empty.');
  return {
    model: {
      type: 'Unigram',
      unk_id: 0,
      byte_fallback: true,
      vocab,
    },
  };
}

const SPACE = '▁';
const UNK_PENALTY = 10;
const BYTE_RE = /^<0x([0-9A-Fa-f]{2})>$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export class PocketTokenizer {
  private readonly pieceToId = new Map<string, number>();
  private readonly idToPiece: string[] = [];
  private readonly scores: number[] = [];
  private readonly byteTokenId = new Int32Array(256).fill(-1);
  private minScore = 0;
  private maxPieceChars = 1;

  constructor(data: PocketTokenizerData) {
    if (!Array.isArray(data?.model?.vocab)) throw new Error('Invalid PocketTTS tokenizer.json');
    for (let id = 0; id < data.model.vocab.length; id += 1) {
      const [piece, score] = data.model.vocab[id];
      this.idToPiece.push(piece);
      this.scores.push(Number(score));
      this.pieceToId.set(piece, id);
      if (score < this.minScore) this.minScore = score;
      const match = BYTE_RE.exec(piece);
      if (match) this.byteTokenId[parseInt(match[1], 16)] = id;
      const chars = Array.from(piece).length;
      if (chars > this.maxPieceChars) this.maxPieceChars = chars;
    }
  }

  private normalize(text: string): string {
    // Matches tokenizer.json: normalizer Prepend "▁" + Metaspace replacement.
    return SPACE + text.replace(/ /g, SPACE);
  }

  encodeIds(text: string): number[] {
    if (!text) return [];
    const chars = Array.from(this.normalize(text));
    const n = chars.length;
    const unkScore = this.minScore - UNK_PENALTY;
    const best = new Float64Array(n + 1).fill(-Infinity);
    const backId = new Int32Array(n + 1).fill(-1);
    const backStart = new Int32Array(n + 1).fill(-1);
    best[0] = 0;

    for (let i = 0; i < n; i += 1) {
      if (best[i] === -Infinity) continue;
      const maxLen = Math.min(this.maxPieceChars, n - i);
      let acc = '';
      for (let len = 1; len <= maxLen; len += 1) {
        acc += chars[i + len - 1];
        const id = this.pieceToId.get(acc);
        if (id === undefined) continue;
        const score = best[i] + this.scores[id];
        if (score > best[i + len]) {
          best[i + len] = score;
          backId[i + len] = id;
          backStart[i + len] = i;
        }
      }
      const unknownScore = best[i] + unkScore;
      if (unknownScore > best[i + 1]) {
        best[i + 1] = unknownScore;
        backId[i + 1] = -1;
        backStart[i + 1] = i;
      }
    }

    const segments: Array<{ id: number; start: number; end: number }> = [];
    let pos = n;
    while (pos > 0) {
      const start = backStart[pos];
      if (start < 0) break;
      segments.push({ id: backId[pos], start, end: pos });
      pos = start;
    }
    segments.reverse();

    const ids: number[] = [];
    for (const seg of segments) {
      if (seg.id >= 0) {
        ids.push(seg.id);
      } else {
        const unknown = chars.slice(seg.start, seg.end).join('');
        for (const byte of utf8Encoder.encode(unknown)) {
          const byteId = this.byteTokenId[byte];
          if (byteId >= 0) ids.push(byteId);
        }
      }
    }
    return ids;
  }

  decodeIds(ids: number[]): string {
    const bytes: number[] = [];
    for (const id of ids) {
      const piece = this.idToPiece[id];
      if (piece === undefined) continue;
      const match = BYTE_RE.exec(piece);
      if (match) {
        bytes.push(parseInt(match[1], 16));
      } else {
        for (const byte of utf8Encoder.encode(piece)) bytes.push(byte);
      }
    }
    let text = utf8Decoder.decode(new Uint8Array(bytes));
    text = text.split(SPACE).join(' ');
    if (text.startsWith(' ')) text = text.slice(1);
    return text;
  }
}

const OPENERS = `"'\u201c\u2018([\u00ab`;
const CLOSERS = `"'\u201d\u2019)]\u00bb`;
const TERMINAL = `.!?\u2026`;
const WEAK_END = `,;:-\u2013\u2014`;

export interface PreparedPocketChunk {
  text: string;
  tokenIds: number[];
  framesAfterEos: number;
  budget: number;
}

function replaceCharacters(text: string): string {
  return text
    .replace(/\u2019/g, "'")
    .replace(/\u2018/g, "'")
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
}

export function preparePocketText(raw: string): string {
  let text = replaceCharacters(raw);
  if (!text) throw new Error('PocketTTS text is empty.');
  // Capitalize the first letter after any opening quoted/bracket characters.
  let index = 0;
  while (index < text.length && OPENERS.includes(text[index])) index += 1;
  if (index < text.length && /[a-z]/.test(text[index])) {
    text = text.slice(0, index) + text[index].toUpperCase() + text.slice(index + 1);
  }
  const core = text.replace(new RegExp(`[${escapeClass(CLOSERS)}\\s]+$`), '');
  const tail = text.slice(core.length);
  if (core.length > 0) {
    const last = core[core.length - 1];
    if (!TERMINAL.includes(last)) {
      if (WEAK_END.includes(last)) {
        text = core.replace(new RegExp(`[${escapeClass(WEAK_END)}\\s]+$`), '') + '.' + tail.trimStart();
      } else {
        text = core + '.' + tail;
      }
    }
  }
  return text;
}

function escapeClass(value: string): string {
  return value.replace(/[\\\]^-]/g, '\\$&');
}

function splitSentences(text: string): string[] {
  const matches = text.match(/[^.!?\u2026]+[.!?\u2026]+["'\u201d\u2019)\]\u00bb]*|[^.!?\u2026]+$/g);
  return (matches ?? []).map((part) => part.trim()).filter(Boolean);
}

/** Split a sentence that exceeds the token budget on word boundaries. */
function splitLongSentence(tokenizer: PocketTokenizer, sentence: string, maxTokens: number): string[] {
  const words = sentence.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < words.length; i += 1) {
    const next = current ? `${current} ${words[i]}` : words[i];
    if (current && tokenizer.encodeIds(next).length > maxTokens) {
      out.push(current);
      current = words[i];
    } else {
      current = next;
    }
  }
  if (current) out.push(current);
  // Extremely long single words: fall back to decoded token slices.
  const result: string[] = [];
  for (const part of out) {
    const ids = tokenizer.encodeIds(part);
    if (ids.length <= maxTokens) {
      result.push(part);
      continue;
    }
    for (let offset = 0; offset < ids.length; offset += maxTokens) {
      const decoded = tokenizer.decodeIds(ids.slice(offset, offset + maxTokens)).trim();
      if (decoded) result.push(decoded);
    }
  }
  return result;
}

export function preparePocketChunks(
  tokenizer: PocketTokenizer,
  rawText: string,
  maxTokens = 50,
): PreparedPocketChunk[] {
  const prepared = preparePocketText(rawText);
  const sentences = splitSentences(prepared);
  if (!sentences.length) sentences.push(prepared);
  const chunks: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (tokenizer.encodeIds(sentence).length > maxTokens) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      chunks.push(...splitLongSentence(tokenizer, sentence, maxTokens));
      continue;
    }
    if (!current) {
      current = sentence;
      continue;
    }
    const combined = `${current} ${sentence}`;
    if (tokenizer.encodeIds(combined).length > maxTokens) {
      chunks.push(current);
      current = sentence;
    } else {
      current = combined;
    }
  }
  if (current) chunks.push(current);

  return chunks.map((rawChunk) => {
    const text = preparePocketText(rawChunk);
    const tokenIds = tokenizer.encodeIds(text);
    const words = text.split(/\s+/).filter(Boolean).length;
    const framesAfterEos = words <= 4 ? 5 : 3;
    const budget = Math.ceil((tokenIds.length / 3 + 2) * 12.5);
    return { text, tokenIds, framesAfterEos, budget };
  });
}
