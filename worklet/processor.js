// StillMic AudioWorkletProcessor. Runs on the audio rendering thread.
//
// SOURCE TEMPLATE. `npm run build` replaces the loadDsp() block below with
// the compiled DSP (dsp/, Rust) and writes two worklets:
//   extension/src/worklet.js     WebAssembly, base64-embedded
//   extension/src/worklet-js.js  plain JS (wasm2js), for pages whose CSP
//                                blocks WebAssembly
// Embedding keeps each worklet a single self-contained file, so it loads the
// same way under every strategy in hook.js (extension URL, blob, data URL).
//
// Modes:
//   hd       DeepFilterNet3. Its wasm (~19 MB) is not embedded: hook.js sends
//            the bytes over the port ("load-hd") when HD is selected. Until
//            it is ready, frames go through RNNoise.
//   denoise  RNNoise (nnnoiseless) - default
//   gate     simple RMS noise gate
//   bypass   pass-through
//
// All modes run on 480-sample frames (10 ms at 48 kHz) through the same FIFO,
// which adds a fixed 10 ms. Engines add their own algorithmic delay on top
// (ENGINE_DELAY: RNNoise 10 ms, DeepFilterNet3 30 ms), so switching between
// engines shifts the output by that difference once.
//
// Keep this file ASCII-only: it may be loaded through a base64 data: URL.


const FRAME = 480;
const FIFO_SIZE = 4096; // power of two
const METER_INTERVAL_FRAMES = 13; // ~130 ms
const HOLD_SECONDS = 0.15;
const RELEASE_SECONDS = 0.08;
const MODES = ["hd", "denoise", "gate", "bypass"];

// Algorithmic delay of each engine at 48 kHz, on top of the FIFO's FRAME.
// Measured by cross-correlation in dsp/examples/bench.rs.
const ENGINE_DELAY = { bypass: 0, gate: 0, rnnoise: 480, dfn3: 1440, none: 0 };

// performance.now() may be missing in the worklet scope; Date.now() is only
// 1 ms resolution, but averaged over many frames it is still unbiased.
const clock =
  typeof performance !== "undefined" && performance && typeof performance.now === "function"
    ? { now: () => performance.now(), name: "performance" }
    : { now: () => Date.now(), name: "date" };

// CPU is averaged over a longer window than the level meter: with a 1 ms
// clock, short windows are mostly quantization noise.
const CPU_WINDOW_FRAMES = 200; // 2 s

function freshMeter() {
  return { inSum: 0, outSum: 0, vadSum: 0, frames: 0, procSum: 0, procMax: 0 };
}

function toDb(rms) {
  return rms > 1e-10 ? 20 * Math.log10(rms) : -200;
}

// The worklet global scope has no atob().
function base64ToBytes(b64) {
  const table = new Uint8Array(128);
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = i;
  let len = b64.length;
  while (len > 0 && b64[len - 1] === "=") len--;
  const out = new Uint8Array((len * 3) >> 2);
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const a = table[b64.charCodeAt(i)];
    const b = table[b64.charCodeAt(i + 1)];
    const c = i + 2 < len ? table[b64.charCodeAt(i + 2)] : 0;
    const d = i + 3 < len ? table[b64.charCodeAt(i + 3)] : 0;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

// __HUSHMIC_LOAD_DSP_BEGIN__
const DSP_BACKEND = "none";
async function loadDsp() {
  throw new Error("worklet built without DSP (run npm run build)");
}
// __HUSHMIC_LOAD_DSP_END__

class Fifo {
  constructor(size) {
    this.buf = new Float32Array(size);
    this.mask = size - 1;
    this.read = 0;
    this.write = 0;
  }
  get length() {
    return this.write - this.read;
  }
  push(src) {
    for (let i = 0; i < src.length; i++) this.buf[(this.write + i) & this.mask] = src[i];
    this.write += src.length;
  }
  pushZeros(n) {
    for (let i = 0; i < n; i++) this.buf[(this.write + i) & this.mask] = 0;
    this.write += n;
  }
  pop(dst) {
    for (let i = 0; i < dst.length; i++) dst[i] = this.buf[(this.read + i) & this.mask];
    this.read += dst.length;
  }
}

class StillMicProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.mode = MODES.includes(opts.mode) ? opts.mode : "denoise";
    this.thresholdDb = typeof opts.thresholdDb === "number" ? opts.thresholdDb : -50;
    this.attenLimDb = typeof opts.attenLimDb === "number" ? opts.attenLimDb : 100;

    this.inFifo = new Fifo(FIFO_SIZE);
    this.outFifo = new Fifo(FIFO_SIZE);
    this.outFifo.pushZeros(FRAME); // fixed latency; never underflows
    this.frameIn = new Float32Array(FRAME);
    this.frameOut = new Float32Array(FRAME);

    // gate state
    this.gain = 1;
    this.holdFrames = 0;

    // denoiser state (filled in once the wasm is ready)
    this.dsp = null;
    this.dspError = null;
    this.initDenoiser();

    // DeepFilterNet3 state (HD mode), loaded on request
    this.hd = null;
    this.hdLoading = false;
    this.engine = "none"; // which engine processed the latest frame

    // meters
    this.frames = 0;
    this.meter = freshMeter();
    this.cpuWin = { sum: 0, frames: 0, inE: 0, outE: 0 };
    this.cpu = null; // { pct, avgMs, reductionDb } from the last complete window

    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === "config") {
        if (MODES.includes(msg.mode)) this.mode = msg.mode;
        if (typeof msg.thresholdDb === "number") this.thresholdDb = msg.thresholdDb;
        if (typeof msg.attenLimDb === "number" && msg.attenLimDb !== this.attenLimDb) {
          this.attenLimDb = msg.attenLimDb;
          if (this.hd) this.hd.ex.hm_dfn3_set_atten_lim(this.hd.ptr, this.attenLimDb);
        }
      } else if (msg.type === "load-hd" && msg.bytes) {
        this.loadHd(msg.bytes);
      }
    };
  }

  async initDenoiser() {
    try {
      if (sampleRate !== 48000) throw new Error("RNNoise needs 48 kHz, context is " + sampleRate);
      const ex = await loadDsp();
      if (ex.hm_frame_size() !== FRAME) throw new Error("unexpected frame size " + ex.hm_frame_size());
      const ptr = ex.hm_denoiser_new();
      this.dsp = {
        ex,
        ptr,
        inPtr: ex.hm_denoiser_input(ptr),
        outPtr: ex.hm_denoiser_output(ptr),
        inView: null,
        outView: null,
      };
      this.refreshViews();
      this.port.postMessage({ type: "ready", denoiser: true, backend: DSP_BACKEND });
    } catch (err) {
      this.dspError = String((err && err.message) || err);
      this.port.postMessage({ type: "ready", denoiser: false, backend: DSP_BACKEND, error: this.dspError });
    }
  }

  // Instantiating is async, but creating the model (~0.4 s: tract optimizes
  // the ONNX graphs) is synchronous on the audio thread, so the output stalls
  // once while it runs. hook.js warns about this in the popup status.
  async loadHd(bytes) {
    if (this.hd || this.hdLoading) return;
    this.hdLoading = true;
    try {
      if (sampleRate !== 48000) throw new Error("DeepFilterNet3 needs 48 kHz, context is " + sampleRate);
      const { instance } = await WebAssembly.instantiate(bytes, {});
      const ex = instance.exports;
      if (typeof ex.hm_dfn3_new !== "function") throw new Error("HD wasm has no DeepFilterNet3 exports");
      const started = Date.now();
      const ptr = ex.hm_dfn3_new(this.attenLimDb);
      const initMs = Date.now() - started;
      if (!ptr) throw new Error("DeepFilterNet3 model failed to load");
      const hop = ex.hm_dfn3_hop_size(ptr);
      if (hop !== FRAME) throw new Error("unexpected DeepFilterNet3 hop size " + hop);
      this.hd = { ex, ptr, inPtr: ex.hm_dfn3_input(ptr), outPtr: ex.hm_dfn3_output(ptr), inView: null, outView: null };
      this.port.postMessage({ type: "hd-ready", ok: true, initMs });
    } catch (err) {
      this.port.postMessage({ type: "hd-ready", ok: false, error: String((err && err.message) || err) });
    } finally {
      this.hdLoading = false;
    }
  }

  // Views go stale if wasm memory grows.
  refreshViews(d = this.dsp) {
    const buffer = d.ex.memory.buffer;
    if (!d.inView || d.inView.buffer !== buffer) {
      d.inView = new Float32Array(buffer, d.inPtr, FRAME);
      d.outView = new Float32Array(buffer, d.outPtr, FRAME);
    }
  }

  processFrame(input, output) {
    if (this.mode === "hd" && this.hd) {
      const d = this.hd;
      this.refreshViews(d);
      d.inView.set(input);
      d.ex.hm_dfn3_process(d.ptr);
      this.refreshViews(d);
      output.set(d.outView);
      this.engine = "dfn3";
      return -1;
    }
    // HD falls back to RNNoise while DeepFilterNet3 loads (or if it failed).
    if ((this.mode === "denoise" || this.mode === "hd") && this.dsp) {
      this.engine = "rnnoise";
      this.refreshViews();
      this.dsp.inView.set(input);
      const vad = this.dsp.ex.hm_denoiser_process(this.dsp.ptr);
      this.refreshViews();
      output.set(this.dsp.outView);
      return vad;
    }
    if (this.mode === "gate") {
      this.engine = "gate";
      this.gateFrame(input, output);
      return -1;
    }
    this.engine = "bypass";
    output.set(input); // bypass, or denoiser not ready / failed
    return -1;
  }

  gateFrame(input, output) {
    let sum = 0;
    for (let i = 0; i < FRAME; i++) sum += input[i] * input[i];
    const frameSeconds = FRAME / sampleRate;
    if (toDb(Math.sqrt(sum / FRAME)) > this.thresholdDb) {
      this.holdFrames = Math.ceil(HOLD_SECONDS / frameSeconds);
    } else if (this.holdFrames > 0) {
      this.holdFrames--;
    }
    const target = this.holdFrames > 0 ? 1 : 0;
    const releaseCoef = Math.exp(-frameSeconds / RELEASE_SECONDS);
    const next = target > this.gain ? target : target + (this.gain - target) * releaseCoef;
    const start = this.gain;
    const step = (next - start) / FRAME;
    for (let i = 0; i < FRAME; i++) output[i] = input[i] * (start + step * i);
    this.gain = next;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const out = output && output[0];
    if (!out) return true;
    if (!input || input.length === 0) {
      out.fill(0); // source not connected (yet)
      return true;
    }

    this.inFifo.push(input[0]);
    while (this.inFifo.length >= FRAME) {
      this.inFifo.pop(this.frameIn);
      const started = clock.now();
      const vad = this.processFrame(this.frameIn, this.frameOut);
      this.outFifo.push(this.frameOut);
      this.updateMeter(vad, clock.now() - started);
    }
    this.outFifo.pop(out);
    for (let c = 1; c < output.length; c++) output[c].set(out);
    return true;
  }

  updateMeter(vad, processMs) {
    const m = this.meter;
    let inSum = 0;
    let outSum = 0;
    for (let i = 0; i < FRAME; i++) {
      inSum += this.frameIn[i] * this.frameIn[i];
      outSum += this.frameOut[i] * this.frameOut[i];
    }
    m.inSum += inSum / FRAME;
    m.outSum += outSum / FRAME;
    m.vadSum += vad < 0 ? 0 : vad;
    m.frames++;
    m.procSum += processMs;
    if (processMs > m.procMax) m.procMax = processMs;
    const frameMs = (FRAME / sampleRate) * 1000;
    const w = this.cpuWin;
    w.sum += processMs;
    w.frames++;
    w.inE += inSum;
    w.outE += outSum;
    if (w.frames >= CPU_WINDOW_FRAMES) {
      this.cpu = {
        pct: (w.sum / (w.frames * frameMs)) * 100,
        avgMs: w.sum / w.frames,
        // Energy removed over the window. Long enough that the output's
        // 10-40 ms delay relative to the input does not matter.
        reductionDb: w.inE > 1e-12 ? 10 * Math.log10(w.inE / Math.max(w.outE, 1e-20)) : 0,
      };
      this.cpuWin = { sum: 0, frames: 0, inE: 0, outE: 0 };
    }
    this.frames++;
    if (m.frames >= METER_INTERVAL_FRAMES) {
      // Until the first full CPU window, report the partial one.
      const cpu = this.cpu || {
        pct: w.frames ? (w.sum / (w.frames * frameMs)) * 100 : 0,
        avgMs: w.frames ? w.sum / w.frames : 0,
        reductionDb: null,
      };
      this.port.postMessage({
        type: "meter",
        frames: this.frames,
        mode: this.mode,
        engine: this.engine,
        denoiser: !!this.dsp,
        denoiserError: this.dspError,
        inDb: toDb(Math.sqrt(m.inSum / m.frames)),
        outDb: toDb(Math.sqrt(m.outSum / m.frames)),
        vad: m.vadSum / m.frames,
        // CPU: share of real time spent processing (100% = cannot keep up).
        cpuPct: cpu.pct,
        avgProcessMs: cpu.avgMs,
        cpuSettled: !!this.cpu,
        reductionDb: cpu.reductionDb,
        maxProcessMs: m.procMax,
        clock: clock.name,
        // Added by this processor: FIFO + engine delay. The hook adds the
        // AudioContext's own base latency.
        latencyMs: ((FRAME + (ENGINE_DELAY[this.engine] || 0)) / sampleRate) * 1000,
      });
      this.meter = freshMeter();
    }
  }
}

registerProcessor("hushmic-processor", StillMicProcessor);
