# Real-call checklist

What automated tests cannot check: how StillMic sounds to the other person on
real Meet / Teams / Zoom calls, while signed in. About 20 minutes.

## Setup (once)

1. `npm run build`, then in `chrome://extensions` turn on Developer mode,
   **Load unpacked** → `extension/` (or click reload if it is already loaded).
2. Have a second device or person to listen: a phone joined to the same call
   works. Use headphones on the listening side.
3. Have a noise source ready: typing, a fan, music from a speaker, a tap running.

## 1. Mic check (no call needed, 2 minutes)

Popup → **Mic check: hear the difference…** → Record. Talk with noise in the
background, then play Original / Standard / HD.

- [ ] All three versions play
- [ ] Standard and HD are clearly quieter in the pauses than Original
- [ ] Your voice does not sound robotic, muffled or choppy (HD should sound more natural than Standard)

## 2. Per site

Do this on **Google Meet**, **Teams (browser)** and **Zoom web client**
(`app.zoom.us/wc`). Jitsi or Discord if you use them.

Join the call, then open the StillMic popup.

| Check | Meet | Teams | Zoom |
|---|---|---|---|
| Popup "Live" shows an engine (not "No active mic") | | | |
| Diagnostics → Strategy line (expect `extension-url`) | | | |
| Diagnostics → build: `wasm` or `js` (expect Teams = `js`) | | | |
| Mode **HD**: engine shows "HD · DeepFilterNet3" (Teams: falls back to Standard, by design) | | | |
| Listener: noise gone in pauses, voice clear (Standard) | | | |
| Listener: same with HD | | | |
| Listener: no echo, no clicks or dropouts over 2 minutes of talking | | | |
| Switch mode mid-call: audio continues (HD gives one ~0.5 s gap) | | | |
| Mute / unmute in the site's UI still works | | | |
| Leave the call: browser's mic indicator turns off | | | |
| CPU in popup stays green | | | |

Also worth a try:

- [ ] Change the microphone in the site's settings mid-call: audio continues
- [ ] Turn StillMic off for the site in the popup, rejoin: site works normally
- [ ] Same call on a second, slower laptop if you have one: CPU colour with HD?

## What to send back

For anything that fails:
- the site, and which check failed
- the popup's **Diagnostics** text (copy it)
- for sound problems: a Mic check recording, or a note like "HD sounds muffled
  on S sounds", "clicks every few seconds"

## Known, not bugs

- Teams in the browser blocks WebAssembly, so HD is unavailable there. StillMic
  uses the JS build of Standard instead, and the popup says so.
- Switching to HD mutes the mic for about 0.3–0.5 s once while the model loads.
- A call running inside an iframe is processed, but the popup shows no live data.
