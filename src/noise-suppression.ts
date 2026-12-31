import { loadRnnoise, RnnoiseWorkletNode } from '@sapphi-red/web-noise-suppressor';
import workletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import wasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import simdUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';

export async function prepareDenoiser(context: AudioContext) {
  const [wasmBinary] = await Promise.all([
    loadRnnoise({ url: wasmUrl, simdUrl }, { signal: AbortSignal.timeout(8000) }),
    context.audioWorklet.addModule(workletUrl)
  ]);
  return () => new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary });
}
