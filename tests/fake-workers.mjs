/**
 * Browser-side test helper. Installs a Worker wrapper that intercepts only the
 * local LLM worker (and optionally the PocketTTS worker) with deterministic
 * mocks, while delegating every other worker (renderer, TinyASR, …) to the real
 * Worker so Live STT tests can run end-to-end offline.
 *
 * This function is passed directly to Playwright page.evaluate(), so it must
 * not reference module-scope values.
 */
export function installFakeLabWorkers(options = {}) {
  const RealWorker = window.Worker;
  const fakePocket = Boolean(options && (options.pocketTts || options.pocketCpuTts));
  const readyDelay = Number(options && options.readyDelay) || 900;
  const liveReplyDelay = Number(options && options.liveReplyDelayMs) || 300;
  const ttsSegmentSeconds = Math.max(0.05, Number(options && options.ttsSegmentSeconds) || 0.4);
  const state = {
    llmInits: [],
    llmPrompts: [],
    llmSystemPrompts: [],
    llmCancelCalls: 0,
    ttsLoads: 0,
    ttsSegments: [],
    ttsVoices: [],
    ttsWorkers: [],
  };
  window.__fakeLabWorkers = state;

  class FakeWorker {
    constructor(url, workerOptions) {
      const href = String(url);
      const isLlm = /llmWorker/i.test(href);
      const isPocketCpu = /pocketCpuWorker/i.test(href);
      const isPocket = fakePocket && (isPocketCpu || /pocketWebgpuWorker/i.test(href));
      if (!isLlm && !isPocket) {
        return new RealWorker(url, workerOptions);
      }
      this.url = href;
      this.kind = isLlm ? 'llm' : isPocketCpu ? 'pocket-cpu' : 'pocket';
      if (!isLlm) state.ttsWorkers.push(this.kind);
      this.onmessage = null;
      this.onerror = null;
      this.modelId = '';
      this.terminated = false;
      this.timers = [];
      this.llmRuns = new Map();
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
      if (message.type === 'cancel') {
        state.llmCancelCalls += 1;
        const run = this.llmRuns.get(Number(message.id ?? 0));
        if (run && !run.done) {
          run.cancelled = true;
          run.finalText = run.text.trim();
          run.finish();
        }
        return;
      }
      if (message.type !== 'generate') return;
      const id = message.id;
      const lastUser =
        [...(message.messages || [])].reverse().find((item) => item.role === 'user')?.content ?? '';
      const systemPrompt =
        (message.messages || []).find((item) => item.role === 'system')?.content ?? '';
      state.llmPrompts.push(lastUser);
      state.llmSystemPrompts.push(String(systemPrompt));

      const run = {
        text: '',
        finalText: '',
        done: false,
        cancelled: false,
        timers: [],
        finish: () => {},
      };
      const emitDelta = (text) => {
        if (this.terminated || run.done) return;
        run.text += text;
        this.emit({ type: 'delta', id, text });
      };
      const schedule = (fn, delay) => {
        const timer = setTimeout(() => {
          if (this.terminated || run.done) return;
          fn();
        }, delay);
        run.timers.push(timer);
        this.timers.push(timer);
      };
      run.finish = () => {
        if (run.done) return;
        run.done = true;
        for (const timer of run.timers) clearTimeout(timer);
        run.timers = [];
        this.llmRuns.delete(id);
        this.emit({
          type: 'result',
          id,
          text: run.finalText,
          tokens: 10,
          ms: 10,
          ...(run.cancelled ? { cancelled: true } : {}),
        });
      };
      this.llmRuns.set(id, run);

      if (/starlight|magic/i.test(lastUser)) {
        // Include valid + invented tags split across streamed deltas so the
        // Live chat/TTS path is tested against tag leakage as well.
        run.finalText = `[happy] Mock ${this.modelId}. [curious] The **starlight** is ready. [surprising]`;
        emitDelta('[ha');
        schedule(() => emitDelta('ppy] Mock '), 20);
        schedule(() => emitDelta(`${this.modelId}. [cur`), 40);
        schedule(() => {
          emitDelta('ious] The **starlight** is ready. [surprising]');
          run.finish();
        }, liveReplyDelay);
        return;
      }
      if (/stage directions/i.test(lastUser)) {
        run.finalText = [
          'Hello! We are still in the early stages.',
          '',
          '(leans slightly, eyes flickering with curiosity)',
          'Honestly, I think it is just a matter of refining the prototype.',
          '',
          '(softly, almost a pause)',
          'Fair enough. Let us keep refining together.',
        ].join('\n');
        emitDelta('Hello! We are still in the early stages.\n\n(leans sli');
        schedule(() => emitDelta('ghtly, eyes flickering with curiosity)\nHonestly, I think '), 15);
        schedule(() => {
          emitDelta('it is just a matter of refining the prototype.\n\n(softly, almost a pause)\nFair enough.');
          run.finish();
        }, 30);
        return;
      }
      if (/markdown/i.test(lastUser)) {
        run.finalText = [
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
        emitDelta(run.finalText);
        schedule(() => run.finish(), 30);
        return;
      }
      run.finalText = `Mock ${this.modelId}: ${lastUser}`;
      emitDelta('Mock ');
      schedule(() => {
        emitDelta(`${this.modelId}: ${lastUser}`);
        run.finish();
      }, 30);
    }

    postPocket(message) {
      const isCpu = this.kind === 'pocket-cpu';
      const backend = isCpu ? 'cpu' : 'webgpu';
      const model = isCpu ? 'pocket-tts-cpu' : 'pocket-tts-webgpu';
      if (message.type === 'load') {
        state.ttsLoads += 1;
        this.later(() => this.emit({ type: 'progress', loaded: 50, total: 100 }), 5);
        this.later(
          () =>
            this.emit({
              type: 'ready',
              backend,
              model,
              voice: 'alba',
              sampleRate: 24000,
              loadMs: { totalLoadMs: 20 },
            }),
          20,
        );
        return;
      }
      if (message.type === 'cancel') return;
      if (message.type !== 'generate') return;
      const id = message.id;
      const text = String(message.text ?? '');
      state.ttsSegments.push(text);
      state.ttsVoices.push(String(message.voice?.name ?? message.voice?.kind ?? 'alba'));
      const voiceLabel = String(
        message.voice?.label ?? (message.voice?.kind === 'safetensors' ? 'cloned' : message.voice?.name ?? 'alba'),
      );
      const sampleRate = 24000;
      const samples = new Float32Array(Math.round(sampleRate * ttsSegmentSeconds));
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
            backend,
            model,
            voice: voiceLabel,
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
            backend,
            model,
            voice: voiceLabel,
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
            audioSeconds: ttsSegmentSeconds,
            elapsedMs: 25,
            firstFrameMs: 5,
            chunks: 2,
            backend,
            model,
            voice: voiceLabel,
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
