// utils/qrImage.js
// Gerador de QR Code próprio (byte mode, EC nível M, versões 1-10) + PNG via zlib nativo.
// Sem dependências novas: o pacote `qrcode` está no package.json mas não instalado,
// e um require falhado na inicialização derrubaria o servidor inteiro.
// Validado por decodificação independente (jsQR) na suite de verificação.
const zlib = require('zlib');

// ===== GF(256) =====
const GF_EXP = new Array(512);
const GF_LOG = new Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}
const gfMul = (a, b) => (a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0);

// ===== Tabelas QR (ISO/IEC 18004), nível M =====
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346]; // versões 1-10
const EC_TOTAL_M = [10, 16, 26, 36, 48, 64, 72, 88, 110, 130];
const EC_BLOCKS_M = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= gfMul(poly[j], GF_EXP[i]);
      next[j + 1] ^= poly[j];
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLength) {
  // rsGenerator devolve coeficientes em ordem ascendente; a divisão usa a descendente.
  const genDesc = rsGenerator(ecLength).slice().reverse();
  const res = new Array(ecLength).fill(0);
  for (const byte of data) {
    const factor = byte ^ res.shift();
    res.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecLength; i++) res[i] ^= gfMul(genDesc[i + 1], factor);
    }
  }
  return res;
}

function pickVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    const capBits = (TOTAL_CODEWORDS[v] - EC_TOTAL_M[v - 1]) * 8;
    const needed = 4 + (v >= 10 ? 16 : 8) + byteLength * 8;
    if (needed <= capBits) return v;
  }
  throw new Error('Texto demasiado longo para QR (máximo versão 10)');
}

function buildDataCodewords(bytes, version) {
  const totalDataCw = TOTAL_CODEWORDS[version] - EC_TOTAL_M[version - 1];
  const capacityBits = totalDataCw * 8;
  const bits = [];
  const put = (value, length) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4); // byte mode
  put(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) put(b, 8);
  const term = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out.push(v);
  }
  for (let pad = 0xec; out.length < totalDataCw; pad = pad === 0xec ? 0x11 : 0xec) out.push(pad);
  return out;
}

function interleaveWithEc(dataCw, version) {
  const totalCw = TOTAL_CODEWORDS[version];
  const blocks = EC_BLOCKS_M[version - 1];
  const dataTotal = totalCw - EC_TOTAL_M[version - 1];
  const group2Blocks = totalCw % blocks;
  const group1Blocks = blocks - group2Blocks;
  const dataPerGroup1 = Math.floor(dataTotal / blocks);
  const ecPerBlock = Math.floor(totalCw / blocks) - dataPerGroup1;

  const dcBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxLen = 0;
  for (let b = 0; b < blocks; b++) {
    const size = b < group1Blocks ? dataPerGroup1 : dataPerGroup1 + 1;
    const block = dataCw.slice(offset, offset + size);
    offset += size;
    dcBlocks.push(block);
    ecBlocks.push(rsEncode(block, ecPerBlock));
    maxLen = Math.max(maxLen, size);
  }
  const out = [];
  for (let i = 0; i < maxLen; i++)
    for (let b = 0; b < blocks; b++) if (i < dcBlocks[b].length) out.push(dcBlocks[b][i]);
  for (let i = 0; i < ecPerBlock; i++)
    for (let b = 0; b < blocks; b++) out.push(ecBlocks[b][i]);
  return out;
}

// ===== Matriz =====
function bchDigit(data) {
  let d = 0;
  while (data !== 0) { d++; data >>>= 1; }
  return d;
}

function formatBits(mask) {
  const G15 = (1 << 10) | (1 << 8) | (1 << 5) | (1 << 4) | (1 << 2) | (1 << 1) | 1;
  const G15_MASK = (1 << 14) | (1 << 12) | (1 << 10) | (1 << 4) | (1 << 1);
  const data = mask; // nível M => bits do nível = 0
  let d = data << 10;
  const g = bchDigit(G15);
  while (bchDigit(d) - g >= 0) d ^= G15 << (bchDigit(d) - g);
  return ((data << 10) | d) ^ G15_MASK;
}

function versionBits(version) {
  const G18 = (1 << 12) | (1 << 11) | (1 << 10) | (1 << 9) | (1 << 8) | (1 << 5) | (1 << 2) | 1;
  let d = version << 12;
  const g = bchDigit(G18);
  while (bchDigit(d) - g >= 0) d ^= G18 << (bchDigit(d) - g);
  return (version << 12) | d;
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(m) {
  const size = m.length;
  let score = 0;
  // N1: sequências >= 5 em linhas e colunas
  for (let i = 0; i < size; i++) {
    let runRow = 1;
    let runCol = 1;
    for (let j = 1; j < size; j++) {
      if (m[i][j] === m[i][j - 1]) { runRow++; } else { if (runRow >= 5) score += 3 + (runRow - 5); runRow = 1; }
      if (m[j][i] === m[j - 1][i]) { runCol++; } else { if (runCol >= 5) score += 3 + (runCol - 5); runCol = 1; }
    }
    if (runRow >= 5) score += 3 + (runRow - 5);
    if (runCol >= 5) score += 3 + (runCol - 5);
  }
  // N2: blocos 2x2 da mesma cor
  for (let r = 0; r < size - 1; r++)
    for (let c = 0; c < size - 1; c++)
      if (m[r][c] === m[r][c + 1] && m[r][c] === m[r + 1][c] && m[r][c] === m[r + 1][c + 1]) score += 3;
  // N3: padrão 1011101 com 4 módulos claros antes ou depois
  const patA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matches = (line, idx, pat) => pat.every((v, k) => line[idx + k] === v);
  for (let i = 0; i < size; i++) {
    const row = m[i];
    const col = m.map((r) => r[i]);
    for (let j = 0; j + 11 <= size; j++) {
      if (matches(row, j, patA) || matches(row, j, patB)) score += 40;
      if (matches(col, j, patA) || matches(col, j, patB)) score += 40;
    }
  }
  // N4: proporção de módulos escuros
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  if (k > 0) score += k * 10;
  return score;
}

function qrMatrix(text) {
  const bytes = Array.from(Buffer.from(String(text), 'utf8'));
  const version = pickVersion(bytes.length);
  const codewords = interleaveWithEc(buildDataCodewords(bytes, version), version);
  const size = version * 4 + 17;

  const base = Array.from({ length: size }, () => new Array(size).fill(0));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const put = (r, c, v) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r][c] = v;
    reserved[r][c] = true;
  };

  const finder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        put(r, c, dark ? 1 : 0);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    put(6, i, i % 2 === 0 ? 1 : 0);
    put(i, 6, i % 2 === 0 ? 1 : 0);
  }

  if (version > 1) {
    const posCount = Math.floor(version / 7) + 2;
    const intervals = size === 145 ? 26 : Math.ceil((size - 13) / (2 * posCount - 2)) * 2;
    const coords = [size - 7];
    for (let i = 1; i < posCount - 1; i++) coords[i] = coords[i - 1] - intervals;
    coords.push(6);
    coords.reverse();
    for (const r of coords) {
      for (const c of coords) {
        const onFinder = (r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6);
        if (onFinder) continue;
        for (let dr = -2; dr <= 2; dr++)
          for (let dc = -2; dc <= 2; dc++)
            put(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1 ? 1 : 0);
      }
    }
  }

  // reservar formato/versão (valores escritos no fim, já com a máscara escolhida)
  const reserve = (r, c) => { reserved[r][c] = true; };
  for (let i = 0; i < 9; i++) { reserve(8, i); reserve(i, 8); }
  for (let i = 0; i < 8; i++) { reserve(8, size - 1 - i); reserve(size - 1 - i, 8); }
  if (version >= 7) {
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 3; j++) { reserve(i, size - 11 + j); reserve(size - 11 + j, i); }
  }

  // dados em zigue-zague
  const bits = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col = 5;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (!reserved[row][c]) {
          base[row][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  const placeFormatAndVersion = (m, mask) => {
    const fb = formatBits(mask);
    const bit = (i) => (fb >>> i) & 1;
    const posA = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
    posA.forEach(([r, c], i) => { m[r][c] = bit(14 - i); });
    for (let i = 0; i < 7; i++) m[size - 1 - i][8] = bit(14 - i);
    for (let i = 0; i < 8; i++) m[8][size - 8 + i] = bit(7 - i);
    m[size - 8][8] = 1; // dark module
    if (version >= 7) {
      const vb = versionBits(version);
      for (let i = 0; i < 18; i++) {
        const v = (vb >>> i) & 1;
        m[Math.floor(i / 3)][size - 11 + (i % 3)] = v;
        m[size - 11 + (i % 3)][Math.floor(i / 3)] = v;
      }
    }
  };

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const m = base.map((row) => row.slice());
    const fn = MASKS[mask];
    for (let r = 0; r < size; r++)
      for (let c = 0; c < size; c++)
        if (!reserved[r][c] && fn(r, c)) m[r][c] ^= 1;
    placeFormatAndVersion(m, mask);
    const score = penalty(m);
    if (!best || score < best.score) best = { matrix: m, score };
  }
  return best.matrix;
}

// ===== PNG (grayscale 8-bit) =====
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function qrPngBuffer(text, { scale = 8, border = 4 } = {}) {
  const matrix = qrMatrix(text);
  const size = matrix.length;
  const dim = (size + border * 2) * scale;
  const raw = Buffer.alloc(dim * (dim + 1));
  for (let y = 0; y < dim; y++) {
    const rowOff = y * (dim + 1);
    raw[rowOff] = 0; // filtro: none
    const my = Math.floor(y / scale) - border;
    for (let x = 0; x < dim; x++) {
      const mx = Math.floor(x / scale) - border;
      const dark = my >= 0 && my < size && mx >= 0 && mx < size && matrix[my][mx] === 1;
      raw[rowOff + 1 + x] = dark ? 0 : 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8; // profundidade 8
  ihdr[9] = 0; // grayscale
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return png;
}

const qrPngDataUrl = (text) => `data:image/png;base64,${qrPngBuffer(text).toString('base64')}`;

module.exports = { qrMatrix, qrPngBuffer, qrPngDataUrl };
