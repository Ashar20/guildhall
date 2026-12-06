/**
 * Ordered (Bayer) dithering threshold. The pixel-art castle shades its cube faces with it, and the ASCII scenes use it
 * for their drifting dust: a cell is lit when its value beats the threshold at that position. Flat colours only.
 */

function bayer(n: number): number[][] {
  if (n === 1) return [[0]];
  const h = bayer(n / 2);
  const out: number[][] = Array.from({ length: n }, () => Array<number>(n).fill(0));
  for (let y = 0; y < n / 2; y++) {
    for (let x = 0; x < n / 2; x++) {
      const v = h[y]![x]! * 4;
      out[y]![x] = v;
      out[y]![x + n / 2] = v + 2;
      out[y + n / 2]![x] = v + 3;
      out[y + n / 2]![x + n / 2] = v + 1;
    }
  }
  return out;
}

const B8 = bayer(8);

/** The 8x8 Bayer threshold at (x, y), in (0, 1). */
export const threshold = (x: number, y: number) => (B8[((y % 8) + 8) % 8]![((x % 8) + 8) % 8]! + 0.5) / 64;
