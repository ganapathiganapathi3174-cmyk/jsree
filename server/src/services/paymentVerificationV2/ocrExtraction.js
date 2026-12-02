import sharp from 'sharp';
import {
  normalizeAmount as _normalizeAmount,
  normalizeUpiId,
  normalizeUtrValue,
  buildIstDate,
  monthNumber,
} from '../../utils/paymentNormalize.js';
import { TIMEZONE as _TIMEZONE, IST_UTC_OFFSET_MS, OCR_JOB_TIMEOUT_MS, OCR_INIT_TIMEOUT_MS } from '../../config/paymentConfig.js';

export const IST_TIMEZONE = _TIMEZONE;

// ─────────────────────────────────────────────────────────────
// libvips memory budget (resource hardening ONLY).
//
// sharp's defaults are tuned for a workstation: an operation cache that holds
// up to 50 MB of freed buffers plus one worker thread per CPU core. The amount
// recovery chain renders ~125 OCR inputs from a single screenshot, so those
// defaults are what pushed peak RSS past the 512 MB Render Free limit and got
// the process OOM-killed mid-verification.
//
// concurrency(1) -> one libvips thread, so a pipeline is not duplicated per core
// cache(false)   -> no retained operation cache
//
// Neither setting alters a single pixel or OCR argument: identical operations
// are still applied, in the same order, to the same input buffers.
// ─────────────────────────────────────────────────────────────
sharp.concurrency(1);
sharp.cache(false);

// ─────────────────────────────────────────────────────────────
// Shared Tesseract scheduler — worker lifecycle, watchdog and admission.
//
// Same engine, same language ('eng'), same default job options, same
// input buffers, same result order — only the execution is bounded:
// every recognize call in this module queues through ONE reused worker
// instead of spawning (and CDN-loading) a fresh worker per call.
//
// WHY THE WATCHDOG AND THE DISPATCH CHAIN EXIST (production root cause)
//
// tesseract.js's scheduler has no job timeout. `queue()` marks the worker
// busy until the job promise settles and will not dequeue anything else
// until then. Proven behaviour (see __ocrprobe3.mjs): once the worker
// thread dies — worker-thread OOM on the 512 MB instance is the documented
// trigger — `scheduler.addJob()` NEVER settles, the queue jams, and every
// later job waits forever. Combined with the caller's deadline race that
// turns into a permanent storm of OCR_TIMEOUT for every payment until the
// process is restarted, with no recovery path in the old code
// (`closeOCRWorkers()` only ran on SIGTERM/SIGINT).
//
// Fixes, without changing any OCR output:
//   1. DISPATCH CHAIN — at most ONE job is ever handed to the scheduler,
//      so tesseract's queue can never grow and an abandoned (timed-out)
//      job can never pile up in front of the next request's jobs.
//   2. ADMISSION — a job is only dispatched while the caller still has
//      budget left; a caller whose deadline already passed never enqueues.
//   3. WATCHDOG — a job that outlives OCR_JOB_TIMEOUT_MS means the worker
//      is dead/hung: the scheduler is terminated and recreated on the spot
//      (bounded recovery) and the caller gets OCR_WORKER_UNAVAILABLE, an
//      inconclusive technical failure that is retried, never a decision.
//   4. INIT BOUND — `createWorker('eng')` is raced against
//      OCR_INIT_TIMEOUT_MS because tesseract.js swallows init failures
//      with `.catch(() => {})`, which would otherwise hang forever.
//
// Workers are created lazily on first use and released deterministically
// via closeOCRWorkers() / process exit hooks below.
// ─────────────────────────────────────────────────────────────
let __ocrScheduler = null;
let __ocrSchedulerPromise = null;
let __ocrExitHooksInstalled = false;

// Serializes dispatch onto the single shared worker (see fix 1 above).
let __ocrDispatchChain = Promise.resolve();

// Diagnostics surfaced to the admin retry workflow / tests.
const __ocrHealth = {
  created: 0,
  recycled: 0,
  watchdogTriggers: 0,
  jobsDispatched: 0,
  jobsSucceeded: 0,
  lastRecycleAt: null,
  lastError: null,
};

function ocrWorkerUnavailableError(message) {
  const err = new Error(message || 'OCR worker is unavailable; verification will be retried');
  err.code = 'OCR_WORKER_UNAVAILABLE';
  return err;
}

async function destroyScheduler(sched) {
  if (!sched) return;
  try { await sched.terminate(); } catch { /* best-effort */ }
}

export async function closeOCRWorkers() {
  const sched = __ocrScheduler;
  const p = __ocrSchedulerPromise;
  __ocrScheduler = null;
  __ocrSchedulerPromise = null;
  await Promise.allSettled([destroyScheduler(sched), p && typeof p.then === 'function' ? p.catch(() => {}) : null]);
}

// Bounded recovery: drop the current (possibly dead) scheduler and let the
// next call build a fresh one. Safe to call at any time; concurrent callers
// share one chain so two recycles can never interleave.
export async function recycleOCRWorkers(reason = 'watchdog') {
  __ocrHealth.recycled += 1;
  __ocrHealth.lastRecycleAt = Date.now();
  __ocrHealth.lastError = reason;
  await closeOCRWorkers();
}

export function getOCRHealth() {
  return { ...__ocrHealth, queueDepth: 0, healthy: __ocrScheduler != null };
}

function installOCRExitHooks() {
  if (__ocrExitHooksInstalled) return;
  __ocrExitHooksInstalled = true;
  for (const sig of ['SIGTERM', 'SIGINT']) {
    try {
      process.once(sig, () => { closeOCRWorkers().catch(() => {}); });
    } catch { /* non-Node runtimes */ }
  }
}

async function createSchedulerBounded() {
  const { default: Tesseract } = await import('tesseract.js');
  const scheduler = Tesseract.createScheduler();
  // Race the init: tesseract.js's createWorker swallows a failed
  // loadLanguage/initialize with `.catch(() => {})`, leaving the returned
  // promise pending forever. Without this bound a single bad init would
  // hang every future verification.
  const worker = await Promise.race([
    Tesseract.createWorker('eng'),
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(ocrWorkerUnavailableError(
        `OCR worker initialization exceeded ${OCR_INIT_TIMEOUT_MS} ms`,
      )), OCR_INIT_TIMEOUT_MS);
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
  scheduler.addWorker(worker);
  return scheduler;
}

async function getOCRScheduler() {
  if (__ocrScheduler) return __ocrScheduler;
  if (!__ocrSchedulerPromise) {
    installOCRExitHooks();
    __ocrSchedulerPromise = createSchedulerBounded()
      .then((scheduler) => {
        __ocrScheduler = scheduler;
        __ocrHealth.created += 1;
        return scheduler;
      })
      .catch((err) => {
        // Always allow the NEXT request to retry a failed init instead of
        // latching onto a permanently rejected/hung promise.
        __ocrSchedulerPromise = null;
        __ocrHealth.lastError = err?.message || 'worker init failed';
        throw err;
      });
  }
  return __ocrSchedulerPromise;
}

// Drop-in replacement for `Tesseract.recognize(buffer, 'eng', {})`.
// Returns the identical { text, confidence } shape.
//
// Optional `deadline` (epoch ms) bounds execution: a job that would start
// after — or run past — the deadline rejects with code OCR_TIMEOUT instead
// of hanging the request.
function ocrTimeoutError() {
  const err = new Error('Screenshot verification exceeded its OCR time budget');
  err.code = 'OCR_TIMEOUT';
  return err;
}

function pastDeadline(deadline) {
  return deadline != null && Date.now() >= deadline;
}

// Recovery-budget stop check.
//
// `deadline` is the HARD deadline for the whole verification attempt: when it
// is reached the attempt fails closed with OCR_TIMEOUT (an inconclusive,
// retryable outcome that can never be read as an approval).
//
// `softDeadline` is the RECOVERY BUDGET for the current stage: when it is
// reached the stage stops and returns the evidence it has collected so far.
// Cutting a stage must not throw away what was already read — that evidence
// is what decides "amount unreadable" vs "amount read but wrong".
//
// Returns 'hard' (throw OCR_TIMEOUT), 'soft' (stop, keep partial results) or
// null (there is time left).
function budgetStop(deadline, softDeadline) {
  if (pastDeadline(deadline)) return 'hard';
  if (pastDeadline(softDeadline)) return 'soft';
  return null;
}

// Runs ONE job against the shared scheduler with:
//   - admission control (deadline already gone -> never enqueue),
//   - single-flight dispatch (tesseract's queue stays at depth <= 1),
//   - the caller's deadline race, and
//   - the per-job watchdog that recycles a dead worker.
async function dispatchRecognize(buffer, deadline) {
  // Admission: a caller that has already run out of budget must not add
  // work to the shared queue — that is how abandoned jobs used to pile up
  // in front of every later request.
  if (pastDeadline(deadline)) throw ocrTimeoutError();

  const run = __ocrDispatchChain.then(async () => {
    if (pastDeadline(deadline)) throw ocrTimeoutError();

    const scheduler = await getOCRScheduler();
    if (pastDeadline(deadline)) throw ocrTimeoutError();

    const _t0 = Date.now();
    __ocrHealth.jobsDispatched += 1;

    let timer = null;
    let watchdogTimer = null;
    let watchdogFired = false;
    let recyclePromise = null;
    const job = scheduler.addJob('recognize', buffer, {});

    // Per-job watchdog: the caller settles even if the worker never
    // answers, and the scheduler is recycled so the queue cannot stay
    // jammed for every later request.
    watchdogTimer = setTimeout(() => {
      watchdogFired = true;
      __ocrHealth.watchdogTriggers += 1;
      recyclePromise = recycleOCRWorkers('job_watchdog').catch(() => {});
    }, OCR_JOB_TIMEOUT_MS);
    if (typeof watchdogTimer.unref === 'function') watchdogTimer.unref();

    try {
      const race = [job];
      if (deadline != null) {
        race.push(new Promise((_, reject) => {
          timer = setTimeout(() => reject(ocrTimeoutError()), Math.max(1, deadline - Date.now()));
        }));
      }
      const result = await Promise.race(race);
      __ocrHealth.jobsSucceeded += 1;
      (globalThis.__OCRSTATS ||= []).push(Date.now() - _t0);
      return { text: result.data.text || '', confidence: result.data.confidence || 0 };
    } catch (err) {
      if (watchdogFired) {
        // Finish the recycle BEFORE releasing the dispatch chain, so the
        // next caller can never be handed the dead scheduler.
        if (recyclePromise) await recyclePromise;
        __ocrHealth.lastError = 'OCR worker stopped responding and was recycled';
        const e = ocrWorkerUnavailableError('OCR worker stopped responding and was recycled');
        e.cause = err?.message || String(err);
        throw e;
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (watchdogTimer) clearTimeout(watchdogTimer);
    }
  });

  // The chain must always advance, whatever the job did.
  __ocrDispatchChain = run.then(() => {}, () => {});
  return run;
}

async function recognizeWithSharedWorker(buffer, deadline) {
  return dispatchRecognize(buffer, deadline);
}

// Preprocessing is deterministic for identical input bytes, and every stage
// of one verification (primary pass, strip probe/scan, deep, currency) is
// handed the SAME Buffer instance. Memoizing on buffer identity turns 4 sharp
// pipelines (~400 ms each in production) into 1 per verification with zero
// behaviour change: the first call computes, later calls get the identical
// buffer back. WeakMap keys die with the request-scoped buffer.
const __preprocessMemo = new WeakMap();

export async function preprocessImage(buffer) {
  if (buffer && typeof buffer === 'object') {
    const memoized = __preprocessMemo.get(buffer);
    if (memoized) return memoized;
  }
  const out = await sharp(buffer)
    .resize({ width: 1200, withoutEnlargement: true })
    .grayscale()
    .normalize()
    .sharpen()
    .toBuffer();
  if (buffer && typeof buffer === 'object') __preprocessMemo.set(buffer, out);
  return out;
}

export function normalizeAmount(text) {
  return _normalizeAmount(text);
}

export function normalizeUPI(upi) {
  return normalizeUpiId(upi);
}

// Case-preserving, space-stripped (legacy OCR display form).
export function normalizeUTR(utr) {
  if (!utr) return null;
  return utr.replace(/\s+/g, '').trim();
}

// Canonical UTR form used for dedup/duplicate comparisons.
export const normalizeUTRValue = normalizeUtrValue;

export function parsePaymentDate(dateStr) {
  if (!dateStr) return null;
  const cleaned = dateStr.replace(/[.\-]/g, '/').trim();
  const dateMatch = cleaned.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (!dateMatch) return null;
  let [, day, month, year] = dateMatch;
  if (year.length === 2) year = (parseInt(year) > 50 ? '19' : '20') + year;
  day = parseInt(day);
  month = parseInt(month) - 1;
  year = parseInt(year);

  let hour = 0, minute = 0, second = 0;
  const timeMatch = cleaned.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (timeMatch) {
    hour = parseInt(timeMatch[1]);
    minute = parseInt(timeMatch[2]);
    if (timeMatch[3]) second = parseInt(timeMatch[3]);
    const ampm = timeMatch[4]?.toUpperCase();
    if (ampm === 'PM' && hour !== 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
  }

  // The UPI screenshot timestamp is an India/IST wall-clock reading.
  // Treat the parsed components as Asia/Kolkata (UTC+05:30) and convert to
  // the correct absolute UTC instant; never compare IST wall-clock vs UTC.
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (day < 1 || day > 31 || month < 0 || month > 11) return null;
  // Build the intended absolute instant by interpreting the wall clock as IST.
  const d = buildIstDate({ day, month: month + 1, year, hour, minute, second });
  if (!d) return null;
  // Structural guard: the UTC wall-clock of the intended instant must round-trip
  // to the same year/month when shifted back by +05:30.
  const utcRoundTrip = new Date(d.getTime() + IST_UTC_OFFSET_MS);
  if (utcRoundTrip.getUTCFullYear() !== year || utcRoundTrip.getUTCMonth() !== month || utcRoundTrip.getUTCDate() !== day) return null;
  return d;
}

// ─────────────────────────────────────────────────────────────
// English word → number parser (covers plan amount range 0–9999).
//
// Real Paytm receipts display the amount as "Rupees One Hundred Twenty
// Only" — Tesseract drops the stylised numeric amount entirely.  This
// parser converts the English words to an integer so extractAmounts()
// can recognise it.
//
// Only an allowlist of number words is accepted; random OCR garbage
// that happens to resemble a word is silently ignored.
// ─────────────────────────────────────────────────────────────
const WORD_VALUES = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90,
};
const WORD_MULTIPLIERS = { hundred: 100, thousand: 1000 };

export function wordToNumber(words) {
  if (!words) return 0;
  const tokens = words.toLowerCase().replace(/[^a-z\s]/g, '').split(/\s+/);
  let total = 0;
  let current = 0;
  for (const t of tokens) {
    if (WORD_VALUES[t] !== undefined) {
      current += WORD_VALUES[t];
    } else if (t === 'hundred') {
      current = current === 0 ? 100 : current * 100;
    } else if (t === 'thousand') {
      total += (current === 0 ? 1 : current) * 1000;
      current = 0;
    } else {
      return 0;
    }
  }
  return total + current;
}

// ─────────────────────────────────────────────────────────────
// Amount extraction — context-aware, noise-resistant.
//
// Priority order:
//   1. Currency-prefixed values (₹120, Rs. 120, INR 120)
//   2. Currency-suffixed values (120₹, 120 Rs.)
//   3. Label-anchored values ("Amount: 120", "You paid 120")
//   4. English word amounts ("Rupees One Hundred Twenty Only")
//
// The numeric fallback is REMOVED from the main extractor: bare digits
// are never treated as payment amounts because they produce false matches
// against year (2026), time (56), phone numbers, UTRs, and other receipt
// noise.  (The recovery-OCR path in runAmountRecoveryOCR uses its own
// narrow fallback — see that function.)
// ─────────────────────────────────────────────────────────────
export function extractAmounts(text) {
  const NUM = '(\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?)';
  const CURRENCY = '(?:₹|Rs\\.?|INR)';
  const LABEL = '(?:you\\s+paid|payment\\s+(?:of|amount|made)?|amount(?:\\s+paid)?|paid|sent|total|debit(?:ed)?|transferred|credited)';

  const patterns = [
    // Currency prefix: ₹120, Rs. 120, INR 120.00
    new RegExp(`${CURRENCY}\\s*${NUM}`, 'gi'),
    // Currency suffix: 120₹, 120 Rs., 120 INR
    new RegExp(`${NUM}\\s*${CURRENCY}`, 'gi'),
    // Label-anchored: "Amount: ₹120", "Paid 120", "You paid ₹120.00"
    new RegExp(`${LABEL}\\s*[:\\-]?\\s*${CURRENCY}?\\s*${NUM}`, 'gi'),
  ];

  const amounts = [];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      const v = parseFloat(m[1].replace(/,/g, ''));
      if (v > 0 && v < 100000) amounts.push(v);
    }
  }

  // 4. English word amounts: "Rupees One Hundred Twenty Only" → 120.
  //    Only matches when preceded by a currency-word prefix (Rupees, INR, Rs.)
  //    to avoid extracting random English text as amounts.
  //    [^\n] prevents crossing line boundaries.
  const WORD_AMOUNT_RE = /(?:rupees|inr|rs\.?)\s+(([a-z][^\n]*)+)/gi;
  let wm;
  while ((wm = WORD_AMOUNT_RE.exec(text)) !== null) {
    const phrase = wm[1].replace(/\bonly\b/gi, '').trim();
    const v = wordToNumber(phrase);
    if (v > 0 && v < 100000) amounts.push(v);
  }

  return amounts;
}

// ─────────────────────────────────────────────────────────────
// UPI extraction — context-aware, OCR-artifact resilient.
//
// Priority order:
//   1. Label-anchored extraction (most reliable):
//      "UPI ID: user@bank", "To: user@bank", "VPA: user@bank"
//   2. Global pattern scan on space-fixed text.
//
// Common OCR artifacts handled:
//   - spaces inserted before/after @
//   - newline splits the UPI across lines
//   - trailing character loss on the domain (e.g. "okicic" for "okicici")
//   - visually confused characters (0/O, 1/l/I) are NOT silently
//     corrected — the caller decides on exact match.
// ─────────────────────────────────────────────────────────────
export function extractUPIs(text) {
  if (!text) return [];
  const upis = new Set();

  // 1. Label-anchored: extract UPI from structured receipt labels.
  //    These are the most reliable because the label constrains context.
  const lines = text.split(/\r?\n/);
  const UPI_LABEL_RE = /(?:to|vpa|upi\s*id|receiver|beneficiary|paid\s+to)\s*[:\-]?\s*([a-zA-Z0-9._+-]+\s*@\s*[a-zA-Z0-9]+)/i;
  for (const line of lines) {
    const m = line.match(UPI_LABEL_RE);
    if (m) {
      const cleaned = m[1].replace(/\s+/g, '').trim();
      if (cleaned.includes('@')) upis.add(normalizeUPI(cleaned));
    }
  }

  // 2. Global scan with aggressive space-artifact cleanup.
  //    Collapse whitespace around @, across the entire text.
  //    The digit-leading glue (rule 3) must NOT cross line breaks: a masked
  //    UPI on its own line ("26-3@okicici") follows the UTR line, and joining
  //    across the newline produced "…123456" + "26-3@okicici" as ONE token,
  //    which can never match the receiver UPI → genuine payments rejected as
  //    UPI_MISMATCH. Same hazard already documented in extractUTRs.
  const spaceFixed = text
    .replace(/(\w)\s+(@\w)/g, '$1$2')
    .replace(/(\w-?\w*)\s+(@\w)/g, '$1$2')
    .replace(/(\w{2,})[ \t]+(\d{2,}-?\d+@\w+)/g, '$1$2')
    .replace(/\s+@\s+/g, '@')
    .replace(/@\s+/g, '@');

  // 2a. GPay leading masking: ••••26-3@okicici or ...26-3@okicici or …26-3@okicici or •26-3@okicici
  //     Strip leading masking chars (bullets, dots, ellipsis) to expose the visible UPI portion.
  //     Pattern: 1+ masking chars followed by valid local-part (digits, hyphens) + @domain.
  //     The @domain requirement makes this specific enough to avoid false positives on normal text.
  const ellipsisFixed = spaceFixed
    .replace(/[\.•…]+(\d{2,}-?\d*@\w+)/g, '$1');    // 1+ masking chars (dots, bullets, ellipsis)

  const upiRe = /([a-zA-Z0-9._+-]+@[a-zA-Z0-9]+)/gi;
  let m;
  while ((m = upiRe.exec(ellipsisFixed)) !== null) {
    const cleaned = m[1].replace(/\s+/g, '').trim();
    if (cleaned.includes('@') && cleaned.length > 3) {
      upis.add(normalizeUPI(cleaned));
    }
  }

  return [...upis];
}

// ─────────────────────────────────────────────────────────────
// UTR extraction.
//
// Label-anchored UTRs ("UTR:", "UPI transaction ID:") come FIRST and are
// the most reliable. Bare 10-14 digit numbers (which on receipts can be
// phone/bank numbers) are only used when no labelled UTR was found, and are
// ordered by length so longer UTR-like values win over short phone digits.
// Results use the canonical uppercase form (see normalizeUTRValue).
// ─────────────────────────────────────────────────────────────
export function extractUTRs(text) {
  // Join OCR-split digit pairs WITHOUT crossing line breaks (a newline is
  // also \s — joining across it glued the UTR to the next line's date).
  const spaceNormalized = text.replace(/(\d)[ \t]+(\d)/g, '$1$2');
  const labeled = [];
  // Longest-first label alternatives + trailing \b so a short label like
  // "Ref" can never terminate inside "Reference" (which previously let the
  // capture swallow label letters, e.g. extracting "ERENCE").
  // The value capture allows SINGLE spaces/tabs inside the token: OCR splits
  // alphanumeric references at letter↔digit boundaries ("T7GHD 123456"), and
  // only digit↔digit gaps were rejoined before — an OCR-split alphanumeric UTR
  // was silently dropped and the payment rejected as MISSING_UTR. Spaces are
  // stripped by normalizeUTR below; newlines are still not crossed.
  const labeledRe = /\b(upi\s*transaction\s*(?:id|ref(?:erence)?(?:\s*(?:no|number))?|ref(?:\s*(?:no|number))?)|transaction\s*(?:id|reference(?:\s*(?:no|number))?|ref(?:\s*(?:no|number))?)|upi\s*ref(?:erence)?(?:\s*(?:no|number))?|bank\s*ref(?:erence)?(?:\s*(?:no|number))?|payment\s*ref(?:erence)?(?:\s*(?:no|number))?|reference\s*(?:no|number|id)|ref(?:erence)?\s*(?:no|number|id)|order\s*id|utr(?:\s*(?:no|number|id))?|ref(?:erence)?(?=\s*[:\-]))\b\s*[:\-]?\s*([A-Za-z0-9_](?:[ \t]?[A-Za-z0-9_]){5,29})/gi;
  let m;
  while ((m = labeledRe.exec(spaceNormalized)) !== null) {
    const v = normalizeUTR(m[2]).toUpperCase();
    if (v && v.length >= 6 && v.length <= 30) labeled.push(v);
  }

  if (labeled.length > 0) return [...new Set(labeled)];

  const bare = [];
  const bareRe = /(?:\b(\d{10,14})\b|\b([A-Za-z]{2,4}\d{8,12})\b)/g;
  let b;
  while ((b = bareRe.exec(spaceNormalized)) !== null) {
    const v = normalizeUTR(b[1] || b[2]).toUpperCase();
    if (v && v.length >= 6 && v.length <= 30) bare.push(v);
  }

  bare.sort((a, b) => b.length - a.length);
  return [...new Set(bare)];
}

export function extractDates(text) {
  const patterns = [
    /(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{2,4})\s*(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?/gi,
    /(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{2,4})/gi,
    /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{1,2}),?\s+(\d{2,4})/gi,
  ];
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const dates = [];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(text)) !== null) {
      let dateStr;
      const monthNameIdx = months[(m[2] || m[1] || '').toLowerCase()];
      if (m[4] !== undefined) {
        dateStr = `${m[1]}/${m[2]}/${m[3]} ${m[4] || ''}`.trim();
      } else if (m[2] && monthNameIdx !== undefined) {
        // Pattern 2: "19 Aug 2026" -> m[1]=day, m[2]=month, m[3]=year
        dateStr = `${m[1]}/${monthNameIdx + 1}/${m[3]}`;
      } else if (m[1] && months[m[1].toLowerCase()] !== undefined && m[2] && m[3]) {
        // Pattern 3: "Aug 19, 2026" -> m[1]=month, m[2]=day, m[3]=year
        dateStr = `${m[2]}/${months[m[1].toLowerCase()] + 1}/${m[3]}`;
      } else {
        dateStr = `${m[1]}/${m[2]}/${m[3]}`;
      }
      const d = parsePaymentDate(dateStr);
      if (d) dates.push(d);
    }
  }
  return dates;
}

// ─────────────────────────────────────────────────────────────
// Line-aware date/time extraction.
//
// UPI receipts render the payment timestamp on its own line and commonly
// use formats full-page regexes mishandle:
//   "19/08/2026, 7:39 AM"     (comma before the time)
//   "8 Oct 2026, 4:40 pm"     (month name + am/pm)
// extractDateTimes() keeps the raw wall-clock entries (day/month/year/hour/
// minute + hasTime flag) so the decision engine can distinguish "exact time
// on the receipt" from "date only seen" instead of losing the time entirely.
// ─────────────────────────────────────────────────────────────
const TIME_SUFFIX = String.raw`\s*[,]?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?`;

// Date-only regexes (no time required) — used to detect date-only lines
// so cross-line time pairing works.
const DATE_ONLY_DDMMYYYY = /(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{2,4})/i;
const DATE_ONLY_MONTHNAME = /(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{2,4})/i;
const DATE_ONLY_US = /(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{1,2}),?\s+(\d{2,4})/i;

// Date+time regexes (time required) — used to extract full date+time from
// a single line.
const DATE_TIME_DDMMYYYY = new RegExp(String.raw`(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{2,4})` + TIME_SUFFIX, 'i');
const DATE_TIME_MONTHNAME = new RegExp(String.raw`(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{2,4})` + TIME_SUFFIX, 'i');
const DATE_TIME_US = new RegExp(String.raw`(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{1,2}),?\s+(\d{2,4})` + TIME_SUFFIX, 'i');

// Time-before-date regex — Paytm displays "7:50 PM, 26/8/2026" where
// the time component precedes the date.  The standard DATE_TIME_DDMMYYYY
// regex expects date-first and fails to match this format, causing the
// time to be silently lost.
const TIME_BEFORE_DATE_DDMMYYYY = new RegExp(
  String.raw`(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*,?\s*(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{2,4})`, 'i'
);

// Time-before-date with month name — Paytm also renders
// "09:36 AM, 08 Sep 2026". Neither DATE_TIME_MONTHNAME (date-first) nor
// TIME_BEFORE_DATE_DDMMYYYY (numeric date) matches this layout, so the
// line fell through to DATE_ONLY_MONTHNAME and the time was silently
// lost, producing INVALID_PAYMENT_DATE for genuinely valid receipts.
const TIME_BEFORE_DATE_MONTHNAME = new RegExp(
  String.raw`(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?\s*,?\s*(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\w*\s+(\d{2,4})`, 'i'
);

function buildDateTimeEntry(raw, day, month, year, hour, minute, second, ampm, hasTime) {
  return { raw, day, month, year, hour, minute, second, ampm, hasTime };
}

export function extractDateTimes(text) {
  if (!text) return [];
  const results = [];
  const lines = String(text).split(/\r?\n/);

  const pairTimeInto = (entry, hour, minute, second, ampm, raw) => {
    const paired = buildDateTimeEntry(
      raw, entry.day, entry.month, entry.year, hour, minute, second, ampm, true);
    results.push(paired);
    entry.hasTime = true;
    entry.hour = hour;
    entry.minute = minute;
    entry.second = second;
    entry.ampm = ampm;
  };

  let lastDateEntry = null;
  // Backward pairing slot: a lone time-only line immediately followed by a
  // date-only line (bank-receipt layout "09:36 AM\n08 Sep 2026"). Strictly
  // adjacent lines only, so unrelated timestamps can never attach.
  let pendingTime = null;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    if (pendingTime && idx > pendingTime.idx + 1) pendingTime = null;

    // Try date+time patterns first (time on same line).
    // Paytm time-before-date format: "7:50 PM, 26/8/2026"
    let m = line.match(TIME_BEFORE_DATE_DDMMYYYY);
    if (m && !/@/.test(line)) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[5], 10), parseInt(m[6], 10), parseInt(m[7], 10),
        m[1] !== undefined ? parseInt(m[1], 10) : null,
        m[2] !== undefined ? parseInt(m[2], 10) : null,
        m[3] !== undefined ? parseInt(m[3], 10) : null,
        m[4] || null, m[1] !== undefined);
      results.push(entry);
      lastDateEntry = entry.hasTime ? null : entry;
      continue;
    }

    // Paytm time-before-date with month name: "09:36 AM, 08 Sep 2026"
    m = line.match(TIME_BEFORE_DATE_MONTHNAME);
    if (m && !/@/.test(line)) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[5], 10), monthNumber(m[6]), parseInt(m[7], 10),
        m[1] !== undefined ? parseInt(m[1], 10) : null,
        m[2] !== undefined ? parseInt(m[2], 10) : null,
        m[3] !== undefined ? parseInt(m[3], 10) : null,
        m[4] || null, m[1] !== undefined);
      results.push(entry);
      lastDateEntry = entry.hasTime ? null : entry;
      continue;
    }

    m = line.match(DATE_TIME_DDMMYYYY);
    if (m && !/@/.test(line)) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10),
        m[4] !== undefined ? parseInt(m[4], 10) : null,
        m[5] !== undefined ? parseInt(m[5], 10) : null,
        m[6] !== undefined ? parseInt(m[6], 10) : null,
        m[7] || null, m[4] !== undefined);
      results.push(entry);
      lastDateEntry = entry.hasTime ? null : entry;
      continue;
    }

    m = line.match(DATE_TIME_MONTHNAME);
    if (m) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[1], 10), monthNumber(m[2]), parseInt(m[3], 10),
        m[4] !== undefined ? parseInt(m[4], 10) : null,
        m[5] !== undefined ? parseInt(m[5], 10) : null,
        m[6] !== undefined ? parseInt(m[6], 10) : null,
        m[7] || null, m[4] !== undefined);
      results.push(entry);
      lastDateEntry = entry.hasTime ? null : entry;
      continue;
    }

    m = line.match(DATE_TIME_US);
    if (m) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[2], 10), monthNumber(m[1]), parseInt(m[3], 10),
        m[4] !== undefined ? parseInt(m[4], 10) : null,
        m[5] !== undefined ? parseInt(m[5], 10) : null,
        m[6] !== undefined ? parseInt(m[6], 10) : null,
        m[7] || null, m[4] !== undefined);
      results.push(entry);
      lastDateEntry = entry.hasTime ? null : entry;
      continue;
    }

    // Date-only patterns (no time) — record for cross-line pairing.
    // A lone time on the IMMEDIATELY preceding line pairs backward.
    m = line.match(DATE_ONLY_DDMMYYYY);
    if (m && !/@/.test(line)) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10),
        null, null, null, null, false);
      results.push(entry);
      lastDateEntry = entry;
      if (pendingTime && pendingTime.idx === idx - 1) {
        pairTimeInto(entry, pendingTime.hour, pendingTime.minute, pendingTime.second, pendingTime.ampm, `${lines[pendingTime.idx].trim()} ${line}`);
        pendingTime = null;
        lastDateEntry = null;
      }
      continue;
    }

    m = line.match(DATE_ONLY_MONTHNAME);
    if (m) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[1], 10), monthNumber(m[2]), parseInt(m[3], 10),
        null, null, null, null, false);
      results.push(entry);
      lastDateEntry = entry;
      if (pendingTime && pendingTime.idx === idx - 1) {
        pairTimeInto(entry, pendingTime.hour, pendingTime.minute, pendingTime.second, pendingTime.ampm, `${lines[pendingTime.idx].trim()} ${line}`);
        pendingTime = null;
        lastDateEntry = null;
      }
      continue;
    }

    m = line.match(DATE_ONLY_US);
    if (m) {
      const entry = buildDateTimeEntry(line,
        parseInt(m[2], 10), monthNumber(m[1]), parseInt(m[3], 10),
        null, null, null, null, false);
      results.push(entry);
      lastDateEntry = entry;
      if (pendingTime && pendingTime.idx === idx - 1) {
        pairTimeInto(entry, pendingTime.hour, pendingTime.minute, pendingTime.second, pendingTime.ampm, `${lines[pendingTime.idx].trim()} ${line}`);
        pendingTime = null;
        lastDateEntry = null;
      }
      continue;
    }

    // Standalone time-only line — pair forward with the most recent
    // date-only entry, otherwise stash for one line for backward pairing.
    {
      const timeOnly = line.match(new RegExp(String.raw`^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$`, 'i'));
      if (timeOnly) {
        const hour = parseInt(timeOnly[1], 10);
        const minute = parseInt(timeOnly[2], 10);
        const second = timeOnly[3] !== undefined ? parseInt(timeOnly[3], 10) : 0;
        const ampm = timeOnly[4] || null;
        if (hour <= 23 && minute <= 59 && second <= 59) {
          if (lastDateEntry && !lastDateEntry.hasTime) {
            pairTimeInto(lastDateEntry, hour, minute, second, ampm, `${lastDateEntry.raw} ${line}`);
            lastDateEntry = null;
          } else {
            pendingTime = { hour, minute, second, ampm, idx };
          }
          continue;
        }
      }
    }
    // Any other content breaks backward-pairing adjacency.
    pendingTime = null;
  }
  return results;
}

// Convert an extractDateTimes() entry to an absolute Date (IST wall clock).
// Returns null for invalid entries.
export function dateTimeEntryToDate(entry) {
  if (!entry || !entry.day || !entry.month || !entry.year) return null;
  if (entry.hasTime) {
    let hour = entry.hour;
    let minute = entry.minute;
    const second = entry.second || 0;
    const ampm = entry.ampm ? String(entry.ampm).toUpperCase() : null;
    if (ampm === 'PM' && hour !== 12) hour += 12;
    if (ampm === 'AM' && hour === 12) hour = 0;
    if (minute === null || hour === null) return null;
    return buildIstDate({ day: entry.day, month: entry.month, year: entry.year, hour, minute, second });
  }
  return buildIstDate({ day: entry.day, month: entry.month, year: entry.year });
}

// Whether two instants fall on the same IST calendar day.
export function isSameIstDay(dateA, dateB) {
  if (!dateA || !dateB) return false;
  const a = new Date(dateA.getTime() + IST_UTC_OFFSET_MS);
  const b = new Date(dateB.getTime() + IST_UTC_OFFSET_MS);
  return (
    a.getUTCFullYear() === b.getUTCFullYear() &&
    a.getUTCMonth() === b.getUTCMonth() &&
    a.getUTCDate() === b.getUTCDate()
  );
}

// ─────────────────────────────────────────────────────────────
// Transaction-status text detection.
//
// Conservative: returns 'success' / 'failed' / null. Only explicit
// receipt wording counts ("Completed", "Failed", "Declined"). Ambiguous
// or unrelated words are treated as unknown — the verification engine
// rejects unknown status as TRANSACTION_FAILED.
// ─────────────────────────────────────────────────────────────
export function extractTransactionStatus(text) {
  if (!text) return null;
  const lower = String(text).toLowerCase();
  const successRe = /\b(completed|success(?:ful|fully)?|paid|money\s*sent|sent\s+successfully|payment\s+successful|transaction\s+successful|transferred)\b/;
  const failedRe = /\b(failed|declined|reversed|unsuccessful|not\s+completed|cancelled?|pending|processing)\b/;
  const success = lower.match(successRe);
  const failed = lower.match(failedRe);
  if (failed) return { status: 'failed', matched: failed[0] };
  if (success) return { status: 'success', matched: success[0] };
  return null;
}

// ─────────────────────────────────────────────────────────────
// Receiver (payee) name extraction.
//
// SECONDARY identity signal. UPI match is the primary identity gate; the
// name is compared against the admin-configured receiver name to catch
// proof that was paid to a different person who happens to share a UPI
// alias, or a screenshot of someone else's transfer.
//
// Only an explicitly labelled payee line is read ("To ...", "Paid to ...",
// "Sent to ...", "Transferred to ..."). Values that are UPI IDs (contain
// '@'), amounts, dates or pure numbers are ignored — the name branch must
// never fabricate a name out of unrelated receipt text.
// ─────────────────────────────────────────────────────────────
const NAME_LABEL_RE = /^(?:paid\s+to|sent\s+to|transferred\s+to|money\s+sent\s+to|pay\s+to|to)\b\s*[:\-]?\s*(.*)$/i;
const NAME_TRAILING_NOISE_RE = /\s*[-|•·]?\s*(?:upi\s*id|vpa|account|rs\.?|inr|₹).*$/i;

function sanitizeNameCandidate(value) {
  if (!value) return null;
  let s = String(value).trim();
  // Never treat a UPI ID / email-like token as a name.
  if (s.includes('@')) return null;
  // Drop trailing "• UPI ID", "| Rs.120" style annotations.
  s = s.replace(NAME_TRAILING_NOISE_RE, '').trim();
  // Remove a leading currency marker and currency amounts.
  s = s.replace(/^[₹]/, '').replace(/₹\s*\d[\d,]*/g, '').trim();
  // Reject anything that is mostly digits (amounts, refs, dates).
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  if (letters < 2) return null;
  const digits = (s.match(/\d/g) || []).length;
  if (digits > letters) return null;
  if (s.length < 2 || s.length > 60) return null;
  // Collapse whitespace.
  s = s.replace(/\s+/g, ' ').trim();
  return s || null;
}

export function extractReceiverNames(ocrText) {
  if (!ocrText) return [];
  const lines = String(ocrText).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const names = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(NAME_LABEL_RE);
    if (!m) continue;
    let value = (m[1] || '').trim();
    // Label on its own line ("To") → the name is usually the next line.
    if (!value && lines[i + 1]) value = lines[i + 1];
    const cleaned = sanitizeNameCandidate(value);
    if (cleaned) names.add(cleaned);
  }
  return [...names];
}

// ─────────────────────────────────────────────────────────────
// Sender (payer) name extraction — Rule B.
//
// Reads ONLY explicitly labelled payer lines ("From ...", "Paid from ...",
// "Paid by ...", "Sender ...", "Debited to ..."). A payee line ("To ...",
// "Paid to ...") must NEVER be read as the sender — the label regexes are
// deliberately disjoint from NAME_LABEL_RE. UPI IDs, amounts and digit-heavy
// tokens are rejected by the shared sanitizeNameCandidate helper.
//
// This is a SECONDARY, ADVISORY signal: OCR misreads of payer names are
// common, so a missing/partial sender read never blocks a payment; only a
// complete, clearly DIFFERENT payer name can trigger review/rejection
// (policy-driven — see config SENDER_NAME_POLICY).
// ─────────────────────────────────────────────────────────────
const SENDER_LABEL_RE = /^(?:paid\s+from|paid\s+by|debited\s+to|money\s+debited\s+from|transferred\s+from|from|sender(?:'s)?(?:\s+name)?|payer(?:'s)?(?:\s+name)?)\b\s*[:\-]?\s*(.*)$/i;

export function extractSenderNames(ocrText) {
  if (!ocrText) return [];
  const lines = String(ocrText).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const names = new Set();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(SENDER_LABEL_RE);
    if (!m) continue;
    let value = (m[1] || '').trim();
    // Label on its own line ("From") → the payer name is usually next line.
    if (!value && lines[i + 1]) value = lines[i + 1];
    const cleaned = sanitizeNameCandidate(value);
    if (cleaned) names.add(cleaned);
  }
  return [...names];
}

// Canonical name form for comparison: lowercase, punctuation stripped,
// honorifics removed, whitespace collapsed. Deliberately conservative —
// only cosmetic differences (case, punctuation, spacing) are erased.
export function normalizeName(name) {
  if (!name) return null;
  let s = String(name).toLowerCase();
  s = s.replace(/[^a-z0-9\s]/g, ' ');
  s = s.replace(/\b(mr|mrs|ms|miss|dr|shri|shree|smt|sri|ku|kum)\b/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s || null;
}

// Significant tokens of a normalized name. Tokens shorter than 3 characters
// (initials such as "K" in "Jayaraj K Alagar") carry no identity signal and
// are excluded from subset comparisons.
function nameTokens(normalized) {
  if (!normalized) return [];
  return normalized.split(' ').filter(t => t.length >= 3);
}

// Compares extracted payee names against the configured receiver name.
//
// Returns { match, method, expected, candidates, matched, partial }.
//
//   exact          – identical after normalization
//   exact_compact  – identical after normalization AND ignoring spaces
//                    inside words (OCR splits "JAYARAJ ALAGAR" as
//                    "JAYA RAJ ALAGAR")
//   token_run      – a CONTIGUOUS run of the candidate's words joined
//                    together equals the configured name compacted
//                    (handles OCR splitting the expected name across
//                    words: "JAYA RAJ ALAGAR" for "JAYARAJ", and the
//                    reverse when the config itself is multi-word:
//                    "Jayaraj Alagar" for "Jaya Raj"). Word boundaries
//                    are respected, so "VIJAYARAJ" never matches
//                    "JAYARAJ".
//   token_subset   – the receipt shows AT LEAST the configured name
//                    (extra middle/last names are tolerated)
//   partial        – the receipt shows only PART of the configured name
//                    (e.g. "JAYARAJ" for "JAYARAJ ALAGAR"). Incomplete
//                    evidence — now ADVISORY ONLY (never a rejection).
//   mismatch       – a complete but different payee name
//   no_config      – no receiver name is configured
//   not_found      – no candidate name could be read at all
//
// The subset direction matters: a receipt that reads FEWER tokens than the
// configured name is INCOMPLETE evidence, not proof of identity.
//
// NOTE: the RECEIVER name result is consumed as an INFORMATIONAL check by
// the decision engine — a mismatch never blocks a payment by itself.
function matchNameImpl(extractedNames, receiverName, { tokenRun = false } = {}) {
  const expected = normalizeName(receiverName);
  const candidates = (extractedNames || []).map(normalizeName).filter(Boolean);
  const base = { match: false, method: 'none', expected, candidates, matched: null, partial: false };
  if (!expected) return { ...base, method: 'no_config' };
  if (candidates.length === 0) return { ...base, method: 'not_found' };

  const expectedTokens = nameTokens(expected);

  // 1. Exact match after normalization (case / whitespace / punctuation).
  for (const c of candidates) {
    if (c === expected) return { ...base, match: true, method: 'exact', matched: c };
  }

  // 2. Exact match ignoring OCR-introduced spaces inside words.
  const expectedCompact = expected.replace(/\s+/g, '');
  for (const c of candidates) {
    if (c.replace(/\s+/g, '') === expectedCompact) {
      return { ...base, match: true, method: 'exact_compact', matched: c };
    }
  }

  // 2b. Contiguous token-run match (receiver only): some contiguous run of
  //     the candidate's words, space-stripped, equals the expected name
  //     space-stripped. Covers OCR spacing splits in either direction while
  //     staying word-boundary safe ("vijayaraj" cannot produce the run
  //     "jayaraj").
  if (tokenRun) {
    for (const c of candidates) {
      const cTokens = c.split(' ').filter(Boolean);
      for (let i = 0; i < cTokens.length; i++) {
        let run = '';
        for (let j = i; j < cTokens.length; j++) {
          run += cTokens[j];
          if (run === expectedCompact) {
            return { ...base, match: true, method: 'token_run', matched: c };
          }
          if (run.length >= expectedCompact.length) break;
        }
      }
    }
  }

  // 3. Token-subset match — ONLY in the direction "the receipt shows AT
  //    LEAST the configured name". The configured name must never be a
  //    strict subset of what the receipt shows.
  for (const c of candidates) {
    const cTokens = nameTokens(c);
    if (cTokens.length === 0) continue;
    if (cTokens.length >= expectedTokens.length && expectedTokens.every(t => cTokens.includes(t))) {
      return { ...base, match: true, method: 'token_subset', matched: c };
    }
  }

  // 4. Partial / truncated / ambiguous read — the receipt shares AT LEAST ONE
  //    significant token with the configured name but does not cover it
  //    completely ("JAYARAJ" for "JAYARAJ ALAGAR"). Uncertain evidence
  //    (advisory for the receiver gate). A candidate with no significant
  //    token at all is equally uncertain (a truncated read).
  for (const c of candidates) {
    const cTokens = nameTokens(c);
    if (cTokens.length === 0) {
      return { ...base, method: 'partial', matched: c, partial: true };
    }
    const shared = cTokens.filter(t => expectedTokens.includes(t));
    if (shared.length > 0 && shared.length < expectedTokens.length) {
      return { ...base, method: 'partial', matched: c, partial: true };
    }
  }

  // 5. A complete but different payee name.
  return { ...base, method: 'mismatch' };
}

// Receiver-name matching (informational gate): normalized + compact +
// contiguous-token-run + token-subset tolerant of OCR spacing/case
// variations and additional names after "Jayaraj".
export function matchReceiverName(extractedNames, receiverName) {
  return matchNameImpl(extractedNames, receiverName, { tokenRun: true });
}

// Sender-name matching keeps the original comparison rules (case /
// whitespace / punctuation / honorific-insensitive, token-subset in the
// "receipt shows at least the expected name" direction only) — the sender
// rule is a separate, policy-driven gate and is intentionally unchanged.
// The caller (validateSender) interprets `partial`/`not_found` as advisory
// UNREADABLE evidence and `mismatch` as a policy-driven review/reject — a
// sender match is NEVER sufficient to approve alone.
export function matchSenderName(extractedNames, receiverName) {
  return matchNameImpl(extractedNames, receiverName, { tokenRun: false });
}

export async function runOCR(imageBuffer, opts = {}) {
  const processed = await preprocessImage(imageBuffer);
  return recognizeWithSharedWorker(processed, opts.deadline);
}

// ─────────────────────────────────────────────────────────────
// Amount-recovery OCR pass.
//
// Full-page Tesseract segmentation can silently drop large-font
// amount lines (common on UPI payment receipts, e.g. Google Pay),
// which produced false AMOUNT_MISMATCH rejections even though the
// screenshot clearly shows the correct amount.
//
// This pass re-runs OCR over overlapping horizontal strips — which
// reliably reads the dropped amount text — and returns ONLY the
// extra amount tokens. It deliberately does not return UPI/UTR/date
// data so the rest of the verification pipeline is untouched.
//
// `opts.scan` selects how much of the scan runs:
//   'all'   (default) — top-region probe AND the full-height scan
//   'probe' — the cheap top-region probe only
//   'full'  — the full-height scan only (skips the probe)
//
// Splitting the two lets the verification engine run the CHEAP
// top-region strategies before the expensive full-height scan: on a
// receipt whose large-font amount sits in the top 45% (the common
// Google Pay layout) the full-height scan — ~60 OCR jobs — is then
// never reached.
//
// The strip OCR output may contain bare numbers without currency
// symbols (e.g. just "120" instead of "₹120").  A narrow fallback
// is applied ONLY here — it is tighter than the old broad fallback:
//   - Must be 1–10000 range
//   - Must NOT be a 4-digit year (1900–2099)
//   - Must NOT be in a line containing time patterns (HH:MM)
//   - Must NOT be in a line containing date patterns (DD/MM/YYYY)
//   - Must be ≥ 50 to avoid day/month/hour components
// ─────────────────────────────────────────────────────────────
function extractAmountsFromStrips(text) {
  // First try the standard extraction (currency-prefixed / label-anchored).
  const primary = extractAmounts(text);
  if (primary.length > 0) return primary;

  // Narrow fallback for bare numbers in image strips.
  // Filter at the line level to avoid picking up time/date/UTR noise.
  const lines = text.split(/\r?\n/);
  const results = [];
  for (const line of lines) {
    // Skip lines containing time patterns (HH:MM or H:MM)
    if (/\d{1,2}:\d{2}/.test(line)) continue;
    // Skip lines that are clearly dates (DD/MM/YYYY or DD-MM-YYYY etc.)
    if (/\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4}/.test(line)) continue;
    // Skip lines that look like month-name dates
    if (/\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(line)) continue;
    // Skip lines that look like UTR/reference labels followed by digits
    if (/\b(?:UTR|Ref|Transaction|Reference)\b.*\d/i.test(line)) continue;

    const nums = line.match(/\b(\d+(?:\.\d{1,2})?)\b/g);
    if (!nums) continue;
    for (const p of nums) {
      const v = parseFloat(p);
      if (v <= 0 || v > 10000) continue;
      // Reject 4-digit years (1900–2099)
      if (v >= 1900 && v <= 2099) continue;
      // Reject small integers that are likely day/month/hour components.
      // Payment amounts on our plans are ≥ 120, so anything < 50 is noise.
      if (v >= 1 && v < 50) continue;
      results.push(v);
    }
  }
  return results;
}

// ─────────────────────────────────────────────────────────────
// Additional OCR preprocessing passes.
//
// Tesseract's default segmentation can drop large-font text
// (amounts, UPI IDs) depending on preprocessing. Running extra
// passes with different preprocessing pipelines increases recall
// while keeping false positives low (the strict verification
// gates handle those).
//
// Pass A — Upscaled (2×): better for small labels, UTRs.
// Pass B — Thresholded: isolates high-contrast text, better for
//          large-font amounts that standard preprocessing merges.
//
// Both run in parallel to minimize latency.
// ─────────────────────────────────────────────────────────────
export async function runAdditionalOCRPasses(imageBuffer, opts = {}) {
  const deadline = opts.deadline ?? null;
  // Generated and recognized ONE AT A TIME, in this exact order. The shared
  // worker already serialized these two jobs, so the recognized texts and their
  // order are unchanged — but only one variant buffer is alive at a time
  // instead of both, which is what keeps the recovery chain inside the
  // instance's memory budget.
  const upscaledBuf = await sharp(imageBuffer)
    .resize({ width: 2400, withoutEnlargement: false })
    .grayscale()
    .normalize()
    .toBuffer();
  const upscaledResult = await recognizeWithSharedWorker(upscaledBuf, deadline);

  const thresholdBuf = await sharp(imageBuffer)
    .resize({ width: 1200, withoutEnlargement: true })
    .grayscale()
    .normalize()
    .threshold(145)
    .toBuffer();
  const thresholdResult = await recognizeWithSharedWorker(thresholdBuf, deadline);

  return [
    { text: upscaledResult.text, confidence: upscaledResult.confidence, pass: 'upscaled' },
    { text: thresholdResult.text, confidence: thresholdResult.confidence, pass: 'thresholded' },
  ];
}

export async function runAmountRecoveryOCR(imageBuffer, expectedAmount = null, opts = {}) {
  const deadline = opts.deadline ?? null;
  const softDeadline = opts.softDeadline ?? null;
  const scanMode = opts.scan || 'all';
  const runProbe = scanMode === 'all' || scanMode === 'probe';
  const runFullScan = scanMode === 'all' || scanMode === 'full';
  const processed = await preprocessImage(imageBuffer);
  const meta = await sharp(processed).metadata();
  const W = meta.width, H = meta.height;
  const STRIP_H = 220;
  const OVERLAP = 110;
  const recovered = [];
  const hitExpected = () => expectedAmount != null &&
    extractAmountsFromStrips(recovered.join('\n')).some(a => Math.abs(a - expectedAmount) < 0.01);

  // ── Phase-0: fast top-region probe (threshold 80/120 on 180px bands) ──
  // Large-font header corruption (₹ misread as "2") is only rescued by
  // aggressive thresholding: the plain scan below reads the CORRUPTED number
  // on every band of a tall screenshot and never matches (~30 s of wasted
  // OCR) before deep recovery rescues the amount. The probe uses deep
  // recovery's exact band geometry over the top 45% amount region with its
  // two cheapest strategies: a hit returns the expected amount and skips
  // both the full-height scan and the deep stage; a miss costs ≤20 cheap
  // jobs and falls through to the scan exactly as before — recall and the
  // decision are unchanged either way. Diagnostic calls (no expectedAmount)
  // skip the probe and keep the full scan.
  if (runProbe && expectedAmount != null) {
    const TOP_REGION_H = Math.floor(H * 0.45);
    for (let y = 0; y < TOP_REGION_H; y += 90) {
      const stop = budgetStop(deadline, softDeadline);
      if (stop === 'hard') throw ocrTimeoutError();
      if (stop === 'soft') break;
      const h = Math.min(180, TOP_REGION_H - y);
      try {
        const bandBuf = await sharp(processed)
          .extract({ left: 0, top: y, width: W, height: h })
          .png()
          .toBuffer();
        for (const t of [80, 120]) {
          const variant = await sharp(bandBuf).threshold(t).png().toBuffer();
          const r = await recognizeWithSharedWorker(variant, deadline);
          if (r.text) recovered.push(r.text);
          if (hitExpected()) return extractAmountsFromStrips(recovered.join('\n'));
        }
      } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }
    }
  }

  if (!runFullScan) return extractAmountsFromStrips(recovered.join('\n'));

  // Full-height scan: every band, all 4 variants (recall unchanged). The
  // expected-amount check runs after EACH variant instead of once per band —
  // acceptance is identical to the full scan (the caller only tests
  // matchAmount against expectedAmount) but the scan stops at the first
  // variant that reads the amount. When no expectedAmount is supplied the
  // full scan runs (diagnostic use).
  scan: for (let y = 0; y < H; y += (STRIP_H - OVERLAP)) {
    const stop = budgetStop(deadline, softDeadline);
    if (stop === 'hard') throw ocrTimeoutError();
    if (stop === 'soft') break scan;
    const h = Math.min(STRIP_H, H - y);
    const strip = await sharp(processed)
      .extract({ left: 0, top: y, width: W, height: h })
      .png()
      .toBuffer();

    const r = await recognizeWithSharedWorker(strip, deadline);
    if (r.text) recovered.push(r.text);
    if (hitExpected()) break scan;

    try {
      const thresholdBuf = await sharp(strip).threshold(145).png().toBuffer();
      const r2 = await recognizeWithSharedWorker(thresholdBuf, deadline);
      if (r2.text) recovered.push(r2.text);
    } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }
    if (hitExpected()) break scan;

    try {
      const thresholdBuf = await sharp(strip).threshold(100).png().toBuffer();
      const r3 = await recognizeWithSharedWorker(thresholdBuf, deadline);
      if (r3.text) recovered.push(r3.text);
    } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }
    if (hitExpected()) break scan;

    try {
      const invertedBuf = await sharp(strip).negate().normalize().png().toBuffer();
      const r4 = await recognizeWithSharedWorker(invertedBuf, deadline);
      if (r4.text) recovered.push(r4.text);
    } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }
    if (hitExpected()) break scan;
  }
  return extractAmountsFromStrips(recovered.join('\n'));
}

// ─────────────────────────────────────────────────────────────
// Deep amount recovery for currency-symbol corruption.
//
// Some providers (e.g. Google Pay) render the amount as a large
// stylized header where Tesseract misreads the ₹ symbol as "2"
// (e.g. ₹120 → "2120").  Standard strip recovery picks up the
// corrupted number but it doesn't match the expected amount.
//
// This function applies aggressive, targeted preprocessing to the
// amount region of the image to try to get Tesseract to read the
// currency symbol correctly.  It is only called when standard
// recovery has already failed.
//
// Returns additional amount candidates (may be empty).
// ─────────────────────────────────────────────────────────────
export async function runDeepAmountRecovery(imageBuffer, expectedAmount = null, opts = {}) {
  const deadline = opts.deadline ?? null;
  const softDeadline = opts.softDeadline ?? null;
  const processed = await preprocessImage(imageBuffer);
  const meta = await sharp(processed).metadata();
  const W = meta.width, H = meta.height;
  const candidates = [];
  // True once the expected amount has been seen in any strategy's text —
  // subsequent (expensive) strategies are then skipped. Acceptance is
  // identical: the caller only tests candidates against expectedAmount.
  const expectedFound = () => expectedAmount != null &&
    extractAmountsFromStrips(candidates.join('\n')).some(a => Math.abs(a - expectedAmount) < 0.01);

  const TOP_REGION_H = Math.floor(H * 0.45);
  try {
    const topBuf = await sharp(processed)
      .extract({ left: 0, top: 0, width: W, height: TOP_REGION_H })
      .png()
      .toBuffer();

    // Thunks, not promises: each variant is rendered, recognized and released
    // before the next one is built. Previously all 7 were materialized at once
    // via Promise.all (one of them upscaled to W*2), which is the single
    // largest allocation in this function. Order is preserved, so the joined
    // candidate text is byte-identical.
    const strategies = [
      () => sharp(topBuf).threshold(80).png().toBuffer(),
      () => sharp(topBuf).threshold(120).png().toBuffer(),
      () => sharp(topBuf).threshold(160).png().toBuffer(),
      () => sharp(topBuf).threshold(200).png().toBuffer(),
      () => sharp(topBuf).negate().normalize().png().toBuffer(),
      () => sharp(topBuf).sharpen({ sigma: 3 }).threshold(130).png().toBuffer(),
      () => sharp(topBuf).resize({ width: W * 2, kernel: 'lanczos3' }).threshold(140).png().toBuffer(),
    ];

    for (const build of strategies) {
      const stop = budgetStop(deadline, softDeadline);
      if (stop === 'hard') throw ocrTimeoutError();
      if (stop === 'soft') break;
      const buf = await build();
      const r = await recognizeWithSharedWorker(buf, deadline);
      if (r.text) candidates.push(r.text);
      if (expectedFound()) break;
    }
  } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }

  const STRIP_H = 180;
  const OVERLAP = 90;
  for (let y = 0; !expectedFound() && y < TOP_REGION_H; y += (STRIP_H - OVERLAP)) {
    const stop = budgetStop(deadline, softDeadline);
    if (stop === 'hard') throw ocrTimeoutError();
    if (stop === 'soft') break;
    const h = Math.min(STRIP_H, TOP_REGION_H - y);
    try {
      const stripBuf = await sharp(processed)
        .extract({ left: 0, top: y, width: W, height: h })
        .png()
        .toBuffer();

      const stripStrategies = [
        () => sharp(stripBuf).threshold(80).png().toBuffer(),
        () => sharp(stripBuf).threshold(120).png().toBuffer(),
        () => sharp(stripBuf).threshold(160).png().toBuffer(),
        () => sharp(stripBuf).threshold(200).png().toBuffer(),
        () => sharp(stripBuf).negate().normalize().png().toBuffer(),
        () => sharp(stripBuf).resize({ width: W * 2, kernel: 'lanczos3' }).threshold(140).png().toBuffer(),
      ];

      // One variant alive at a time — see the note on the region strategies
      // above. The upscaled W*2 variant is the expensive one, so it is now the
      // only strip-sized buffer in flight.
      for (const build of stripStrategies) {
        const stop = budgetStop(deadline, softDeadline);
        if (stop === 'hard') throw ocrTimeoutError();
        if (stop === 'soft') break;
        const buf = await build();
        const r = await recognizeWithSharedWorker(buf, deadline);
        if (r.text) candidates.push(r.text);
        if (expectedFound()) break;
      }
      if (expectedFound()) break;
    } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }
  }

  return extractAmountsFromStrips(candidates.join('\n'));
}

// ─────────────────────────────────────────────────────────────
// Large-font amount LINE recovery (Google Pay dark-mode layout).
//
// Production evidence (rejected ₹120 GPay payment): full-page segmentation
// AND even 180-290px multi-line regions silently DROP the giant amount
// header, while a tight single-line band reads it reliably — as "3120" or
// "2120", the documented ₹-glyph corruption (₹ misread as a leading 3 or 2).
// This pass scans the top amount region with TIGHT RAW bands (no threshold)
// so the dropped line is read instead of guessed at.
//
// Returns:
//   texts           — raw band texts (for currency-context scanning)
//   amounts         — currency/label-anchored readings from the bands
//   bareLineAmounts — numbers that sat ALONE on a line (digits only, no
//                     phone/date/UTR context) — the only candidates safe to
//                     compare against the documented ₹ corruption rule.
// ─────────────────────────────────────────────────────────────
export async function runAmountLineRecovery(imageBuffer, opts = {}) {
  const deadline = opts.deadline ?? null;
  const softDeadline = opts.softDeadline ?? null;
  const processed = await preprocessImage(imageBuffer);
  const meta = await sharp(processed).metadata();
  const W = meta.width, H = meta.height;
  const TOP_REGION_H = Math.floor(H * 0.45);
  const BAND_H = 140;
  const STEP = 75;

  const texts = [];
  for (let y = 0; y < TOP_REGION_H; y += STEP) {
    const stop = budgetStop(deadline, softDeadline);
    if (stop === 'hard') throw ocrTimeoutError();
    if (stop === 'soft') break;
    const h = Math.min(BAND_H, TOP_REGION_H - y);
    try {
      const bandBuf = await sharp(processed)
        .extract({ left: 0, top: y, width: W, height: h })
        .png()
        .toBuffer();
      const r = await recognizeWithSharedWorker(bandBuf, deadline);
      if (r.text) texts.push(r.text);
    } catch (e) {
      if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e;
      /* best-effort band */
    }
  }

  const joined = texts.join('\n');
  const amounts = extractAmounts(joined);

  // A "bare line amount" must be a line containing EXACTLY one digit group
  // (the whole line is the number, allow tiny non-digit padding). Phone lines
  // ("+91 ...4780"), dates ("1/12/2026, 8:09 pm"), long UTRs and mixed text
  // can never qualify.
  const bareLineAmounts = [];
  for (const t of texts) {
    for (const raw of t.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.includes('+')) continue;
      const m = line.match(/^[^\d]{0,4}(\d{1,5}(?:[.,]\d{1,2})?)[^\d]{0,4}$/);
      if (!m) continue;
      const v = parseFloat(m[1].replace(',', '.'));
      if (v > 0 && v <= 10000) bareLineAmounts.push(v);
    }
  }

  return { texts, amounts, bareLineAmounts: [...new Set(bareLineAmounts)] };
}

// Demo/screenshot-authenticity detection.
//
// Screenshots containing demo/test markers are NOT genuine payment
// receipts and must be rejected outright.
// ─────────────────────────────────────────────────────────────
const DEMO_MARKERS = /\b(demo|sample|specimen|test\s+payment|mock|simulation|placeholder|example|dummy|fake|not\s+a\s+real|this\s+is\s+not|do\s+not\s+use|for\s+testing|test\s+only|test\s+purpose|screenshot\s+for|payment\s+demo|upi\s+demo)\b/i;

export function isDemoScreenshot(ocrText) {
  if (!ocrText) return false;
  return DEMO_MARKERS.test(ocrText);
}

export function extractPaymentData(ocrText) {
  const amounts = extractAmounts(ocrText);
  const upis = extractUPIs(ocrText);
  const utrs = extractUTRs(ocrText);
  const dates = extractDates(ocrText);
  const dateTimes = extractDateTimes(ocrText);
  const transactionStatus = extractTransactionStatus(ocrText);
  const receiverNames = extractReceiverNames(ocrText);
  const senderNames = extractSenderNames(ocrText);
  return { amounts, upis, utrs, dates, dateTimes, transactionStatus, receiverNames, senderNames, rawText: ocrText };
}

export function matchAmount(extractedAmounts, expectedAmount) {
  return extractedAmounts.some(a => Math.abs(a - expectedAmount) < 0.01);
}

// ─────────────────────────────────────────────────────────────
// Currency-symbol corruption recovery via targeted region OCR.
//
// Tesseract misreads the ₹ symbol as "2" on large-font GPay
// amounts (e.g. ₹120 → "2120").  This function isolates the
// amount region of the screenshot and runs multiple preprocessing
// strategies to try to recover the correct reading.
//
// Returns: { verified: boolean, method: string, evidence: string }
//
// "verified" is true ONLY when at least one preprocessing strategy
// produces the exact expected amount from the image.  This is
// EVIDENCE-based — we never infer corruption from the numeric
// string alone.
// ─────────────────────────────────────────────────────────────
export async function verifyAmountWithCurrencyRecovery(imageBuffer, expectedAmount, opts = {}) {
  const deadline = opts.deadline ?? null;
  const softDeadline = opts.softDeadline ?? null;
  const processed = await preprocessImage(imageBuffer);
  const meta = await sharp(processed).metadata();
  const W = meta.width, H = meta.height;

  const expStr = String(Math.round(expectedAmount));

  // Helper: check if OCR text contains the expected amount with a
  // currency symbol adjacent.  The bare-digit pattern is INTENTIONALLY
  // REMOVED: matching the expected amount anywhere in the text (e.g. in
  // a phone number, date, or UTR fragment) would create a false-positive
  // verification when the image genuinely shows a different amount.
  // Currency-prefixed/suffixed patterns provide strong evidence that the
  // OCR text refers to a payment amount.
  function textContainsExpected(text) {
    if (!text) return false;
    const patterns = [
      new RegExp(`(?:₹|Rs\\.?|INR)\\s*${expStr}\\b`, 'i'),
      new RegExp(`\\b${expStr}\\s*(?:₹|Rs\\.?|INR)`, 'i'),
    ];
    return patterns.some(re => re.test(text));
  }

  // Extract the top region where GPay renders the amount header.
  const TOP_REGION_H = Math.floor(H * 0.45);
  let topBuf;
  try {
    topBuf = await sharp(processed)
      .extract({ left: 0, top: 0, width: W, height: TOP_REGION_H })
      .png()
      .toBuffer();
  } catch (_) {
    return { verified: false, method: 'extract_failed', evidence: '' };
  }

  // Multiple preprocessing strategies targeting different dark/light
  // mode scenarios and ₹ symbol rendering variations.
  // Thunks so each variant is rendered, recognized and released in turn instead
  // of all 12 being materialized together (4 of them upscaled to W*2).
  const strategies = [
    { name: 'upscale_2x_threshold_120', build: () => sharp(topBuf).resize({ width: W * 2, kernel: 'lanczos3' }).threshold(120).png().toBuffer() },
    { name: 'upscale_2x_threshold_140', build: () => sharp(topBuf).resize({ width: W * 2, kernel: 'lanczos3' }).threshold(140).png().toBuffer() },
    { name: 'upscale_2x_threshold_100', build: () => sharp(topBuf).resize({ width: W * 2, kernel: 'lanczos3' }).threshold(100).png().toBuffer() },
    { name: 'negate_normalize', build: () => sharp(topBuf).negate().normalize().png().toBuffer() },
    { name: 'negate_threshold_140', build: () => sharp(topBuf).negate().normalize().threshold(140).png().toBuffer() },
    { name: 'negate_threshold_120', build: () => sharp(topBuf).negate().normalize().threshold(120).png().toBuffer() },
    { name: 'sharpen_threshold_100', build: () => sharp(topBuf).sharpen({ sigma: 3 }).threshold(100).png().toBuffer() },
    { name: 'sharpen_threshold_160', build: () => sharp(topBuf).sharpen({ sigma: 3 }).threshold(160).png().toBuffer() },
    { name: 'high_threshold_200', build: () => sharp(topBuf).threshold(200).png().toBuffer() },
    { name: 'low_threshold_80', build: () => sharp(topBuf).threshold(80).png().toBuffer() },
    { name: 'negate_upscale', build: () => sharp(topBuf).negate().normalize().resize({ width: W * 2, kernel: 'lanczos3' }).threshold(130).png().toBuffer() },
    { name: 'linear_high_contrast', build: () => sharp(topBuf).linear(2.0, -50).normalize().png().toBuffer() },
  ];

  // Each strategy is checked as soon as it completes: the FIRST strategy
  // with evidence returns the identical { verified, method, evidence } shape
  // the batched version produced (same order, same first-match rule) while
  // skipping the remaining OCR calls — a no-match run still executes all 12
  // strategies. Only one variant buffer is alive at a time.
  for (let i = 0; i < strategies.length; i++) {
    const stop = budgetStop(deadline, softDeadline);
    if (stop === 'hard') throw ocrTimeoutError();
    if (stop === 'soft') return { verified: false, method: 'recovery_budget_exhausted', evidence: '' };
    const buf = await strategies[i].build();
    const r = await recognizeWithSharedWorker(buf, deadline);
    const text = r.text || '';
    if (textContainsExpected(text)) {
      return {
        verified: true,
        method: strategies[i].name,
        evidence: text.trim().substring(0, 200),
      };
    }
  }

  // Also run strip-based OCR on the amount region for additional evidence.
  const STRIP_H = 180;
  const OVERLAP = 90;
  for (let y = 0; y < TOP_REGION_H; y += (STRIP_H - OVERLAP)) {
    const stop = budgetStop(deadline, softDeadline);
    if (stop === 'hard') throw ocrTimeoutError();
    if (stop === 'soft') return { verified: false, method: 'recovery_budget_exhausted', evidence: '' };
    const h = Math.min(STRIP_H, TOP_REGION_H - y);
    try {
      const stripBuf = await sharp(processed)
        .extract({ left: 0, top: y, width: W, height: h })
        .png()
        .toBuffer();

      const stripStrategies = [
        () => sharp(stripBuf).resize({ width: W * 2, kernel: 'lanczos3' }).threshold(120).png().toBuffer(),
        () => sharp(stripBuf).negate().normalize().png().toBuffer(),
        () => sharp(stripBuf).negate().normalize().threshold(130).png().toBuffer(),
        () => sharp(stripBuf).sharpen({ sigma: 3 }).threshold(100).png().toBuffer(),
      ];

      // Checked per variant: first evidence returns (same method/evidence
      // as the batched check over all four, in the same order).
      for (const build of stripStrategies) {
        const stop = budgetStop(deadline, softDeadline);
        if (stop === 'hard') throw ocrTimeoutError();
        if (stop === 'soft') return { verified: false, method: 'recovery_budget_exhausted', evidence: '' };
        const buf = await build();
        const r = await recognizeWithSharedWorker(buf, deadline);
        const text = r.text || '';
        if (textContainsExpected(text)) {
          return {
            verified: true,
            method: 'strip_region_recovery',
            evidence: text.trim().substring(0, 200),
          };
        }
      }
    } catch (e) { if (e?.code === 'OCR_TIMEOUT' || e?.code === 'OCR_WORKER_UNAVAILABLE') throw e; /* best-effort */ }
  }

  return { verified: false, method: 'no_evidence', evidence: '' };
}

export function matchUPI(extractedUPIs, receiverUPI) {
  const norm = normalizeUPI(receiverUPI);
  return extractedUPIs.some(u => normalizeUPI(u) === norm);
}

// ─────────────────────────────────────────────────────────────
// UPI matching with OCR-truncation recovery.
//
// Tesseract commonly drops trailing characters from VPA domains
// (e.g. "jayarajj126-3@okicici" → "jayarajj126-3@okicic").
//
// Recovery strategy — deliberately conservative:
//   1. Exact normalized match → high confidence
//   2. Candidate is a strict prefix of expected (missing 1–2 trailing
//      chars) → high confidence (truncation recovery)
//   3. Masked UPI suffix match → candidate is a meaningful suffix
//      of expected UPI with same domain and sufficient local-part.
//   4. Everything else → no match
//
// Substitutions, transpositions, mid-string errors are NEVER recovered.
// The expected UPI is the authoritative reference; only when the OCR
// evidence is overwhelmingly close (same prefix, trailing loss) or
// when GPay masking produces a verifiable suffix with domain do we
// accept the candidate.
// ─────────────────────────────────────────────────────────────
export function matchUPIWithRecovery(extractedUPIs, receiverUPI) {
  const norm = normalizeUPI(receiverUPI);
  const allCandidates = extractedUPIs.map(u => normalizeUPI(u)).filter(Boolean);

  // 1. Exact match (strongest evidence)
  for (const c of allCandidates) {
    if (c === norm) {
      return {
        match: true, method: 'exact', confidence: 'high',
        candidate: c, allCandidates, originalCandidates: extractedUPIs,
      };
    }
  }

  // 2. OCR recovery: trailing-character truncation
  //    Candidate must be a perfect prefix of expected, missing 1–2 chars.
  for (const c of allCandidates) {
    if (!c || c.length < 5) continue;
    const missing = norm.length - c.length;
    if (missing >= 1 && missing <= 2 && norm.startsWith(c)) {
      return {
        match: true, method: 'ocr_recovery_truncation', confidence: 'high',
        candidate: c, allCandidates, originalCandidates: extractedUPIs,
      };
    }
  }

  // 3. Masked UPI suffix match (GPay masking: ••••26-3@okicici → 26-3@okicici)
  //    Candidate must:
  //    - Have same domain as expected
  //    - Have local-part that is a suffix of expected local-part
  //    - Have local-part length >= MIN_MASKED_LOCAL_PART (4 chars)
  //    - NOT be the full UPI (already handled by exact match)
  //    - NOT be a trailing truncation (already handled above)
  const MIN_MASKED_LOCAL_PART = 4;
  const [expLocal, expDomain] = norm.split('@');
  if (expLocal && expDomain) {
    // OCR renders GPay's leading "••••" mask bullets as letters/dots/zeros
    // (e.g. "••••26-3@okicici" -> "ee26-3@okicici", "es0026-3@okicici").
    // Before the suffix test, strip ONE leading run of mask-noise characters
    // [A-Za-z0] from the candidate local-part — bounded to 4 characters,
    // because the mask is exactly four bullets. A longer bound lets a REAL
    // differently-named UPI ("attacker126-3@okicici" -> strip "attacker" ->
    // "126-3") impersonate the expected one. The stripped remainder must
    // still start with a digit and pass the same suffix+domain+length checks
    // below — never a match on the noise itself.
    const stripMaskNoise = (local) => {
      const stripped = local.replace(/^[A-Za-z0]{1,4}/, '');
      return stripped !== local && /^\d/.test(stripped) ? stripped : null;
    };
    for (const c of allCandidates) {
      if (!c || c.length < 5) continue;
      const [rawLocal, candDomain] = c.split('@');
      if (!rawLocal || !candDomain) continue;
      // Domain must match exactly
      if (candDomain !== expDomain) continue;
      // Try the raw local-part, then the mask-noise-stripped form.
      const localForms = [rawLocal];
      const strippedLocal = stripMaskNoise(rawLocal);
      if (strippedLocal) localForms.push(strippedLocal);
      let candLocal = null;
      for (const form of localForms) {
        if (form.length >= MIN_MASKED_LOCAL_PART && expLocal.endsWith(form)) {
          candLocal = form;
          break;
        }
      }
      // Candidate local-part must be a suffix of expected local-part
      if (!candLocal) continue;
      // Must have meaningful local-part length
      if (candLocal.length < MIN_MASKED_LOCAL_PART) continue;
      // Must not be the full UPI (exact match already handled)
      if (c === norm) continue;
      // Must not be a trailing truncation (already handled above)
      const missing = norm.length - c.length;
      if (missing >= 1 && missing <= 2 && norm.startsWith(c)) continue;
      
      return {
        match: true, method: 'masked_suffix', confidence: 'medium',
        candidate: c, allCandidates, originalCandidates: extractedUPIs,
      };
    }
  }

  return {
    match: false, method: 'none', confidence: 'none',
    candidate: null, allCandidates, originalCandidates: extractedUPIs,
  };
}

export function isWithinTimeWindow(date, now, windowMinutes) {
  if (!date) return false;
  const diff = now.getTime() - date.getTime();
  const bound = windowMinutes * 60 * 1000;
  return diff >= -bound && diff <= bound;
}

// ─────────────────────────────────────────────────────────────
// Payment freshness window (Rule D).
//
// The authoritative reference is the SERVER-generated upload/verification
// start time, captured once per verification attempt and reused for every
// stage (OCR retries, image preprocessing, recovery passes). It is never
// taken from the client.
//
// The window is FORWARD-ONLY from that reference:
//
//     0 <= uploadReferenceTime - transactionTime <= windowMinutes
//
// A genuine payment always happens BEFORE the screenshot is uploaded, so:
//   - a transaction timestamp in the FUTURE is invalid (clock skew, a
//     tampered screenshot, or a receipt dated ahead of the server clock)
//   - a transaction older than the window is stale
//   - a transaction exactly `windowMinutes` old is accepted (inclusive bound)
//
// `isWithinTimeWindow` above is the generic SYMMETRIC helper and must NOT
// be used for payment freshness — it would accept future transactions.
// ─────────────────────────────────────────────────────────────
export function isWithinPaymentWindow(transactionTime, uploadReferenceTime, windowMinutes) {
  if (!(transactionTime instanceof Date) || !(uploadReferenceTime instanceof Date)) return false;
  if (isNaN(transactionTime.getTime()) || isNaN(uploadReferenceTime.getTime())) return false;
  const diff = uploadReferenceTime.getTime() - transactionTime.getTime();
  const bound = windowMinutes * 60 * 1000;
  return diff >= 0 && diff <= bound;
}

// Forward-only time window: transaction must be >= serverTime AND
// <= serverTime + windowMinutes.  Past transactions (even 1 second ago)
// do NOT pass.  Used by the verification layer to enforce:
//   "transactionDateTime >= serverCurrentDateTime
//    AND transactionDateTime <= serverCurrentDateTime + 30 minutes"
export function isWithinForwardWindow(date, now, windowMinutes) {
  if (!date) return false;
  const diff = date.getTime() - now.getTime();
  const bound = windowMinutes * 60 * 1000;
  return diff >= 0 && diff <= bound;
}

export { IST_UTC_OFFSET_MS, IST_TIMEZONE as TIMEZONE };