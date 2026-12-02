import { describe, it, expect, vi, beforeEach } from 'vitest';

const { supabaseMock, runOCR, runAdditionalOCRPasses, runAmountRecoveryOCR, runAmountLineRecovery, runDeepAmountRecovery, preprocessImage } = vi.hoisted(() => {
  process.env.ADMIN_RECEIVER_NAME = process.env.ADMIN_RECEIVER_NAME || 'Jayaraj';
  process.env.ADMIN_UPI_ID = process.env.ADMIN_UPI_ID || 'jayarajj126-3@okicici';
  process.env.SENDER_NAME_POLICY = process.env.SENDER_NAME_POLICY || 'off';
  process.env.PAYMENT_PROVIDER_MODE = 'mock';
  delete process.env.PAYMENT_PROVIDER_MOCK_TIMEOUT;
  delete process.env.PAYMENT_DEMO_MODE;
  return {
    supabaseMock: { from: vi.fn() },
    runOCR: vi.fn(),
    runAdditionalOCRPasses: vi.fn(),
    runAmountRecoveryOCR: vi.fn(),
    runAmountLineRecovery: vi.fn(),
    runDeepAmountRecovery: vi.fn(),
    preprocessImage: vi.fn(),
  };
});

vi.mock('../../db/supabase.js', () => ({ supabase: supabaseMock }));
vi.mock('../../services/paymentVerificationV2/ocrExtraction.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runOCR,
    runAdditionalOCRPasses,
    runAmountRecoveryOCR,
    runAmountLineRecovery,
    runDeepAmountRecovery,
    preprocessImage,
  };
});

import { validateAmount } from '../../services/paymentVerificationV2/amountValidation.js';
import { extractUTRs, extractDateTimes, extractPaymentData } from '../../services/paymentVerificationV2/ocrExtraction.js';
import { paymentVerificationEngine } from '../../services/paymentVerificationV2/index.js';

const RECEIVER_UPI = 'jayarajj126-3@okicici';
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAABAAAAA', 'base64');
const VALID_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function makeChain(result) {
  const obj = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'order', 'update', 'delete', 'insert']) obj[m] = vi.fn(() => obj);
  obj.limit = vi.fn(async () => ({ data: result, error: null }));
  obj.single = vi.fn(async () => ({ data: result, error: null }));
  obj.maybeSingle = vi.fn(async () => ({ data: result?.data ?? null, error: result?.error ?? null }));
  return obj;
}

function line(minutesAgo = 2, dayOffset = 0) {
  const d = new Date(Date.now() + dayOffset * 86400000 - minutesAgo * 60000 + 5.5 * 3600000);
  const pad = n => String(n).padStart(2, '0');
  const h24 = d.getUTCHours();
  const h = h24 % 12 || 12;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}, ${h}:${pad(d.getUTCMinutes())} ${ampm}`;
}

// Production-shaped GPay receipt text with NO amount line — this is exactly
// what full-page OCR produced for the rejected ₹120 payment (the giant
// amount header is dropped by segmentation).
function gpayReceiptText({ upi = RECEIVER_UPI, utr = '669502872762', receiver = 'Jayaraj' } = {}) {
  return [
    'Payment Successful',
    `To ${receiver} +91 ······4780`,
    upi,
    `Date: ${line(2)}`,
    `UPI transaction ID: ${utr}`,
  ].join('\n');
}

async function verify(overrides = {}) {
  return paymentVerificationEngine.verify({
    imageBuffer: overrides.imageBuffer || VALID_PNG,
    purpose: 'topup',
    paymentRequest: {
      type: 'topup',
      expectedAmount: overrides.amount ?? 120,
      paymentId: 'topup-1',
      userId: 'user-1',
      receiverName: 'Jayaraj',
      receiverUpi: RECEIVER_UPI,
      expectedPayerName: null,
      senderPolicy: 'off',
    },
    serverTime: overrides.serverTime,
    timeoutMs: 60000,
    skipIntegrityCheck: false,
  });
}

describe('validateAmount — evidence provenance (production ₹120 false-rejection fix)', () => {
  // The strip-fallback candidates actually collected for the rejected
  // production payment: phone digits and mis-segmented band runs.
  const STRIP_NOISE = [97, 4780, 2190, 190, 91, 3170];

  it('bare strip-fallback noise with no anchored amount is AMOUNT_NOT_DETECTED (inconclusive), never CONFLICTING', () => {
    const r = validateAmount(STRIP_NOISE, 120, { contextualAmounts: [], lineBareAmounts: [91, 4780] });
    expect(r.valid).toBe(false);
    expect(r.reason).toBe('AMOUNT_NOT_DETECTED');
    expect(r.stripNoise).toEqual(STRIP_NOISE);
  });

  it("sole bare band line '3120' (₹->3 corruption) with no anchored reading -> valid currency_corruption", () => {
    const r = validateAmount([...STRIP_NOISE, 3120], 120, { contextualAmounts: [], lineBareAmounts: [3120] });
    expect(r.valid).toBe(true);
    expect(r.method).toBe('currency_corruption');
    expect(r.matchedAmount).toBe(120);
  });

  it("sole bare band line '2120' (₹->2 corruption) with no anchored reading -> valid currency_corruption", () => {
    const r = validateAmount([2120], 120, { contextualAmounts: [], lineBareAmounts: [2120] });
    expect(r.valid).toBe(true);
    expect(r.method).toBe('currency_corruption');
  });

  it('multiple distinct bare line values are not trusted for the corruption rule', () => {
    const r = validateAmount([3120], 120, { contextualAmounts: [], lineBareAmounts: [91, 3120] });
    expect(r.valid).toBe(false);
    expect(r.reason).toBe('AMOUNT_NOT_DETECTED');
  });

  it('two distinct anchored readings with no exact match -> definitive CONFLICTING_AMOUNTS', () => {
    const r = validateAmount([150, 250], 120, { contextualAmounts: [150, 250], lineBareAmounts: [] });
    expect(r.valid).toBe(false);
    expect(r.reason).toBe('CONFLICTING_AMOUNTS');
  });

  it('single anchored non-matching reading -> definitive AMOUNT_MISMATCH', () => {
    const r = validateAmount([150], 120, { contextualAmounts: [150], lineBareAmounts: [] });
    expect(r.valid).toBe(false);
    expect(r.reason).toBe('AMOUNT_MISMATCH');
  });

  it('anchored readings win over conflicting band evidence (band can never override a real amount line)', () => {
    const r = validateAmount([250, 3120], 120, { contextualAmounts: [250], lineBareAmounts: [3120] });
    expect(r.valid).toBe(false);
    expect(r.reason).toBe('AMOUNT_MISMATCH');
  });

  it('exact match with surrounding noise still passes', () => {
    const r = validateAmount([120, 4780], 120, { contextualAmounts: [120], lineBareAmounts: [] });
    expect(r.valid).toBe(true);
    expect(r.method).toBe('exact');
  });

  it('legacy path (no provenance) keeps original semantics', () => {
    expect(validateAmount([2120], 120).method).toBe('currency_corruption');
    expect(validateAmount([150, 250], 120).reason).toBe('CONFLICTING_AMOUNTS');
    expect(validateAmount([150], 120).reason).toBe('AMOUNT_MISMATCH');
    expect(validateAmount([], 120).reason).toBe('AMOUNT_NOT_DETECTED');
  });
});

describe('extraction: UTR across a newline + date/time parse (production GPay formats)', () => {
  it('labeled UTR on the NEXT line is captured', () => {
    const utrs = extractUTRs('UPI transaction ID:\n669502872762');
    expect(utrs).toContain('669502872762');
  });

  it('parses the GPay timestamp "1/12/2026, 8:09 pm"', () => {
    const entries = extractDateTimes('1/12/2026, 8:09 pm');
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]).toMatchObject({ day: 1, month: 12, year: 2026, hour: 8, minute: 9, ampm: 'pm', hasTime: true });
  });

  it('extractPaymentData surfaces dateTimes and no amount from an amount-less GPay receipt', () => {
    const d = extractPaymentData(gpayReceiptText());
    expect((d.dateTimes || []).length).toBeGreaterThan(0);
    expect(d.amounts || []).toEqual([]);
  });
});

describe('engine end-to-end: the production false-rejection scenario', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    preprocessImage.mockResolvedValue(VALID_PNG);
    runAdditionalOCRPasses.mockResolvedValue([]);
    runAmountRecoveryOCR.mockResolvedValue([]);
    runDeepAmountRecovery.mockResolvedValue([]);
    supabaseMock.from.mockImplementation(() => makeChain([]));
  });

  it('amount line dropped by primary OCR but read as "3120" by the band pass -> APPROVED', async () => {
    runOCR.mockResolvedValue({ text: gpayReceiptText(), confidence: 90 });
    runAmountLineRecovery.mockResolvedValue({ texts: ['3120\n'], amounts: [], bareLineAmounts: [3120] });

    const v = await verify({ amount: 120 });
    expect(v.outcome).toBe('APPROVED');
    expect(v.approved).toBe(true);
    expect(v.reason).toBeNull();
    expect(v.adminDiagnostics).toBeTruthy();
    expect(v.adminDiagnostics.amountMatched).toBe(true);
    expect(v.adminDiagnostics.genuineFailure).toBe(false);
    expect(v.adminDiagnostics.extractedUtr).toBe('669502872762');
  });

  it("amount line unreadable everywhere -> PENDING_VERIFICATION (inconclusive, resubmittable), never REJECTED", async () => {
    runOCR.mockResolvedValue({ text: gpayReceiptText(), confidence: 90 });
    runAmountLineRecovery.mockResolvedValue({ texts: [''], amounts: [], bareLineAmounts: [] });

    const v = await verify({ amount: 120 });
    expect(v.outcome).toBe('PENDING_VERIFICATION');
    expect(v.inconclusive).toBe(true);
    expect(v.approved).toBe(false);
    expect(v.reason).toBe('AMOUNT_NOT_DETECTED');
    expect(v.adminDiagnostics.technical).toBe(true);
    expect(v.adminDiagnostics.genuineFailure).toBe(false);
  });

  it('genuine wrong anchored amount still definitively rejects (security preserved)', async () => {
    runOCR.mockResolvedValue({ text: gpayReceiptText().replace('Payment Successful', 'Payment Successful\nRs. 150'), confidence: 90 });
    runAmountLineRecovery.mockResolvedValue({ texts: ['150\n'], amounts: [150], bareLineAmounts: [150] });

    const v = await verify({ amount: 120 });
    expect(v.outcome).toBe('REJECTED');
    expect(v.inconclusive).toBe(false);
    expect(v.reason).toBe('AMOUNT_MISMATCH');
    expect(v.adminDiagnostics.genuineFailure).toBe(true);
    expect(v.adminDiagnostics.technical).toBe(false);
  });
});
