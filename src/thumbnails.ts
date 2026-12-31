/**
 * Generate a 512x512 JPEG thumbnail for an avatar by loading the public
 * Gaussian lab page in a hidden same-origin iframe, framing the head and
 * capturing the WebGL canvas. Returns null when the avatar is not published in
 * the public manifest, failed to load, or WebGL capture is unavailable.
 */
export async function generateAvatarThumbnail(avatarId: string, timeoutMs = 30000): Promise<Blob | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  return new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    iframe.title = 'Avatar thumbnail renderer';
    const src = new URL('./gaussian-lab.html', window.location.href);
    src.searchParams.set('embed', '1');
    src.searchParams.set('avatar', avatarId);
    iframe.src = src.href;
    iframe.style.cssText =
      'position:fixed;left:-12000px;top:0;width:512px;height:512px;border:0;opacity:0;pointer-events:none;';
    document.body.appendChild(iframe);

    const started = performance.now();
    let finished = false;
    let capturing = false;
    let poll = 0;

    const finish = (blob: Blob | null): void => {
      if (finished) return;
      finished = true;
      window.clearInterval(poll);
      iframe.remove();
      resolve(blob);
    };

    const captureCanvas = (): void => {
      try {
        const win = iframe.contentWindow as unknown as {
          __gaussianLab?: {
            avatar?: string;
            renderer?: {
              viewer?: {
                camera?: {
                  position: { set: (x: number, y: number, z: number) => void };
                };
                renderer?: { domElement: HTMLCanvasElement };
                render?: () => void;
                threeScene?: unknown;
              };
            };
            controls?: { target?: { set: (x: number, y: number, z: number) => void }; update?: () => void };
          };
        };
        const lab = win.__gaussianLab;
        if (!lab?.renderer?.viewer) {
          finish(null);
          return;
        }
        const viewer = lab.renderer.viewer;
        viewer.camera?.position.set(0, 1.70, 0.62);
        lab.controls?.target?.set(0, 1.67, 0);
        lab.controls?.update?.();
        if (!viewer.renderer || typeof viewer.render !== 'function') {
          finish(null);
          return;
        }
        // viewer.render() draws the Gaussian splats (not just the background);
        // capture in the same task so toDataURL reads this frame.
        viewer.render();
        const canvas = viewer.renderer.domElement;
        const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
        const base64 = dataUrl.split(',')[1];
        if (!base64 || base64.length < 1000) {
          finish(null);
          return;
        }
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        finish(new Blob([bytes], { type: 'image/jpeg' }));
      } catch {
        finish(null);
      }
    };

    poll = window.setInterval(() => {
      if (finished) return;
      if (performance.now() - started > timeoutMs) {
        finish(null);
        return;
      }
      try {
        const win = iframe.contentWindow as unknown as {
          __gaussianLab?: { avatar?: string; renderer?: unknown };
        };
        const lab = win.__gaussianLab;
        if (!lab) return;
        // If the avatar is unpublished/unknown, the lab falls back to another
        // avatar; never capture the wrong face for this id.
        if (lab.avatar && lab.avatar !== avatarId) {
          finish(null);
          return;
        }
        if (lab.avatar !== avatarId || !lab.renderer) return;
        const progress = iframe.contentDocument?.getElementById('lab-progress')?.textContent ?? '';
        if (!/^Ready/.test(progress)) return;
        if (capturing) return;
        capturing = true;
        window.setTimeout(captureCanvas, 500);
      } catch {
        finish(null);
      }
    }, 150);
  });
}
