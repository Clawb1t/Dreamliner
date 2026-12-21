import sharp from "sharp";

/** Test helper: draws a real QR code (version 4, error correction L, up to 78 characters) as a PNG. */
export async function drawQr(text: string, scale: number): Promise<Buffer> {
  const SIZE = 33;
  const DATA = 80;
  const EC = 20;
  const bytes = [...Buffer.from(text, "latin1")];
  if (bytes.length > 78) throw new Error("too long for this helper");

  // Byte mode, length, data, terminator, then the standard padding.
  let bits = "0100" + bytes.length.toString(2).padStart(8, "0") + bytes.map((b) => b.toString(2).padStart(8, "0")).join("") + "0000";
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, "0");
  const data = bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)).slice(0, DATA);
  for (let i = 0; data.length < DATA; i++) data.push(i % 2 ? 0x11 : 0xec);

  // Reed-Solomon error correction over GF(256).
  const exp = new Array<number>(512);
  const log = new Array<number>(256);
  for (let i = 0, x = 1; i < 255; i++) {
    exp[i] = exp[i + 255] = x;
    log[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  const mul = (a: number, b: number) => (a && b ? exp[log[a]! + log[b]!]! : 0);
  let generator = [1];
  for (let i = 0; i < EC; i++) {
    const next = new Array<number>(generator.length + 1).fill(0);
    generator.forEach((g, j) => {
      next[j]! ^= g;
      next[j + 1]! ^= mul(g, exp[i]!);
    });
    generator = next;
  }
  const remainder = [...data, ...new Array<number>(EC).fill(0)];
  for (let i = 0; i < DATA; i++) {
    const factor = remainder[i]!;
    generator.forEach((g, j) => (remainder[i + j]! ^= mul(g, factor)));
  }
  const stream = [...data, ...remainder.slice(DATA)].map((b) => b.toString(2).padStart(8, "0")).join("") + "0000000";

  const grid: (0 | 1 | null)[][] = Array.from({ length: SIZE }, () => new Array<0 | 1 | null>(SIZE).fill(null));
  const set = (r: number, c: number, on: boolean) => {
    if (r >= 0 && c >= 0 && r < SIZE && c < SIZE) grid[r]![c] = on ? 1 : 0;
  };
  for (const [r0, c0] of [[0, 0], [0, SIZE - 7], [SIZE - 7, 0]] as const) {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      set(r0 + r, c0 + c, ring <= 3 && ring !== 2);
    }
  }
  for (let r = -2; r <= 2; r++) for (let c = -2; c <= 2; c++) set(26 + r, 26 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
  for (let i = 8; i < SIZE - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Format bits for level L with mask 0, twice, plus the fixed dark module.
  const format = "111011111000100";
  const near = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]] as const;
  [...format].forEach((bit, i) => {
    set(near[i]![0], near[i]![1], bit === "1");
    if (i < 7) set(SIZE - 1 - i, 8, bit === "1");
    else set(8, SIZE - 15 + i, bit === "1");
  });
  set(SIZE - 8, 8, true);

  let at = 0;
  for (let right = SIZE - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right -= 1;
    for (let i = 0; i < SIZE; i++) {
      const r = up ? SIZE - 1 - i : i;
      for (const c of [right, right - 1]) {
        if (grid[r]![c] !== null) continue;
        const bit = stream[at++] === "1";
        grid[r]![c] = bit !== ((r + c) % 2 === 0) ? 1 : 0;
      }
    }
  }

  const QUIET = 4;
  const side = SIZE + QUIET * 2;
  const pixels = Buffer.alloc(side * side, 255);
  grid.forEach((row, r) => row.forEach((on, c) => on && (pixels[(r + QUIET) * side + c + QUIET] = 0)));
  return sharp(pixels, { raw: { width: side, height: side, channels: 1 } })
    .resize(side * scale, side * scale, { kernel: "nearest" })
    .png()
    .toBuffer();
}
