// Same-origin AudioWorkletProcessor for GuiHand Voice Cockpit.
// Runs off the main thread to avoid UI jank and replaces deprecated ScriptProcessorNode.
// Emits ~2048-sample mono Float32 chunks with precomputed RMS and peak energy.
const TARGET_CHUNK_SAMPLES = 2048;

class GuiHandCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(TARGET_CHUNK_SAMPLES);
    this._offset = 0;
  }

  process(inputs) {
    const channel = inputs?.[0]?.[0];
    if (!channel || channel.length === 0) return true;

    let readPos = 0;
    while (readPos < channel.length) {
      const remaining = TARGET_CHUNK_SAMPLES - this._offset;
      const toCopy = Math.min(remaining, channel.length - readPos);
      this._buffer.set(channel.subarray(readPos, readPos + toCopy), this._offset);
      this._offset += toCopy;
      readPos += toCopy;

      if (this._offset >= TARGET_CHUNK_SAMPLES) {
        const chunk = this._buffer;
        let sumSq = 0;
        let peak = 0;
        for (let i = 0; i < chunk.length; i++) {
          const v = chunk[i];
          sumSq += v * v;
          const av = v < 0 ? -v : v;
          if (av > peak) peak = av;
        }
        const rms = Math.sqrt(sumSq / chunk.length);
        this.port.postMessage(
          { pcm: chunk, rms, peak },
          [chunk.buffer],
        );
        this._buffer = new Float32Array(TARGET_CHUNK_SAMPLES);
        this._offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("guihand-capture-processor", GuiHandCaptureProcessor);
