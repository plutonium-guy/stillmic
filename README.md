# StillMic

<img src="assets/icon.svg" width="64" alt="StillMic icon">

Open-source, on-device microphone noise suppression for web calls (Google Meet,
Teams web, Zoom web, Jitsi, …). A browser extension: audio never leaves your
machine, no account, no minute limits.

**Status:** two denoisers work end to end in automated Chrome tests:
RNNoise ("Standard") and DeepFilterNet3 ("HD"). The tests include pages that
copy the real Meet and Teams security policies. Not yet checked by hand on the
live call sites.

## How it works

```
page calls getUserMedia({audio})
  └─ hook.js (MAIN world, document_start) wraps MediaDevices.prototype.getUserMedia
       real mic (browser noiseSuppression off) → AudioContext @48k
       → AudioWorkletNode "hushmic-processor"
            480-sample frames → RNNoise or DeepFilterNet3
       → MediaStreamDestination → processed track returned to the page
```

| Path | What |
|---|---|
| `dsp/` | Rust crate: RNNoise via [`nnnoiseless`](https://crates.io/crates/nnnoiseless) (`hm_denoiser_*`); DeepFilterNet3 via upstream [libDF](https://github.com/Rikorose/DeepFilterNet) + tract behind feature `dfn3` (`hm_dfn3_*`); unit tests; `examples/bench.rs` quality/speed probe |
| `worklet/processor.js` | Worklet **template**: frame FIFO, modes, meters |
| `scripts/build.mjs` | Builds `dsp/` and generates both worklets |
| `extension/src/worklet.js` | *generated* – DSP as base64 WebAssembly (522 KB) |
| `extension/src/worklet-js.js` | *generated* – same DSP via wasm2js (2 MB), for pages that block WebAssembly |
| `extension/dsp/hushmic-hd.wasm` | *generated* – DSP + DeepFilterNet3 model (18 MB), loaded only in HD mode |
| `extension/src/hook.js` | getUserMedia wrapper, picks worklet build + loading strategy, track disguise |
| `extension/src/bridge.js` | Settings (`chrome.storage`), per-site toggle, status relay |
| `extension/popup.*` | Per-site toggle, mode, sliders, live meter, diagnostics |
| `extension/check.*` | **Mic check** page: record once through every engine, A/B playback |

Modes:

| Mode | Engine | Added delay | CPU (Apple Silicon, in Chrome) | Notes |
|---|---|---|---|---|
| `hd` | DeepFilterNet3 | 40 ms | ~17–21% of one core | Best speech quality. Needs WebAssembly. ~0.33 s model init on the audio thread (one short mic gap). RNNoise covers while it loads. |
| `denoise` (default) | RNNoise | 20 ms | ~1% | Small, works on every site (wasm or JS build) |
| `gate` | RMS noise gate | 10 ms | ~0% | Manual threshold |
| `bypass` | none | 10 ms | 0% | |

Delay = the worklet's 480-sample frame buffer (10 ms) plus the engine's own
algorithmic delay (RNNoise 10 ms, DeepFilterNet3 30 ms; measured by
cross-correlation in `dsp/examples/bench.rs`). The AudioContext adds about
5 ms of its own buffering on top.

The HD wasm is not embedded in the worklet. `bridge.js` fetches it from the
extension (page CSP does not apply there) and hands the bytes to the page with
`window.postMessage`. `hook.js` then posts them into the worklet. Switching
modes works mid-call.

### Live meter (popup)

While a call is running, the popup polls the tab ~3×/s and shows:

- **Engine** actually processing (e.g. HD falls back to RNNoise while loading)
- **Delay**: processor delay + AudioContext base latency
- **CPU**: share of real time spent processing, averaged over 2 s, plus the
  worst single frame of the last 5 s against the 10 ms budget. Green/amber/red;
  red suggests switching to Standard.
- **Mic in / Sent** levels and **Removed**: energy removed over the last 2 s.

The worklet scope has no `performance.now()`, so timing uses `Date.now()`
(1 ms resolution). That is why CPU is averaged over 2 s and shown with "≈".

### Content-Security-Policy handling

A page's CSP also applies inside its AudioWorklets. Two problems, two answers:

1. **Loading the worklet.** Tried in order: `chrome-extension://` URL → blob
   URL → data URL → `ScriptProcessorNode` pass-through. The extension URL has
   worked under every policy tested so far.
2. **WebAssembly blocked** (no `'wasm-unsafe-eval'` / `'unsafe-eval'`, e.g.
   Teams web). `hook.js` test-compiles an 8-byte module in the page. If that
   throws, it loads `worklet-js.js`, the wasm2js build. Its output is
   bit-identical to the wasm build and ~20× slower: about 1.7 ms per 10 ms
   frame on Apple Silicon.

If everything fails, the page gets the raw mic. A call never breaks.

## Build & load

Needs Rust with the `wasm32-unknown-unknown` target, and Node 20+.

```sh
npm install
npm run build
```

Then open `chrome://extensions`, turn on Developer mode, click **Load unpacked**
and pick `extension/`.

Store build: `npm run package` writes `dist/stillmic-<version>.zip` with the
debug URL overrides removed. Publishing steps and listing text:
[docs/chrome-web-store.md](docs/chrome-web-store.md). Privacy policy:
[PRIVACY.md](PRIVACY.md).

## Tests

```sh
npx puppeteer browsers install chrome   # once
npm test               # all: Rust unit tests, build, e2e, processing
npm run test:dsp       # Rust unit tests
npm run test:e2e       # CSP matrix: loading strategy × page policy
npm run test:processing  # speech + noise through each mode (macOS: uses `say`)
npm run test:meter     # live meter reaches the popup; screenshots the popup
npm run test:check     # Mic check page records all engines (macOS: uses `say`)
npm run test:package   # store zip: still processes audio, ignores debug URL params
npm run test:real-sites  # live public pages of Meet/Teams/Zoom/Jitsi/Discord/Whereby (network; not in `npm test`)
npm run serve          # manual test pages: http://localhost:8787/{open,strict,nonce,teams,meet}/
```

Debug-only URL params (used by the tests; stripped from the store build by
`npm run package`, checked by `npm run test:package`):
`hushmic_force=<strategy>`, `hushmic_mode=hd|denoise|gate|bypass`,
`hushmic_dsp=wasm|js`. Test page params: `auto=1`, `raw=1`, `windows=N`, `waitfor=hd`.

## Mic check

Popup → **Mic check** opens `check.html`. It records the mic once (same
constraints as a call: echo cancellation and auto-gain on, browser noise
suppression off) through Original / Standard / HD in parallel, then offers
playback of each. Recordings stay in the tab.

`manifest.json` adds `'wasm-unsafe-eval'` to the extension-page CSP. The MV3
default blocks WebAssembly on extension pages, worklets included.

With the speech + noise fixture (3 runs), the background in pauses dropped by
29–31 dB with Standard and 39–40 dB with HD.

## Real sites

`npm run test:real-sites` opens the live sites signed out, with a fake mic,
and calls `getUserMedia` from the page.

| Site | Page actually tested | Policy | Build | HD |
|---|---|---|---|---|
| Zoom web client | app.zoom.us | wasm allowed | wasm | ✅ DeepFilterNet3 |
| Jitsi Meet | meet.jit.si | none | wasm | ✅ |
| Discord | discord.com | wasm allowed | wasm | ✅ |
| Whereby | whereby.com | none | wasm | ✅ |
| Google Meet | redirects to accounts.google.com sign-in | no wasm + Trusted Types | js | falls back (correct) |
| Teams | redirects to login.microsoftonline.com | – | – | not representative |

Meet and Teams need a signed-in, human test: [docs/real-call-checklist.md](docs/real-call-checklist.md).
From response headers:
- Meet's meeting page allows `'unsafe-eval'` → expect wasm and HD.
- Teams v2 enforces a policy without eval and with Trusted Types → expect the
  JS build of Standard and no HD. The local `teams` test profile now copies
  this policy, Trusted Types included.

## Results (Chrome for Testing 158, Apple Silicon)

**CSP matrix:** auto mode and HD pass on all profiles.

| Profile | Worklet loads via | DSP build | HD |
|---|---|---|---|
| none | extension URL | wasm | DeepFilterNet3 |
| `script-src 'self'` | extension URL | js | falls back to RNNoise |
| nonce + `'strict-dynamic'` + `'unsafe-eval'` | extension URL | wasm | DeepFilterNet3 |
| Teams v2 copy (nonce, no eval) | extension URL | js | falls back to RNNoise |
| Meet copy (incl. Trusted Types) | extension URL | wasm | DeepFilterNet3 |

**Processing** (fake mic: speech from `say` mixed with -40 dBFS pink noise):

| Mode | Speech peak | Noise floor | Max frame time |
|---|---|---|---|
| bypass | -19.4 dB | -42.6 dB | 0 ms |
| denoise (wasm) | -20.3 dB | -85.6 dB | 1 ms |
| denoise (js) | -20.1 dB | -85.5 dB | 2 ms |
| hd (DeepFilterNet3) | -19.4 dB | -68.4 dB | 2 ms |

**Speech quality** (native, `dsp/examples/bench.rs`, same fixture). SI-SDR is
the standard denoiser score: higher means cleaner speech.

| | SI-SDR | Level during pauses | Time per 10 ms frame (native / wasm in Node) |
|---|---|---|---|
| noisy input | 13.7 dB | -40.1 dB | – |
| RNNoise | 13.7 dB | -68.8 dB | 0.06 / 0.09 ms |
| DeepFilterNet3 | **20.3 dB** | -56.4 dB | 0.74 / 1.3 ms |

RNNoise mostly silences the pauses. DeepFilterNet3 also removes noise *under*
the speech, which is what people on the call actually hear. Our DeepFilterNet3
output matches upstream's own `deep-filter` CLI on the same file (20.3 dB).

Note: libDF's library defaults (stage thresholds -10/30/20 dB) score only
5.6 dB. We use the CLI's -15/35/35, which reproduces upstream's result.

### Known limits

- RNNoise is weak on loud broadband noise. Measured on synthetic stationary
  noise, reduction varies a lot with level: 1–22 dB on white noise, 5–46 dB on
  pink.
- HD needs WebAssembly, so Teams web stays on RNNoise. wasm2js would be about
  20× too slow for DeepFilterNet3.
- HD mutes the mic for about 0.33 s while the model is created on the audio
  thread: at call start, or when switching to HD.
- The HD wasm is 18 MB and makes up most of the extension's size. wasm-opt
  only saves about 1 MB. Dropping tract's ONNX loader (pre-converted model)
  would be the real fix.
- tract is pinned to 0.21.4 in `dsp/Cargo.toml`: newer 0.21.x moved to
  ndarray 0.16, which breaks libDF.
- The JS build's speed was only measured on Apple Silicon. Slow laptops need checking.
- The gate's default threshold (-50 dB) sits below typical room noise. It needs
  auto-calibration or should stay a manual option.
- The popup only reads status from the tab's top frame. A call running inside
  an iframe still gets processed, but shows no live data.

### GTCRN ("Lite"): tried, not shipped

[GTCRN](https://github.com/Xiaobin-Rong/gtcrn) (MIT, ~48K params) was meant as
a cheaper model for weak machines. `dsp/src/gtcrn.rs` ports its streaming ONNX
model (16 kHz STFT core + 48↔16 kHz resampling). The port is verified: it
matches upstream's own streaming output at SI-SDR 48.4 dB
(`cargo test --features gtcrn`).

It is not built into the extension because tract runs this model slowly:
**10 ms per 16 ms hop natively**, about 13× DeepFilterNet3's cost per second
of audio, despite being ~10× smaller. `cargo run --release --features gtcrn
--example gtcrn_profile` shows where the time goes:

| Op | Share of run time |
|---|---|
| ScatterNd (cache updates) | 63% |
| Scan (GRUs) | 13% |
| Gather | 11% |
| matmuls | 11% |

Making it a real "Lite" mode would need either a hand-written implementation
or a different runtime. Until then, RNNoise is the light option.

## Next

1. Signed-in calls on Meet / Teams / Zoom: [docs/real-call-checklist.md](docs/real-call-checklist.md).
2. Denoise incoming audio (`RTCPeerConnection` `ontrack`).
3. Chrome Web Store submission: [docs/chrome-web-store.md](docs/chrome-web-store.md).
4. Optional: faster "Lite" model (see GTCRN above).

## License

[MIT](LICENSE). Bundled third-party code and models keep their own licenses:
RNNoise via [nnnoiseless](https://github.com/jneem/nnnoiseless) (BSD-3-Clause),
[DeepFilterNet](https://github.com/Rikorose/DeepFilterNet) (MIT / Apache-2.0),
GTCRN model (MIT, see [dsp/models/README.md](dsp/models/README.md)).
