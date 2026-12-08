// Shared test fixture: speech (macOS `say`) over pink noise, 48 kHz mono WAV.
//   1 s noise | speech + noise | 1 s noise
// Used as Chrome's fake microphone (--use-file-for-fake-audio-capture).

import path from "node:path";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

export const RATE = 48000;
export const NOISE_DBFS = -40;
export const SPEECH_PEAK_DBFS = -20; // RMS of the loudest 50 ms of speech

function readWavMono16(buf) {
  let off = 12;
  let fmt = null;
  while (off < buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === "fmt ") fmt = { channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12) };
    if (id === "data") {
      const n = size / 2 / fmt.channels;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(off + 8 + i * 2 * fmt.channels) / 32768;
      return { samples: out, rate: fmt.rate };
    }
    off += 8 + size + (size & 1);
  }
  throw new Error("no data chunk");
}

function encodeWav(samples) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function pinkNoise(n, rmsDb) {
  const out = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  let seed = 7;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const w = (seed / 4294967296) * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
  }
  const rms = Math.sqrt(out.reduce((s, v) => s + v * v, 0) / n);
  const k = 10 ** (rmsDb / 20) / rms;
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}

function peakWindowRms(x, win) {
  let best = 0;
  for (let i = 0; i + win <= x.length; i += win) {
    let s = 0;
    for (let j = i; j < i + win; j++) s += x[j] * x[j];
    best = Math.max(best, Math.sqrt(s / win));
  }
  return best;
}

export async function makeFixture(dir) {
  const aiff = path.join(dir, "speech.wav");
  execFileSync("say", [
    "-o", aiff,
    "--file-format=WAVE",
    `--data-format=LEI16@${RATE}`,
    "Hello, this is a quick microphone test. The quick brown fox jumps over the lazy dog.",
  ]);
  const { samples: speech, rate } = readWavMono16(await readFile(aiff));
  if (rate !== RATE) throw new Error(`say produced ${rate} Hz`);
  const k = 10 ** (SPEECH_PEAK_DBFS / 20) / peakWindowRms(speech, RATE / 20);
  const total = RATE + speech.length + RATE;
  const mix = pinkNoise(total, NOISE_DBFS);
  for (let i = 0; i < speech.length; i++) mix[RATE + i] += speech[i] * k;
  const wav = path.join(dir, "speech-noise.wav");
  await writeFile(wav, encodeWav(mix));
  return { wav, seconds: total / RATE };
}

