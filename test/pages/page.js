// Mic test: what a call site would do. Runs automatically with ?auto=1,
// or when the button is clicked.

async function runMicTest() {
  const result = { ok: false };
  try {
    // ?raw=1 turns off the browser's own processing so tests get predictable levels.
    const raw = new URLSearchParams(location.search).has("raw");
    const audio = raw ? { echoCancellation: false, autoGainControl: false, noiseSuppression: false } : true;
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    const track = stream.getAudioTracks()[0];
    result.label = track.label;
    result.deviceId = track.getSettings().deviceId || null;
    result.noiseSuppression = track.getSettings().noiseSuppression;

    // ?waitfor=hd: wait until StillMic's DeepFilterNet3 is ready (test only;
    // reads the extension's debug object) so we measure HD, not the fallback.
    if (new URLSearchParams(location.search).get("waitfor") === "hd") {
      const t0 = Date.now();
      while (Date.now() - t0 < 20000) {
        const hd = window.__hushmic && window.__hushmic.hd;
        if (hd && hd.state !== "loading") break;
        await new Promise((r) => setTimeout(r, 100));
      }
      result.hdWaitMs = Date.now() - t0;
      await new Promise((r) => setTimeout(r, 500)); // let the init stall pass
    }

    // Measure the peak RMS level of the stream the page actually got.
    const ctx = new AudioContext();
    await ctx.resume();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    let peakRms = 0;
    let floorRms = Infinity;
    const windows = Number(new URLSearchParams(location.search).get("windows")) || 80;
    for (let i = 0; i < windows; i++) {
      await new Promise((r) => setTimeout(r, 50));
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      peakRms = Math.max(peakRms, rms);
      if (i >= 10) floorRms = Math.min(floorRms, rms); // skip startup silence
    }
    const db = (v) => (v > 1e-10 ? Math.round(20 * Math.log10(v) * 10) / 10 : -200);
    result.peakDb = db(peakRms);
    result.floorDb = db(floorRms);

    track.stop();
    result.readyStateAfterStop = track.readyState;
    await ctx.close();
    result.ok = true;
  } catch (err) {
    result.error = String(err);
  }
  window.__testResult = result;
  document.getElementById("out").textContent = JSON.stringify(result, null, 2);
  return result;
}

document.getElementById("run").addEventListener("click", runMicTest);
if (new URLSearchParams(location.search).has("auto")) runMicTest();
