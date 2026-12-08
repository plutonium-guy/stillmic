// Mic check: one recording, every engine in parallel, A/B playback.
//
// Runs on an extension page, so the content-script hook is not involved:
// this page builds the same pipeline itself. manifest.json adds
// 'wasm-unsafe-eval' to the extension-page CSP (the MV3 default blocks
// WebAssembly), so all engines are available here even if a call site
// blocks HD.
//
// Test hooks: ?auto=1&seconds=N records immediately; results land in
// window.__checkResult.

const ENGINES = [
  { key: "bypass", title: "Original", desc: "Your mic as the browser delivers it (its own noise suppression off)." },
  { key: "denoise", title: "Standard · RNNoise", desc: "Light, works on every site. Adds 20 ms delay." },
  { key: "hd", title: "HD · DeepFilterNet3", desc: "Best quality where the site allows WebAssembly. Adds 40 ms delay." },
];

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SECONDS = Number(params.get("seconds")) || 10;

let stopRequested = null;

function setState(text) {
  $("state").textContent = text;
}

async function loadHdBytes() {
  const r = await fetch(chrome.runtime.getURL("dsp/hushmic-hd.wasm"));
  if (!r.ok) throw new Error("HD model missing (run npm run build)");
  return r.arrayBuffer();
}

function waitFor(node, type, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(type + " timeout")), timeoutMs);
    node.port.addEventListener("message", function on(e) {
      if (e.data && e.data.type === type) {
        clearTimeout(t);
        node.port.removeEventListener("message", on);
        resolve(e.data);
      }
    });
    node.port.start();
  });
}

async function run() {
  $("record").disabled = true;
  $("results").textContent = "";
  const result = { ok: false, engines: {} };
  let ctx;
  let stream;
  try {
    setState("Opening microphone…");
    stream = await navigator.mediaDevices.getUserMedia({
      // Same as StillMic on a call: browser suppressor off, echo cancellation on.
      audio: { noiseSuppression: false, echoCancellation: true, autoGainControl: true },
    });
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
    await ctx.audioWorklet.addModule(chrome.runtime.getURL("src/worklet.js"));
    const source = ctx.createMediaStreamSource(stream);

    setState("Loading models…");
    const nodes = {};
    for (const e of ENGINES) {
      const node = new AudioWorkletNode(ctx, "hushmic-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
        processorOptions: { mode: e.key, thresholdDb: -50, attenLimDb: 100 },
      });
      const ready = waitFor(node, "ready", 10000);
      source.connect(node);
      const dest = ctx.createMediaStreamDestination();
      node.connect(dest);
      nodes[e.key] = { node, dest, ready, meters: [] };
      node.port.addEventListener("message", (ev) => {
        if (ev.data && ev.data.type === "meter") nodes[e.key].meters.push(ev.data);
      });
    }
    const readies = await Promise.all(Object.values(nodes).map((n) => n.ready));
    const broken = readies.find((r) => !r.denoiser);
    if (broken) throw new Error("RNNoise failed to load: " + broken.error);
    const hdReady = waitFor(nodes.hd.node, "hd-ready", 20000);
    nodes.hd.node.port.postMessage({ type: "load-hd", bytes: await loadHdBytes() });
    const hd = await hdReady;
    if (!hd.ok) throw new Error("HD model failed: " + hd.error);
    await ctx.resume();
    // Let the models settle (and HD's init stall pass) before recording.
    await new Promise((r) => setTimeout(r, 600));

    const recorders = {};
    for (const e of ENGINES) {
      const chunks = [];
      const rec = new MediaRecorder(nodes[e.key].dest.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 128000 });
      rec.ondataavailable = (ev) => ev.data.size && chunks.push(ev.data);
      const done = new Promise((r) => (rec.onstop = () => r(new Blob(chunks, { type: "audio/webm" }))));
      recorders[e.key] = { rec, done };
      nodes[e.key].meters = [];
    }
    for (const { rec } of Object.values(recorders)) rec.start();

    $("stop").disabled = false;
    const started = Date.now();
    await new Promise((resolve) => {
      stopRequested = resolve;
      const tick = () => {
        const left = SECONDS - (Date.now() - started) / 1000;
        const m = nodes.bypass.meters[nodes.bypass.meters.length - 1];
        if (m) $("level").style.width = Math.max(0, Math.min(100, ((m.inDb + 80) / 80) * 100)) + "%";
        if (left <= 0) return resolve();
        setState(`Recording… ${Math.ceil(left)} s — talk, and make some noise`);
        requestAnimationFrame(tick);
      };
      tick();
    });
    $("stop").disabled = true;
    for (const { rec } of Object.values(recorders)) rec.stop();

    const raw = summarize(nodes.bypass.meters);
    for (const e of ENGINES) {
      const blob = await recorders[e.key].done;
      const s = summarize(nodes[e.key].meters);
      result.engines[e.key] = { bytes: blob.size, ...s };
      renderTrack(e, URL.createObjectURL(blob), s, raw);
    }
    result.ok = true;
    setState("Done. Play each version (headphones recommended).");
  } catch (err) {
    result.error = String((err && err.message) || err);
    setState("Mic check failed: " + result.error);
  } finally {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    if (ctx) ctx.close();
    $("level").style.width = "0";
    $("record").disabled = false;
    window.__checkResult = result;
  }
}

// Mean levels over the recording, from the worklet meters (~130 ms each).
function summarize(meters) {
  if (!meters.length) return { outDb: null, quietDb: null, cpuPct: null };
  const outs = meters.map((m) => m.outDb).sort((a, b) => a - b);
  const energy = meters.reduce((s, m) => s + 10 ** (m.outDb / 10), 0) / meters.length;
  return {
    outDb: 10 * Math.log10(Math.max(energy, 1e-20)),
    // 10th percentile: roughly the level in your pauses, i.e. the noise floor.
    quietDb: outs[Math.floor(outs.length * 0.1)],
    cpuPct: meters[meters.length - 1].cpuPct,
  };
}

function renderTrack(engine, url, s, raw) {
  const div = document.createElement("div");
  div.className = "track";
  const h = document.createElement("h2");
  h.textContent = engine.title;
  const meta = document.createElement("div");
  meta.className = "meta";
  let text = engine.desc;
  if (s.quietDb != null && raw.quietDb != null && engine.key !== "bypass") {
    const less = raw.quietDb - s.quietDb;
    text += ` Background in pauses: ${less > 0 ? less.toFixed(0) + " dB quieter" : "unchanged"}.`;
  }
  meta.textContent = text;
  const audio = document.createElement("audio");
  audio.controls = true;
  audio.src = url;
  div.append(h, meta, audio);
  $("results").append(div);
}

$("record").addEventListener("click", run);
$("stop").addEventListener("click", () => stopRequested && stopRequested());
if (params.has("auto")) run();
