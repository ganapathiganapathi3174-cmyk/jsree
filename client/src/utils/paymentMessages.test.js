import { describe, it, expect } from 'vitest';
import { friendlyRejectionMessage, friendlyUserReason, friendlyAdminReason } from './paymentMessages';

const KNOWN_REJECTION_CODES = [
  'AMOUNT_MISMATCH',
  'AMOUNT_NOT_DETECTED',
  'CONFLICTING_AMOUNTS',
  'UPI_MISMATCH',
  'RECEIVER_NAME_MISMATCH',
  'RECEIVER_NAME_INCOMPLETE',
  'RECEIVER_NAME_UNREADABLE',
  'RECEIVER_NAME_NOT_CONFIGURED',
  'PENDING_PROVIDER_VERIFICATION',
  'EXTERNAL_PAYMENT_CONFIRMATION_REQUIRED',
  'INVALID_PAYMENT_DATE',
  'PAYMENT_DATE_NOT_DETECTED',
  'TRANSACTION_FAILED',
  'MISSING_UTR',
  'LOW_OCR_CONFIDENCE',
  'DUPLICATE_UTR',
  'DUPLICATE_TRANSACTION',
  'IMAGE_INTEGRITY_FAILED',
  'DEMO_SCREENSHOT',
  'PAYMENT_EXPIRED',
];

describe('friendlyRejectionMessage', () => {
  it('never shows the old generic message for any known rejection code', () => {
    for (const code of KNOWN_REJECTION_CODES) {
      const msg = friendlyRejectionMessage(code);
      expect(msg, code).toBeTruthy();
      expect(msg, code).not.toBe('Payment verification failed. Please upload a valid payment screenshot.');
      expect(msg.length, code).toBeGreaterThan(20);
    }
  });

  it('explains conflicting amounts specifically', () => {
    expect(friendlyRejectionMessage('CONFLICTING_AMOUNTS')).toMatch(/conflicting amounts/i);
  });

  it('explains an unreadable amount as a clearer-screenshot request, not a rejection of the payment', () => {
    expect(friendlyRejectionMessage('AMOUNT_NOT_DETECTED')).toMatch(/could not read the amount/i);
  });

  it('falls back to an honest generic message for unknown codes (no raw code leak)', () => {
    expect(friendlyRejectionMessage('SOMETHING_NEW')).toBe(
      'Payment could not be verified. Please resubmit a valid screenshot from your current payment.'
    );
  });

  it('returns a message even when reason is empty', () => {
    expect(friendlyRejectionMessage(null)).toBeTruthy();
    expect(friendlyRejectionMessage(undefined)).toBeTruthy();
  });
});

describe('friendlyUserReason', () => {
  it('maps common user-facing codes', () => {
    expect(friendlyUserReason('AMOUNT_NOT_DETECTED')).toMatch(/could not read the amount/i);
    expect(friendlyUserReason('DUPLICATE_UTR')).toMatch(/already been used/i);
    expect(friendlyUserReason('LOW_OCR_CONFIDENCE')).toMatch(/clear enough/i);
  });

  it('returns null for unknown codes (caller decides fallback)', () => {
    expect(friendlyUserReason('SOMETHING_NEW')).toBeNull();
  });
});

describe('friendlyAdminReason', () => {
  it('maps common admin codes', () => {
    expect(friendlyAdminReason('AMOUNT_MISMATCH')).toMatch(/Amount does not match/i);
    expect(friendlyAdminReason('CONFLICTING_AMOUNTS')).toMatch(/Conflicting amounts/i);
  });

  it('returns the raw code for unknown codes so admins still see it', () => {
    expect(friendlyAdminReason('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });
});
