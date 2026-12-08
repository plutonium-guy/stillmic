# StillMic privacy policy

Last updated: 8 December 2026

StillMic is a browser extension that removes background noise from your
microphone during web calls.

## What StillMic does with your audio

- Your microphone audio is processed **only on your computer**, inside your
  browser, by code that ships with the extension (RNNoise and DeepFilterNet3,
  compiled to WebAssembly).
- Audio is **never sent** to StillMic, its developer, or any third party.
  StillMic has no server.
- StillMic does not record or store your audio. The optional **Mic check**
  page records a few seconds so you can play them back; that recording stays
  in the open tab and is deleted when you close it.

## What StillMic stores

Only your settings: whether it is on, the mode (HD, Standard, Gate, Bypass),
the two sliders, and which websites you turned it off for. These are saved
with `chrome.storage.sync`, so Chrome may sync them between your own signed-in
browsers. StillMic cannot read them from anywhere else.

## What StillMic does not do

- No analytics, tracking, cookies, ads, or accounts.
- No collection or sale of personal data, browsing history or website content.
- No network requests except loading its own files from inside the extension.

## Permissions

- **Access to websites:** StillMic must run on the call website (Meet, Zoom,
  Teams, etc.) to process the microphone audio that site asks for. It does not
  read or change anything else on the page.
- **storage:** saves your settings.
- **activeTab:** lets the popup show the current site's name and live meter.

## Contact

Questions or problems: open an issue at
https://github.com/plutonium-guy/stillmic/issues
