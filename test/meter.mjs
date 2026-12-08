// Live meter check: runs a call on the Meet-policy test page, then opens the
// extension popup in another tab, asks the bridge for live data the same way
// the popup does, checks it, and screenshots the popup rendering it.
//
// Usage: node test/meter.mjs [screenshot-dir]

import puppeteer from "puppeteer";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "../extension");
const shotDir = process.argv[2] || os.tmpdir();

const server = await startServer(0);
const port = server.address().port;
const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  enableExtensions: [extensionPath],
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});

const EXPECT = {
  // processor latency = FIFO (10 ms) + engine delay
  denoise: { engine: "rnnoise", latencyMs: 20 },
  hd: { engine: "dfn3", latencyMs: 40 },
  bypass: { engine: "bypass", latencyMs: 10 },
};

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
  if (!ok) failed++;
};

try {
  for (const [mode, want] of Object.entries(EXPECT)) {
    const call = await browser.newPage();
    // windows=200 keeps the mic open ~10 s while we inspect it.
    await call.goto(`http://localhost:${port}/meet/?auto=1&windows=200&waitfor=hd&hushmic_mode=${mode}`);
    await call.waitForFunction(() => window.__hushmic && window.__hushmic.meter && window.__hushmic.meter.engine !== "none", {
      timeout: 20000,
    });
    await new Promise((r) => setTimeout(r, 3000)); // past the first 2 s CPU window
    const extUrl = await call.evaluate(() => window.__hushmic.config.workletUrls.wasm);
    const extId = new URL(extUrl).host;

    const popup = await browser.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    // The extension has no "tabs" permission (by design), so the popup page
    // cannot filter tabs by URL here; ask each tab and keep the one that answers.
    // Poll like the popup does for ~2 s; Chrome's fake mic only beeps once a
    // second, so keep the loudest sample for the level check.
    const res = await popup.evaluate(async () => {
      const ask = async () => {
        for (const tab of await chrome.tabs.query({})) {
          try {
            const r = await chrome.tabs.sendMessage(tab.id, { type: "hushmic:get-status" });
            if (r && r.meter) return r;
          } catch {}
        }
        return null;
      };
      let best = null;
      for (let i = 0; i < 8; i++) {
        const r = await ask();
        if (r && (!best || r.meter.inDb > best.meter.inDb)) best = r;
        await new Promise((ok) => setTimeout(ok, 250));
      }
      return best;
    });
    const m = res && res.meter;

    console.log(`\n== ${mode}`);
    check("meter reaches the popup", !!m);
    if (m) {
      console.log(
        `   engine ${m.engine}, latency ${m.latencyMs.toFixed(1)} + context ${m.contextLatencyMs.toFixed(1)} = ${m.totalLatencyMs.toFixed(1)} ms, ` +
          `cpu ${m.cpuPct.toFixed(2)}%, avg ${m.avgProcessMs.toFixed(3)} ms, max ${m.maxProcessMs.toFixed(2)} ms, clock ${m.clock}, in ${m.inDb.toFixed(1)} dB, out ${m.outDb.toFixed(1)} dB`,
      );
      check("engine", m.engine === want.engine, m.engine);
      check("processor latency", Math.abs(m.latencyMs - want.latencyMs) < 0.01, m.latencyMs + " ms");
      check("total latency includes context", m.totalLatencyMs >= m.latencyMs);
      check("cpu is a sane percentage", m.cpuPct >= 0 && m.cpuPct < 50, m.cpuPct.toFixed(2) + "%");
      check("input level present", m.inDb > -60, m.inDb.toFixed(1) + " dB");
      const r = m.reductionDb;
      console.log("   removed over 2 s: " + (r == null ? "n/a" : r.toFixed(1) + " dB"));
      if (mode === "bypass") check("bypass removes ~0 dB", r != null && Math.abs(r) < 1, String(r));
      if (mode === "hd") check("HD removes the fake mic's tone (counts as noise)", r != null && r > 10, String(r));

      // Render the real popup UI with this sample and screenshot it.
      await popup.evaluate((meter) => showLive(meter, []), m);
      await popup.setViewport({ width: 320, height: 520 });
      const file = path.join(shotDir, `hushmic-popup-${mode}.png`);
      await popup.screenshot({ path: file, fullPage: true });
      console.log("   screenshot: " + file);
    }
    await popup.close();
    await call.close();
  }
} finally {
  await browser.close();
  server.close();
}
process.exit(failed ? 1 : 0);
