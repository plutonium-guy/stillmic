const DEFAULTS = { enabled: true, sites: {}, mode: "denoise", thresholdDb: -50, attenLimDb: 100 };
const POLL_MS = 300;
const PEAK_WINDOW_MS = 5000;
const ENGINE_NAMES = {
  dfn3: "HD · DeepFilterNet3",
  rnnoise: "Standard · RNNoise",
  gate: "Noise gate",
  bypass: "Bypass (no processing)",
  none: "Starting…",
};

const $ = (id) => document.getElementById(id);
const attenLabel = (v) => (v >= 100 ? "max" : v + " dB");
const dbText = (db) => (db <= -100 ? "silent" : db.toFixed(0) + " dB");
// Map -80..0 dBFS onto 0..100% of a bar.
const dbToPct = (db) => Math.max(0, Math.min(100, ((db + 80) / 80) * 100));

async function main() {
  const settings = { ...DEFAULTS, ...(await chrome.storage.sync.get(DEFAULTS)) };
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

  let host = null;
  try {
    host = new URL(tab.url).hostname || null;
  } catch {}

  $("host").textContent = host || "this page";
  $("site").disabled = !host;
  $("site").checked = host && host in settings.sites ? settings.sites[host] : settings.enabled;
  $("mode").value = settings.mode;
  $("threshold").value = settings.thresholdDb;
  $("thresholdVal").textContent = settings.thresholdDb + " dB";
  $("atten").value = settings.attenLimDb;
  $("attenVal").textContent = attenLabel(settings.attenLimDb);

  $("site").addEventListener("change", () => {
    settings.sites = { ...settings.sites, [host]: $("site").checked };
    chrome.storage.sync.set({ sites: settings.sites });
  });
  $("mode").addEventListener("change", () => chrome.storage.sync.set({ mode: $("mode").value }));
  $("threshold").addEventListener("input", () => {
    const v = Number($("threshold").value);
    $("thresholdVal").textContent = v + " dB";
    chrome.storage.sync.set({ thresholdDb: v });
  });
  $("atten").addEventListener("input", () => {
    const v = Number($("atten").value);
    $("attenVal").textContent = attenLabel(v);
    chrome.storage.sync.set({ attenLimDb: v });
  });

  $("check").addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("check.html") }));

  const peaks = []; // [time, maxProcessMs]
  async function poll() {
    let res;
    try {
      res = await chrome.tabs.sendMessage(tab.id, { type: "hushmic:get-status" });
    } catch {
      $("status").textContent = "Extension not active on this page (reload the tab).";
      showLive(null);
      return;
    }
    if (res && res.status) $("status").textContent = statusText(res.status);
    showLive(res && res.meter, peaks);
  }
  await poll();
  setInterval(poll, POLL_MS);
}

function showLive(m, peaks) {
  $("live").hidden = !m;
  $("idle").hidden = !!m;
  if (!m) return;

  $("engine").textContent = ENGINE_NAMES[m.engine] || m.engine;

  const processing = Math.round(m.latencyMs);
  const context = Math.round(m.contextLatencyMs || 0);
  $("latency").textContent = `${Math.round(m.totalLatencyMs)} ms  (processing ${processing} + audio ${context})`;

  const now = Date.now();
  peaks.push([now, m.maxProcessMs]);
  while (peaks.length && now - peaks[0][0] > PEAK_WINDOW_MS) peaks.shift();
  const peak = Math.max(...peaks.map((p) => p[1]));
  const cpu = m.cpuPct;
  const cls = cpu < 30 && peak < 6 ? "ok" : cpu < 70 && peak < 9 ? "warn" : "bad";
  const hint = cls === "bad" ? " — too slow, try Standard" : "";
  const el = $("cpu");
  el.className = "v " + cls;
  el.textContent = `${m.clock === "date" ? "≈" : ""}${cpu.toFixed(1)}% · worst frame ${peak.toFixed(1)} ms / 10${hint}`;

  $("inBar").style.width = dbToPct(m.inDb) + "%";
  $("outBar").style.width = dbToPct(m.outDb) + "%";
  $("inDb").textContent = dbText(m.inDb);
  $("outDb").textContent = dbText(m.outDb);
  // Averaged over 2 s in the worklet (null until the first window completes).
  const r = m.reductionDb;
  $("removed").textContent = r == null ? "measuring…" : r > 0.5 ? r.toFixed(0) + " dB (last 2 s)" : "0 dB (last 2 s)";
}

function statusText(s) {
  const lines = [
    "Sessions: " + s.sessions,
    "Strategy: " + (s.strategy || "none") + (s.variant ? " (" + s.variant + " build)" : ""),
    "Audio: " + (s.contextState || "?"),
    "RNNoise: " + (s.denoiser ? (s.denoiser.ready ? "ready (" + s.denoiser.backend + ")" : "unavailable — " + s.denoiser.error) : "loading"),
  ];
  if (s.hd) {
    const hd = s.hd;
    lines.push(
      "HD: " +
        (hd.state === "ready"
          ? "DeepFilterNet3 ready (init " + hd.initMs + " ms)"
          : hd.state === "loading"
            ? "loading model…"
            : "unavailable — " + hd.error),
    );
  }
  for (const a of s.attempts || []) lines.push((a.ok ? "  ok   " : "  fail ") + a.strategy + (a.error ? " — " + a.error : ""));
  if (s.error) lines.push("Error: " + s.error);
  return lines.join("\n");
}

main();
