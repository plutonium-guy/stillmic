// StillMic bridge. Runs in the extension's isolated world at document_start.
//
// Reads settings from chrome.storage, resolves them for this site, and sends
// them (plus the worklet URLs) to hook.js in the MAIN world. The worklet source
// text (~500 KB, wasm embedded) is only fetched and sent when hook.js asks for
// it, i.e. when loading from the extension URL failed and a blob/data URL
// fallback is needed. Relays status from hook.js to the popup.

(() => {
  "use strict";

  const EVT_CONFIG = "hushmic:config";
  const EVT_HELLO = "hushmic:hello";
  const EVT_STATUS = "hushmic:status";
  const EVT_SOURCE_REQUEST = "hushmic:source-request";
  const EVT_SOURCE = "hushmic:source";
  const EVT_HD_REQUEST = "hushmic:hd-request";
  const HD_MESSAGE = "hushmic:hd-bytes";
  const EVT_METER = "hushmic:meter";

  const DEFAULTS = {
    enabled: true, // global default for sites without an override
    sites: {}, // hostname -> boolean
    mode: "denoise", // "hd" | "denoise" | "gate" | "bypass"
    thresholdDb: -50,
    attenLimDb: 100, // HD: max noise attenuation (100 = unlimited)
  };

  const workletUrls = {
    wasm: chrome.runtime.getURL("src/worklet.js"),
    js: chrome.runtime.getURL("src/worklet-js.js"), // for pages that block WebAssembly
  };
  const hdWasmUrl = chrome.runtime.getURL("dsp/hushmic-hd.wasm");
  let settings = null;
  let lastStatus = null;
  let lastMeter = null; // { meter, at }

  function siteEnabled(s) {
    const host = location.hostname;
    return Object.prototype.hasOwnProperty.call(s.sites, host) ? !!s.sites[host] : !!s.enabled;
  }

  function sendConfig() {
    if (!settings) return;
    const cfg = {
      enabled: siteEnabled(settings),
      mode: settings.mode,
      thresholdDb: settings.thresholdDb,
      attenLimDb: settings.attenLimDb,
      workletUrls,
    };
    document.dispatchEvent(new CustomEvent(EVT_CONFIG, { detail: JSON.stringify(cfg) }));
  }

  document.addEventListener(EVT_HELLO, sendConfig);
  document.addEventListener(EVT_METER, (e) => {
    try {
      lastMeter = { meter: JSON.parse(e.detail), at: Date.now() };
    } catch {}
  });
  document.addEventListener(EVT_STATUS, (e) => {
    try {
      lastStatus = JSON.parse(e.detail);
    } catch {}
  });

  const sourcePromises = {};
  document.addEventListener(EVT_SOURCE_REQUEST, (e) => {
    let variant;
    try {
      variant = JSON.parse(e.detail).variant;
    } catch {
      return;
    }
    if (!(variant in workletUrls)) return;
    sourcePromises[variant] ||= fetch(workletUrls[variant])
      .then((r) => r.text())
      .catch(() => "");
    sourcePromises[variant].then((source) => {
      document.dispatchEvent(new CustomEvent(EVT_SOURCE, { detail: JSON.stringify({ variant, source }) }));
    });
  });

  // DeepFilterNet3 wasm: binary, so it goes to the MAIN world through
  // window.postMessage (CustomEvent detail cannot carry an ArrayBuffer across
  // worlds). The bytes are a public extension resource; nothing secret.
  let hdBytes = null;
  document.addEventListener(EVT_HD_REQUEST, () => {
    hdBytes ||= fetch(hdWasmUrl).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.arrayBuffer();
    });
    hdBytes.then(
      (bytes) => window.postMessage({ type: HD_MESSAGE, bytes: bytes.slice(0) }, "*"),
      (err) => {
        hdBytes = null;
        window.postMessage({ type: HD_MESSAGE, error: "HD model fetch failed: " + err.message }, "*");
      },
    );
  });

  chrome.storage.sync.get(DEFAULTS).then((s) => {
    settings = { ...DEFAULTS, ...s };
    sendConfig();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync" || !settings) return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      settings[key] = newValue === undefined ? DEFAULTS[key] : newValue;
    }
    sendConfig();
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "hushmic:get-status" && window === window.top) {
      sendResponse({
        host: location.hostname,
        status: lastStatus,
        // Meter goes stale when the call ends (no more updates).
        meter: lastMeter && Date.now() - lastMeter.at < 2000 ? lastMeter.meter : null,
      });
    }
  });
})();
