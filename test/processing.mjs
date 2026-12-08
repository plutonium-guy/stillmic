// Checks that each mode changes the audio the page receives the way it should.
//
// Fake mic input: 1 s pink noise, then speech (macOS `say`) over the same
// noise, then 1 s noise, looped. The test page records the loudest window
// (speech) and the quietest window (noise only). Compared with bypass:
//   denoise  noise floor drops a lot, speech level stays close
//   gate     reported only (threshold below this noise level)
//
// Usage: node test/processing.mjs   (macOS only: needs `say`)

import puppeteer from "puppeteer";
import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { makeFixture } from "./fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "../extension");

const dir = await mkdtemp(path.join(os.tmpdir(), "hushmic-"));
const { wav, seconds } = await makeFixture(dir);

const server = await startServer(0);
const port = server.address().port;
const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  enableExtensions: [extensionPath],
  args: [
    // The sandboxed audio service cannot read the fake mic file on macOS.
    "--no-sandbox",
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${wav}`,
    "--autoplay-policy=no-user-gesture-required",
  ],
});

const results = {};
try {
  const runs = {
    bypass: "hushmic_mode=bypass",
    gate: "hushmic_mode=gate",
    denoise: "hushmic_mode=denoise&hushmic_dsp=wasm",
    "denoise-js": "hushmic_mode=denoise&hushmic_dsp=js",
    hd: "hushmic_mode=hd&waitfor=hd",
  };
  for (const [mode, params] of Object.entries(runs)) {
    const page = await browser.newPage();
    // Record a full loop of the fixture (page samples every 50 ms).
    const windows = Math.ceil((seconds + 1) * 20);
    await page.goto(`http://localhost:${port}/open/?auto=1&raw=1&windows=${windows}&${params}`);
    await page.waitForFunction(() => window.__testResult, { timeout: 30000 });
    results[mode] = await page.evaluate(() => ({
      ...window.__testResult,
      strategy: window.__hushmic && window.__hushmic.strategy,
      denoiser: window.__hushmic && window.__hushmic.denoiser,
      maxProcessMs: window.__hushmic && window.__hushmic.meter && window.__hushmic.meter.maxProcessMs,
      engine: window.__hushmic && window.__hushmic.meter && window.__hushmic.meter.engine,
      hd: window.__hushmic && window.__hushmic.hd,
    }));
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}

console.table(
  Object.entries(results).map(([mode, r]) => ({
    mode,
    strategy: r.strategy,
    engine: r.engine,
    speechPeakDb: r.peakDb,
    noiseFloorDb: r.floorDb,
    maxFrameMs: r.maxProcessMs,
  })),
);

// Gate is shown for reference only: its default -50 dB threshold sits below
// this fixture's -40 dB noise, so it correctly stays open.
const { bypass, denoise, "denoise-js": denoiseJs, hd } = results;
console.log("HD:", JSON.stringify(hd.hd), "waited", hd.hdWaitMs, "ms");
const checks = [
  ["bypass noise floor is near the -40 dB input noise", bypass.floorDb > -46 && bypass.floorDb < -34],
  ["RNNoise loaded in the worklet", !!(denoise.denoiser && denoise.denoiser.ready)],
  ["denoise: noise floor at least 15 dB below bypass", denoise.floorDb < bypass.floorDb - 15],
  ["denoise: speech peak within 6 dB of bypass", Math.abs(denoise.peakDb - bypass.peakDb) < 6],
  ["denoise: frames processed well inside the 10 ms budget", denoise.maxProcessMs < 5],
  ["denoise-js: plain-JS build loaded", !!(denoiseJs.denoiser && denoiseJs.denoiser.ready && denoiseJs.denoiser.backend === "js")],
  ["denoise-js: noise floor at least 15 dB below bypass", denoiseJs.floorDb < bypass.floorDb - 15],
  ["denoise-js: speech peak within 6 dB of bypass", Math.abs(denoiseJs.peakDb - bypass.peakDb) < 6],
  ["denoise-js: frames inside the 10 ms budget", denoiseJs.maxProcessMs < 8],
  ["hd: DeepFilterNet3 loaded and processing", !!(hd.hd && hd.hd.state === "ready" && hd.engine === "dfn3")],
  ["hd: noise floor at least 15 dB below bypass", hd.floorDb < bypass.floorDb - 15],
  ["hd: speech peak within 6 dB of bypass", Math.abs(hd.peakDb - bypass.peakDb) < 6],
  ["hd: frames inside the 10 ms budget", hd.maxProcessMs < 8],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}
process.exit(failed ? 1 : 0);
