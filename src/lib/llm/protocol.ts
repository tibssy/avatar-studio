import { LLM_EMOTION_TAGS, type LlmEmotionCue } from './emotionTags';

export {
  LLM_EMOTION_TAGS,
  LlmEmotionStreamParser,
  parseLlmEmotionReply,
  stripLlmEmotionTags,
  type LlmEmotionCue,
  type LlmEmotionParseResult,
  type LlmEmotionSegment,
  type LlmEmotionStreamUpdate,
  type LlmEmotionTag,
} from './emotionTags';

export const GEMINI_MODEL_ID = 'gemini-3.5-flash-lite' as const;
export type LlmModelId = 'lfm3-1.7b' | 'lfm2.5-1.2b' | 'lfm2.5-350m' | typeof GEMINI_MODEL_ID;
export type LlmBackend = 'webgpu' | 'wasm' | 'llamacpp' | 'gemini';
export type LlmBackendRequest = 'auto' | LlmBackend;

export interface LlmModelSpec {
  id: LlmModelId;
  /** Local on-device model (default) or the optional Gemini cloud BYOK backend. */
  provider?: 'local' | 'gemini';
  /** Provider model name when it differs from the selector id (Gemini). */
  apiModel?: string;
  label: string;
  hubId: string;
  params: string;
  context: string;
  /** Quantization used on WebGPU and WASM respectively. */
  webgpuDtype: 'q4' | 'q4f16';
  wasmDtype: 'q4' | 'fp32';
  /** Optional ONNX base name override for the WASM export (e.g. model_q4f32). */
  wasmModelFile?: string;
  /** Optional WebGPU dtype used when the adapter lacks shader-f16. */
  webgpuFallbackDtype?: 'q4';
  /** Approximate one-time download size (weights + tokenizer/config), in MB. */
  webgpuSizeMb: number;
  wasmSizeMb: number;
  /** Official GGUF Hub repo/file used by the optional llama.cpp (wllama) backend. */
  ggufRepo: string;
  ggufFile: string;
  ggufSizeMb: number;
  summary: string;
  note: string;
}

/**
 * Models are hosted on Hugging Face (official LiquidAI ONNX exports) and
 * downloaded directly by Transformers.js into the browser's Cache API.
 * Nothing is committed or proxied by this repository.
 */
export const LLM_MODELS: LlmModelSpec[] = [
  {
    id: 'lfm3-1.7b',
    label: 'LFM3-1.7B',
    hubId: 'LiquidAI/LFM3-1.7B-ONNX',
    params: '1.73B',
    context: '256K',
    webgpuDtype: 'q4f16',
    webgpuFallbackDtype: 'q4',
    wasmDtype: 'q4',
    webgpuSizeMb: 1400,
    wasmSizeMb: 1640,
    ggufRepo: 'LiquidAI/LFM3-1.7B-GGUF',
    ggufFile: 'LFM3-1.7B-Q4_K_M.gguf',
    ggufSizeMb: 1049,
    summary: 'Best quality — primary model on WebGPU',
    note: 'LFM3 tri-hybrid; recommended on a 4 GB GPU or WebGPU device.',
  },
  {
    id: 'lfm2.5-1.2b',
    label: 'LFM2.5-1.2B',
    hubId: 'LiquidAI/LFM2.5-1.2B-Instruct-ONNX',
    params: '1.2B',
    context: '128K',
    webgpuDtype: 'q4',
    wasmDtype: 'q4',
    webgpuSizeMb: 855,
    wasmSizeMb: 855,
    ggufRepo: 'LiquidAI/LFM2.5-1.2B-Instruct-GGUF',
    ggufFile: 'LFM2.5-1.2B-Instruct-Q4_K_M.gguf',
    ggufSizeMb: 697,
    summary: 'Medium fallback — faster and smaller',
    note: 'LFM2.5 hybrid; good balance for lower-memory devices.',
  },
  {
    id: 'lfm2.5-350m',
    label: 'LFM2.5-350M',
    hubId: 'LiquidAI/LFM2.5-350M-ONNX',
    params: '350M',
    context: '128K',
    webgpuDtype: 'q4',
    wasmDtype: 'fp32',
    wasmModelFile: 'model_q4f32',
    webgpuSizeMb: 300,
    wasmSizeMb: 490,
    ggufRepo: 'LiquidAI/LFM2.5-350M-GGUF',
    ggufFile: 'LFM2.5-350M-Q4_K_M.gguf',
    ggufSizeMb: 219,
    summary: 'Light fallback — fits ~1 GB and CPU/WASM',
    note: 'Ultra-light fallback; selected automatically when WebGPU is unavailable.',
  },
];

export const GEMINI_MODEL_SPEC: LlmModelSpec = {
  id: GEMINI_MODEL_ID,
  provider: 'gemini',
  apiModel: GEMINI_MODEL_ID,
  label: 'Gemini 3.5 Flash-Lite',
  hubId: '',
  params: 'cloud',
  context: '1M',
  webgpuDtype: 'q4',
  wasmDtype: 'q4',
  webgpuSizeMb: 0,
  wasmSizeMb: 0,
  ggufRepo: '',
  ggufFile: '',
  ggufSizeMb: 0,
  summary: 'Free-tier cloud BYOK — no model download',
  note: 'Uses your own Gemini API key, stored only in this browser and sent directly to Google.',
};

export const DEFAULT_LLM_MODEL_ID: LlmModelId = 'lfm3-1.7b';
export const FALLBACK_LLM_MODEL_ID: LlmModelId = 'lfm2.5-350m';

export const LLM_SYSTEM_PROMPT =
  'You are the on-device assistant inside Gaussian Avatar Live, a non-commercial research demo. Keep replies friendly, concise and to one or two sentences.';

/**
 * Fixed instruction appended to every avatar's system message so local LLMs
 * emit parseable sentence-start emotion tags. TTS/chat rendering strips tags
 * before display; the expression layer will consume them later.
 */
export const LLM_EMOTION_PROMPT =
  `Start every sentence with exactly one tag from this list: ${LLM_EMOTION_TAGS.map((tag) => `[${tag}]`).join(' ')}. ` +
  'Put the tag at the very beginning, followed by a space and a complete sentence. ' +
  'Choose the tag that best matches how that sentence should be spoken. ' +
  'Every sentence must have a tag, including later sentences. ' +
  'Use only those exact tag spellings; never invent or change tags, and use [neutral] if none fits. ' +
  'Never output a tag by itself, never explain the tags, and never repeat these instructions. ' +
  'Examples: [happy] Hello! [curious] How can I help you? [sad] I am sorry to hear that. [warm] I am here to listen. ' +
  'Never include parenthetical stage directions, actions, or emotion descriptions. ' +
  'Respond directly with only the tagged sentences; do not show your reasoning or hidden thinking text.';

/** Spoken-only instruction for the smallest model, which does not use emotion tags. */
export const LLM_SPOKEN_PROMPT =
  'Reply with only the words to speak aloud. Never include stage directions, actions, emotion descriptions, parenthetical asides, or bracketed cues.';

export const LLM_SYSTEM_PROMPT_MAX_LENGTH = 1000;

/** Normalize a per-avatar system message from Studio (leave blank for the default prompt). */
export function normalizeLlmSystemPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').trim().slice(0, LLM_SYSTEM_PROMPT_MAX_LENGTH);
}

/** LFM2.5-350M is a tiny base export and follows the tag format too unreliably. */
export function llmSupportsEmotionTags(modelId?: LlmModelId | null): boolean {
  return !modelId || modelId !== FALLBACK_LLM_MODEL_ID;
}

/** Compose the per-avatar persona with emotion-tag or spoken-only instructions. */
export function composeLlmSystemPrompt(persona?: string, modelId?: LlmModelId | null): string {
  const base = persona?.trim() || LLM_SYSTEM_PROMPT;
  const instruction = llmSupportsEmotionTags(modelId) ? LLM_EMOTION_PROMPT : LLM_SPOKEN_PROMPT;
  return `${base}\n\n${instruction}`;
}

export const LLM_MAX_NEW_TOKENS = 128;
export const LLM_MAX_HISTORY_MESSAGES = 12;

export type LlmMessageRole = 'system' | 'user' | 'assistant';

export interface LlmMessage {
  role: LlmMessageRole;
  content: string;
}

export interface LlmVisibleMessage {
  role: 'user' | 'assistant';
  /** Visible content; assistant replies never contain emotion tags. */
  content: string;
  /** Parsed emotion cues for assistant replies, offset into sanitized content. */
  emotions?: LlmEmotionCue[];
}

export interface LlmState {
  modelId: LlmModelId;
  activeModelId: LlmModelId | null;
  loading: boolean;
  loaded: boolean;
  generating: boolean;
  backend: LlmBackend | null;
  status: string;
  /** Model download progress, 0..1. */
  progress: number;
  loadedBytes: number;
  totalBytes: number;
  error: string;
  hasWebGpu: boolean | null;
  messages: LlmVisibleMessage[];
}

export interface LlmProgressMessage {
  type: 'progress';
  phase: 'download' | 'tokenizer' | 'loading';
  loaded?: number;
  total?: number;
}

export type LlmWorkerMessage =
  | LlmProgressMessage
  | { type: 'ready'; modelId: LlmModelId; backend: LlmBackend }
  | { type: 'delta'; id: number; text: string }
  | { type: 'result'; id: number; text: string; tokens: number; ms: number; cancelled?: boolean }
  | { type: 'error'; context: 'init' | 'generate'; id?: number; message: string }
  | { type: 'disposed' };

export function isGeminiModelId(id?: string | null): boolean {
  return id === GEMINI_MODEL_ID;
}

export function getLlmModel(id: string): LlmModelSpec | null {
  if (id === GEMINI_MODEL_ID) return GEMINI_MODEL_SPEC;
  return LLM_MODELS.find((model) => model.id === id) ?? null;
}

export function isLlmModelId(id: string): id is LlmModelId {
  return id === GEMINI_MODEL_ID || LLM_MODELS.some((model) => model.id === id);
}

export function chooseDefaultLlmModel(hasWebGpu: boolean): LlmModelId {
  return hasWebGpu ? DEFAULT_LLM_MODEL_ID : FALLBACK_LLM_MODEL_ID;
}

export function llmDownloadSizeMb(spec: LlmModelSpec, backend: LlmBackend): number {
  if (backend === 'gemini') return 0;
  if (backend === 'llamacpp') return spec.ggufSizeMb;
  return backend === 'webgpu' ? spec.webgpuSizeMb : spec.wasmSizeMb;
}

export function formatLlmDownloadSize(spec: LlmModelSpec, backend: LlmBackend): string {
  const mb = llmDownloadSizeMb(spec, backend);
  return mb >= 1000 ? `${(mb / 1000).toFixed(2)} GB` : `${mb} MB`;
}

export function createEmptyLlmState(modelId: LlmModelId = DEFAULT_LLM_MODEL_ID): LlmState {
  return {
    modelId,
    activeModelId: null,
    loading: false,
    loaded: false,
    generating: false,
    backend: null,
    status: 'Detecting WebGPU…',
    progress: 0,
    loadedBytes: 0,
    totalBytes: 0,
    error: '',
    hasWebGpu: null,
    messages: [],
  };
}
