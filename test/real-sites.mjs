// Smoke test on the real call sites (public pages only, no login).
//
// Opens each site with the extension and a fake mic, then calls
// getUserMedia from the page, as the site's own pre-join screen would. That
// exercises our hook under the site's real CSP / Trusted Types / framing.
// It does not join a call: that needs an account and a second person.
//
// Usage: node test/real-sites.mjs [--mode=hd|denoise]

import puppeteer from "puppeteer";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "../extension");
const mode = (process.argv.find((a) => a.startsWith("--mode=")) || "--mode=hd").slice(7);

const SITES = [
  ["Google Meet", "https://meet.google.com/landing"],
  ["Microsoft Teams", "https://teams.microsoft.com/v2/"],
  ["Zoom web client", "https://app.zoom.us/wc/join"],
  ["Jitsi Meet", "https://meet.jit.si/"],
  ["Discord", "https://discord.com/app"],
  ["Whereby", "https://whereby.com/"],
];

// Headless Chrome announces itself; some sites then show an "unsupported
// browser" page with a different CSP. Use a regular desktop Chrome UA.
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const browser = await puppeteer.launch({
  headless: true,
  pipe: true,
  enableExtensions: [extensionPath],
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});

const rows = [];
try {
  for (const [name, url] of SITES) {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    const row = { site: name, testedOn: "", csp: "", hook: "", strategy: "", variant: "", engine: "", hd: "", note: "" };
    try {
      let resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
      // Some sites (Teams) redirect via script after load: wait until the URL
      // has been stable for 3 s, keeping the response of the final document.
      page.on("response", (r) => {
        if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) resp = r;
      });
      let last = page.url();
      for (let stable = 0, i = 0; stable < 3 && i < 20; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        stable = page.url() === last ? stable + 1 : 0;
        last = page.url();
      }
      const cspHeader = (resp && resp.headers()["content-security-policy"]) || "";
      const scriptSrc = (cspHeader.match(/script-src[^;,]*/) || [""])[0];
      row.csp = !cspHeader
        ? "none"
        : /wasm-unsafe-eval|unsafe-eval/.test(scriptSrc)
          ? "wasm ok"
          : scriptSrc
            ? "no wasm"
            : "other";
      if (/require-trusted-types-for/.test(cspHeader)) row.csp += " +TT";

      const r = await page.evaluate(
        async (forcedMode) => {
          const out = { hook: !!window.__hushmic, at: location.host };
          if (!out.hook) return out;
          // Mirror the popup setting for this run (debug override is read from
          // the URL, which we cannot change here, so patch the live config).
          const s = await navigator.mediaDevices.getUserMedia({ audio: true });
          document.dispatchEvent(
            new CustomEvent("hushmic:config", { detail: JSON.stringify({ ...window.__hushmic.config, mode: forcedMode }) }),
          );
          const t0 = Date.now();
          while (Date.now() - t0 < 8000) {
            const h = window.__hushmic;
            const engine = h.meter && h.meter.engine;
            const hdDone = forcedMode !== "hd" || (h.hd && h.hd.state !== "loading");
            if (engine && engine !== "none" && hdDone && (forcedMode !== "hd" || engine === "dfn3" || (h.hd && h.hd.state === "unavailable"))) break;
            await new Promise((ok) => setTimeout(ok, 200));
          }
          const h = window.__hushmic;
          Object.assign(out, {
            strategy: h.strategy,
            variant: h.variant,
            engine: h.meter && h.meter.engine,
            hd: h.hd ? h.hd.state + (h.hd.initMs ? " " + h.hd.initMs + "ms" : "") : "-",
            error: h.error || (h.hd && h.hd.error) || "",
            label: s.getAudioTracks()[0].label,
          });
          s.getTracks().forEach((t) => t.stop());
          return out;
        },
        mode,
      );
      row.hook = r.hook ? "yes" : "NO";
      // Where getUserMedia actually ran (sites may redirect, e.g. to login).
      row.testedOn = r.at;
      Object.assign(row, {
        strategy: r.strategy || "",
        variant: r.variant || "",
        engine: r.engine || "",
        hd: r.hd || "",
        note: (r.error || "").slice(0, 60),
      });
    } catch (err) {
      row.note = String(err.message || err).slice(0, 60);
    }
    rows.push(row);
    await page.close();
  }
} finally {
  await browser.close();
}
console.table(rows);
