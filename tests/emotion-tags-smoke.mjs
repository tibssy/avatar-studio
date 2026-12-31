import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformWithOxc } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function loadTsModule(relativePath) {
  const source = readFileSync(resolve(root, relativePath), 'utf8');
  const { code } = await transformWithOxc(source, relativePath);
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return import(url);
}

const emotionTags = await loadTsModule('src/lib/llm/emotionTags.ts');
const emotionExpression = await loadTsModule('src/lib/llm/emotionExpression.ts');
const markdown = await loadTsModule('src/lib/markdown.ts');
const {
  LLM_EMOTION_TAGS,
  LlmEmotionStreamParser,
  LlmStageDirectionFilter,
  isParentheticalStageDirection,
  parseLlmEmotionReply,
  stripLlmEmotionTags,
  stripStageDirections,
} = emotionTags;
const { EMOTION_ARKIT_WEIGHTS, emotionArkitWeights } = emotionExpression;

const TAG_LIKE = /\[[A-Za-z][^\]\n]*\](?!\()/g;
const ALL_TAG_TOKENS = LLM_EMOTION_TAGS.map((tag) => `[${tag}]`);

function assertNoTagLike(text, label) {
  const matches = text.match(TAG_LIKE) ?? [];
  assert(matches.length === 0, `${label} leaked tag-like text: ${JSON.stringify(text)}`);
}

function assertEqual(actual, expected, label) {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

function streamParse(chunks) {
  const parser = new LlmEmotionStreamParser();
  let text = '';
  const emotions = [];
  const updates = [];
  for (const chunk of chunks) {
    const update = parser.push(chunk);
    text += update.text;
    emotions.push(...update.emotions);
    updates.push(update.text);
  }
  const tail = parser.finish();
  text += tail.text;
  emotions.push(...tail.emotions);
  updates.push(tail.text);
  return { text, emotions, updates, parserText: parser.text };
}

// 1. Complete valid tags are parsed canonically and stripped from visible text.
{
  const parsed = parseLlmEmotionReply('[happy] Hello! [curious] How are you?');
  assertEqual(parsed.text, 'Hello! How are you?', 'basic parse text');
  assertNoTagLike(parsed.text, 'basic parse');
  assertEqual(
    parsed.emotions,
    [
      { emotion: 'happy', offset: 0 },
      { emotion: 'curious', offset: 7 },
    ],
    'basic parse cues',
  );
  assertEqual(
    parsed.segments,
    [
      { emotion: 'happy', text: 'Hello!', start: 0, end: 6 },
      { emotion: 'curious', text: 'How are you?', start: 7, end: 19 },
    ],
    'basic parse segments',
  );
}

// 2. Case-insensitive tags, inner whitespace, multiple tags and tag-only output.
{
  assertEqual(
    parseLlmEmotionReply('  [ HAPPY ]  Hi! [Curious] there.  ').text,
    'Hi! there.',
    'case/spacing parse text',
  );
  assertEqual(
    parseLlmEmotionReply('[happy][sad]  A\nB').segments,
    [
      { emotion: 'sad', text: 'A', start: 0, end: 1 },
      { emotion: 'sad', text: 'B', start: 2, end: 3 },
    ],
    'multiple tags and newline segment',
  );
  const tagOnly = parseLlmEmotionReply('[sad]');
  assertEqual(tagOnly.text, '', 'tag-only text');
  assertEqual(tagOnly.emotions, [{ emotion: 'sad', offset: 0 }], 'tag-only cue');
  assertEqual(tagOnly.segments, [], 'tag-only segments');
}

// 3. Unknown/invented tag-like tokens are stripped, while Markdown links survive.
{
  const sample =
    'See [the docs](https://example.com/a) and ![alt](img.png) [1]. [surprising] Wait [joy] now!';
  const parsed = parseLlmEmotionReply(sample);
  assertEqual(
    parsed.text,
    'See [the docs](https://example.com/a) and ![alt](img.png) [1]. Wait now!',
    'invalid tags vs markdown/citation',
  );
  assertEqual(parsed.emotions, [], 'invalid tags produce no emotion cue');
  assertEqual(
    parsed.segments.map((segment) => segment.emotion),
    ['neutral', 'neutral'],
    'invalid tags keep neutral segments',
  );
}

// 4. Untagged continuation sentences keep the previous emotion; leading
// untagged text is neutral.
{
  assertEqual(
    parseLlmEmotionReply('Hello! [happy] Hi! How are you? [sad] Bye.').segments.map((segment) => segment.emotion),
    ['neutral', 'happy', 'happy', 'sad'],
    'segment emotion mapping',
  );
}

// 5. Truncated or newline-broken tags never leave bracket text behind.
{
  assertEqual(stripLlmEmotionTags('Hello [hap'), 'Hello', 'truncated tag EOF');
  assertEqual(stripLlmEmotionTags('Hello [happy\nWorld'), 'Hello \nWorld', 'newline-broken tag');
  assertEqual(stripLlmEmotionTags('Hello [happy!\nWorld'), 'Hello \nWorld', 'malformed newline-broken tag');
  assertEqual(stripLlmEmotionTags('Hello [happy\n[sad] World'), 'Hello \nWorld', 'newline-broken + valid tag');
  assertNoTagLike(stripLlmEmotionTags('[happy'), 'truncated tag only');
}

// 6. A hand-built adversarial sample never exposes a valid/invalid tag to TTS.
{
  const samples = [
    '[neutral] One. [happy] Two! [sad] Three? [angry] Four. [surprised] Five! [curious] Six? [warm] Seven.',
    '[HAPPY] upper. [ Curious ] spaces. [surprising] invented. [joy] another.\n[ sad ]\nline break.',
    'Plain text [happy] in the middle [curious] of words [warm] and end [sad]',
    '[happy] Markdown [link](https://example.com) and `[code]` plus [1]. [joy] Done!',
    'No tags at all, just a normal reply.',
    '[happy',
    'trailing text [curious',
    '[happy]\n[sad]\n[angry]\n',
  ];
  for (const sample of samples) {
    const parsed = parseLlmEmotionReply(sample);
    assertNoTagLike(parsed.text, `corpus parse ${JSON.stringify(sample)}`);
    for (const tag of ALL_TAG_TOKENS) {
      assert(!parsed.text.toLowerCase().includes(tag), `parse corpus leaked ${tag}: ${JSON.stringify(parsed.text)}`);
    }
    const spoken = markdown.markdownToPlainText(stripLlmEmotionTags(sample));
    assertNoTagLike(spoken, `TTS text ${JSON.stringify(sample)}`);
    assert(!/\[(?:neutral|happy|sad|angry|surprised|curious|warm)\]/i.test(spoken), `TTS leaked valid tag: ${spoken}`);
  }
}

// 7. Exhaustive chunk splitting: every one-char stream and every two-part split
// produces the same safe text/cues. Tag bytes can never leak through deltas.
{
  const streamSamples = [
    '[happy] Hello! [curious] How are you?',
    '[neutral] One. [happy] Two! [sad] Three? [angry] Four. [surprised] Five! [curious] Six? [warm] Seven.',
    '[surprising] invented [joy] tags [HAPPY] and [ happy ] spacing.',
    'Hi [happy] there! [sad] Bye.',
    '[happy]',
    '[happy',
    'A [happy\nB',
  ];
  for (const sample of streamSamples) {
    const expected = parseLlmEmotionReply(sample);
    const chunkings = [[sample]];
    for (let i = 0; i <= sample.length; i += 1) {
      chunkings.push([sample.slice(0, i), sample.slice(i)]);
    }
    chunkings.push([...sample]);
    for (const chunks of chunkings) {
      const streamed = streamParse(chunks);
      assertEqual(streamed.text.trim(), expected.text, `stream text ${JSON.stringify(chunks)}`);
      assertEqual(streamed.parserText.trim(), expected.text, `stream parser text ${JSON.stringify(chunks)}`);
      assertEqual(streamed.emotions, expected.emotions, `stream emotions ${JSON.stringify(chunks)}`);
      assertNoTagLike(streamed.text, `stream ${JSON.stringify(chunks)}`);
      if (!sample.includes('[') || sample.includes('\n')) continue;
      // For non-link samples no delta should contain an opening bracket either.
      for (const update of streamed.updates) {
        assert(!update.includes('['), `delta leaked partial tag: ${JSON.stringify(update)} from ${JSON.stringify(chunks)}`);
      }
    }
  }
}

// 8. Markdown links split across deltas are preserved without being mistaken for
// tags, while adjacent real tags are still stripped.
{
  const sample = '[happy] See [the docs](https://example.com/a) [joy] now!';
  const expected = parseLlmEmotionReply(sample);
  assertEqual(expected.text, 'See [the docs](https://example.com/a) now!', 'link sample text');
  for (let i = 0; i <= sample.length; i += 1) {
    const streamed = streamParse([sample.slice(0, i), sample.slice(i)]);
    assertEqual(streamed.text.trim(), expected.text, `link split at ${i}`);
    assertEqual(streamed.emotions, expected.emotions, `link cues split at ${i}`);
  }
}

// 8b. Standalone parenthetical stage directions from roleplay models are
// stripped from streaming and final text, without touching inline or numeric
// parentheticals.
{
  const sample = [
    'Hello! We are still in the early stages, but I have a few ideas.',
    '',
    '(leans slightly, eyes flickering with curiosity)',
    'Honestly, I think it is just a matter of refining the prototype.',
    '',
    '(softly, almost a pause)',
    'Fair enough. Let us keep refining together.',
  ].join('\n');
  const expected =
    'Hello! We are still in the early stages, but I have a few ideas.\n\n' +
    'Honestly, I think it is just a matter of refining the prototype.\n\n' +
    'Fair enough. Let us keep refining together.';
  assertEqual(stripStageDirections(sample), expected, 'strip standalone stage directions');
  assertEqual(parseLlmEmotionReply(sample).text, expected, 'parse strips standalone stage directions');
  assertEqual(stripLlmEmotionTags(sample), expected, 'stripLlmEmotionTags strips stage directions');
  assert(isParentheticalStageDirection('  (leans slightly, eyes flickering with curiosity)  '), 'stage line detection');
  assert(!isParentheticalStageDirection('(2 eggs, 1 cup flour)'), 'numeric parenthetical preserved');
  assert(!isParentheticalStageDirection('(softly) Hello'), 'inline parenthetical not a stage line');
  assertEqual(
    parseLlmEmotionReply('(2 eggs, 1 cup flour)\nMix well.').text,
    '(2 eggs, 1 cup flour)\nMix well.',
    'numeric parenthetical line preserved',
  );
  assertEqual(
    parseLlmEmotionReply('He paused (softly) and smiled.').text,
    'He paused (softly) and smiled.',
    'inline parenthetical preserved',
  );
  const filter = new LlmStageDirectionFilter();
  let streamed = '';
  for (const chunk of [...sample]) streamed += filter.push(chunk);
  streamed += filter.finish();
  assertEqual(streamed, expected, 'streaming stage-direction filter');
  const inlineFilter = new LlmStageDirectionFilter();
  let inlineOut = '';
  for (const chunk of ['(softly) Hello ', 'there!\n(Leans in.)\nNext.']) inlineOut += inlineFilter.push(chunk);
  inlineOut += inlineFilter.finish();
  assertEqual(inlineOut, '(softly) Hello there!\nNext.', 'streaming inline/stage mix');
}

// 9. Every speech emotion maps to bounded ARKit blendshape weights, with
// distinct visible presets and a no-op neutral baseline.
{
  assertEqual(Object.keys(EMOTION_ARKIT_WEIGHTS), [...LLM_EMOTION_TAGS], 'ARKit preset vocabulary');
  assertEqual(EMOTION_ARKIT_WEIGHTS.neutral, {}, 'neutral ARKit preset');
  for (const emotion of LLM_EMOTION_TAGS) {
    const weights = EMOTION_ARKIT_WEIGHTS[emotion];
    for (const [channel, value] of Object.entries(weights)) {
      assert(
        /^[a-zA-Z]+$/.test(channel) && Number.isFinite(value) && value > 0 && value <= 1,
        `Invalid ARKit weight ${emotion}.${channel}=${value}`,
      );
    }
  }
  assert(EMOTION_ARKIT_WEIGHTS.happy.mouthSmileLeft >= 0.5, 'happy preset should visibly smile');
  assert(EMOTION_ARKIT_WEIGHTS.sad.mouthFrownLeft >= 0.3, 'sad preset should visibly frown');
  assert(EMOTION_ARKIT_WEIGHTS.angry.browDownLeft >= 0.8, 'angry preset should lower brows');
  assert(EMOTION_ARKIT_WEIGHTS.angry.mouthFrownLeft >= 0.7, 'angry preset should frown');
  assert(EMOTION_ARKIT_WEIGHTS.angry.eyeSquintLeft >= 0.3, 'angry preset should narrow eyes');
  assert(EMOTION_ARKIT_WEIGHTS.angry.noseSneerLeft >= 0.5, 'angry preset should sneer');
  assert(EMOTION_ARKIT_WEIGHTS.surprised.eyeWideLeft >= 0.4, 'surprised preset should widen eyes');
  assert(
    EMOTION_ARKIT_WEIGHTS.curious.browOuterUpLeft > EMOTION_ARKIT_WEIGHTS.curious.browOuterUpRight,
    'curious preset should raise one brow asymmetrically',
  );
  assert(EMOTION_ARKIT_WEIGHTS.warm.mouthSmileLeft >= 0.25, 'warm preset should smile softly');
  const copy = emotionArkitWeights('happy');
  copy.mouthSmileLeft = 0;
  assert(EMOTION_ARKIT_WEIGHTS.happy.mouthSmileLeft > 0, 'emotionArkitWeights should return a copy');
}

console.log('[emotion-tags-smoke] PASS — tag stripping/parsing, unknown tags, links, partial streams, TTS-safe output and ARKit presets.');
