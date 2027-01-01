// Exact small-matrix sanity check for zhao_check. It handles only the
// caller-provided rational matrix, with hard bounds; it is not a proof
// assistant and does not verify any hidden model or statement about it.

const MAX_DIM = 6;

function gcd(a, b) {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1n;
}

function frac(n, d = 1n) {
  if (d === 0n) throw new Error('zero denominator');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}

const ZERO = frac(0n);
const ONE = frac(1n);

function add(a, b) { return frac(a.n * b.d + b.n * a.d, a.d * b.d); }
function sub(a, b) { return frac(a.n * b.d - b.n * a.d, a.d * b.d); }
function mul(a, b) { return frac(a.n * b.n, a.d * b.d); }
function div(a, b) {
  if (b.n === 0n) throw new Error('division by zero');
  return frac(a.n * b.d, a.d * b.n);
}
function isZero(a) { return a.n === 0n; }
function neg(a) { return frac(-a.n, a.d); }
function str(a) { return a.d === 1n ? a.n.toString() : `${a.n}/${a.d}`; }

function parseDecimal(text) {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) return null;
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2];
  const fraction = match[3] || '';
  const exponent = Number(match[4] || '0');
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 120) return null;
  let numerator = BigInt(`${whole}${fraction}` || '0') * sign;
  let denominator = 10n ** BigInt(fraction.length);
  if (exponent > 0) numerator *= 10n ** BigInt(exponent);
  else if (exponent < 0) denominator *= 10n ** BigInt(-exponent);
  return frac(numerator, denominator);
}

function parseEntry(value, where) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${where}: entry must be finite`);
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.trim();
    if (text.length === 0 || text.length > 80) throw new Error(`${where}: entry must be a short rational string`);
  } else {
    throw new Error(`${where}: entry must be a finite number or rational string`);
  }
  const slash = /^([+-]?\d+)\s*\/\s*(\d+)$/.exec(text);
  if (slash) {
    const n = BigInt(slash[1]);
    const d = BigInt(slash[2]);
    if (d === 0n) throw new Error(`${where}: zero denominator`);
    return frac(n, d);
  }
  const parsed = parseDecimal(text);
  if (!parsed) throw new Error(`${where}: unsupported rational syntax "${text.slice(0, 24)}"`);
  return parsed;
}

function readMatrix(args) {
  const matrix = args?.matrix;
  if (!Array.isArray(matrix) || matrix.length < 1 || matrix.length > MAX_DIM) {
    throw new Error(`numeric:check needs matrix with 1..${MAX_DIM} rows`);
  }
  const rows = matrix.length;
  if (!Array.isArray(matrix[0]) || matrix[0].length < 1 || matrix[0].length > MAX_DIM) {
    throw new Error(`numeric:check needs matrix with 1..${MAX_DIM} columns`);
  }
  const cols = matrix[0].length;
  const out = [];
  for (let r = 0; r < rows; r += 1) {
    if (!Array.isArray(matrix[r]) || matrix[r].length !== cols) {
      throw new Error(`numeric:check: matrix must be rectangular (row ${r + 1})`);
    }
    out.push(matrix[r].map((value, c) => parseEntry(value, `matrix[${r + 1}][${c + 1}]`)));
  }
  return { rows, cols, matrix: out };
}

function rref(matrix, rows, cols) {
  const a = matrix.map((row) => row.slice());
  const pivots = [];
  let row = 0;
  for (let col = 0; col < cols && row < rows; col += 1) {
    let pivot = -1;
    for (let r = row; r < rows; r += 1) {
      if (!isZero(a[r][col])) {
        pivot = r;
        break;
      }
    }
    if (pivot < 0) continue;
    [a[row], a[pivot]] = [a[pivot], a[row]];
    const p = a[row][col];
    for (let c = 0; c < cols; c += 1) a[row][c] = div(a[row][c], p);
    for (let r = 0; r < rows; r += 1) {
      if (r === row || isZero(a[r][col])) continue;
      const factor = a[r][col];
      for (let c = 0; c < cols; c += 1) a[r][c] = sub(a[r][c], mul(factor, a[row][c]));
    }
    pivots.push(col);
    row += 1;
  }
  return { rref: a, pivots };
}

function determinant(matrix, rows, cols) {
  if (rows !== cols) return undefined;
  const a = matrix.map((row) => row.slice());
  let det = ONE;
  for (let col = 0; col < cols; col += 1) {
    let pivot = -1;
    for (let r = col; r < rows; r += 1) {
      if (!isZero(a[r][col])) {
        pivot = r;
        break;
      }
    }
    if (pivot < 0) return ZERO;
    if (pivot !== col) {
      [a[col], a[pivot]] = [a[pivot], a[col]];
      det = neg(det);
    }
    const p = a[col][col];
    det = mul(det, p);
    for (let r = col + 1; r < rows; r += 1) {
      if (isZero(a[r][col])) continue;
      const factor = div(a[r][col], p);
      for (let c = col; c < cols; c += 1) a[r][c] = sub(a[r][c], mul(factor, a[col][c]));
    }
  }
  return det;
}

function firstNullVector(red, pivots, rows, cols) {
  const pivotSet = new Set(pivots);
  const free = [];
  for (let c = 0; c < cols; c += 1) if (!pivotSet.has(c)) free.push(c);
  if (free.length === 0) return undefined;
  const x = Array(cols).fill(ZERO);
  x[free[0]] = ONE;
  for (let r = 0; r < pivots.length; r += 1) {
    x[pivots[r]] = neg(red[r][free[0]]);
  }
  return x;
}

function checkVector(vector, cols) {
  if (!Array.isArray(vector) || vector.length !== cols) return null;
  return vector.map((value, c) => parseEntry(value, `witness[${c + 1}]`));
}

export function checkNumeric(args = {}) {
  const { rows, cols, matrix } = readMatrix(args);
  const { rref: red, pivots } = rref(matrix, rows, cols);
  const rank = pivots.length;
  const nullity = cols - rank;
  const det = determinant(matrix, rows, cols);
  const nullvector = firstNullVector(red, pivots, rows, cols);
  const checks = [];
  if (args.expectRank !== undefined) {
    if (!Number.isInteger(args.expectRank)) throw new Error('expectRank must be an integer');
    checks.push({ name: 'rank', expected: args.expectRank, actual: rank, pass: args.expectRank === rank });
  }
  if (args.expectNullity !== undefined) {
    if (!Number.isInteger(args.expectNullity)) throw new Error('expectNullity must be an integer');
    checks.push({ name: 'nullity', expected: args.expectNullity, actual: nullity, pass: args.expectNullity === nullity });
  }
  if (args.expectInvertible !== undefined) {
    if (typeof args.expectInvertible !== 'boolean') throw new Error('expectInvertible must be boolean');
    checks.push({
      name: 'invertible',
      expected: args.expectInvertible,
      actual: nullity === 0,
      pass: args.expectInvertible === (nullity === 0),
    });
  }
  let witnessResult;
  if (args.witness !== undefined) {
    const witness = checkVector(args.witness, cols);
    if (!witness) throw new Error(`witness must be a vector of length ${cols}`);
    let zero = true;
    for (let r = 0; r < rows; r += 1) {
      let sum = ZERO;
      for (let c = 0; c < cols; c += 1) sum = add(sum, mul(matrix[r][c], witness[c]));
      if (!isZero(sum)) {
        zero = false;
        break;
      }
    }
    witnessResult = { zero: zero, tested: true };
    if (args.expectWitnessZero !== undefined) {
      if (typeof args.expectWitnessZero !== 'boolean') throw new Error('expectWitnessZero must be boolean');
      checks.push({ name: 'witnessZero', expected: args.expectWitnessZero, actual: zero, pass: args.expectWitnessZero === zero });
    }
  }
  const out = {
    rows,
    cols,
    rank,
    nullity,
    invertible: nullity === 0,
    ...(det !== undefined ? { determinant: str(det) } : {}),
    ...(nullvector ? { nullvector: nullvector.map(str) } : {}),
    ...(witnessResult ? { witness: witnessResult } : {}),
    ...(checks.length > 0 ? { checks, passed: checks.every((item) => item.pass) } : {}),
    note: '只在给定有理数矩阵上做精确消元；不验证模型的隐藏假设、量词或结论。',
  };
  return out;
}
