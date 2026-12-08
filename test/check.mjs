// Mic check page: records the speech+noise fixture through all engines and
// checks that each version was recorded and that the denoisers lowered the
// background. Saves a screenshot of the result page.
//
// Usage: node test/check.mjs [screenshot-dir]   (macOS only: needs `say`)

import puppeteer from "puppeteer";
import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { makeFixture } from "./fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "../extension");
const shotDir = process.argv[2] || os.tmpdir();

const { wav, seconds: fixtureSeconds } = await makeFixture(await mkdtemp(path.join(os.tmpdir(), "hushmic-")));
const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  enableExtensions: [extensionPath],
  args: [
    "--no-sandbox", // the sandboxed audio service cannot read the fake mic file on macOS
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${wav}`,
    "--autoplay-policy=no-user-gesture-required",
  ],
});

// Record one full loop of the fixture (plus margin), so every run measures
// the same content regardless of where in the loop recording starts.
const recordSeconds = Math.ceil(fixtureSeconds) + 1;

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
  if (!ok) failed++;
};

try {
  // Find the extension id: open any page, then look for the extension target.
  const probe = await browser.newPage();
  await probe.goto("about:blank");
  const worker = await browser.waitForTarget((t) => t.url().startsWith("chrome-extension://"), { timeout: 3000 }).catch(() => null);
  let extId = worker && new URL(worker.url()).host;
  if (!extId) {
    // No background page: read it from chrome://extensions-internals is not
    // possible headless, so derive it from the bridge's worklet URL on a page.
    const { startServer } = await import("./server.mjs");
    const server = await startServer(0);
    await probe.goto(`http://localhost:${server.address().port}/open/`);
    extId = await probe.evaluate(async () => {
      for (let i = 0; i < 50 && !(window.__hushmic && window.__hushmic.config); i++) await new Promise((r) => setTimeout(r, 100));
      return new URL(window.__hushmic.config.workletUrls.wasm).host;
    });
    server.close();
  }
  await probe.close();

  const page = await browser.newPage();
  await page.setViewport({ width: 720, height: 900 });
  await page.goto(`chrome-extension://${extId}/check.html?auto=1&seconds=${recordSeconds}`);
  await page.waitForFunction(() => window.__checkResult, { timeout: 60000 });
  const r = await page.evaluate(() => window.__checkResult);
  console.log(JSON.stringify(r, null, 1));

  check("mic check completed", r.ok, r.error || "");
  if (r.ok) {
    for (const k of ["bypass", "denoise", "hd"]) check(`${k}: recording produced`, r.engines[k].bytes > 10000, r.engines[k].bytes + " bytes");
    const raw = r.engines.bypass.quietDb;
    check("original background near the -40 dB fixture noise", raw > -48 && raw < -34, raw.toFixed(1));
    check("Standard lowers background by 15+ dB", raw - r.engines.denoise.quietDb > 15, (raw - r.engines.denoise.quietDb).toFixed(1));
    check("HD lowers background by 10+ dB", raw - r.engines.hd.quietDb > 10, (raw - r.engines.hd.quietDb).toFixed(1));
  }
  const file = path.join(shotDir, "hushmic-mic-check.png");
  await page.screenshot({ path: file, fullPage: true });
  console.log("screenshot: " + file);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
