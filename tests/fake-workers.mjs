/**
 * Browser-side test helper. Installs a Worker wrapper that intercepts only the
 * local LLM worker (and optionally the MediaPipe TTS worker) with deterministic
 * mocks, while delegating every other worker (renderer, TinyASR, …) to the real
 * Worker so Live STT tests can run end-to-end offline.
 *
 * This function is passed directly to Playwright page.evaluate(), so it must
 * not reference module-scope values.
 */
export function installFakeLabWorkers(options = {}) {
  const RealWorker = window.Worker;
  const fakeMediaPipe = Boolean(options && options.mediapipeTts);
  const fakePocket = Boolean(options && options.pocketTts);
  const readyDelay = Number(options && options.readyDelay) || 900;
  const state = {
    llmInits: [],
    llmPrompts: [],
    llmSystemPrompts: [],
    ttsLoads: 0,
    ttsSegments: [],
    ttsVoices: [],
  };
  window.__fakeLabWorkers = state;

  class FakeWorker {
    constructor(url, workerOptions) {
      const href = String(url);
      const isLlm = /llmWorker/i.test(href);
      const isMediaPipe = fakeMediaPipe && /mediapipeWorker/i.test(href);
      const isPocket = fakePocket && /pocketWebgpuWorker/i.test(href);
      if (!isLlm && !isMediaPipe && !isPocket) {
        return new RealWorker(url, workerOptions);
      }
      this.url = href;
      this.kind = isLlm ? 'llm' : isMediaPipe ? 'mediapipe' : 'pocket';
      this.onmessage = null;
      this.onerror = null;
      this.modelId = '';
      this.terminated = false;
      this.timers = [];
    }

    later(fn, delay) {
      const timer = setTimeout(() => {
        if (this.terminated) return;
        fn();
      }, delay);
      this.timers.push(timer);
    }

    emit(data) {
      if (!this.terminated) this.onmessage?.({ data });
    }

    postMessage(message) {
      if (this.terminated || !message) return;
      if (this.kind === 'llm') this.postLlm(message);
      else if (this.kind === 'mediapipe') this.postMediaPipe(message);
      else this.postPocket(message);
    }

    postLlm(message) {
      if (message.type === 'init') {
        this.modelId = String(message.modelId ?? '');
        state.llmInits.push(this.modelId);
        this.later(() => this.emit({ type: 'progress', phase: 'download', loaded: 50, total: 100 }), 10);
        this.later(
          () => this.emit({ type: 'ready', modelId: this.modelId, backend: message.device }),
          readyDelay,
        );
        return;
      }
      if (message.type !== 'generate') return;
      const lastUser =
        [...(message.messages || [])].reverse().find((item) => item.role === 'user')?.content ?? '';
      const systemPrompt =
        (message.messages || []).find((item) => item.role === 'system')?.content ?? '';
      state.llmPrompts.push(lastUser);
      state.llmSystemPrompts.push(String(systemPrompt));
      if (/starlight|magic/i.test(lastUser)) {
        const reply = `Mock ${this.modelId}. The **starlight** is ready.`;
        this.emit({ type: 'delta', id: message.id, text: 'Mock ' });
        this.later(() => this.emit({ type: 'delta', id: message.id, text: `${this.modelId}. ` }), 20);
        this.later(() => {
          this.emit({ type: 'delta', id: message.id, text: 'The **starlight** is ready.' });
          this.emit({ type: 'result', id: message.id, text: reply, tokens: 10, ms: 300 });
        }, 300);
        return;
      }
      if (/markdown/i.test(lastUser)) {
        const reply = [
          '## Formatting',
          '',
          '**Bold** and `code` plus [link](https://example.com).',
          '',
          '- one',
          '- two',
          '',
          '```js',
          'const x = 1;',
          '```',
          '',
          '<script>alert(1)</script>',
        ].join('\n');
        this.emit({ type: 'delta', id: message.id, text: reply });
        this.later(
          () => this.emit({ type: 'result', id: message.id, text: reply, tokens: 30, ms: 20 }),
          30,
        );
        return;
      }
      const reply = `Mock ${this.modelId}: ${lastUser}`;
      this.emit({ type: 'delta', id: message.id, text: 'Mock ' });
      this.later(() => {
        this.emit({ type: 'delta', id: message.id, text: `${this.modelId}: ${lastUser}` });
        this.emit({ type: 'result', id: message.id, text: reply, tokens: 4, ms: 10 });
      }, 30);
    }

    postMediaPipe(message) {
      if (message.type === 'load') {
        state.ttsLoads += 1;
        this.later(() => this.emit({ type: 'progress', loaded: 50, total: 100 }), 5);
        this.later(
          () =>
            this.emit({
              type: 'ready',
              backend: 'cpu',
              model: String(message.model ?? 'phonon'),
              voiceIds: [`${String(message.model ?? 'phonon')}_test_voice`],
              loadMs: { totalLoadMs: 20 },
            }),
          20,
        );
        return;
      }
      if (message.type !== 'generate') return;
      const id = message.id;
      const text = String(message.text ?? '');
      state.ttsSegments.push(text);
      state.ttsVoices.push(String(message.voice ?? ''));
      const sampleRate = 24000;
      const samples = new Float32Array(9600);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.05;
      }
      const half = Math.floor(samples.length / 2);
      this.later(
        () =>
          this.emit({
            type: 'chunk',
            id,
            audio: samples.slice(0, half),
            sampleRateHz: sampleRate,
            chunkIndex: 0,
            isFinal: false,
            wordTimestampCount: 0,
          }),
        5,
      );
      this.later(
        () =>
          this.emit({
            type: 'chunk',
            id,
            audio: samples.slice(half),
            sampleRateHz: sampleRate,
            chunkIndex: 1,
            isFinal: true,
            wordTimestampCount: 0,
          }),
        15,
      );
      this.later(
        () =>
          this.emit({
            type: 'done',
            id,
            metrics: {
              synthTotalMs: 25,
              firstChunkMs: 5,
              chunks: 2,
              wordTimestampCount: 0,
              audioSeconds: 0.4,
              backend: 'cpu',
              model: String(message.model ?? 'phonon'),
              loadMs: { totalLoadMs: 20 },
            },
          }),
        25,
      );
    }

    postPocket(message) {
      if (message.type === 'load') {
        state.ttsLoads += 1;
        this.later(() => this.emit({ type: 'progress', loaded: 50, total: 100 }), 5);
        this.later(
          () =>
            this.emit({
              type: 'ready',
              backend: 'webgpu',
              model: 'pocket-tts-webgpu',
              voice: String(message.voice?.label ?? message.voice?.kind ?? 'cloned'),
              sampleRate: 24000,
              loadMs: { totalLoadMs: 20 },
            }),
          20,
        );
        return;
      }
      if (message.type !== 'generate') return;
      const id = message.id;
      const text = String(message.text ?? '');
      state.ttsSegments.push(text);
      state.ttsVoices.push(String(message.voice?.kind ?? ''));
      const sampleRate = 24000;
      const samples = new Float32Array(9600);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * 0.05;
      }
      const half = Math.floor(samples.length / 2);
      this.later(
        () =>
          this.emit({
            type: 'chunk',
            id,
            audio: samples.slice(0, half),
            sampleRate,
            chunkIndex: 0,
            frameIndex: 0,
            backend: 'webgpu',
            model: 'pocket-tts-webgpu',
            voice: 'Cloned test',
          }),
        5,
      );
      this.later(
        () =>
          this.emit({
            type: 'chunk',
            id,
            audio: samples.slice(half),
            sampleRate,
            chunkIndex: 1,
            frameIndex: 1,
            backend: 'webgpu',
            model: 'pocket-tts-webgpu',
            voice: 'Cloned test',
          }),
        15,
      );
      this.later(
        () =>
          this.emit({
            type: 'done',
            id,
            frames: 2,
            frameBudget: 2,
            audioSeconds: 0.4,
            elapsedMs: 25,
            firstFrameMs: 5,
            chunks: 2,
            backend: 'webgpu',
            model: 'pocket-tts-webgpu',
            voice: 'Cloned test',
          }),
        25,
      );
    }

    terminate() {
      this.terminated = true;
      for (const timer of this.timers) clearTimeout(timer);
      this.timers = [];
    }
  }

  Object.defineProperty(window, 'Worker', { configurable: true, writable: true, value: FakeWorker });
}
