import { readFileSync } from 'node:fs';

/**
 * Test helper: replace microphone capture with a controllable Web Audio
 * MediaStream playing a WAV fixture on demand. Used to exercise full-duplex
 * barge-in deterministically (speech plays only when the test calls play()).
 */
export async function installControlledMic(context, wavPath) {
  const wav = readFileSync(wavPath);
  const fixtureUrl = 'https://stt-fixture.invalid/speech.wav';
  await context.route(fixtureUrl, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'audio/wav',
      headers: {
        'access-control-allow-origin': '*',
        'cache-control': 'no-store',
      },
      body: wav,
    }),
  );
  await context.addInitScript(({ fixtureUrl: url }) => {
    const realGetUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
    window.__testMic = {
      ready: false,
      constraints: null,
      plays: 0,
      playing: false,
      error: null,
      play: () => false,
      stop: () => {},
    };
    if (!navigator.mediaDevices || !realGetUserMedia) return;
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const audioOnly = Boolean(
        constraints && constraints.audio && !constraints.video,
      );
      if (!audioOnly) return realGetUserMedia(constraints);
      try {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctor();
        await ctx.resume().catch(() => {});
        const response = await fetch(url);
        const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
        const destination = ctx.createMediaStreamDestination();
        const gain = ctx.createGain();
        gain.gain.value = 1;
        gain.connect(destination);
        window.__testMic.constraints = constraints.audio;
        window.__testMic.context = ctx;
        window.__testMic.buffer = buffer;
        window.__testMic.play = () => {
          try {
            window.__testMic.source?.stop();
          } catch {
            // Already stopped.
          }
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(gain);
          source.onended = () => {
            if (window.__testMic.source === source) window.__testMic.playing = false;
          };
          window.__testMic.source = source;
          window.__testMic.plays += 1;
          window.__testMic.playing = true;
          source.start();
          return true;
        };
        window.__testMic.stop = () => {
          try {
            window.__testMic.source?.stop();
          } catch {
            // Already stopped.
          }
          window.__testMic.source = null;
          window.__testMic.playing = false;
        };
        window.__testMic.ready = true;
        return destination.stream;
      } catch (error) {
        window.__testMic.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
    };
  }, { fixtureUrl });
}
