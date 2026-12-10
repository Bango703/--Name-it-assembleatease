#!/usr/bin/env node
// Writes assets/audio/ringback-us.wav: the North American ringing tone
// (440 Hz + 480 Hz, two seconds on, four seconds off), one six-second cycle.
//
// Telnyx plays it on a loop to whoever is already on the line while the other
// phone rings (api/_owner-call.js ringbackStartRequest). Without it that person
// heard nothing between "pick up" and "the other side answered", took the
// silence for a dead call and hung up or pressed Call again (owner, 2026-12-10).
//
// 8 kHz, 16-bit, mono PCM: the telephone rate, so Telnyx plays it unchanged.
// Re-run after changing a constant: node scripts/make-ringback-tone.mjs

import { mkdir, writeFile } from 'node:fs/promises';

export const RATE = 8000;
const ON_SECONDS = 2;
const OFF_SECONDS = 4;
const AMPLITUDE = 0.15; // per tone; the two together peak near -10 dBFS
const FADE_SECONDS = 0.01; // no click at the start and end of each ring

export function ringbackSamples() {
  const total = RATE * (ON_SECONDS + OFF_SECONDS);
  const on = RATE * ON_SECONDS;
  const fade = Math.round(RATE * FADE_SECONDS);
  const samples = new Int16Array(total);
  for (let i = 0; i < on; i += 1) {
    const t = i / RATE;
    const envelope = Math.min(1, i / fade, (on - i) / fade);
    const value = AMPLITUDE * envelope * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t));
    samples[i] = Math.round(value * 32767);
  }
  return samples;
}

export function wavBytes(samples, rate = RATE) {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

if (String(process.argv[1] || '').replace(/\\/g, '/').endsWith('/make-ringback-tone.mjs')) {
  const out = new URL('../assets/audio/ringback-us.wav', import.meta.url);
  await mkdir(new URL('./', out), { recursive: true });
  const bytes = wavBytes(ringbackSamples());
  await writeFile(out, bytes);
  console.log(`wrote assets/audio/ringback-us.wav (${bytes.length} bytes)`);
}
