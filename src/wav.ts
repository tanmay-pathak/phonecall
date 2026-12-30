import { decodeMulaw } from "../web/mulaw.js";

// A recording as a WAV file: PCM, 16-bit, 8 kHz, with both sides mixed into one channel.
// Mono, because one side in each ear is unpleasant in headphones.

// Samples in one stored window: 5 seconds.
export const WINDOW = 40_000;
const RATE = 8000;
const HEADER = 44;
const LEVELS = Int16Array.from({ length: 256 }, (_, byte) => decodeMulaw(byte) * 32768);

// `read` returns the audio that each side has in a window. If it throws, the download fails instead of ending early.
export function recordingResponse(name: string, samples: number, request: Headers, read: (index: number) => Uint8Array[]): Response {
  const size = HEADER + samples * 2;
  const etag = `"${name}-${size}"`;
  const headers: Record<string, string> = {
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  const ifRange = request.get("If-Range");
  const range = ifRange === null || ifRange === etag ? parseRange(request.get("Range"), size) : null;
  if (range === "unsatisfiable") return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });

  const { start, end } = range ?? { start: 0, end: size };
  let at = start;
  // Makes one window at a time, and only when the reader wants more.
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const index = Math.floor((at - HEADER) / (WINDOW * 2));
        const part = at < HEADER ? wavHeader(samples) : mix(read(index), Math.min(WINDOW, samples - index * WINDOW));
        const from = at < HEADER ? 0 : HEADER + index * WINDOW * 2;
        const bytes = part.subarray(at - from, end - from);
        controller.enqueue(bytes);
        at += bytes.length;
        if (at >= end) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(source.pipeThrough(new FixedLengthStream(end - start)), {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      "Content-Type": "audio/wav",
      "Content-Length": String(end - start),
      "Content-Disposition": `inline; filename="${name}.wav"`,
      ...(range && { "Content-Range": `bytes ${start}-${end - 1}/${size}` }),
    },
  });
}

// `end` is exclusive. Null means the whole file, which is also the answer to a range that makes no sense or has several parts.
function parseRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const [, first, last] = header?.match(/^bytes=(\d*)-(\d*)$/i) ?? [];
  if (!first && !last) return null;
  if (!first) return Number(last) > 0 ? { start: Math.max(size - Number(last), 0), end: size } : "unsatisfiable";
  const start = Number(first);
  if (last && Number(last) < start) return null;
  if (start >= size) return "unsatisfiable";
  return { start, end: last ? Math.min(Number(last) + 1, size) : size };
}

function wavHeader(samples: number): Uint8Array {
  const bytes = new Uint8Array(HEADER);
  const view = new DataView(bytes.buffer);
  const text = (at: number, s: string) => bytes.set(new TextEncoder().encode(s), at);
  text(0, "RIFF");
  view.setUint32(4, HEADER - 8 + samples * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // channels
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  return bytes;
}

function mix(sides: Uint8Array[], samples: number): Uint8Array {
  const bytes = new Uint8Array(samples * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples; i++) {
    let level = 0;
    for (const side of sides) level += LEVELS[side[i]];
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, level)), true);
  }
  return bytes;
}
