# Publishing to the Chrome Web Store

## Build the upload

```sh
npm run build
npm run package          # dist/stillmic-<version>.zip, debug URL overrides removed
node test/package.mjs    # optional: checks the store build works and ignores the overrides
node scripts/store-assets.mjs   # regenerates assets/store/*.png (macOS)
```

Bump `version` in `extension/manifest.json` for every new upload.

## One-time setup

1. Go to https://chrome.google.com/webstore/devconsole and sign in.
2. Pay the one-time US$5 registration fee and verify your contact email.

## Upload

1. **New item** → upload `dist/stillmic-<version>.zip`.
2. Fill in the tabs below, then **Submit for review**. Reviews usually take a
   few days; broad host access can make it longer.

### Store listing

- **Name:** StillMic
- **Summary** (≤132 chars):
  Open-source noise cancellation for web calls. Removes background noise from your mic, on your computer. Works on Meet, Zoom, Teams.
- **Category:** Communication (or Productivity)
- **Language:** English
- **Icon:** taken from the package (128 px)
- **Screenshots:** `assets/store/screenshot-1-popup.png`, `assets/store/screenshot-2-mic-check.png`
- **Small promo tile:** `assets/store/promo-small-440x280.png`
- **Homepage / support URL:** https://github.com/plutonium-guy/stillmic
- **Description:**

```
StillMic removes keyboard clicks, fans, traffic and other background noise from your microphone in web calls, so people hear your voice and not your room.

• Works where you call: Google Meet, Zoom (web), Microsoft Teams (web), Discord, Jitsi, Whereby and other sites that use your mic.
• Private by design: all processing happens on your computer. Your audio never leaves the browser. No account, no tracking.
• Two engines:
  – Standard (RNNoise): light, works on every site, adds 20 ms delay.
  – HD (DeepFilterNet3): best quality on sites that allow it, adds 40 ms delay.
• Mic check: record yourself once and hear the original, Standard and HD side by side.
• Live meter: see how much noise is removed, the delay, and the CPU use.
• Turn it off per site with one click.
• Open source (MIT): https://github.com/plutonium-guy/stillmic

Tip: turn off the call site's own noise suppression if it has one, so two suppressors don't stack. StillMic already turns off the browser's built-in one.
```

### Privacy practices

- **Single purpose:**
  Removes background noise from the user's microphone during web calls.
- **Permission justifications:**
  - *storage:* Saves the user's settings (on/off, mode, sliders, sites turned off).
  - *activeTab:* Lets the popup show the current site's name and the live noise meter for that tab.
  - *Host permissions (content scripts on all sites):* Call websites request the microphone with getUserMedia; StillMic must run on those pages to process that audio stream before the site receives it. Users call from many different sites, so it cannot be limited to a fixed list. It reads and changes nothing else on the page.
- **Remote code:** No. All code, including the WebAssembly models, is in the package.
- **Data usage:** tick nothing. StillMic collects no user data.
  Certify the three disclosures (no selling, no unrelated use, no creditworthiness).
- **Privacy policy URL:**
  https://github.com/plutonium-guy/stillmic/blob/main/PRIVACY.md

### Distribution

- Visibility: Public (or Unlisted to test with a few people first).
- Regions: all.
