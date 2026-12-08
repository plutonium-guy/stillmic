// Local test server. Serves the same mic test page under different
// Content-Security-Policy profiles, to check which worklet loading strategy
// survives each one.
//
//   /open/       no CSP
//   /strict/     script-src 'self'
//   /nonce/      Google-style strict CSP: nonce + 'strict-dynamic'
//   /teams/      copy of Teams web (v2) script policy: nonce, no eval -> no WebAssembly
//   /meet/       copy of Google Meet's policies, including Trusted Types
//
// Policies were copied from the live sites' response headers (Dec 2026).
//
// Usage: node test/server.mjs [port]

import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const NONCE = "hushmic-test-nonce";

export const PROFILES = {
  open: null,
  strict: "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'",
  nonce: `script-src 'nonce-${NONCE}' 'strict-dynamic' 'unsafe-eval' 'report-sample'; object-src 'none'; base-uri 'self'`,
  // Enforced policy of teams.microsoft.com/v2 (host allowlists trimmed): no
  // eval -> no WebAssembly, plus Trusted Types.
  teams: `default-src 'none'; script-src 'nonce-${NONCE}' 'report-sample'; worker-src 'self' blob:; require-trusted-types-for 'script'; trusted-types dompurify`,
  meet: [
    `script-src 'report-sample' 'nonce-${NONCE}' 'unsafe-inline' 'unsafe-eval' 'strict-dynamic' https: http:;object-src 'none';base-uri 'self'`,
    `require-trusted-types-for 'script'`,
  ],
};

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const [, profile, file] = url.pathname.split("/");

  if (!(profile in PROFILES)) {
    res.writeHead(404).end("unknown profile");
    return;
  }
  const headers = {};
  if (PROFILES[profile]) headers["Content-Security-Policy"] = PROFILES[profile];

  if (!file || file === "index.html") {
    const html = (await readFile(path.join(here, "pages/index.html"), "utf8")).replaceAll("__NONCE__", NONCE);
    res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(html);
    return;
  }
  if (file === "page.js") {
    const js = await readFile(path.join(here, "pages/page.js"));
    res.writeHead(200, { ...headers, "Content-Type": "text/javascript" }).end(js);
    return;
  }
  res.writeHead(404).end("not found");
}

export function startServer(port = 0) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      handle(req, res).catch((err) => res.writeHead(500).end(String(err)));
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] || 8787);
  await startServer(port);
  console.log(`StillMic test pages:`);
  for (const p of Object.keys(PROFILES)) console.log(`  http://localhost:${port}/${p}/`);
}
