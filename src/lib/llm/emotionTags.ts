/**
 * Fixed emotion-tag vocabulary and a streaming-safe parser/stripper for local
 * LLM replies.
 *
 * Tags are metadata for the avatar expression/TTS layer and must never be
 * spoken or rendered. The parser buffers unfinished bracket tokens across
 * streamed chunks so a tag split like "[ha" + "ppy]" cannot leak to TTS or the
 * chat bubble. It also strips unknown tag-like bracket tokens (for example
 * "[surprising]"), while preserving Markdown links such as "[label](url)".
 */

/** Emotion tags used by the avatar expression layer (kept fixed for parsing). */
export const LLM_EMOTION_TAGS = [
  'neutral',
  'happy',
  'sad',
  'angry',
  'surprised',
  'curious',
  'warm',
] as const;

export type LlmEmotionTag = (typeof LLM_EMOTION_TAGS)[number];

export interface LlmEmotionCue {
  emotion: LlmEmotionTag;
  /** Offset into the parsed, tag-stripped reply text where the cue applies. */
  offset: number;
}

export interface LlmEmotionSegment {
  emotion: LlmEmotionTag;
  text: string;
  start: number;
  end: number;
}

export interface LlmEmotionParseResult {
  /** Reply text with all emotion-tag-like tokens removed. */
  text: string;
  emotions: LlmEmotionCue[];
  segments: LlmEmotionSegment[];
}

export interface LlmEmotionStreamUpdate {
  /** Newly available sanitized text for this chunk. */
  text: string;
  /** Newly parsed emotion cues (offsets are relative to the full reply). */
  emotions: LlmEmotionCue[];
}

const MAX_TAG_LENGTH = 40;
const EMOTION_TAG_SET = new Set<string>(LLM_EMOTION_TAGS);

/**
 * Incremental tag parser. Feed raw model deltas through push(), then call
 * finish() once at end-of-stream. Concatenating update.text across all calls
 * reproduces the tag-stripped reply; no valid or malformed tag-like token is
 * ever emitted.
 */
export class LlmEmotionStreamParser {
  private pending = '';
  private textValue = '';
  private readonly cues: LlmEmotionCue[] = [];
  private skipSpace = false;

  get text(): string {
    return this.textValue;
  }

  get emotions(): LlmEmotionCue[] {
    return this.cues.map((cue) => ({ ...cue }));
  }

  push(delta: string): LlmEmotionStreamUpdate {
    return this.consume(String(delta ?? ''), false);
  }

  finish(): LlmEmotionStreamUpdate {
    return this.consume('', true);
  }

  private emit(target: { text: string }, value: string): void {
    if (!value) return;
    target.text += value;
    this.textValue += value;
  }

  private consume(delta: string, final: boolean): LlmEmotionStreamUpdate {
    this.pending += delta;
    const result: LlmEmotionStreamUpdate = { text: '', emotions: [] };

    while (this.pending.length > 0) {
      if (this.skipSpace) {
        const spaces = /^[ \t]+/.exec(this.pending);
        if (spaces) {
          this.pending = this.pending.slice(spaces[0].length);
          if (!this.pending) break;
        }
        this.skipSpace = false;
      }

      const open = this.pending.indexOf('[');
      if (open === -1) {
        this.emit(result, this.pending);
        this.pending = '';
        break;
      }
      if (open > 0) {
        const chunk = this.pending.slice(0, open);
        this.emit(result, chunk);
        this.pending = this.pending.slice(open);
        continue;
      }

      // The pending buffer starts with '['.
      if (this.pending.length === 1) {
        if (final) this.pending = '';
        break;
      }

      let close = -1;
      let invalid = false;
      for (let i = 1; i < this.pending.length; i += 1) {
        const char = this.pending[i];
        if (char === ']') {
          close = i;
          break;
        }
        if (char === '[' || char === '\n' || char === '\r' || i > MAX_TAG_LENGTH) {
          invalid = true;
          break;
        }
      }

      if (close === -1) {
        if (invalid) {
          // Check for a malformed, unclosed tag at a line boundary before
          // falling back to literal text. A truncated "[happy" must never
          // reach TTS or chat.
          const boundary = this.pending.slice(1).search(/[\r\n[]/);
          const end = boundary === -1 ? this.pending.length : boundary + 1;
          const prefix = this.pending.slice(1, end);
          if (/^[ \t]*[A-Za-z]/.test(prefix) && prefix.length <= MAX_TAG_LENGTH) {
            this.pending = this.pending.slice(end);
            continue;
          }
          this.emit(result, '[');
          this.pending = this.pending.slice(1);
          continue;
        }
        if (final) {
          const rest = this.pending.slice(1);
          if (/^[ \t]*[A-Za-z]/.test(rest)) {
            // Truncated tag at end-of-stream.
            this.pending = '';
          } else {
            this.emit(result, '[');
            this.pending = this.pending.slice(1);
          }
          continue;
        }
        break;
      }

      const inner = this.pending.slice(1, close);
      const normalized = inner.trim().toLowerCase().replace(/\s+/g, ' ');
      const isKnownTag = EMOTION_TAG_SET.has(normalized);
      const hasNextChar = close + 1 < this.pending.length;
      if (!isKnownTag && !hasNextChar && !final) {
        // Wait for the next chunk to distinguish "[label]" from
        // "[label](url)" Markdown links.
        break;
      }

      const next = hasNextChar ? this.pending[close + 1] : '';
      const isMarkdownLink = next === '(' || next === '[';
      const validInner = /^[A-Za-z][\s\S]*$/.test(inner.trim()) && inner.trim().length <= MAX_TAG_LENGTH;

      if (!isKnownTag && isMarkdownLink) {
        const literal = this.pending.slice(0, close + 1);
        this.emit(result, literal);
        this.pending = this.pending.slice(close + 1);
        continue;
      }

      if (!isKnownTag && !validInner) {
        this.emit(result, '[');
        this.pending = this.pending.slice(1);
        continue;
      }

      // Consume this tag-like token. Known tags become emotion cues; unknown
      // tags are still stripped so they cannot be spoken or displayed.
      if (isKnownTag) {
        const cue: LlmEmotionCue = {
          emotion: normalized as LlmEmotionTag,
          offset: this.textValue.length,
        };
        this.cues.push(cue);
        result.emotions.push(cue);
      }
      this.pending = this.pending.slice(close + 1);
      this.skipSpace = true;
    }

    if (final) {
      // Flush a trailing literal bracket that was not tag-like.
      if (this.pending) {
        const rest = this.pending;
        this.pending = '';
        if (!/^\[[ \t]*[A-Za-z]/.test(rest)) {
          this.emit(result, rest);
        }
      }
    }
    return result;
  }
}

const SENTENCE_BOUNDARY = /[.!?。！？]+(?:\s+|$)|\n+/g;

function splitEmotionSegments(text: string, emotions: LlmEmotionCue[]): LlmEmotionSegment[] {
  const segments: LlmEmotionSegment[] = [];
  const sortedCues = [...emotions].sort((a, b) => a.offset - b.offset);
  const pushSegment = (start: number, end: number): void => {
    const raw = text.slice(start, end);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const trimmedStart = start + (raw.length - raw.trimStart().length);
    const trimmedEnd = trimmedStart + trimmed.length;
    let emotion: LlmEmotionTag = 'neutral';
    for (const cue of sortedCues) {
      if (cue.offset > trimmedStart) break;
      emotion = cue.emotion;
    }
    segments.push({ emotion, text: trimmed, start: trimmedStart, end: trimmedEnd });
  };

  let cursor = 0;
  let match: RegExpExecArray | null;
  SENTENCE_BOUNDARY.lastIndex = 0;
  while ((match = SENTENCE_BOUNDARY.exec(text))) {
    const end = match.index + match[0].length;
    pushSegment(cursor, end);
    cursor = end;
  }
  if (cursor < text.length) pushSegment(cursor, text.length);
  return segments;
}

const MAX_STAGE_DIRECTION_LENGTH = 140;
const STAGE_DIRECTION_LINE = /^\(([^()\n]{1,140})\)[.!?…]*$/;

/**
 * Return true for a complete line that is a standalone parenthetical stage
 * direction, e.g. "(leans slightly, eyes flickering with curiosity)".
 * Conservative guards keep numeric/URL parentheticals and inline parentheses.
 */
export function isParentheticalStageDirection(line: string): boolean {
  const match = STAGE_DIRECTION_LINE.exec(line.trim());
  if (!match) return false;
  const body = match[1].trim();
  if (!body || body.length > MAX_STAGE_DIRECTION_LENGTH) return false;
  if (!/\p{L}/u.test(body)) return false;
  if (/\d/.test(body)) return false;
  if (/https?:\/\/|www\.|@/i.test(body)) return false;
  return true;
}

/**
 * Incremental line filter for standalone parenthetical stage directions.
 * Ordinary text is passed through immediately; only a line beginning with
 * "(" is buffered until it can be accepted or rejected. This keeps streaming
 * TTS/chat updates live while preventing partial stage directions from leaking.
 */
export class LlmStageDirectionFilter {
  private lineStart = true;
  private leading = '';
  private candidate: string | null = null;
  private candidateClosed = false;

  push(delta: string): string {
    let out = '';
    for (const char of delta) {
      if (this.candidate !== null) {
        if (char === '\n') {
          const full = this.leading + this.candidate;
          if (!isParentheticalStageDirection(full)) out += full + '\n';
          this.leading = '';
          this.candidate = null;
          this.candidateClosed = false;
          this.lineStart = true;
          continue;
        }
        this.candidate += char;
        if (this.candidate.length > MAX_STAGE_DIRECTION_LENGTH + 16) {
          out += this.leading + this.candidate;
          this.leading = '';
          this.candidate = null;
          this.candidateClosed = false;
          this.lineStart = false;
          continue;
        }
        if (char === ')' && !this.candidateClosed) {
          this.candidateClosed = true;
        } else if (this.candidateClosed && char !== ' ' && char !== '\t' && char !== '\r') {
          // Text follows the closing parenthesis on the same line: this is an
          // inline parenthetical, not a standalone stage direction.
          out += this.leading + this.candidate;
          this.leading = '';
          this.candidate = null;
          this.candidateClosed = false;
          this.lineStart = false;
        }
        continue;
      }

      if (this.lineStart) {
        if (char === ' ' || char === '\t' || char === '\r') {
          this.leading += char;
          continue;
        }
        if (char === '(' && this.leading.length <= 8) {
          this.candidate = char;
          this.candidateClosed = false;
          this.lineStart = false;
          continue;
        }
        if (char === '\n') {
          out += this.leading + '\n';
          this.leading = '';
          this.lineStart = true;
          continue;
        }
        out += this.leading + char;
        this.leading = '';
        this.lineStart = false;
        continue;
      }

      out += char;
      if (char === '\n') this.lineStart = true;
    }
    return out;
  }

  finish(): string {
    let out = '';
    if (this.candidate !== null) {
      const full = this.leading + this.candidate;
      if (!isParentheticalStageDirection(full)) out += full;
    } else if (this.leading) {
      out += this.leading;
    }
    this.leading = '';
    this.candidate = null;
    this.candidateClosed = false;
    this.lineStart = true;
    return out;
  }
}

/** Strip standalone parenthetical stage-direction lines from a complete reply. */
export function stripStageDirections(source: string): string {
  const filter = new LlmStageDirectionFilter();
  return filter.push(String(source ?? '')) + filter.finish();
}

/** Parse a complete raw LLM reply into clean text, emotion cues and segments. */
export function parseLlmEmotionReply(source: string): LlmEmotionParseResult {
  const parser = new LlmEmotionStreamParser();
  parser.push(stripStageDirections(source));
  parser.finish();
  const rawText = parser.text;
  const leading = rawText.length - rawText.trimStart().length;
  const text = rawText.trim();
  const emotions = parser.emotions
    .map((cue) => ({ ...cue, offset: Math.max(0, cue.offset - leading) }))
    .filter((cue) => cue.offset <= text.length);
  return {
    text,
    emotions,
    segments: splitEmotionSegments(text, emotions),
  };
}

/** Strip all emotion-tag-like tokens from text before display or TTS. */
export function stripLlmEmotionTags(source: string): string {
  return parseLlmEmotionReply(source).text;
}
