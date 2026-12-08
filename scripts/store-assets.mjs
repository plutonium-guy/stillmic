// Renders Chrome Web Store images into assets/store/ from the real extension
// pages: two 1280x800 screenshots (popup, Mic check) and a 440x280 promo tile.
// The popup shows the numbers measured by test/meter.mjs for HD; the Mic check
// runs on the speech+noise fixture (macOS only: needs `say`).
//
// Usage: npm run build && node scripts/store-assets.mjs

import puppeteer from "puppeteer";
import path from "node:path";
import os from "node:os";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { makeFixture } from "../test/fixture.mjs";
import { startServer } from "../test/server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "assets/store");
await mkdir(outDir, { recursive: true });
const icon = "data:image/svg+xml;base64," + (await readFile(path.join(root, "assets/icon.svg"))).toString("base64");

const { wav, seconds } = await makeFixture(await mkdtemp(path.join(os.tmpdir(), "stillmic-")));
const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  enableExtensions: [path.join(root, "extension")],
  args: [
    "--no-sandbox", // the sandboxed audio service cannot read the fake mic file on macOS
    "--use-fake-device-for-media-stream",
    "--use-fake-ui-for-media-stream",
    `--use-file-for-fake-audio-capture=${wav}`,
    "--autoplay-policy=no-user-gesture-required",
  ],
});

async function extensionId() {
  const server = await startServer(0);
  const p = await browser.newPage();
  await p.goto(`http://localhost:${server.address().port}/open/`);
  const id = await p.evaluate(async () => {
    for (let i = 0; i < 50 && !(window.__hushmic && window.__hushmic.config); i++) await new Promise((r) => setTimeout(r, 100));
    return new URL(window.__hushmic.config.workletUrls.wasm).host;
  });
  await p.close();
  server.close();
  return id;
}

async function shoot(page, selector) {
  const el = selector ? await page.$(selector) : page;
  return "data:image/png;base64," + (await el.screenshot({ encoding: "base64", ...(selector ? {} : { fullPage: true }) }));
}

async function compose(file, width, height, html) {
  const p = await browser.newPage();
  await p.setViewport({ width, height, deviceScaleFactor: 1 });
  await p.setContent(`<!doctype html><html><head><style>
    body{margin:0;width:${width}px;height:${height}px;overflow:hidden;font-family:system-ui,-apple-system,sans-serif;
      background:linear-gradient(160deg,#eef4fb,#dfe9f5);color:#13243b;display:flex;align-items:center;}
    .shot{border-radius:12px;box-shadow:0 18px 50px rgba(19,36,59,.22);background:#fff;display:block}
    h1{font-size:52px;line-height:1.1;margin:0 0 18px;letter-spacing:-.02em} p{font-size:24px;line-height:1.4;margin:0 0 14px;color:#33465f}
    .brand{display:flex;align-items:center;gap:14px;font-size:30px;font-weight:600;margin-bottom:34px}
  </style></head><body>${html}</body></html>`);
  await p.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  await p.screenshot({ path: path.join(outDir, file) });
  await p.close();
  console.log("wrote assets/store/" + file);
}

try {
  const id = await extensionId();

  // 1. Popup with HD running on a call.
  const popup = await browser.newPage();
  await popup.setViewport({ width: 320, height: 470, deviceScaleFactor: 2 });
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await new Promise((r) => setTimeout(r, 1000)); // let popup.js finish loading settings
  await popup.evaluate(() => {
    // Freeze the live panel: popup.js polls the active tab and would replace it.
    const render = showLive;
    window.showLive = () => {};
    window.statusText = () => "";
    document.getElementById("host").textContent = "app.zoom.us";
    document.getElementById("site").checked = true;
    document.getElementById("mode").value = "hd";
    render(
      { engine: "dfn3", latencyMs: 40, contextLatencyMs: 5.3, totalLatencyMs: 45.3, cpuPct: 19, maxProcessMs: 2, clock: "date", inDb: -36, outDb: -66, reductionDb: 40 },
      [],
    );
  });
  const popupImg = await shoot(popup, null);
  await popup.close();

  // 2. Mic check on the fixture.
  const check = await browser.newPage();
  await check.setViewport({ width: 680, height: 900, deviceScaleFactor: 2 });
  await check.goto(`chrome-extension://${id}/check.html?auto=1&seconds=${Math.ceil(seconds) + 1}`);
  await check.waitForFunction(() => window.__checkResult, { timeout: 90000 });
  const r = await check.evaluate(() => window.__checkResult);
  if (!r.ok) throw new Error("mic check failed: " + r.error);
  const checkImg = await shoot(check, null);
  await check.close();

  const brand = `<div class="brand"><img src="${icon}" width="56" height="56">StillMic</div>`;
  await compose(
    "screenshot-1-popup.png",
    1280,
    800,
    `<div style="padding:0 90px;flex:1">${brand}<h1>Quiet calls,<br>in any browser tab.</h1>
     <p>Removes keyboard, fan and background noise from your mic on Meet, Zoom, Teams, Discord and more.</p>
     <p>Runs on your computer. Your audio never leaves the browser.</p></div>
     <img class="shot" src="${popupImg}" style="height:600px;margin-right:110px">`,
  );
  await compose(
    "screenshot-2-mic-check.png",
    1280,
    800,
    `<div style="padding:0 70px 0 90px;width:470px">${brand}<h1>Hear the difference.</h1>
     <p>Mic check records you once and plays it back through every engine side by side.</p>
     <p>Standard (RNNoise) or HD (DeepFilterNet3), open source.</p></div>
     <img class="shot" src="${checkImg}" style="width:620px;height:720px;object-fit:cover;object-position:top">`,
  );
  await compose(
    "promo-small-440x280.png",
    440,
    280,
    `<div style="width:100%;text-align:center"><img src="${icon}" width="104" height="104">
     <div style="font-size:38px;font-weight:700;margin-top:10px">StillMic</div>
     <div style="font-size:18px;color:#33465f;margin-top:4px">Noise cancellation for web calls</div></div>`,
  );
} finally {
  await browser.close();
}
