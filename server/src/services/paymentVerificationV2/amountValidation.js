/**
 * Check A — AMOUNT validation.
 *
 * The expected amount is ALWAYS the server-resolved value stored on the
 * payment/top-up record; a browser-supplied amount is never an input here.
 * OCR readings are untrusted claims compared against that expectation:
 *   - exact match (or the documented ₹→"2" Tesseract corruption of the SOLE
 *     distinct reading)  -> valid
 *   - confident mismatch / conflicting distinct readings -> definitive reject
 *   - nothing read       -> AMOUNT_NOT_DETECTED (inconclusive; never approve)
 *
 * Optional evidence provenance (opts):
 *   contextualAmounts — readings extracted ONLY where a currency symbol or a
 *     label ("₹", "rs", "paid", ...) anchored them as a genuine amount.
 *     When provided and EMPTY, every candidate in extractedAmounts came from
 *     the bare-digit strip fallback (phone numbers, mis-segmented glyph runs)
 *     — those are noise, not payment amounts, and must never produce a
 *     definitive CONFLICTING_AMOUNTS / AMOUNT_MISMATCH verdict.
 *   lineBareAmounts — numbers that sat ALONE on a tight single-line OCR band
 *     (digits only, no '+' / date / UTR context). This is the only evidence
 *     class allowed to match the large-font ₹-glyph corruption when the
 *     leading glyph is misread as a 3 (₹120 -> "3120") as well as a 2.
 */
export function normalizeAmountStrict(amount) {
  if (!amount && amount !== 0) return null;
  // Remove currency symbols, commas, spaces
  const cleaned = String(amount).replace(/[₹$€£\s,]/g, '').trim();
  const num = parseFloat(cleaned);
  if (isNaN(num)) return null;
  return num;
}

// Documented OCR corruption: Tesseract reads the ₹ glyph on the large-font
// Google Pay amount as a leading "2" (₹120 -> "2120"). Evidence is preferred
// (the recovery passes re-read the amount region first); this rule only stops
// the conflict gate from rejecting a receipt whose SOLE distinct reading is
// that corruption. It can only accept a value STRICTLY LARGER than expected,
// so it is never an underpayment vector, and any other distinct candidate
// still rejects.
function isCurrencyCorruption(candidate, expected) {
  return Number.isInteger(expected) && candidate === Number(`2${expected}`);
}

// Same glyph corruption when ₹ is misread as a leading "3" (₹120 -> "3120").
// ONLY trusted from a bare single-line band reading (see module docs); never
// from multi-source/mixed text sets.
function isLineCurrencyCorruption(candidate, expected) {
  if (!Number.isInteger(expected)) return false;
  return candidate === Number(`2${expected}`) || candidate === Number(`3${expected}`);
}

function uniqueNormalized(values) {
  const normalized = (values || [])
    .map(a => normalizeAmountStrict(a))
    .filter(n => n !== null);
  return [...new Set(normalized)];
}

export function validateAmount(extractedAmounts, expectedAmount, opts = {}) {
  const { contextualAmounts, lineBareAmounts } = opts;

  if (!expectedAmount && expectedAmount !== 0) {
    return { valid: false, reason: 'MISSING_EXPECTED_AMOUNT', detected: extractedAmounts };
  }

  if (!extractedAmounts || extractedAmounts.length === 0) {
    return { valid: false, reason: 'AMOUNT_NOT_DETECTED', detected: [] };
  }

  const expected = Number(expectedAmount);
  // Check for exact match
  for (const amt of extractedAmounts) {
    const normalized = normalizeAmountStrict(amt);
    if (normalized === expected) {
      return { valid: true, matchedAmount: normalized, method: 'exact', detected: extractedAmounts };
    }
  }

  const hasProvenance = Array.isArray(contextualAmounts);

  if (hasProvenance) {
    const contextual = uniqueNormalized(contextualAmounts);

    if (contextual.length === 0) {
      // No currency/label-anchored reading exists anywhere. If a SOLE bare
      // single-line band reading equals the leading-2/3 corruption, that is
      // the known GPay dark-mode evidence (the amount line reads "2120"/
      // "3120" with no label on its line) — accept. Otherwise every
      // candidate came from the bare-digit strip fallback (phone numbers,
      // mis-segmented runs): inconclusive, never a definitive rejection.
      const lineUnique = uniqueNormalized(lineBareAmounts);
      if (lineUnique.length === 1 && isLineCurrencyCorruption(lineUnique[0], expected)) {
        return { valid: true, matchedAmount: expected, method: 'currency_corruption', detected: extractedAmounts };
      }
      return { valid: false, reason: 'AMOUNT_NOT_DETECTED', detected: [], stripNoise: extractedAmounts };
    }

    // A genuine currency/label-anchored amount reading EXISTS — band-level
    // evidence never overrides it. Classify only on the anchored set:
    //   >1 distinct -> definitive conflict; sole == expected -> exact (handled
    //   above); sole == documented ₹->"2" corruption -> accepted; anything
    //   else -> definitive mismatch.
    if (contextual.length > 1) {
      return { valid: false, reason: 'CONFLICTING_AMOUNTS', detected: contextualAmounts };
    }
    if (contextual.length === 1 && isCurrencyCorruption(contextual[0], expected)) {
      return { valid: true, matchedAmount: expected, method: 'currency_corruption', detected: extractedAmounts };
    }
    return { valid: false, reason: 'AMOUNT_MISMATCH', detected: contextualAmounts, expected };
  }

  // Legacy path (no provenance supplied): SOLE reading is the documented
  // ₹->"2" corruption -> accept (recovery passes already ran without
  // contradicting it).
  const unique = uniqueNormalized(extractedAmounts);
  if (unique.length === 1 && isCurrencyCorruption(unique[0], expected)) {
    return {
      valid: true,
      matchedAmount: expected,
      method: 'currency_corruption',
      detected: extractedAmounts,
    };
  }

  // Conflicting distinct readings with no exact match -> definitive reject.
  if (unique.length > 1) {
    return { valid: false, reason: 'CONFLICTING_AMOUNTS', detected: extractedAmounts };
  }

  return { valid: false, reason: 'AMOUNT_MISMATCH', detected: extractedAmounts, expected };
}
