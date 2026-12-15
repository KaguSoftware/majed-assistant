/** Seconds of audio in a PCM WAV buffer, read from its fmt and data chunks (not a fixed 44-byte header). */
export function wavSeconds(buf: Uint8Array): number {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
  if (buf.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") byteRate = view.getUint32(offset + 16, true);
    if (id === "data") {
      if (!byteRate) throw new Error("WAV data before fmt chunk");
      // ffmpeg writing to a pipe leaves size 0 or 0xFFFFFFFF: use what is actually there.
      const available = buf.byteLength - (offset + 8);
      const bytes = size === 0 || size > available ? available : size;
      return bytes / byteRate;
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

/** The raw PCM of a 16 kHz mono 16-bit WAV, read from its chunks. Throws for any other format. */
export function wavPcm16k(buf: Uint8Array): Uint8Array {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
  if (buf.byteLength < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let ok = false;
  for (let offset = 12; offset + 8 <= buf.byteLength; ) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt ") ok = view.getUint16(offset + 10, true) === 1 && view.getUint32(offset + 12, true) === 16000 && view.getUint16(offset + 22, true) === 16;
    if (id === "data") {
      if (!ok) throw new Error("WAV is not 16 kHz mono 16-bit PCM");
      const available = buf.byteLength - (offset + 8);
      return buf.subarray(offset + 8, offset + 8 + (size === 0 || size > available ? available : size));
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}
