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

class FakeParam {
  constructor() {
    this.value = 0;
  }
}

class FakeNode {
  constructor() {
    this.connections = [];
    this.disconnected = false;
  }
  connect(target) {
    this.connections.push(target);
    return target;
  }
  disconnect() {
    this.disconnected = true;
  }
}

class FakeGain extends FakeNode {
  constructor() {
    super();
    this.gain = new FakeParam();
  }
}
class FakeBiquad extends FakeNode {
  constructor() {
    super();
    this.type = '';
    this.frequency = new FakeParam();
    this.Q = new FakeParam();
    this.gain = new FakeParam();
  }
}
class FakeOscillator extends FakeNode {
  constructor() {
    super();
    this.type = '';
    this.frequency = new FakeParam();
    this.started = false;
    this.stopped = false;
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
}
class FakeDelay extends FakeNode {
  constructor() {
    super();
    this.delayTime = new FakeParam();
  }
}
class FakeShaper extends FakeNode {
  constructor() {
    super();
    this.curve = null;
    this.oversample = 'none';
  }
}
class FakeCompressor extends FakeNode {
  constructor() {
    super();
    this.threshold = new FakeParam();
    this.knee = new FakeParam();
    this.ratio = new FakeParam();
    this.attack = new FakeParam();
    this.release = new FakeParam();
  }
}
class FakeConvolver extends FakeNode {
  constructor() {
    super();
    this.buffer = null;
  }
}
class FakeBuffer {
  constructor(length) {
    this.data = new Float32Array(length);
  }
  getChannelData() {
    return this.data;
  }
}
class FakeContext {
  constructor() {
    this.sampleRate = 48000;
    this.destination = new FakeNode();
    this.nodes = [];
    this.oscillators = [];
  }
  track(node) {
    this.nodes.push(node);
    return node;
  }
  createGain() {
    return this.track(new FakeGain());
  }
  createBiquadFilter() {
    return this.track(new FakeBiquad());
  }
  createOscillator() {
    const node = new FakeOscillator();
    this.oscillators.push(node);
    return node;
  }
  createDelay() {
    return this.track(new FakeDelay());
  }
  createWaveShaper() {
    return this.track(new FakeShaper());
  }
  createDynamicsCompressor() {
    return this.track(new FakeCompressor());
  }
  createConvolver() {
    return this.track(new FakeConvolver());
  }
  createBuffer(_channels, length) {
    return new FakeBuffer(length);
  }
}

const voiceFx = await loadTsModule('src/lib/voiceFx.ts');
const {
  VOICE_FX_OPTIONS,
  VOICE_FX_PARAM_LIMITS,
  DEFAULT_CUSTOM_VOICE_FX,
  VOICE_FX_PRESETS,
  parseVoiceFx,
  normalizeVoiceFx,
  normalizeVoiceFxParams,
  resolveVoiceFxParams,
  createVoiceFxChain,
} = voiceFx;

assert(
  VOICE_FX_OPTIONS.map((item) => item.id).join(',') === 'none,glados,robot,elf,custom',
  'voice fx option vocabulary mismatch',
);
assert(parseVoiceFx('none') === 'none' && parseVoiceFx('off') === 'none', 'none aliases should parse');
assert(parseVoiceFx('GLaDOS') === 'glados' && parseVoiceFx('robotic') === 'robot', 'effect aliases should parse');
assert(parseVoiceFx('elf') === 'elf' && parseVoiceFx('ethereal') === 'elf', 'elf aliases should parse');
assert(parseVoiceFx('custom') === 'custom' && parseVoiceFx('manual') === 'custom', 'custom aliases should parse');
assert(parseVoiceFx('') === null && parseVoiceFx('nope') === null, 'unknown effects should be rejected');
assert(normalizeVoiceFx(undefined) === 'none' && normalizeVoiceFx('nope') === 'none', 'normalize should default to none');

const clamped = normalizeVoiceFxParams({ ringMix: 99, lowpassHz: 1, crush: -2, drive: 'bad' });
assert(clamped.ringMix === VOICE_FX_PARAM_LIMITS.ringMix.max, 'custom ringMix should clamp high');
assert(clamped.lowpassHz === VOICE_FX_PARAM_LIMITS.lowpassHz.min, 'custom lowpass should clamp low');
assert(clamped.crush === 0, 'custom crush should clamp low');
assert(clamped.drive === DEFAULT_CUSTOM_VOICE_FX.drive, 'custom invalid values should fall back to defaults');
assert(resolveVoiceFxParams('elf')?.reverbMix === VOICE_FX_PRESETS.elf.reverbMix, 'elf preset resolution mismatch');
assert(resolveVoiceFxParams('custom', { ringMix: 0.51 })?.ringMix === 0.51, 'custom params resolution mismatch');
assert(createVoiceFxChain(new FakeContext(), 'none') === null, 'none effect should bypass the audio graph');

for (const effect of ['glados', 'robot', 'elf']) {
  const ctx = new FakeContext();
  const chain = createVoiceFxChain(ctx, effect);
  assert(chain && chain.effect === effect, `${effect} chain missing`);
  assert(chain.nodeCount >= 12, `${effect} chain has too few nodes: ${chain.nodeCount}`);
  assert(chain.input instanceof FakeGain, `${effect} chain input should be a gain node`);
  assert(chain.output instanceof FakeGain, `${effect} chain output should be a gain node`);
  assert(chain.output.connections.includes(ctx.destination), `${effect} output must reach destination`);
  assert(ctx.oscillators.length === 2 && ctx.oscillators.every((osc) => osc.started), `${effect} should start ring and LFO oscillators`);

  const shaper = ctx.nodes.find((node) => node instanceof FakeShaper);
  assert(shaper && shaper.curve instanceof Float32Array && shaper.curve.length >= 1024, `${effect} waveshaper curve missing`);
  const compressor = ctx.nodes.find((node) => node instanceof FakeCompressor);
  assert(compressor && compressor.ratio.value > 1, `${effect} compressor missing`);
  const delay = ctx.nodes.find((node) => node instanceof FakeDelay);
  assert(delay && delay.delayTime.value > 0 && delay.delayTime.value < 0.01, `${effect} comb delay out of range`);
  const filters = ctx.nodes.filter((node) => node instanceof FakeBiquad);
  assert(
    filters.some((filter) => filter.type === 'highpass') &&
      filters.some((filter) => filter.type === 'lowpass') &&
      filters.some((filter) => filter.type === 'peaking'),
    `${effect} filter chain missing`,
  );

  chain.disconnect();
  assert(ctx.oscillators.every((osc) => osc.stopped), `${effect} oscillators were not stopped on disconnect`);
  assert(ctx.nodes.every((node) => node.disconnected), `${effect} nodes were not disconnected`);
  if (effect === 'robot') {
    assert(
      shaper.curve.some((value, index, curve) => index > 0 && index < curve.length - 1 && Math.abs(value - shaper.curve[index - 1]) > 0.005),
      'robot preset should apply light bit-crushing steps',
    );
  }
}

{
  const ctx = new FakeContext();
  const chain = createVoiceFxChain(ctx, 'custom', {
    ringHz: 77,
    ringMix: 0.5,
    combMs: 4.5,
    combMix: 0.42,
    lowpassHz: 4200,
    highpassHz: 220,
    crush: 0.5,
  });
  assert(chain && chain.effect === 'custom', 'custom chain missing');
  assert(chain.params.ringHz === 77 && chain.params.ringMix === 0.5, 'custom params not applied');
  assert(chain.params.combMs === 4.5 && chain.params.combMix === 0.42, 'custom comb params not applied');
  const ringOsc = ctx.oscillators[0];
  assert(ringOsc && ringOsc.frequency.value === 77, 'custom ring frequency not wired');
  const delay = ctx.nodes.find((node) => node instanceof FakeDelay);
  assert(delay && Math.abs(delay.delayTime.value - 0.0045) < 1e-9, 'custom comb delay not wired');
  const filters = ctx.nodes.filter((node) => node instanceof FakeBiquad);
  assert(
    filters.some((filter) => filter.type === 'lowpass' && filter.frequency.value === 4200) &&
      filters.some((filter) => filter.type === 'highpass' && filter.frequency.value === 220),
    'custom EQ filters not wired',
  );
  const shaper = ctx.nodes.find((node) => node instanceof FakeShaper);
  assert(
    shaper.curve.some((value, index, curve) => index > 0 && index < curve.length - 1 && Math.abs(value - shaper.curve[index - 1]) > 0.001),
    'custom crush should quantize the waveshaper curve',
  );
  chain.disconnect();
}

console.log('[voice-fx-smoke] PASS — robot/GLaDOS/elf/custom Web Audio chains, bypass, aliases and cleanup.');
