/* Nova's voice in the browser — the microphone tap (docs/nova-voice.md, In the browser).
 *
 * Runs on the audio thread and hands the main thread ~100 ms blocks of mono
 * samples at the context's own rate; resampling to 16 kHz happens there. An
 * AudioWorklet rather than ScriptProcessorNode, which is deprecated and runs
 * on the main thread, where a busy page drops audio.
 */
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    // Held as a number: a transferred block's own length reads 0, and a block
    // sized from it is empty — the loop below then never advances.
    this.size = Math.round(sampleRate / 10);
    this.block = new Float32Array(this.size);
    this.filled = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      let offset = 0;
      while (offset < channel.length) {
        const take = Math.min(channel.length - offset, this.size - this.filled);
        this.block.set(channel.subarray(offset, offset + take), this.filled);
        this.filled += take;
        offset += take;
        if (this.filled === this.size) {
          this.port.postMessage(this.block, [this.block.buffer]);
          this.block = new Float32Array(this.size);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('nova-capture', CaptureProcessor);
