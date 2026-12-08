// Store build check: loads dist/stillmic (from npm run package) and verifies
// it still processes audio, and that a page's URL can no longer override the
// mode (the dev build honours ?hushmic_mode=bypass; the store build must not).
//
// Usage: npm run package && node test/package.mjs

import puppeteer from "puppeteer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const server = await startServer(0);
const port = server.address().port;

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  (" + detail + ")" : ""}`);
  if (!ok) failed++;
};

async function engineWith(extensionDir) {
  const browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    enableExtensions: [path.resolve(here, extensionDir)],
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const page = await browser.newPage();
    await page.goto(`http://localhost:${port}/open/?auto=1&hushmic_mode=bypass`);
    await page.waitForFunction(() => window.__testResult, { timeout: 30000 });
    return await page.evaluate(async () => {
      for (let i = 0; i < 30 && !(window.__hushmic.meter && window.__hushmic.meter.engine); i++) await new Promise((r) => setTimeout(r, 100));
      return { ok: window.__testResult.ok, engine: window.__hushmic.meter && window.__hushmic.meter.engine };
    });
  } finally {
    await browser.close();
  }
}

try {
  const dev = await engineWith("../extension");
  check("dev build honours ?hushmic_mode=bypass", dev.engine === "bypass", dev.engine);
  const store = await engineWith("../dist/stillmic");
  check("store build processes the mic", store.ok, JSON.stringify(store));
  check("store build ignores ?hushmic_mode", store.engine && store.engine !== "bypass", store.engine);
} finally {
  server.close();
}
process.exit(failed ? 1 : 0);
