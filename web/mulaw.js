// Adapted from https://github.com/fiozxr/phonecall (MIT), src/audio.ts at b5f0583.
// G.711 mu-law to samples from -1 to 1.
const TABLE = Float32Array.from({ length: 256 }, (_, byte) => {
  const u = ~byte & 0xff;
  const size = ((((u & 0x0f) << 3) + 0x84) << ((u >> 4) & 0x07)) - 0x84;
  return (u & 0x80 ? -size : size) / 32768;
});

/** @param {number} byte */
export const decodeMulaw = (byte) => TABLE[byte];
