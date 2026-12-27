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
  phase: 'wasm' | 'vad' | 'model' | 'para' | 'loading';
  loaded?: number;
  total?: number;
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
}

export const TINYASR_MODEL_LANGUAGE = 'en';
