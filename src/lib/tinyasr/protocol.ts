export interface TinyAsrWord {
  text: string;
  start?: number;
  end?: number;
  join?: boolean;
}

export type TinyAsrEvent =
  | { type: 'commit'; words: TinyAsrWord[] }
  | { type: 'replace'; words: TinyAsrWord[] }
  | { type: 'partial'; open?: TinyAsrWord[]; tail?: TinyAsrWord[] }
  | { type: 'eou'; at: number; p: number };

export interface TinyAsrProgressMessage {
  type: 'progress';
  phase: 'wasm' | 'vad' | 'lid' | 'model' | 'para' | 'loading';
  loaded?: number;
  total?: number;
}

export interface TinyAsrTopLanguage {
  lang: string;
  p: number;
}

export interface TinyAsrModelInfo {
  /** Model file without the .gz suffix (upstream name), fetched from the model base. */
  file: string;
  name: string;
  langs: string[];
}

/**
 * Models available to the Live speech detector. Each model recognizes its
 * listed languages; tinylid chooses the language automatically while speaking.
 * Add a model here after uploading it to the model base.
 */
export const TINYASR_MODELS: TinyAsrModelInfo[] = [
  { file: 'en-ru-uk.tzf', name: 'English, Russian, Ukrainian', langs: ['en', 'ru', 'uk'] },
  { file: 'hu-fi-et.tzf', name: 'Hungarian, Finnish, Estonian', langs: ['hu', 'fi', 'et'] },
];

export const TINYASR_DEFAULT_LANGUAGE = 'en';

/** tinylid language code -> index in TINYASR_MODELS. */
export const TINYASR_MODEL_OF: Record<string, number> = {
  en: 0,
  ru: 0,
  uk: 0,
  hu: 1,
  fi: 1,
  et: 1,
};

export const TINYASR_LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  ru: 'Русский',
  uk: 'Українська',
  hu: 'Magyar',
  fi: 'Suomi',
  et: 'Eesti',
};

/**
 * Ported from the TinyASR web demo: run tinylid once this much speech has been
 * heard ([seconds of speech, minimum confidence]). Later checks hear more and
 * can correct an earlier verdict.
 */
export const TINYASR_LID_AT: ReadonlyArray<readonly [number, number]> = [
  [1, 0.85],
  [2, 0.75],
  [5, 0.6],
  [10, 0.6],
  [20, 0.6],
];

/** At stop, accept an unsure tinylid verdict only from this probability. */
export const TINYASR_LID_MOVE = 0.4;

export const TINYASR_LANGUAGE_STORAGE_KEY = 'tinyasr.lang';

export function tinyAsrLanguageBase(tag: string): string {
  return tag.split('-')[0].toLowerCase();
}

export function tinyAsrLanguageName(code: string): string {
  const base = tinyAsrLanguageBase(code);
  const known = TINYASR_LANGUAGE_NAMES[code] ?? TINYASR_LANGUAGE_NAMES[base];
  if (known) return known;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(base) ?? code;
  } catch {
    return code;
  }
}

export function tinyAsrModelForLanguage(code: string): TinyAsrModelInfo | null {
  const base = tinyAsrLanguageBase(code);
  const index = TINYASR_MODEL_OF[code] ?? TINYASR_MODEL_OF[base];
  return index === undefined ? null : TINYASR_MODELS[index] ?? null;
}

export function tinyAsrLanguageForModel(code: string, model: TinyAsrModelInfo): string {
  if (model.langs.includes(code)) return code;
  const base = tinyAsrLanguageBase(code);
  return model.langs.find((lang) => tinyAsrLanguageBase(lang) === base) ?? model.langs[0] ?? base;
}

export interface TinyAsrUtterance {
  text: string;
  language: string;
  /** End-of-turn probability from TinyASR's Silero VAD/end-of-turn head. */
  eouP: number;
}

export interface TinyAsrState {
  active: boolean;
  loading: boolean;
  ready: boolean;
  status: string;
  progress: number;
  transcript: string;
  interim: string;
  error: string;
  language: string;
  languageP: number;
  detectingLanguage: boolean;
  /** True while the microphone stream is muted during an LLM/TTS reply. */
  paused: boolean;
  /** Smoothed microphone input level, 0..1, for the UI meter. */
  micLevel: number;
  /** True while the lightweight onset gate hears active speech. */
  speechActive: boolean;
}
