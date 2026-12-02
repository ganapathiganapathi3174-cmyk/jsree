/**
 * Unified Payment Verification Engine (paymentVerificationEngine/v2).
 *
 * ONE module performs the COMPLETE verification of a payment proof — for
 * BOTH registration payments and wallet top-ups:
 *
 *   1. image integrity      (imageIntegrity.js)
 *   2. preprocessing + OCR  (ocr.js / extractFields.js)
 *   3. field validators     (Check A amount, B receiver, C date/time,
 *                           D transaction id + duplicate pre-check,
 *                           B sender advisory)
 *   4. decision engine      (decisionEngine.js — four-state classification)
 *   5. provider verification + approval policy (providerVerification.js)
 *
 * Result contract — the four-state outcome is ALWAYS present:
 *
 *   validatePayment()  screenshot layer only (keeps the historical shape:
 *                      { success, approved, inconclusive, review, status,
 *                        reason, code, message, ... }).
 *
 *   verify()           full pipeline: screenshot layer + provider + policy,
 *                      returning { outcome, ... } where outcome is exactly
 *                      one of:
 *                        APPROVED            -> commit approval (caller
 *                                               reserves the UTR first)
 *                        REJECTED            -> definitive, persist
 *                        PENDING_VERIFICATION-> TECHNICAL no-decision
 *                                               (provider timeout/error):
 *                                               inconclusive:true, caller
 *                                               keeps the row resubmittable
 *                                               (never approve, never park,
 *                                               never label as fraud)
 *                        MANUAL_REVIEW       -> only reachable when the
 *                                               operator explicitly opts into
 *                                               SENDER_NAME_POLICY=review
 *                      plus a ready-to-persist `verificationResult`.
 *
 * OCR_TIMEOUT / OCR_FAILED / PREPROCESSING_FAILED / ENGINE_ERROR always
 * surface as inconclusive (success:false) — infrastructure can never become
 * a decision. Provider verification NEVER throws; a configured provider that
 * cannot answer fails safe to a retryable no-decision.
 */
import { validateImageIntegrity } from './screenshotIntegrity.js';
import { preprocessForOCR } from './ocr.js';
import { extractPaymentFields } from './extractFields.js';
import { validateAmount } from './amountValidation.js';
import { validateReceiver } from './receiverValidation.js';
import { validateDateTime } from './timestampValidation.js';
import { validateTransactionId } from './utrValidation.js';
import { validateSender } from './senderValidation.js';
import { matchReceiverName } from './ocrExtraction.js';
import { checkDuplicateTransaction } from './duplicateDetection.js';
import {
  ValidationDecisionEngine,
  codeForInconclusive,
  isInconclusiveReason,
  userMessageFor,
} from './decisionEngine.js';
import { resolveApprovalOutcome } from './paymentAuthenticity.js';
import { RECEIVER_UPI, RECEIVER_NAME, SENDER_NAME_POLICY } from '../../config/paymentConfig.js';
import { ENGINE_ID } from './auditHistory.js';

function inconclusiveResult(reason, details, timings, extra = {}) {
  return {
    success: false,
    approved: false,
    inconclusive: true,
    review: false,
    outcome: 'PENDING_VERIFICATION',
    status: 'PENDING_VERIFICATION',
    reason,
    code: codeForInconclusive(reason),
    message: userMessageFor(reason),
    details,
    timings,
    ...extra,
  };
}

// Compact admin diagnostics for paths that never reached the validators
// (integrity/preprocess/OCR failure): enough to see WHY there is no
// evidence without dumping internals.
function minimalAdminDiagnostics(failedCode, expectedAmount) {
  const technical = isInconclusiveReason(failedCode);
  return {
    failedCode: failedCode || null,
    technical: !!technical,
    genuineFailure: !technical,
    expectedAmount: expectedAmount ?? null,
    extractedAmounts: [],
    amountMethod: null,
    amountMatched: false,
    extractedUtr: null,
    utrExtracted: false,
    transactionDate: null,
    dateValid: false,
    receiverNameMatch: null,
    receiverUpi: null,
    duplicate: null,
    transactionStatus: null,
    ocrConfidence: null,
  };
}

// Full admin diagnostics attached to EVERY validatePayment result so the
// admin detail view can explain any outcome — especially early gate
// rejections where `extractedData` was never built. The full UTR is
// included here (admin detail only; list views must mask/omit it).
function buildAdminDiagnostics({
  reason, status, inconclusive, expectedAmount,
  amountValidation, extraction, dateTimeValidation,
  transactionIdValidation, duplicateCheck, checks,
}) {
  return {
    failedCode: reason || null,
    technical: inconclusive === true || isInconclusiveReason(reason),
    genuineFailure: status === 'REJECTED',
    expectedAmount: expectedAmount ?? null,
    extractedAmounts: amountValidation?.detected || extraction?.extractedAmounts || [],
    amountMethod: amountValidation?.method || null,
    amountMatched: amountValidation?.valid === true,
    extractedUtr: transactionIdValidation?.transactionId || null,
    utrExtracted: !!transactionIdValidation?.transactionId,
    transactionDate: dateTimeValidation?.transactionDate
      ? new Date(dateTimeValidation.transactionDate).toISOString()
      : null,
    dateValid: dateTimeValidation?.valid === true,
    receiverNameMatch: checks?.receiverName ? checks.receiverName.passed : null,
    receiverUpi: checks?.receiverUpi
      ? {
          expected: checks.receiverUpi.expected ?? null,
          detected: checks.receiverUpi.detected ?? null,
          matched: checks.receiverUpi.passed === true,
          method: checks.receiverUpi.method || null,
        }
      : null,
    duplicate: duplicateCheck
      ? { isDuplicate: duplicateCheck.isDuplicate === true, dbError: duplicateCheck.dbError || null }
      : null,
    transactionStatus: extraction?.transactionStatus?.status || null,
    ocrConfidence: typeof extraction?.ocrConfidence === 'number' ? extraction.ocrConfidence : null,
  };
}

// ─────────────────────────────────────────────────────────────
// Demo-only validation (PAYMENT_DEMO_MODE === 'true').
//
// Isolated demo environment: the ONLY checks that matter are
//   (1) recipient name == 'Jayaraj' (case / punctuation / honorific
//       insensitive, via the same matcher production uses)
//   (2) transaction date == current IST calendar day (time never checked)
//
// Binary outcome: both match -> APPROVED (demo_approved), otherwise
// REJECTED. Never PENDING_VERIFICATION, never MANUAL_REVIEW, and never
// amount / UPI / UTR / OCR-confidence / provider checks.
//
// Production is never affected: this branch runs only when
// PAYMENT_DEMO_MODE is explicitly 'true'. No real wallet credit or
// account activation happens here — the caller owns those side effects
// and must gate them on the demo flag.
// ─────────────────────────────────────────────────────────────
async function validateDemoPayment({
  imageBuffer,
  file = null,
  paymentRequest,
  serverTime = new Date(),
  timeoutMs = 60000,
  skipIntegrityCheck = false,
}) {
  const startTime = Date.now();
  const timings = {};

  const fail = (reason, extra = {}) => ({
    success: false,
    approved: false,
    inconclusive: false,
    review: false,
    outcome: 'REJECTED',
    status: 'REJECTED',
    reason,
    code: reason,
    message: `Demo verification failed: ${reason}.`,
    details: null,
    adminDiagnostics: minimalAdminDiagnostics(reason, paymentRequest?.expectedAmount),
    timings: { ...timings, total: Date.now() - startTime },
    ...extra,
  });

  try {
    // Stage 1: integrity — must be a valid image.
    const stage1Start = Date.now();
    const integrity = skipIntegrityCheck
      ? { valid: true, errors: [], warnings: ['integrity check skipped'] }
      : await validateImageIntegrity(imageBuffer, file);
    timings.stage1_integrity = Date.now() - stage1Start;
    if (!integrity.valid) {
      return fail('DEMO_IMAGE_INTEGRITY_FAILED', { details: integrity.errors });
    }

    // Stage 2: preprocessing.
    const stage2Start = Date.now();
    const preprocessResult = await preprocessForOCR(imageBuffer);
    timings.stage2_preprocess = Date.now() - stage2Start;
    if (!preprocessResult.success) {
      return fail('DEMO_PREPROCESSING_FAILED', { details: [preprocessResult.error] });
    }

    // Stage 3: OCR extraction — we need the recipient name and the date.
    const stage3Start = Date.now();
    const deadline = startTime + timeoutMs;
    let extraction;
    try {
      extraction = await extractPaymentFields(imageBuffer, {
        deadline,
        expectedAmount: paymentRequest.expectedAmount,
        receiverUpi: paymentRequest.receiverUpi || RECEIVER_UPI,
      });
    } catch (ocrErr) {
      timings.stage3_extraction = Date.now() - stage3Start;
      return fail('DEMO_OCR_FAILED');
    }
    timings.stage3_extraction = Date.now() - stage3Start;
    if (!extraction.success) {
      return fail('DEMO_OCR_FAILED');
    }
    if (extraction.unreadable) {
      return fail('DEMO_OCR_UNREADABLE');
    }

    // Name check: recipient must be Jayaraj.
    const expectedName = paymentRequest.receiverName || 'Jayaraj';
    const nameValidation = matchReceiverName(extraction.extractedReceiverNames || [], expectedName);
    const nameMatch = nameValidation.match === true;

    // Date check: must be the current IST calendar day. Time never checked.
    let bestDateTimeEntry = null;
    for (const dt of extraction.extractedDateTimes || []) {
      if (dt.hasTime) {
        bestDateTimeEntry = dt;
        break;
      }
      if (!bestDateTimeEntry) {
        bestDateTimeEntry = dt;
      }
    }
    const dateValidation = validateDateTime(bestDateTimeEntry, serverTime);
    const dateValid = dateValidation.valid === true;

    timings.total = Date.now() - startTime;

    if (nameMatch && dateValid) {
      return {
        success: true,
        approved: true,
        inconclusive: false,
        review: false,
        outcome: 'APPROVED',
        status: 'APPROVED',
        reason: null,
        code: null,
        message: null,
        details: null,
        checks: {
          receiverName: {
            passed: true,
            advisory: false,
            reason: null,
            expected: expectedName,
            detected: (extraction.extractedReceiverNames || [])[0] || null,
            method: nameValidation.method || null,
          },
          transactionDate: {
            passed: true,
            reason: null,
            code: null,
            detected: dateValidation.transactionDate
              ? dateValidation.transactionDate.toISOString()
              : null,
            timezone: dateValidation.timezone || null,
          },
        },
        upiDiagnostics: null,
        nameDiagnostics: {
          enabled: true,
          advisory: false,
          expected: expectedName,
          matched: nameValidation.matchedName || nameValidation.matched || null,
          candidates: extraction.extractedReceiverNames || [],
          matchMethod: nameValidation.method || null,
        },
        transactionId: null,
        matchedAmount: null,
        matchedReceiver: nameValidation.matchedName || nameValidation.matched || null,
        transactionDate: dateValidation.transactionDate || null,
        transactionStatus: extraction.transactionStatus,
        ocrConfidence: extraction.ocrConfidence,
        extractedData: {
          amounts: extraction.extractedAmounts || [],
          receiverNames: extraction.extractedReceiverNames || [],
          senderNames: extraction.extractedSenderNames || [],
          utrs: extraction.extractedUTRs || [],
          upis: extraction.extractedUPIs || [],
          dates: extraction.extractedDateTimes || [],
          ocrConfidence: extraction.ocrConfidence,
          transactionStatus: extraction.transactionStatus,
          ocrTextLength: (extraction.ocrText || '').length,
        },
        senderValidation: null,
        auditLog: [],
        timings,
        adminDiagnostics: {
          failedCode: null,
          technical: false,
          genuineFailure: false,
          expectedAmount: paymentRequest.expectedAmount ?? null,
          extractedAmounts: extraction.extractedAmounts || [],
          amountMethod: null,
          amountMatched: null,
          extractedUtr: null,
          utrExtracted: false,
          transactionDate: dateValidation.transactionDate
            ? new Date(dateValidation.transactionDate).toISOString()
            : null,
          dateValid,
          receiverNameMatch: nameMatch,
          receiverUpi: null,
          duplicate: null,
          transactionStatus: extraction.transactionStatus?.status || null,
          ocrConfidence:
            typeof extraction.ocrConfidence === 'number' ? extraction.ocrConfidence : null,
        },
      };
    }

    // Either name or date failed -> definitive demo rejection.
    let reason = 'DEMO_VALIDATION_FAILED';
    if (!nameMatch && !dateValid) {
      reason = 'DEMO_NAME_AND_DATE_MISMATCH';
    } else if (!nameMatch) {
      reason = 'DEMO_NAME_MISMATCH';
    } else {
      reason = 'DEMO_DATE_MISMATCH';
    }

    return fail(reason);
  } catch (error) {
    return fail('DEMO_ENGINE_ERROR', {
      details: [error?.message || 'Internal validation error'],
    });
  }
}

export class PaymentVerificationEngine {
  constructor() {
    this.decisionEngine = new ValidationDecisionEngine();
  }

  // ───────────────────────────────────────────────────────────
  // Screenshot layer: integrity -> preprocess -> OCR -> validators ->
  // duplicate pre-check -> decision engine. No provider call, no policy.
  // ───────────────────────────────────────────────────────────
  async validatePayment({
    imageBuffer,
    file = null,
    paymentRequest, // { type, expectedAmount, paymentId, userId, receiverName, receiverUpi, ... }
    serverTime = new Date(),
    timeoutMs = 60000,
    // TEST-ONLY escape hatch: legacy verification tests feed synthetic
    // buffers that are not decodable images. Production never sets this.
    skipIntegrityCheck = false,
  }) {
    const startTime = Date.now();
    const timings = {};

    // Demo mode (isolated environment only): the ONLY checks that matter are
    // recipient name == 'Jayaraj' and transaction date == today's IST date.
    // Binary approve/reject — never pending, never manual review, never
    // amount / UPI / UTR / OCR-confidence / provider checks. Production is
    // never affected because this branch runs only when PAYMENT_DEMO_MODE is
    // explicitly 'true'.
    if (process.env.PAYMENT_DEMO_MODE === 'true') {
      return await validateDemoPayment({
        imageBuffer,
        file,
        paymentRequest,
        serverTime,
        timeoutMs,
        skipIntegrityCheck,
      });
    }

    try {
      // Stage 1: Image Integrity (magic bytes + decode probe)
      const stage1Start = Date.now();
      const integrity = skipIntegrityCheck
        ? { valid: true, errors: [], warnings: ['integrity check skipped'] }
        : await validateImageIntegrity(imageBuffer, file);
      timings.stage1_integrity = Date.now() - stage1Start;

      if (!integrity.valid) {
        return {
          success: false,
          approved: false,
          inconclusive: false,
          review: false,
          outcome: 'REJECTED',
          status: 'REJECTED',
          reason: 'IMAGE_INTEGRITY_FAILED',
          code: 'IMAGE_INTEGRITY_FAILED',
          message: 'The uploaded file is not a valid image. Please upload a screenshot of your payment receipt.',
          details: integrity.errors,
          adminDiagnostics: minimalAdminDiagnostics('IMAGE_INTEGRITY_FAILED', paymentRequest?.expectedAmount),
          timings,
        };
      }

      // Stage 2: Preprocessing — a failure here is infrastructure, never a
      // decision about the payment.
      const stage2Start = Date.now();
      const preprocessResult = await preprocessForOCR(imageBuffer);
      timings.stage2_preprocess = Date.now() - stage2Start;

      if (!preprocessResult.success) {
        return inconclusiveResult('PREPROCESSING_FAILED', [preprocessResult.error], timings, {
          adminDiagnostics: minimalAdminDiagnostics('PREPROCESSING_FAILED', paymentRequest?.expectedAmount),
        });
      }

      // Stage 3: OCR Extraction (conditional recovery passes). The RAW
      // buffer is handed over so the primary pass and every recovery pass
      // share one preprocessing memo entry.
      const stage3Start = Date.now();
      const deadline = startTime + timeoutMs;
      let extraction;
      try {
        extraction = await extractPaymentFields(imageBuffer, {
          deadline,
          expectedAmount: paymentRequest.expectedAmount,
          receiverUpi: paymentRequest.receiverUpi || RECEIVER_UPI,
        });
      } catch (ocrErr) {
        const diag = minimalAdminDiagnostics(
          ocrErr?.code === 'OCR_TIMEOUT' ? 'OCR_TIMEOUT'
            : ocrErr?.code === 'OCR_WORKER_UNAVAILABLE' ? 'OCR_WORKER_UNAVAILABLE'
            : 'OCR_FAILED',
          paymentRequest?.expectedAmount,
        );
        if (ocrErr?.code === 'OCR_TIMEOUT') {
          return inconclusiveResult('OCR_TIMEOUT', [ocrErr.message], { ...timings, stage3_extraction: Date.now() - stage3Start }, { adminDiagnostics: diag });
        }
        if (ocrErr?.code === 'OCR_WORKER_UNAVAILABLE') {
          // Infrastructure, not evidence: the OCR worker died/was recycled.
          // Inconclusive + retryable, never a decision about the payment.
          return inconclusiveResult('OCR_WORKER_UNAVAILABLE', [ocrErr.message], {
            ...timings,
            stage3_extraction: Date.now() - stage3Start,
          }, { adminDiagnostics: diag });
        }
        return inconclusiveResult('OCR_FAILED', [ocrErr?.message || 'OCR failed'], {
          ...timings,
          stage3_extraction: Date.now() - stage3Start,
        }, { adminDiagnostics: diag });
      }
      timings.stage3_extraction = Date.now() - stage3Start;

      if (!extraction.success) {
        return inconclusiveResult('OCR_FAILED', ['Failed to extract payment details'], timings, {
          adminDiagnostics: minimalAdminDiagnostics('OCR_FAILED', paymentRequest?.expectedAmount),
        });
      }

      // Find best date/time entry
      let bestDateTimeEntry = null;
      for (const dt of extraction.extractedDateTimes || []) {
        if (dt.hasTime) {
          bestDateTimeEntry = dt;
          break;
        } else if (!bestDateTimeEntry) {
          bestDateTimeEntry = dt;
        }
      }

      // Stage 4-7: Validations
      const stage4Start = Date.now();
      const amountValidation = validateAmount(
        extraction.extractedAmounts,
        paymentRequest.expectedAmount,
        {
          contextualAmounts: extraction.contextualAmounts,
          lineBareAmounts: extraction.lineBareAmounts,
        },
      );
      timings.stage4_amount = Date.now() - stage4Start;

      const stage5Start = Date.now();
      const receiverName = paymentRequest.receiverName !== undefined
        ? paymentRequest.receiverName
        : RECEIVER_NAME;
      const receiverValidation = validateReceiver(extraction.extractedReceiverNames, receiverName);
      timings.stage5_receiver = Date.now() - stage5Start;

      const stage6Start = Date.now();
      const dateTimeValidation = validateDateTime(bestDateTimeEntry, serverTime);
      timings.stage6_datetime = Date.now() - stage6Start;

      const stage7Start = Date.now();
      const transactionIdValidation = validateTransactionId(extraction.extractedUTRs);
      timings.stage7_transactionId = Date.now() - stage7Start;

      // Stage 7b: sender (payer) name — advisory identity check (Rule B).
      // Disabled automatically when no expected payer identity is supplied
      // or the policy is 'off'; an unreadable sender line never blocks.
      const senderPolicy = paymentRequest.senderPolicy || SENDER_NAME_POLICY;
      const senderValidation = validateSender(
        extraction.extractedSenderNames,
        paymentRequest.expectedPayerName || null,
        senderPolicy,
      );

      // Stage 8: Duplicate pre-check (advisory — the AUTHORITATIVE gate is
      // the atomic approved_utrs reservation the caller performs on commit).
      const stage8Start = Date.now();
      const duplicateCheck = await checkDuplicateTransaction(
        transactionIdValidation.transactionId,
        paymentRequest.type === 'registration' ? paymentRequest.paymentId : null,
        paymentRequest.type === 'topup' ? paymentRequest.paymentId : null,
      );
      timings.stage8_duplicate = Date.now() - stage8Start;

      // Stage 9-10: Decision
      const stage9Start = Date.now();
      const decision = await this.decisionEngine.decide({
        integrity,
        extraction,
        amountValidation,
        receiverValidation,
        dateTimeValidation,
        transactionIdValidation,
        duplicateCheck,
        senderValidation,
        paymentRequest,
      });
      timings.stage9_decision = Date.now() - stage9Start;

      timings.total = Date.now() - startTime;

      const adminDiagnostics = buildAdminDiagnostics({
        reason: decision.reason || null,
        status: decision.status || null,
        inconclusive: decision.inconclusive === true,
        expectedAmount: paymentRequest.expectedAmount,
        amountValidation,
        extraction,
        dateTimeValidation,
        transactionIdValidation,
        duplicateCheck,
        checks: decision.checks,
      });

      return {
        success: true,
        approved: decision.approved === true,
        inconclusive: decision.inconclusive === true,
        review: decision.review === true,
        outcome: decision.status || null,
        status: decision.status || null,
        reason: decision.reason || null,
        code: decision.code || null,
        message: decision.message || null,
        details: decision.details,
        checks: decision.checks,
        upiDiagnostics: decision.upiDiagnostics || null,
        nameDiagnostics: decision.nameDiagnostics || null,
        adminDiagnostics,
        transactionId: decision.transactionId || null,
        matchedAmount: decision.matchedAmount,
        matchedReceiver: decision.matchedReceiver || null,
        transactionDate: decision.transactionDate,
        transactionStatus: decision.transactionStatus,
        ocrConfidence: decision.ocrConfidence,
        extractedData: decision.extractedData,
        senderValidation: senderValidation.applicable ? senderValidation : null,
        auditLog: decision.auditLog,
        timings,
      };
    } catch (error) {
      const timingsFinal = { ...timings, total: Date.now() - startTime };
      console.error('[PaymentVerificationEngine] Error:', error);
      const diag = minimalAdminDiagnostics(
        error?.code === 'OCR_TIMEOUT' ? 'OCR_TIMEOUT'
          : error?.code === 'OCR_WORKER_UNAVAILABLE' ? 'OCR_WORKER_UNAVAILABLE'
          : 'ENGINE_ERROR',
        paymentRequest?.expectedAmount,
      );
      if (error?.code === 'OCR_TIMEOUT') {
        return inconclusiveResult('OCR_TIMEOUT', [error.message], timingsFinal, { adminDiagnostics: diag });
      }
      if (error?.code === 'OCR_WORKER_UNAVAILABLE') {
        return inconclusiveResult('OCR_WORKER_UNAVAILABLE', [error.message], timingsFinal, { adminDiagnostics: diag });
      }
      return inconclusiveResult('ENGINE_ERROR', [error.message || 'Internal validation error'], timingsFinal, { adminDiagnostics: diag });
    }
  }

  // ───────────────────────────────────────────────────────────
  // Full pipeline: screenshot layer + provider verification + approval
  // policy -> four-state outcome with a ready-to-persist
  // verificationResult. This is the ONE entry both flows call.
  //
  // The caller owns persistence: guarded status transition, atomic UTR
  // reservation (commit-time duplicate gate), approval side effects.
  // ───────────────────────────────────────────────────────────
  async verify({
    imageBuffer,
    file = null,
    paymentRequest,
    purpose, // 'registration' | 'topup'
    serverTime = new Date(),
    timeoutMs = 60000,
    skipIntegrityCheck = false,
  }) {
    const screenshot = await this.validatePayment({
      imageBuffer,
      file,
      paymentRequest,
      serverTime,
      timeoutMs,
      skipIntegrityCheck,
    });

    // Inconclusive (OCR/infra): never a decision, never an approval — the
    // caller keeps the record resubmittable and throws a retryable error.
    // (Definitive gates failures — including image integrity — carry
    // inconclusive:false and fall through to REJECTED / MANUAL_REVIEW.)
    // In the isolated demo environment there is no pending/review state: a
    // technical failure means name + date could not be confirmed, so reject.
    if (screenshot.inconclusive === true) {
      if (process.env.PAYMENT_DEMO_MODE === 'true') {
        return {
          ...screenshot,
          outcome: 'REJECTED',
          status: 'REJECTED',
          reason: screenshot.reason || 'DEMO_VERIFICATION_FAILED',
          inconclusive: false,
          review: false,
          decision: 'rejected',
        };
      }
      return { ...screenshot, outcome: 'PENDING_VERIFICATION' };
    }

    // Definitive rejection or ambiguous (manual review) from the gates.
    if (!screenshot.approved) {
      // Two-state demo policy: a completed demo validation that failed a
      // gate finalizes as REJECTED — never MANUAL_REVIEW (there is no admin
      // review in the isolated demo environment). Real payments keep the
      // review path so SENDER_NAME_POLICY=review still parks for an operator.
      const demoRejected = process.env.PAYMENT_DEMO_MODE === 'true';
      const outcome = (!demoRejected && screenshot.review === true) ? 'MANUAL_REVIEW' : 'REJECTED';
      // Top-ups present DUPLICATE_TRANSACTION as the UTR-specific reason.
      const reason = outcome === 'REJECTED' && purpose === 'topup' && screenshot.reason === 'DUPLICATE_TRANSACTION'
        ? 'DUPLICATE_UTR'
        : screenshot.reason;
      const verificationResult = {
        ...screenshot,
        decision: outcome === 'MANUAL_REVIEW' ? 'manual_review' : 'rejected',
        status: outcome,
        reason,
        utr: screenshot.transactionId || null,
        engine: ENGINE_ID,
        ...(demoRejected ? { _demo: true } : {}),
      };
      return { ...screenshot, reason, outcome, verificationResult };
    }

    // Demo auto-approval: when PAYMENT_DEMO_MODE is true and the screenshot
    // passed every mandatory gate (already validated above), approve without
    // provider confirmation. The caller (paymentService / topupService) will
    // activate the demo account / credit the demo wallet exactly once via the
    // _demo flag, while skipping UTR reservation and all real-provider side
    // effects. Never runs unless PAYMENT_DEMO_MODE is explicitly enabled.
    if (process.env.PAYMENT_DEMO_MODE === 'true') {
      const verificationResult = {
        ...screenshot,
        decision: 'demo_approved',
        status: 'APPROVED',
        reason: 'DEMO_APPROVAL',
        _demo: true,
        utr: null, // UTR reservation skipped in demo mode
        transactionId: null, // UTR ID cleared in demo mode
        provider: null,
        engine: ENGINE_ID,
      };
      return {
        ...screenshot,
        outcome: 'APPROVED',
        approved: true,
        provider: null,
        verificationResult,
      };
    }

    // Screenshot passed every gate — provider confirmation (when a provider
    // is configured) + the deterministic approval policy decide between
    // APPROVED, REJECTED and a retryable no-decision. NEVER throws.
    const resolution = await resolveApprovalOutcome({
      transactionId: screenshot.transactionId,
      matchedAmount: screenshot.matchedAmount,
      receiverUpi: paymentRequest?.receiverUpi || RECEIVER_UPI,
    });

    if (resolution.outcome === 'APPROVED') {
      const verificationResult = {
        ...screenshot,
        decision: 'approved',
        status: 'APPROVED',
        reason: null,
        utr: screenshot.transactionId || null,
        provider: resolution.provider,
        engine: ENGINE_ID,
      };
      return {
        ...screenshot,
        outcome: 'APPROVED',
        approved: true,
        provider: resolution.provider,
        verificationResult,
      };
    }

    if (resolution.outcome === 'REJECTED') {
      const reason = resolution.reason || 'PROVIDER_TRANSACTION_NOT_FOUND';
      const verificationResult = {
        ...screenshot,
        decision: 'rejected',
        status: 'REJECTED',
        reason,
        utr: screenshot.transactionId || null,
        provider: resolution.provider,
        engine: ENGINE_ID,
      };
      return {
        ...screenshot,
        approved: false,
        outcome: 'REJECTED',
        reason,
        code: reason,
        message: userMessageFor(reason),
        provider: resolution.provider,
        verificationResult,
      };
    }

    // MANUAL_REVIEW from the approval policy: no trusted payment provider
    // could confirm the transaction (mode 'none' / provider not configured).
    // The screenshot passed every mandatory gate, but a screenshot alone is
    // never an approval — park for provider confirmation or an admin
    // decision. NOT inconclusive: the row is a deliberate, explainable park.
    if (resolution.outcome === 'MANUAL_REVIEW') {
      const reason = resolution.reason || 'PROVIDER_NOT_CONFIGURED';
      const verificationResult = {
        ...screenshot,
        decision: 'manual_review',
        status: 'MANUAL_REVIEW',
        reason,
        utr: screenshot.transactionId || null,
        provider: resolution.provider,
        engine: ENGINE_ID,
      };
      return {
        ...screenshot,
        approved: false,
        inconclusive: false,
        review: true,
        outcome: 'MANUAL_REVIEW',
        reason,
        code: reason,
        message: userMessageFor(reason),
        provider: resolution.provider,
        verificationResult,
      };
    }

    // PENDING_VERIFICATION from the resolution stage is always a TECHNICAL
    // failure (configured provider timed out / errored / misconfigured).
    // Surface it as INCONCLUSIVE: the caller records a no-decision attempt,
    // the row stays resubmittable, and the user gets an honest retry message.
    // It is never fraud, never an approval, and never a manual-review park.
    const reason = resolution.reason || 'PROVIDER_UNAVAILABLE';
    return {
      ...screenshot,
      success: false,
      approved: false,
      inconclusive: true,
      review: false,
      outcome: 'PENDING_VERIFICATION',
      status: 'PENDING_VERIFICATION',
      reason,
      code: reason,
      message: userMessageFor(reason),
      provider: resolution.provider,
      details: { provider: resolution.provider },
      verificationResult: {
        ...screenshot,
        decision: null,
        ocrDecision: 'approved',
        status: 'PENDING_VERIFICATION',
        reason,
        utr: screenshot.transactionId || null,
        provider: resolution.provider,
        engine: ENGINE_ID,
      },
    };
  }
}

export const paymentVerificationEngine = new PaymentVerificationEngine();
export default paymentVerificationEngine;
