// Central user/admin-facing labels for payment verification reason codes.
// Internal codes are never shown raw to normal users (unknown codes fall
// back to a generic but honest message instead of leaking internals).

// Full messages shown to end users on registration/payment flows.
// Returns null only when reason is empty; always a complete sentence
// otherwise (default covers unknown codes).
export function friendlyRejectionMessage(reason) {
  switch (reason) {
    case 'AMOUNT_MISMATCH':
      return 'The screenshot amount does not match your plan amount. Please pay the exact amount and upload that screenshot.';
    case 'AMOUNT_NOT_DETECTED':
      return 'We could not read the amount from your screenshot. Please upload a clearer, uncropped screenshot of the full payment confirmation.';
    case 'UPI_MISMATCH':
      return 'The screenshot shows a different recipient. Please pay to the UPI ID shown on this screen.';
    case 'RECEIVER_NAME_MISMATCH':
      return 'The screenshot shows a different recipient name. Please pay to the account shown on this screen.';
    case 'RECEIVER_NAME_INCOMPLETE':
      return 'The recipient name in your screenshot is only partially visible. Please upload a screenshot showing the full recipient name.';
    case 'RECEIVER_NAME_NOT_CONFIGURED':
      return 'Your payment is being reviewed by our team because we could not confirm the recipient name.';
    case 'RECEIVER_NAME_UNREADABLE':
      return 'We could not read the recipient name from your screenshot. Please upload a clearer screenshot showing the full recipient name.';
    case 'PENDING_PROVIDER_VERIFICATION':
      return 'Your screenshot passed automated checks, but the payment could not be confirmed with the payment provider yet. It is pending verification.';
    case 'EXTERNAL_PAYMENT_CONFIRMATION_REQUIRED':
      return 'Your screenshot passed automated checks and is awaiting confirmation. It is pending verification.';
    case 'INVALID_PAYMENT_DATE':
      return 'The transaction date on the screenshot is not today\'s date. Please upload the screenshot from your current payment.';
    case 'PAYMENT_DATE_NOT_DETECTED':
      return 'We could not read the payment date from your screenshot. Please upload a screenshot that shows the transaction date.';
    case 'TRANSACTION_FAILED':
      return 'The screenshot shows a failed or pending transaction. Only completed payments can be verified.';
    case 'MISSING_UTR':
      return 'No transaction ID was found in the screenshot. Please upload the full confirmation screen.';
    case 'LOW_OCR_CONFIDENCE':
      return 'The screenshot was not clear enough to verify. Please upload a sharper, uncropped screenshot.';
    case 'LOW_FIELD_CONFIDENCE':
      return 'We could not read every detail of your payment with enough confidence. Please upload a sharper, uncropped screenshot.';
    case 'DUPLICATE_UTR':
    case 'DUPLICATE_TRANSACTION':
      return 'This payment has already been used. Please complete a fresh payment and upload its screenshot.';
    case 'CONFLICTING_AMOUNTS':
      return 'We found conflicting amounts on your screenshot. Please upload a clearer screenshot of the payment confirmation.';
    case 'IMAGE_INTEGRITY_FAILED':
      return 'The uploaded file is not a valid image. Please upload a screenshot of your payment receipt.';
    case 'DEMO_SCREENSHOT':
      return 'Sample or demo screenshots are not accepted. Please upload your real payment confirmation.';
    case 'PAYMENT_EXPIRED':
      return 'This payment request has expired. Please create a new payment request.';
    default:
      return 'Payment could not be verified. Please resubmit a valid screenshot from your current payment.';
  }
}

// Short one-line labels for the end-user payment status page.
export function friendlyUserReason(code) {
  const map = {
    EXTERNAL_PAYMENT_CONFIRMATION_REQUIRED: 'Your screenshot passed automated checks and is awaiting final confirmation.',
    PENDING_PROVIDER_VERIFICATION: 'Your payment could not be confirmed with the payment provider yet — it stays pending.',
    SENDER_NAME_MISMATCH: 'The payer name on the screenshot did not match your name — an administrator will review it.',
    DUPLICATE_UTR: 'This transaction reference has already been used for another payment.',
    DUPLICATE_TRANSACTION: 'This transaction reference has already been used for another payment.',
    AMOUNT_MISMATCH: 'The amount on the screenshot did not match the expected amount.',
    AMOUNT_NOT_DETECTED: 'We could not read the amount from your screenshot.',
    CONFLICTING_AMOUNTS: 'We found conflicting amounts on your screenshot.',
    UPI_MISMATCH: 'The receiver UPI on the screenshot did not match the expected recipient.',
    RECEIVER_NAME_MISMATCH: 'The recipient name on the screenshot did not match the expected recipient.',
    RECEIVER_NAME_INCOMPLETE: 'The recipient name on the screenshot is only partially visible.',
    RECEIVER_NAME_UNREADABLE: 'We could not read the recipient name from your screenshot.',
    RECEIVER_NAME_NOT_CONFIGURED: 'Your payment needs a manual review because the recipient name is not configured.',
    INVALID_PAYMENT_DATE: 'The transaction date on the screenshot is not today\'s date.',
    PAYMENT_EXPIRED: 'The 30-minute payment window had ended for this request.',
    TRANSACTION_FAILED: 'The screenshot shows a failed or pending transaction.',
    MISSING_UTR: 'No transaction reference was found on the screenshot.',
    LOW_OCR_CONFIDENCE: 'The screenshot was not clear enough to verify.',
    IMAGE_INTEGRITY_FAILED: 'The uploaded file is not a valid image.',
    OCR_TIMEOUT: 'Verification took too long — please upload the screenshot again.',
    OCR_UNREADABLE: 'We could not read the screenshot clearly enough.',
    DEMO_SCREENSHOT: 'Sample or demo screenshots are not accepted.',
  };
  return map[code] || null;
}

// Short labels for the admin payments table/detail view.
export function friendlyAdminReason(code) {
  const map = {
    EXTERNAL_PAYMENT_CONFIRMATION_REQUIRED: 'Screenshot verified — awaiting provider/human confirmation',
    PENDING_PROVIDER_VERIFICATION: 'Provider confirmation unavailable/pending',
    SENDER_NAME_MISMATCH: 'Payer name mismatch — needs human review',
    DUPLICATE_UTR: 'Transaction reference already used',
    DUPLICATE_TRANSACTION: 'Transaction reference already used',
    AMOUNT_MISMATCH: 'Amount does not match expected',
    AMOUNT_NOT_DETECTED: 'Amount could not be read from the screenshot',
    CONFLICTING_AMOUNTS: 'Conflicting amounts detected on the screenshot',
    UPI_MISMATCH: 'Paid to a different UPI ID',
    RECEIVER_NAME_MISMATCH: 'Recipient name mismatch',
    RECEIVER_NAME_INCOMPLETE: 'Recipient name only partially visible',
    RECEIVER_NAME_UNREADABLE: 'Recipient name could not be read',
    RECEIVER_NAME_NOT_CONFIGURED: 'Receiver name not configured — manual review required',
    INVALID_PAYMENT_DATE: 'Transaction date is not today\'s date',
    PAYMENT_EXPIRED: 'Payment window expired',
    TRANSACTION_FAILED: 'Transaction not marked completed',
    MISSING_UTR: 'No transaction reference found',
    LOW_OCR_CONFIDENCE: 'Screenshot was not clear enough to verify',
    IMAGE_INTEGRITY_FAILED: 'Uploaded file is not a valid image',
    DEMO_SCREENSHOT: 'Demo/sample screenshot detected',
    PREPROCESSING_FAILED: 'Verification could not be completed',
    ENGINE_ERROR: 'Verification could not be completed',
  };
  return map[code] || code || null;
}
