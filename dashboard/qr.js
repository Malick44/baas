// QR Model 2, byte mode, error correction M. Provisioning stays in the browser.
// Standard data codewords, block count, and correction codewords per block by version.
const layouts = [
  [16,1,10],[28,1,16],[44,1,26],[64,2,18],[86,2,24],[108,4,16],[124,4,18],[154,4,22],
  [182,5,22],[216,5,26],[254,5,30],[290,8,22],[334,9,22],[365,9,24],[415,10,24],[453,10,28],
  [507,11,28],[563,13,26],[627,14,26],[669,16,26],[714,17,26],[782,17,28],[860,18,28],[914,20,28],
  [1000,21,28],[1062,23,28],[1128,25,28],[1193,26,28],[1267,28,28],[1373,29,28],[1455,31,28],[1541,33,28],
  [1631,35,28],[1725,37,28],[1812,38,28],[1914,40,28],[1992,43,28],[2102,45,28],[2216,47,28],[2334,49,28],
];

function multiply(a, b) {
  let p = 0;
  while (b) {
    if (b & 1) p ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
    b >>= 1;
  }
  return p;
}

function encode(bytes, version) {
  const [capacity, count, degree] = layouts[version - 1];
  // The count ends on a half byte. The four remaining bits after the message terminate it.
  const data = version < 10 ? [0x40 | bytes.length >> 4] : [0x40 | bytes.length >> 12, (bytes.length >> 4) & 255];
  let carry = bytes.length << 4 & 255;
  for (const byte of bytes) {
    data.push(carry | byte >> 4);
    carry = byte << 4 & 255;
  }
  data.push(carry);
  for (let pad = 0; data.length < capacity; pad++) data.push(pad % 2 ? 17 : 236);

  // Reed-Solomon generator over GF(256), then divide each block by it.
  const generator = [1];
  for (let i = 0, root = 1; i < degree; i++, root = multiply(root, 2)) {
    generator.push(0);
    for (let j = generator.length - 1; j > 0; j--) generator[j] ^= multiply(root, generator[j-1]);
  }
  const blocks = [], parity = [];
  for (let i = 0; i < count; i++) {
    const length = Math.floor(capacity / count) + Number(i >= count - capacity % count);
    const block = data.splice(0, length);
    const work = block.concat(Array(degree).fill(0));
    for (let j = 0; j < length; j++)
      for (let k = 1; k <= degree; k++) work[j+k] ^= multiply(work[j], generator[k]);
    blocks.push(block);
    parity.push(work.slice(length));
  }
  const result = [];
  for (const group of [blocks, parity])
    for (let j = 0; j < group.at(-1).length; j++)
      for (const block of group) if (j < block.length) result.push(block[j]);
  return result;
}

function bch(value, width, polynomial) {
  let remainder = value << width;
  for (let i = 31 - Math.clz32(remainder); i >= width; i--)
    if (remainder & (1 << i)) remainder ^= polynomial << (i - width);
  return (value << width) | remainder;
}

const masks = [
  (x,y) => (x+y)%2, (_,y) => y%2, x => x%3, (x,y) => (x+y)%3,
  (x,y) => (Math.floor(y/2)+Math.floor(x/3))%2, (x,y) => x*y%2+x*y%3,
  (x,y) => (x*y%2+x*y%3)%2, (x,y) => ((x+y)%2+x*y%3)%2,
];

function matrix(version, codewords, mask) {
  const n = 17 + 4 * version;
  const rows = Array.from({ length: n }, () => Array(n).fill(null));
  function square(x, y, radius, white) {
    for (let j = -radius; j <= radius; j++) for (let i = -radius; i <= radius; i++) {
      const d = Math.max(Math.abs(i), Math.abs(j));
      if (rows[y+j]?.[x+i] !== undefined) rows[y+j][x+i] = Number(d !== white && d !== 4);
    }
  }
  square(3,3,4,2);
  square(n-4,3,4,2);
  square(3,n-4,4,2);
  if (version > 1) {
    const count = 2 + Math.floor(version/7);
    const step = version === 32 ? 26 : 2 * Math.ceil((n-13)/(2*count-2));
    const centers = [6, ...Array.from({ length: count-1 }, (_,i) => n-7-i*step)];
    for (const y of centers) for (const x of centers) if (rows[y][x] === null) square(x,y,2,1);
  }
  for (let i = 8; i < n-8; i++) rows[6][i] = rows[i][6] ??= 1-i%2;
  if (version >= 7) {
    const info = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const a = n-11+i%3, b = Math.floor(i/3);
      rows[a][b] = rows[b][a] = info >> i & 1;
    }
  }
  const format = bch(mask, 10, 0x537) ^ 0x5412;
  for (let i = 0; i < 15; i++) {
    const bit = format >> i & 1;
    rows[i < 6 ? i : i < 8 ? i+1 : n-15+i][8] = bit;
    rows[8][i < 8 ? n-1-i : i === 8 ? 7 : 14-i] = bit;
  }
  rows[n-8][8] = 1;
  let pos = 0, up = true;
  for (let right = n-1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < n; i++) {
      const y = up ? n-1-i : i;
      for (const x of [right, right-1]) if (rows[y][x] === null) {
        rows[y][x] = (codewords[pos >> 3] >> (7-pos%8) & 1) ^ Number(masks[mask](x,y) === 0);
        pos++;
      }
    }
    up = !up;
  }
  return rows;
}

function penalty(rows) {
  let score = 0, dark = 0;
  for (let i = 0; i < rows.length; i++) {
    for (const line of [rows[i], rows.map(r => r[i])]) {
      const bits = line.join("");
      for (const run of bits.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
      score += 40 * (bits.match(/(?=00001011101|10111010000)/g)?.length ?? 0);
    }
    rows[i].forEach((bit, x) => {
      dark += bit;
      if (i && x && bit === rows[i-1][x] && bit === rows[i][x-1] && bit === rows[i-1][x-1]) score += 3;
    });
  }
  return score + 10 * Math.floor(Math.abs(20 * dark / rows.length ** 2 - 10));
}

export function qrMatrix(text) {
  const bytes = new TextEncoder().encode(text);
  const version = 1 + layouts.findIndex(([size], i) => bytes.length + (i < 9 ? 2 : 3) <= size);
  if (!version) throw new RangeError("QR capacity exceeded");
  const words = encode(bytes, version);
  let best, score = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = matrix(version, words, mask);
    const value = penalty(candidate);
    if (value < score) { score = value; best = candidate; }
  }
  return best;
}

export function enrollmentQr(uri) {
  if (!uri.startsWith("otpauth://totp/")) throw new Error("Unsupported authenticator link");
  const rows = qrMatrix(uri);
  const canvas = document.createElement("canvas");
  const scale = 6;
  canvas.width = canvas.height = (rows.length + 8) * scale;
  canvas.id = "mfa-qr";
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "Scan with your authenticator app to add this account");
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "black";
  rows.forEach((row,y) => row.forEach((bit,x) => {
    if (bit) ctx.fillRect((x+4)*scale, (y+4)*scale, scale, scale);
  }));
  return canvas;
}
