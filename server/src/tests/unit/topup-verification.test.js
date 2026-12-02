import { describe, it, expect, vi, beforeEach } from 'vitest';
import { decidePaymentVerification as sharedDecide } from '../../services/paymentVerificationV2/index.js';
import { decidePaymentVerification as paymentDecide } from '../../services/paymentService.js';
import { applyTopupVerification } from '../../services/topupService.js';

const { supabaseMock, walletCreditBatch } = vi.hoisted(() => ({
  supabaseMock: { from: vi.fn() },
  walletCreditBatch: vi.fn(),
}));

vi.mock('../../db/supabase.js', () => ({ supabase: supabaseMock }));
vi.mock('../../services/walletService.js', () => ({ default: { creditBatch: walletCreditBatch } }));

let chains;
beforeEach(() => {
  vi.clearAllMocks();
  walletCreditBatch.mockResolvedValue([{ credited: true }, { credited: true }]);
  chains = {};
  supabaseMock.from.mockImplementation((table) => chains[table] || {});
});

function makeTopupsChain(selectResult) {
  // topups: update(payload).eq(id).in(statuses).select() -> selectResult (approved)
  //         update(payload).eq(id).in(statuses)           -> { error }    (rejected)
  const obj = {
    update: vi.fn(() => obj),
    eq: vi.fn(() => obj),
    in: vi.fn(() => obj),
    select: vi.fn(() => obj),
    single: vi.fn(() => Promise.resolve({ data: { status: 'completed' }, error: null })),
    then: (resolve, reject) => Promise.resolve(selectResult || { data: [], error: null }).then(resolve, reject),
  };
  return obj;
}

function makeWalletChain(limitResult) {
  // wallet_transactions: select('id').eq(...).eq(...).limit(1) -> limitResult
  const obj = {
    select: vi.fn(() => obj),
    eq: vi.fn(() => obj),
    limit: vi.fn(() => Promise.resolve(limitResult || { data: [], error: null })),
  };
  return obj;
}

const topup = { id: 'topup-1', sender_id: 'sender-1', receiver_id: 'receiver-1', amount: 120, expires_at: new Date(Date.now() + 30 * 60000).toISOString() };
const approved = { decision: 'approved', reason: null };
const time = new Date('2026-08-18T12:00:00.000Z');

// ─────────────────────────────────────────────────────────────
// TOP-UP DECISION MATRIX (same shared engine as registration payments)
//   Final rule: approved = dateValid (current IST day) && amount match &&
//   status success && UTR present (+ OCR confidence gate).
//   Receiver UPI OCR and receiver name are INFORMATIONAL only — they never
//   reject. Transaction time is never validated.
//   UTR has ZERO influence on the OCR decision; it is never an input.
// ─────────────────────────────────────────────────────────────
describe('Top-up verification decision engine', () => {
  it('T1: all conditions pass -> APPROVED', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: true, amountMatch: true, dateValid: true,
      utrPresent: true, transactionStatusOk: true, ocrConfidence: 90,
    });
    expect(decision).toBe('approved');
    expect(reason).toBeNull();
  });

  it('T2: wrong UPI is informational -> still APPROVED (UPI never rejects)', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: false, amountMatch: true, dateValid: true,
      utrPresent: true, transactionStatusOk: true, ocrConfidence: 90,
    });
    expect(decision).toBe('approved');
    expect(reason).toBeNull();
  });

  it('T3: wrong amount -> REJECTED (AMOUNT_MISMATCH)', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: true, amountMatch: false, dateValid: true,
      utrPresent: true, transactionStatusOk: true, ocrConfidence: 90,
    });
    expect(decision).toBe('rejected');
    expect(reason).toBe('AMOUNT_MISMATCH');
  });

  it('T4: wrong transaction date (not current IST day) -> REJECTED (INVALID_PAYMENT_DATE)', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: true, amountMatch: true, dateValid: false,
      utrPresent: true, transactionStatusOk: true, ocrConfidence: 90,
    });
    expect(decision).toBe('rejected');
    expect(reason).toBe('INVALID_PAYMENT_DATE');
  });

  it('T5: missing UTR -> REJECTED (MISSING_UTR)', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: true, amountMatch: true, dateValid: true,
      utrPresent: false, transactionStatusOk: true, ocrConfidence: 90,
    });
    expect(decision).toBe('rejected');
    expect(reason).toBe('MISSING_UTR');
  });

  it('T6: failed transaction -> REJECTED (TRANSACTION_FAILED)', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: true, amountMatch: true, dateValid: true,
      utrPresent: true, transactionStatusOk: false, ocrConfidence: 90,
    });
    expect(decision).toBe('rejected');
    expect(reason).toBe('TRANSACTION_FAILED');
  });

  it('T7: low OCR confidence -> manual_review (LOW_OCR_CONFIDENCE, retryable)', () => {
    const { decision, reason } = sharedDecide({
      upiMatch: true, amountMatch: true, dateValid: true,
      utrPresent: true, transactionStatusOk: true, ocrConfidence: 30,
    });
    expect(decision).toBe('manual_review');
    expect(reason).toBe('LOW_OCR_CONFIDENCE');
  });

  it('T8: top-up uses the SAME engine as registration payments', () => {
    expect(sharedDecide).toBe(paymentDecide);
  });
});

// ─────────────────────────────────────────────────────────────
// TOP-UP BALANCE CREDIT — approval credits exactly once, idempotent
// via top-up record status (NOT UTR).
// ─────────────────────────────────────────────────────────────
describe('Top-up balance credit', () => {
  it('approved -> status completed + both wallets credited exactly once', async () => {
    chains.topups = makeTopupsChain({ data: [{ id: topup.id, status: 'completed' }], error: null });
    chains.wallet_transactions = makeWalletChain({ data: [], error: null });

    const result = await applyTopupVerification(topup, approved, time);

    expect(result.credited).toBe(true);
    expect(result.alreadyProcessed).toBe(false);
    expect(result.pendingClaim).toBe(false);
    expect(walletCreditBatch).toHaveBeenCalledTimes(1);
    expect(walletCreditBatch).toHaveBeenCalledWith([
      { userId: 'sender-1', amount: 120, description: 'Top-up payment verified', referenceId: 'topup-1', referenceType: 'topup' },
      { userId: 'receiver-1', amount: 120, description: 'Top-up completed', referenceId: 'topup-1', referenceType: 'topup' },
    ]);

    // The guarded update used the atomic WHERE status IN (...) transition.
    const updateCall = chains.topups.update.mock.calls[0];
    expect(updateCall[0].status).toBe('completed');
  });

  it('rejected decision (e.g. UPI_MISMATCH) -> status rejected, no credit', async () => {
    chains.topups = makeTopupsChain();

    const result = await applyTopupVerification(topup, { decision: 'rejected', reason: 'UPI_MISMATCH' }, time);

    expect(result.credited).toBe(false);
    expect(walletCreditBatch).not.toHaveBeenCalled();

    const updatePayload = chains.topups.update.mock.calls[0][0];
    expect(updatePayload.status).toBe('rejected');
    expect(updatePayload.rejection_reason).toBe('UPI_MISMATCH');
  });

  it('rejected UPI_MISMATCH -> status rejected, no credit', async () => {
    chains.topups = makeTopupsChain();

    const result = await applyTopupVerification(topup, { decision: 'rejected', reason: 'UPI_MISMATCH' }, time);

    expect(result.credited).toBe(false);
    expect(walletCreditBatch).not.toHaveBeenCalled();
  });

  it('rejected INVALID_PAYMENT_DATE -> status rejected, no credit', async () => {
    chains.topups = makeTopupsChain();

    const result = await applyTopupVerification(topup, { decision: 'rejected', reason: 'INVALID_PAYMENT_DATE' }, time);

    expect(result.credited).toBe(false);
    expect(walletCreditBatch).not.toHaveBeenCalled();
  });

  it('same top-up record cannot credit balance twice (status already transitioned)', async () => {
    // First submission: transition succeeds, no prior credit -> credits both.
    chains.topups = makeTopupsChain({ data: [{ id: topup.id, status: 'completed' }], error: null });
    chains.wallet_transactions = makeWalletChain({ data: [], error: null });
    const first = await applyTopupVerification(topup, approved, time);
    expect(first.credited).toBe(true);
    expect(first.pendingClaim).toBe(false);
    expect(walletCreditBatch).toHaveBeenCalledTimes(1);

    // Second submission (concurrent/retry): guarded UPDATE returns 0 rows
    // because the record is already 'completed'. The ledger already holds
    // both credit rows from the first submit, so the reconcile path credits
    // nothing further. (If the ledger were MISSING rows — e.g. a crash
    // between the status flip and the credit — reconcile would backfill
    // them; that recovery path is covered in topup-hardening.test.js.)
    chains.topups = makeTopupsChain({ data: [], error: null });
    chains.wallet_transactions = makeWalletChain({ data: [{ id: 'tx-s' }, { id: 'tx-r' }], error: null });
    walletCreditBatch.mockResolvedValueOnce([{ credited: false }, { credited: false }]);
    const second = await applyTopupVerification(topup, approved, time);
    expect(second.alreadyProcessed).toBe(true);
    expect(second.credited).toBe(false);
    expect(walletCreditBatch).toHaveBeenCalledTimes(2);
  });

  it('defense in depth: existing wallet_transaction for the top-up blocks a second credit', async () => {
    // Transition succeeds but wallet_transactions already exist for sender+receiver -> no credit.
    chains.topups = makeTopupsChain({ data: [{ id: topup.id, status: 'completed' }], error: null });
    chains.wallet_transactions = makeWalletChain({ data: [{ id: 'existing-tx' }], error: null });
    walletCreditBatch.mockResolvedValueOnce([{ credited: false }, { credited: false }]);

    const result = await applyTopupVerification(topup, approved, time);

    expect(result.credited).toBe(false);
    expect(walletCreditBatch).toHaveBeenCalledTimes(1);
  });
});
