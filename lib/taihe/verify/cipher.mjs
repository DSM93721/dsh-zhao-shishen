// Deterministic consistency check for a candidate one-to-one substitution
// solution. It does not solve ciphers or judge whether the plaintext is real.

const MAX_SYMBOLS = 20000;
const DEFAULT_IGNORED = ' \t\r\n';
const ALLOWED_ARGS = new Set(['ciphertext', 'candidatePlaintext', 'ignoredSymbols', 'unknownMarker']);

function baseCaveats() {
  return [
    'Checks only a strict one-to-one, position-aligned substitution over Unicode code points.',
    'CONSISTENT is a necessary internal-consistency condition, not proof that the candidate is the intended plaintext, a valid translation, or meaningful language.',
    'The raw strings must have equal code-point length; ignored symbols are skipped only when both sides align at the same position, so they never trim or repair an unequal or single-sided separator.',
    'Symbols are compared exactly: case-sensitive, no Unicode normalization, and no token-level analysis. Multi-codepoint graphemes, homophonic ciphers and polyalphabetic ciphers are out of scope.',
    'Default ignoredSymbols are ASCII space, tab, CR and LF only, not every Unicode whitespace; unknownMarker must not be one of the ignored symbols.',
    'Complete requires at least one compared symbol and no unknown markers; if no symbol is compared the verdict is UNDERDETERMINED and consistent is null.',
    'No search, frequency analysis, language scoring or historical verification is performed.',
  ];
}

function composition(conflicts) {
  const counts = {};
  for (const conflict of conflicts) {
    counts[conflict.type] = (counts[conflict.type] || 0) + 1;
  }
  return counts;
}

export function checkSubstitution(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('cipher:substitution expects an object');
  }
  const unknownArgs = Object.keys(args).filter((key) => !ALLOWED_ARGS.has(key));
  if (unknownArgs.length) throw new Error(`unknown args: ${unknownArgs.join(', ')}`);
  if (typeof args.ciphertext !== 'string' || typeof args.candidatePlaintext !== 'string') {
    throw new Error('ciphertext and candidatePlaintext must both be strings');
  }
  const cipher = Array.from(args.ciphertext);
  const candidate = Array.from(args.candidatePlaintext);
  if (!cipher.length || !candidate.length) throw new Error('ciphertext and candidatePlaintext must be non-empty');
  if (cipher.length > MAX_SYMBOLS || candidate.length > MAX_SYMBOLS) {
    throw new Error(`ciphertext and candidatePlaintext must each be <= ${MAX_SYMBOLS} Unicode code points`);
  }
  let ignoredSymbols = DEFAULT_IGNORED;
  if (args.ignoredSymbols !== undefined) {
    if (typeof args.ignoredSymbols !== 'string') throw new Error('ignoredSymbols must be a string');
    ignoredSymbols = args.ignoredSymbols;
  }
  let unknownMarker = null;
  if (args.unknownMarker !== undefined) {
    if (typeof args.unknownMarker !== 'string') throw new Error('unknownMarker must be a single Unicode code point');
    const marker = Array.from(args.unknownMarker);
    if (marker.length !== 1) throw new Error('unknownMarker must be exactly one Unicode code point');
    [unknownMarker] = marker;
  }

  const ignored = new Set(Array.from(ignoredSymbols));
  if (unknownMarker !== null && ignored.has(unknownMarker)) {
    throw new Error('unknownMarker must not be in ignoredSymbols (including the default ASCII whitespace set)');
  }
  const empty = {
    schema: 'dsh.cipher-substitution/v1',
    verdict: 'INCONSISTENT',
    consistent: false,
    complete: false,
    incompleteReason: 'conflict',
    codePoints: { ciphertext: cipher.length, candidatePlaintext: candidate.length },
    positions: { ignored: 0, compared: 0, unknown: 0 },
    mapping: [],
    conflicts: [],
    conflictCount: 0,
    conflictCounts: {},
    unmappedCipherSymbols: [],
    caveats: baseCaveats(),
  };

  if (cipher.length !== candidate.length) {
    const conflict = {
      type: 'length-mismatch',
      cipherCodePoints: cipher.length,
      candidateCodePoints: candidate.length,
    };
    const unaligned = new Map();
    for (const symbol of cipher) {
      if (!ignored.has(symbol)) unaligned.set(symbol, (unaligned.get(symbol) || 0) + 1);
    }
    return {
      ...empty,
      conflicts: [conflict],
      conflictCount: 1,
      conflictCounts: composition([conflict]),
      unmappedCipherSymbols: [...unaligned.entries()].map(([symbol, count]) => ({ symbol, count })),
    };
  }

  const cipherToPlain = new Map();
  const plainToCipher = new Map();
  const conflicts = [];
  const conflictCounts = {};
  let conflictCount = 0;
  const addConflict = (entry) => {
    conflictCount += 1;
    conflictCounts[entry.type] = (conflictCounts[entry.type] || 0) + 1;
    if (conflicts.length < 20) conflicts.push(entry);
  };

  let ignoredCount = 0;
  let comparedCount = 0;
  let unknownCount = 0;
  for (let index = 0; index < cipher.length; index += 1) {
    const cipherSymbol = cipher[index];
    const plainSymbol = candidate[index];
    const cipherIgnored = ignored.has(cipherSymbol);
    const plainIgnored = ignored.has(plainSymbol);
    if (cipherIgnored || plainIgnored) {
      if (cipherIgnored && plainIgnored) {
        ignoredCount += 1;
        continue;
      }
      addConflict({
        type: 'alignment-conflict',
        position: index + 1,
        cipherSymbol,
        candidatePlaintext: plainSymbol,
      });
      continue;
    }
    if (unknownMarker !== null && plainSymbol === unknownMarker) {
      unknownCount += 1;
      continue;
    }
    comparedCount += 1;

    const existing = cipherToPlain.get(cipherSymbol);
    if (existing) {
      if (existing.plaintext !== plainSymbol) {
        addConflict({
          type: 'mapping-conflict',
          cipherSymbol,
          firstPlaintext: existing.plaintext,
          secondPlaintext: plainSymbol,
          positions: [existing.firstPosition, index + 1],
        });
      } else {
        existing.count += 1;
      }
    } else {
      cipherToPlain.set(cipherSymbol, {
        plaintext: plainSymbol,
        count: 1,
        firstPosition: index + 1,
      });
    }

    const inverse = plainToCipher.get(plainSymbol);
    if (!inverse) {
      plainToCipher.set(plainSymbol, { cipher: cipherSymbol, firstPosition: index + 1 });
    } else if (inverse.cipher !== cipherSymbol) {
      addConflict({
        type: 'mapping-collision',
        plaintext: plainSymbol,
        firstCipher: inverse.cipher,
        secondCipher: cipherSymbol,
        positions: [inverse.firstPosition, index + 1],
      });
    }
  }

  const mapping = [...cipherToPlain.entries()]
    .sort((a, b) => a[1].firstPosition - b[1].firstPosition)
    .map(([cipherSymbol, entry]) => ({
      cipherSymbol,
      plaintext: entry.plaintext,
      count: entry.count,
      firstPosition: entry.firstPosition,
    }));
  const mappedSymbols = new Set(cipherToPlain.keys());
  const unmappedCounts = new Map();
  for (const symbol of cipher) {
    if (ignored.has(symbol)) continue;
    if (!mappedSymbols.has(symbol)) unmappedCounts.set(symbol, (unmappedCounts.get(symbol) || 0) + 1);
  }
  const unmappedCipherSymbols = [...unmappedCounts.entries()].map(([symbol, count]) => ({ symbol, count }));
  const verdict = conflictCount > 0
    ? 'INCONSISTENT'
    : (comparedCount === 0 ? 'UNDERDETERMINED' : 'CONSISTENT');
  const consistent = conflictCount > 0 ? false : (comparedCount === 0 ? null : true);
  const incompleteReason = conflictCount > 0
    ? 'conflict'
    : (comparedCount === 0 ? 'no-compared-symbols' : (unknownCount > 0 ? 'unknown-markers' : null));
  return {
    schema: 'dsh.cipher-substitution/v1',
    verdict,
    consistent,
    complete: verdict === 'CONSISTENT' && unknownCount === 0,
    incompleteReason,
    codePoints: { ciphertext: cipher.length, candidatePlaintext: candidate.length },
    positions: { ignored: ignoredCount, compared: comparedCount, unknown: unknownCount },
    mapping,
    conflicts,
    conflictCount,
    conflictCounts,
    unmappedCipherSymbols,
    caveats: baseCaveats(),
  };
}
