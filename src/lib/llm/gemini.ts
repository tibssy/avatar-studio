/**
 * Optional Gemini cloud backend (BYOK): uses the user's own Gemini API key
 * directly from the browser. The key is never sent to this site's server.
 */
import type { LlmMessage } from './protocol';

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com';

export interface GeminiChatStreamOptions {
  apiKey: string;
  model: string;
  messages: LlmMessage[];
  maxTokens: number;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
}

export interface GeminiChatStreamResult {
  text: string;
  tokens: number;
  ms: number;
}

interface GeminiErrorEnvelope {
  error?: { message?: unknown } | string;
}

interface GeminiChunk {
  error?: unknown;
  choices?: Array<{
    delta?: { content?: unknown; reasoning_content?: unknown };
    message?: { content?: unknown };
  }>;
  usage?: { completion_tokens?: unknown };
}

function isAbortError(error: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

function errorMessageFromBody(raw: string, status: number, statusText: string): string {
  let detail = raw.trim() || `${status} ${statusText}`.trim();
  try {
    const parsed = JSON.parse(raw) as GeminiErrorEnvelope;
    if (typeof parsed.error === 'string' && parsed.error.trim()) detail = parsed.error.trim();
    else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
      detail = parsed.error.message.trim();
    }
  } catch {
    // Keep raw text.
  }
  if (status === 429) return `Gemini free-tier limit reached (HTTP 429): ${detail}`;
  if (status === 400 || status === 401 || status === 403) {
    return `Gemini API key or request rejected (HTTP ${status}): ${detail}`;
  }
  return `Gemini API error (HTTP ${status}): ${detail}`;
}

async function readError(response: Response): Promise<string> {
  const raw = await response.text().catch(() => '');
  return errorMessageFromBody(raw, response.status, response.statusText);
}

function unreachableError(): Error {
  return new Error(
    'Could not reach the Gemini API. Check your internet connection and API key, then try again.',
  );
}

/** Lightweight key validation; no model tokens are generated. */
export async function verifyGeminiApiKey(apiKey: string, signal?: AbortSignal): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`${GEMINI_API_BASE}/v1beta/openai/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw unreachableError();
  }
  if (!response.ok) throw new Error(await readError(response));
}

/** Stream a chat completion over Gemini's OpenAI-compatible SSE endpoint. */
export async function streamGeminiChat(options: GeminiChatStreamOptions): Promise<GeminiChatStreamResult> {
  const { apiKey, model, messages, maxTokens, signal, onDelta } = options;
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch(`${GEMINI_API_BASE}/v1beta/openai/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        temperature: 0.1,
        max_tokens: maxTokens,
      }),
      signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw unreachableError();
  }
  if (!response.ok) throw new Error(await readError(response));
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Gemini returned an empty response stream.');

  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let tokens = 0;

  const consumeEvent = (event: string): void => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') return;
    let chunk: GeminiChunk;
    try {
      chunk = JSON.parse(data) as GeminiChunk;
    } catch {
      return;
    }
    if (chunk.error) {
      const detail =
        typeof chunk.error === 'string'
          ? chunk.error
          : typeof (chunk.error as { message?: unknown }).message === 'string'
            ? String((chunk.error as { message?: string }).message)
            : 'generation failed';
      throw new Error(`Gemini API error: ${detail}`);
    }
    const choice = chunk.choices?.[0];
    const content =
      typeof choice?.delta?.content === 'string'
        ? choice.delta.content
        : typeof choice?.message?.content === 'string'
          ? choice.message.content
          : '';
    if (content) {
      text += content;
      onDelta?.(content);
    }
    if (typeof chunk.usage?.completion_tokens === 'number' && Number.isFinite(chunk.usage.completion_tokens)) {
      tokens = Math.max(tokens, chunk.usage.completion_tokens);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match = /\r?\n\r?\n/.exec(buffer);
      while (match) {
        consumeEvent(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
        match = /\r?\n\r?\n/.exec(buffer);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeEvent(buffer);
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // Stream already closed.
    }
    throw error;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }

  return {
    text,
    tokens: tokens || Math.max(1, Math.ceil(text.length / 4)),
    ms: Math.round(performance.now() - started),
  };
}
