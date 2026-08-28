/**
 * AudioWorkletProcessor that accumulates the incoming mono PCM frames (128-sample
 * blocks) into CHUNK-sample chunks and posts them to the main thread via
 * `port.postMessage`. The underlying buffer supplied by `process` is reused by the
 * browser on every call: it's always copied here before being retained.
 */

// AudioWorklet types aren't present in lib.dom: declared locally.
declare const registerProcessor: (
  name: string,
  ctor: new () => AudioWorkletProcessorLike
) => void;
declare const AudioWorkletProcessor: {
  new (): AudioWorkletProcessorLike;
  prototype: AudioWorkletProcessorLike;
};
interface AudioWorkletProcessorLike {
  readonly port: MessagePort;
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean;
}

/** Number of samples accumulated before posting a chunk to the main thread. */
const CHUNK = 1024;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly buffer = new Float32Array(CHUNK);
  private fill = 0;

  override process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (!channel) return true;

    // Copied sample by sample: a 128-sample block can straddle the chunk
    // boundary, so a plain bulk set() won't work.
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.fill++] = channel[i]!;
      if (this.fill === CHUNK) {
        this.port.postMessage(this.buffer.slice(0));
        this.fill = 0;
      }
    }

    return true;
  }
}

registerProcessor('pcm-capture', PcmCaptureProcessor);

export {};
