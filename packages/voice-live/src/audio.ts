/** 16-bit PCM in a WAV container, the format the brain's /v1/voice/transcribe accepts as audio/wav. */
export function encodeWav(samples: Int16Array, sampleRate: number, channels: number): Uint8Array {
  const dataBytes = samples.byteLength;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => [...text].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, dataBytes), 44);
  return out;
}

/** The PCM bytes of a WAV file's `data` chunk. `say` writes extra chunks before it, so walk them instead of assuming 44 bytes. */
export function wavPcm(file: Uint8Array): Uint8Array {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const tag = (offset: number) => String.fromCharCode(...file.subarray(offset, offset + 4));
  if (file.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let offset = 12;
  while (offset + 8 <= file.byteLength) {
    const size = view.getUint32(offset + 4, true);
    if (tag(offset) === "data") return file.subarray(offset + 8, Math.min(file.byteLength, offset + 8 + size));
    offset += 8 + size + (size % 2);
  }
  throw new Error("WAV file has no data chunk");
}

/** Written text made fit to read aloud: no markdown marks, bullets, links or code. Same rules as the push-to-talk helper. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "")
    .replace(/[*_`#>|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
