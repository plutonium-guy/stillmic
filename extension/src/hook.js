// StillMic page hook. Runs in the page's MAIN world at document_start.
//
// Wraps MediaDevices.prototype.getUserMedia: when a page asks for audio, we
// open the real mic, route it through an AudioWorklet, and hand the page a
// processed track instead. Config arrives from bridge.js (isolated world)
// through CustomEvents on `document`, as JSON strings.
//
// Loading the worklet is the risky part on strict-CSP sites, so several
// strategies are tried in order and the winner is reported back.

(() => {
  "use strict";
  if (window.__hushmic) return;
  if (typeof MediaDevices === "undefined" || !MediaDevices.prototype.getUserMedia) return;

  const EVT_CONFIG = "hushmic:config";
  const EVT_HELLO = "hushmic:hello";
  const EVT_STATUS = "hushmic:status";
  const EVT_SOURCE_REQUEST = "hushmic:source-request";
  const EVT_SOURCE = "hushmic:source";
  const CONFIG_TIMEOUT_MS = 800;
  const EVT_HD_REQUEST = "hushmic:hd-request";
  const EVT_METER = "hushmic:meter";
  const HD_MESSAGE = "hushmic:hd-bytes"; // window.postMessage from bridge (binary)
  const SOURCE_TIMEOUT_MS = 3000;
  const HD_TIMEOUT_MS = 30000;
  const MODES = ["hd", "denoise", "gate", "bypass"];
  const STRATEGIES = ["extension-url", "blob", "data-url", "script-processor"];

  const debug = {
    config: null,
    strategy: null,
    attempts: [],
    contextState: null,
    meter: null,
    variant: null, // "wasm" | "js": which worklet build was loaded
    denoiser: null, // { ready, backend, error } from the worklet
    hd: null, // DeepFilterNet3: { state: "loading" | "ready" | "unavailable", initMs?, error? }
    error: null,
    sessions: 0,
  };
  Object.defineProperty(window, "__hushmic", { value: debug, enumerable: false });

  // ---- config from bridge -------------------------------------------------

  let config = null;
  let resolveConfig;
  const configReady = new Promise((r) => (resolveConfig = r));
  const liveNodes = new Set();

  document.addEventListener(EVT_CONFIG, (e) => {
    try {
      config = JSON.parse(e.detail);
    } catch {
      return;
    }
    debug.config = config;
    resolveConfig();
    for (const node of liveNodes) {
      node.port.postMessage({
        type: "config",
        mode: config.mode,
        thresholdDb: config.thresholdDb,
        attenLimDb: config.attenLimDb,
      });
      if (config.mode === "hd") ensureHd(node);
    }
  });
  document.dispatchEvent(new CustomEvent(EVT_HELLO));

  function waitForConfig() {
    return Promise.race([
      configReady.then(() => config),
      new Promise((r) => setTimeout(() => r(config), CONFIG_TIMEOUT_MS)),
    ]);
  }

  function reportStatus(extra) {
    const status = {
      strategy: debug.strategy,
      attempts: debug.attempts,
      contextState: debug.contextState,
      error: debug.error,
      sessions: debug.sessions,
      variant: debug.variant,
      denoiser: debug.denoiser,
      hd: debug.hd,
      ...extra,
    };
    document.dispatchEvent(new CustomEvent(EVT_STATUS, { detail: JSON.stringify(status) }));
  }

  // Debug overrides for automated tests: ?hushmic_force=blob&hushmic_mode=bypass
  // Store builds (npm run package) strip everything between the markers, so
  // a web page cannot change StillMic's mode through its own URL.
  function debugParam(name) {
    // __STILLMIC_DEBUG_BEGIN__
    try {
      return new URLSearchParams(location.search).get(name);
    } catch {
      return null;
    }
    // __STILLMIC_DEBUG_END__
    return null; // eslint-disable-line no-unreachable
  }

  function strategyOrder() {
    const forced = debugParam("hushmic_force");
    return forced && STRATEGIES.includes(forced) ? [forced] : STRATEGIES;
  }

  // ---- DeepFilterNet3 (HD) -------------------------------------------------

  // The HD wasm (~19 MB) is fetched by bridge.js (isolated world, so page CSP
  // does not apply) and posted here as an ArrayBuffer. Structured clone gives
  // each worklet its own copy.
  let hdBytesPromise = null;
  function getHdBytes() {
    hdBytesPromise ||= new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        removeEventListener("message", onMessage);
        hdBytesPromise = null;
        reject(new Error("HD model download timed out"));
      }, HD_TIMEOUT_MS);
      function onMessage(e) {
        const d = e.data;
        if (e.source !== window || !d || d.type !== HD_MESSAGE) return;
        removeEventListener("message", onMessage);
        clearTimeout(timer);
        if (d.bytes instanceof ArrayBuffer && d.bytes.byteLength) {
          resolve(d.bytes);
        } else {
          hdBytesPromise = null;
          reject(new Error(d.error || "HD model unavailable"));
        }
      }
      addEventListener("message", onMessage);
      document.dispatchEvent(new CustomEvent(EVT_HD_REQUEST));
    });
    return hdBytesPromise;
  }

  const hdRequested = new WeakSet();
  async function ensureHd(node) {
    if (hdRequested.has(node)) return;
    hdRequested.add(node);
    if (debug.variant !== "wasm") {
      // DeepFilterNet3 through wasm2js would be ~20x too slow for real time.
      debug.hd = { state: "unavailable", error: "this site blocks WebAssembly; using RNNoise" };
      reportStatus();
      return;
    }
    debug.hd = { state: "loading" };
    reportStatus();
    try {
      const bytes = await getHdBytes();
      node.port.postMessage({ type: "load-hd", bytes });
    } catch (err) {
      debug.hd = { state: "unavailable", error: String((err && err.message) || err) };
      reportStatus();
    }
  }

  // ---- worklet loading ----------------------------------------------------

  // Pages whose CSP lacks 'wasm-unsafe-eval' / 'unsafe-eval' (e.g. Teams web)
  // block WebAssembly in the page *and* its worklets. Probe once with the
  // smallest valid module and pick the plain-JS worklet build if blocked.
  let wasmAllowedCache = null;
  function wasmAllowed() {
    if (wasmAllowedCache === null) {
      try {
        new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        wasmAllowedCache = true;
      } catch {
        wasmAllowedCache = false;
      }
    }
    return wasmAllowedCache;
  }

  function chooseVariant() {
    const forced = debugParam("hushmic_dsp");
    if (forced === "wasm" || forced === "js") return forced;
    return wasmAllowed() ? "wasm" : "js";
  }

  // Worklet source text, only needed for the blob/data URL fallbacks.
  const sourcePromises = {};
  function getWorkletSource(variant) {
    sourcePromises[variant] ||= new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("worklet source timeout")), SOURCE_TIMEOUT_MS);
      const onSource = (e) => {
        let msg;
        try {
          msg = JSON.parse(e.detail);
        } catch {
          return;
        }
        if (msg.variant !== variant) return;
        document.removeEventListener(EVT_SOURCE, onSource);
        clearTimeout(timer);
        msg.source ? resolve(msg.source) : reject(new Error("worklet source unavailable"));
      };
      document.addEventListener(EVT_SOURCE, onSource);
      document.dispatchEvent(new CustomEvent(EVT_SOURCE_REQUEST, { detail: JSON.stringify({ variant }) }));
    });
    return sourcePromises[variant];
  }

  async function loadWorklet(ctx, cfg, strategy, variant) {
    switch (strategy) {
      case "extension-url": {
        const url = cfg.workletUrls && cfg.workletUrls[variant];
        if (!url) throw new Error("no worklet URL for " + variant);
        await ctx.audioWorklet.addModule(url);
        return;
      }
      case "blob": {
        const source = await getWorkletSource(variant);
        const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
        try {
          await ctx.audioWorklet.addModule(url);
        } finally {
          URL.revokeObjectURL(url);
        }
        return;
      }
      case "data-url":
        const source = await getWorkletSource(variant);
        await ctx.audioWorklet.addModule("data:text/javascript;base64," + btoa(source));
        return;
      default:
        throw new Error("unknown strategy " + strategy);
    }
  }

  async function createProcessorNode(ctx, cfg) {
    const attempts = [];
    const variant = chooseVariant();
    debug.variant = variant;
    for (const strategy of strategyOrder()) {
      if (strategy === "script-processor") {
        // Last resort: deprecated, runs on the main thread, pass-through only.
        // Keeps the mic working when no worklet can load.
        const sp = ctx.createScriptProcessor(1024, 1, 1);
        sp.onaudioprocess = (ev) => {
          ev.outputBuffer.getChannelData(0).set(ev.inputBuffer.getChannelData(0));
        };
        attempts.push({ strategy, ok: true });
        return { node: sp, strategy, attempts };
      }
      try {
        await loadWorklet(ctx, cfg, strategy, variant);
        const node = new AudioWorkletNode(ctx, "hushmic-processor", {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: "explicit",
          processorOptions: { mode: cfg.mode, thresholdDb: cfg.thresholdDb, attenLimDb: cfg.attenLimDb },
        });
        attempts.push({ strategy, ok: true });
        return { node, strategy, attempts };
      } catch (err) {
        attempts.push({ strategy, ok: false, error: String((err && err.message) || err) });
      }
    }
    const err = new Error("no audio processing strategy worked");
    err.attempts = attempts;
    throw err;
  }

  // ---- AudioContext -------------------------------------------------------

  function createContext() {
    // DeepFilterNet3 runs at 48 kHz; ask for it so the later model needs no resampling.
    try {
      return new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
    } catch {
      return new AudioContext({ latencyHint: "interactive" });
    }
  }

  function ensureRunning(ctx) {
    if (ctx.state === "running") return;
    ctx.resume().catch(() => {});
    // Autoplay policy may keep the context suspended until a user gesture.
    const resume = () => {
      ctx.resume().catch(() => {});
      if (ctx.state === "running") {
        removeEventListener("pointerdown", resume, true);
        removeEventListener("keydown", resume, true);
      }
    };
    addEventListener("pointerdown", resume, true);
    addEventListener("keydown", resume, true);
  }

  // ---- processed track ----------------------------------------------------

  // Make the processed track look like the real mic to the page (label,
  // deviceId, constraints) and tie its lifetime to the raw track.
  function disguiseTrack(outTrack, rawTrack, teardown) {
    const define = (name, value) => {
      try {
        Object.defineProperty(outTrack, name, { value, configurable: true });
      } catch {}
    };
    try {
      Object.defineProperty(outTrack, "label", { get: () => rawTrack.label, configurable: true });
    } catch {}
    define("getSettings", () => ({ ...rawTrack.getSettings() }));
    define("getCapabilities", () => rawTrack.getCapabilities());
    define("getConstraints", () => rawTrack.getConstraints());
    define("applyConstraints", (c) => rawTrack.applyConstraints(c));

    const origStop = outTrack.stop.bind(outTrack);
    define("stop", () => {
      origStop();
      teardown();
    });

    rawTrack.addEventListener("ended", () => {
      origStop();
      outTrack.dispatchEvent(new Event("ended"));
      teardown();
    });
  }

  async function processStream(raw, cfg) {
    const rawAudio = raw.getAudioTracks()[0];
    if (!rawAudio) return raw;

    const ctx = createContext();
    let node;
    try {
      const created = await createProcessorNode(ctx, cfg);
      node = created.node;
      debug.strategy = created.strategy;
      debug.attempts = created.attempts;
    } catch (err) {
      debug.attempts = err.attempts || [];
      ctx.close().catch(() => {});
      throw err;
    }

    const source = ctx.createMediaStreamSource(new MediaStream([rawAudio]));
    const dest = ctx.createMediaStreamDestination();
    source.connect(node);
    node.connect(dest);

    if (node instanceof AudioWorkletNode) {
      liveNodes.add(node);
      node.port.onmessage = (e) => {
        const msg = e.data || {};
        if (msg.type === "meter") {
          // Total added delay = processor (FIFO + engine) + the context's own
          // render buffering. Output latency does not apply: we feed a
          // MediaStream, not the speakers.
          const contextLatencyMs = (ctx.baseLatency || 0) * 1000;
          debug.meter = { ...msg, contextLatencyMs, totalLatencyMs: msg.latencyMs + contextLatencyMs };
          document.dispatchEvent(new CustomEvent(EVT_METER, { detail: JSON.stringify(debug.meter) }));
        }
        if (msg.type === "ready") {
          debug.denoiser = { ready: msg.denoiser, backend: msg.backend, error: msg.error || null };
          reportStatus();
        }
        if (msg.type === "hd-ready") {
          debug.hd = msg.ok
            ? { state: "ready", initMs: msg.initMs }
            : { state: "unavailable", error: msg.error };
          reportStatus();
        }
      };
      if (cfg.mode === "hd") ensureHd(node);
    }

    ensureRunning(ctx);
    debug.contextState = ctx.state;
    ctx.onstatechange = () => {
      debug.contextState = ctx.state;
      reportStatus();
    };

    const outTrack = dest.stream.getAudioTracks()[0];
    let torn = false;
    const teardown = () => {
      if (torn) return;
      torn = true;
      rawAudio.stop();
      liveNodes.delete(node);
      try {
        source.disconnect();
        node.disconnect();
      } catch {}
      ctx.close().catch(() => {});
    };
    disguiseTrack(outTrack, rawAudio, teardown);

    debug.sessions++;
    reportStatus();
    return new MediaStream([outTrack, ...raw.getVideoTracks()]);
  }

  // ---- getUserMedia wrapper -----------------------------------------------

  const origGetUserMedia = MediaDevices.prototype.getUserMedia;

  async function hushmicGetUserMedia(constraints) {
    let cfg = await waitForConfig();
    const forcedMode = debugParam("hushmic_mode");
    if (cfg && MODES.includes(forcedMode)) cfg = { ...cfg, mode: forcedMode };
    if (!cfg || !cfg.enabled || !constraints || !constraints.audio) {
      return origGetUserMedia.call(this, constraints);
    }

    // Turn off the browser's own suppressor so two denoisers don't stack.
    // Echo cancellation stays as the page asked (default on).
    const audio = constraints.audio === true ? {} : { ...constraints.audio };
    audio.noiseSuppression = false;
    const raw = await origGetUserMedia.call(this, { ...constraints, audio });

    try {
      return await processStream(raw, cfg);
    } catch (err) {
      // Never break the call: fall back to the unprocessed mic.
      debug.error = String((err && err.message) || err);
      reportStatus();
      return raw;
    }
  }

  Object.defineProperty(MediaDevices.prototype, "getUserMedia", {
    value: function getUserMedia(constraints) {
      return hushmicGetUserMedia.call(this, constraints);
    },
    writable: true,
    configurable: true,
  });
})();
