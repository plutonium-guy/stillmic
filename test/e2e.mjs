// End-to-end spike check: loads the unpacked extension into Chrome for
// Testing with a fake microphone, opens the test page under each CSP profile,
// and reports which worklet loading strategy works where.
//
// Usage: node test/e2e.mjs [--headful]

import puppeteer from "puppeteer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, PROFILES } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "../extension");
const STRATEGIES = ["auto", "extension-url", "blob", "data-url", "script-processor"];

const server = await startServer(0);
const port = server.address().port;

const browser = await puppeteer.launch({
  headless: !process.argv.includes("--headful"),
  pipe: true,
  enableExtensions: [extensionPath],
  args: [
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
});

const rows = [];
const hdRows = [];
let failures = 0;

try {
  for (const profile of Object.keys(PROFILES)) {
    for (const strategy of STRATEGIES) {
      const page = await browser.newPage();
      const cspErrors = [];
      page.on("console", (msg) => {
        if (/Content Security Policy|Refused/i.test(msg.text())) cspErrors.push(msg.text().slice(0, 120));
      });

      const query = strategy === "auto" ? "?auto=1" : `?auto=1&hushmic_force=${strategy}`;
      await page.goto(`http://localhost:${port}/${profile}/${query}`);
      await page.waitForFunction(() => window.__testResult, { timeout: 15000 });

      const { test, hush } = await page.evaluate(() => ({
        test: window.__testResult,
        hush: window.__hushmic
          ? {
              strategy: window.__hushmic.strategy,
              attempts: window.__hushmic.attempts,
              contextState: window.__hushmic.contextState,
              meterFrames: window.__hushmic.meter ? window.__hushmic.meter.frames : 0,
              denoiser: window.__hushmic.denoiser,
              variant: window.__hushmic.variant,
              error: window.__hushmic.error,
              sessions: window.__hushmic.sessions,
            }
          : null,
      }));
      await page.close();

      const usedStrategy = hush && hush.strategy;
      const expectWorklet = usedStrategy && usedStrategy !== "script-processor";
      const pass =
        test.ok &&
        hush &&
        hush.sessions === 1 &&
        !hush.error &&
        test.peakDb > -60 &&
        test.readyStateAfterStop === "ended" &&
        (!expectWorklet || (hush.meterFrames > 0 && hush.denoiser && hush.denoiser.ready));
      if (strategy === "auto" && !pass) failures++;

      rows.push({
        profile,
        requested: strategy,
        used: usedStrategy || "-",
        pass: pass ? "PASS" : "FAIL",
        peakDb: test.peakDb,
        frames: hush ? hush.meterFrames : "-",
        rnnoise: hush && hush.denoiser ? (hush.denoiser.ready ? "ready:" + hush.denoiser.backend : hush.denoiser.error) : "-",
        failed: (hush ? hush.attempts.filter((a) => !a.ok).map((a) => `${a.strategy}: ${a.error}`) : [test.error])
          .join(" | ")
          .slice(0, 140),
      });
    }
  }

  // HD (DeepFilterNet3) per profile: must run where WebAssembly is allowed and
  // degrade to RNNoise (still denoising) where the page blocks it.
  for (const profile of Object.keys(PROFILES)) {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${port}/${profile}/?auto=1&waitfor=hd&hushmic_mode=hd`);
    await page.waitForFunction(() => window.__testResult, { timeout: 30000 });
    const r = await page.evaluate(() => ({
      test: window.__testResult,
      variant: window.__hushmic.variant,
      hd: window.__hushmic.hd,
      engine: window.__hushmic.meter && window.__hushmic.meter.engine,
      denoiser: window.__hushmic.denoiser,
    }));
    await page.close();
    const expectHd = r.variant === "wasm";
    const pass =
      r.test.ok &&
      r.test.peakDb > -60 &&
      (expectHd
        ? r.hd && r.hd.state === "ready" && r.engine === "dfn3"
        : r.hd && r.hd.state === "unavailable" && r.engine === "rnnoise" && r.denoiser && r.denoiser.ready);
    if (!pass) failures++;
    hdRows.push({
      profile,
      variant: r.variant,
      hd: r.hd ? r.hd.state : "-",
      engine: r.engine,
      initMs: r.hd && r.hd.initMs,
      pass: pass ? "PASS" : "FAIL",
      note: (r.hd && r.hd.error) || "",
    });
  }
} finally {
  await browser.close();
  server.close();
}

console.table(rows);
console.table(hdRows);
console.log(failures ? `\n${failures} check(s) failed (auto mode or HD)` : "\nAll profiles pass in auto mode and HD");
process.exit(failures ? 1 : 0);
