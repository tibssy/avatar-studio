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
const { VOICE_FX_OPTIONS, parseVoiceFx, normalizeVoiceFx, createVoiceFxChain } = voiceFx;

assert(
  VOICE_FX_OPTIONS.map((item) => item.id).join(',') === 'none,glados,robot',
  'voice fx option vocabulary mismatch',
);
assert(parseVoiceFx('none') === 'none' && parseVoiceFx('off') === 'none', 'none aliases should parse');
assert(parseVoiceFx('GLaDOS') === 'glados' && parseVoiceFx('robotic') === 'robot', 'effect aliases should parse');
assert(parseVoiceFx('') === null && parseVoiceFx('nope') === null, 'unknown effects should be rejected');
assert(normalizeVoiceFx(undefined) === 'none' && normalizeVoiceFx('nope') === 'none', 'normalize should default to none');

assert(createVoiceFxChain(new FakeContext(), 'none') === null, 'none effect should bypass the audio graph');

for (const effect of ['glados', 'robot']) {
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

console.log('[voice-fx-smoke] PASS — robot/GLaDOS Web Audio chains, bypass, aliases and cleanup.');
