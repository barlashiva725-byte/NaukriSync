/**
 * Retry, Backoff, Retry-After, Cancellation & Log Redaction Policy (Major Phase 4.14)
 *
 * Pure, dependency-free policy helpers shared by the HTTP scanner loop,
 * Firestore repository retries, and execution-summary persistence.
 *
 * Safety invariants:
 *   - Never retries robots.txt denials, CAPTCHAs, auth walls, allowlist/DNS/redirect
 *     blocks, TLS certificate errors, size limits, or permanent 4xx statuses (except 429).
 *   - Always bounds exponential backoff and RFC 9110 Retry-After waits.
 *   - Supports abortable sleep so execution timeouts/SIGTERM cancel promptly.
 *   - Redacts tokens, secrets, emails, phone numbers, and sensitive query params
 *     before persisting execution history or logs.
 */

export const RETRYABLE_HTTP_STATUSES = new Set<number>([429, 500, 502, 503, 504]);

export const PERMANENT_NON_RETRYABLE_HTTP_STATUSES = new Set<number>([
  400, 401, 403, 404, 405, 406, 407, 410, 411, 412, 413, 414, 415, 418, 422, 451,
]);

export interface RetryDecision {
  retryable: boolean;
  reason: string;
}

const PERMANENT_ERROR_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /^blocked\b/i, reason: 'policy_or_security_block' },
  { pattern: /non-retryable/i, reason: 'explicit_non_retryable' },
  { pattern: /robots\.txt|robots_blocked|blocked by policy/i, reason: 'robots_denied' },
  { pattern: /allowlist|non-official|unsafe url|unsafe redirect|unsafe resolved/i, reason: 'allowlist_blocked' },
  { pattern: /blocked dns|private ip|loopback|metadata/i, reason: 'dns_blocked' },
  { pattern: /redirect loop|too many redirects/i, reason: 'redirect_blocked' },
  { pattern: /captcha|auth_required|login wall/i, reason: 'captcha_or_auth' },
  { pattern: /maxresponsebytes|exceeded.*bytes|too_large/i, reason: 'size_limit' },
  {
    pattern: /err_tls|cert_|unable_to_verify_leaf_signature|self_signed|hostname.*mismatch|certificate/i,
    reason: 'tls_error',
  },
  { pattern: /unsupported host|unknown source/i, reason: 'unsupported_host' },
  { pattern: /execution_cancelled|cancelled by signal|execution_timeout/i, reason: 'cancelled' },
];

const TRANSIENT_ERROR_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /timed out|timeout|etimedout|und_err_connect_timeout|und_err_headers_timeout/i, reason: 'timeout' },
  { pattern: /econnreset|econnrefused|epipe|eai_again|enotfound.*temp|und_err_socket|socket hang up/i, reason: 'transient_network' },
  { pattern: /fetch failed|network error/i, reason: 'transient_network' },
];

/**
 * Determines whether an HTTP status or error message is safe to retry.
 */
export function classifyRetryability(input: {
  httpStatus?: number | null;
  error?: unknown;
  parentAborted?: boolean;
}): RetryDecision {
  if (input.parentAborted) {
    return { retryable: false, reason: 'parent_aborted' };
  }

  if (typeof input.httpStatus === 'number') {
    if (RETRYABLE_HTTP_STATUSES.has(input.httpStatus)) {
      return { retryable: true, reason: `http_${input.httpStatus}` };
    }
    if (PERMANENT_NON_RETRYABLE_HTTP_STATUSES.has(input.httpStatus)) {
      return { retryable: false, reason: `http_${input.httpStatus}_permanent` };
    }
    if (input.httpStatus >= 400 && input.httpStatus < 500) {
      return { retryable: false, reason: `http_${input.httpStatus}_client_error` };
    }
    if (input.httpStatus >= 500 && input.httpStatus < 600) {
      // Strictly retry only explicitly allowlisted transient 5xx statuses (500, 502, 503, 504)
      return { retryable: false, reason: `http_${input.httpStatus}_non_retryable_5xx` };
    }
  }

  const errObj = input.error && typeof input.error === 'object' ? (input.error as { message?: string; code?: string; name?: string }) : null;
  const message =
    input.error instanceof Error
      ? input.error.message
      : typeof input.error === 'string'
      ? input.error
      : errObj?.message ?? '';
  const code = errObj?.code ? String(errObj.code) : '';
  const combined = `${code} ${message}`.trim();

  if (combined) {
    for (const rule of PERMANENT_ERROR_PATTERNS) {
      if (rule.pattern.test(combined)) {
        return { retryable: false, reason: rule.reason };
      }
    }

    const httpMatch = combined.match(/\bHTTP\s+([45]\d{2})\b/i);
    if (httpMatch) {
      const parsedStatus = Number(httpMatch[1]);
      if (RETRYABLE_HTTP_STATUSES.has(parsedStatus)) {
        return { retryable: true, reason: `http_${parsedStatus}` };
      }
      if (parsedStatus >= 400 && parsedStatus < 500) {
        return { retryable: false, reason: `http_${parsedStatus}_permanent` };
      }
      if (parsedStatus >= 500 && parsedStatus < 600) {
        return { retryable: false, reason: `http_${parsedStatus}_non_retryable_5xx` };
      }
    }

    for (const rule of TRANSIENT_ERROR_PATTERNS) {
      if (rule.pattern.test(combined)) {
        return { retryable: true, reason: rule.reason };
      }
    }
  }

  if (errObj?.name === 'AbortError' && !input.parentAborted) {
    return { retryable: true, reason: 'request_timeout_abort' };
  }

  return { retryable: false, reason: 'unclassified_non_retryable' };
}

/**
 * Parses an HTTP `Retry-After` header (integer delay-seconds or HTTP-date)
 * into bounded milliseconds. Returns `null` when absent or malformed.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
  maxRetryAfterMs = 60_000
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  const safeCap = Math.max(0, maxRetryAfterMs);

  // Form 1: delay-seconds (RFC 9110 §10.2.3)
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) return null;
    return Math.min(seconds * 1_000, safeCap);
  }

  // Form 2: HTTP-date
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const delta = parsedDateMs - nowMs;
    if (delta <= 0) return 0;
    return Math.min(delta, safeCap);
  }

  return null;
}

export interface BackoffDelayInput {
  attempt: number;
  baseBackoffMs: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  retryAfterMs?: number | null;
  maxRetryAfterMs?: number;
  randomFn?: () => number;
}

/**
 * Computes a bounded retry delay using exponential backoff with symmetric jitter,
 * honoring server-supplied `Retry-After` when available (still capped).
 */
export function computeBackoffDelayMs(input: BackoffDelayInput): number {
  const maxBackoffMs = Math.max(0, input.maxBackoffMs ?? 30_000);
  const maxRetryAfterMs = Math.max(maxBackoffMs, input.maxRetryAfterMs ?? 60_000);
  const jitterRatio = Math.max(0, Math.min(input.jitterRatio ?? 0.25, 0.5));
  const rand = input.randomFn ?? Math.random;

  if (input.retryAfterMs !== null && input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs)) {
    return Math.max(0, Math.min(Math.round(input.retryAfterMs), maxRetryAfterMs));
  }

  const base = Math.max(0, input.baseBackoffMs);
  if (base === 0) return 0;

  const safeAttempt = Math.max(0, Math.min(Math.floor(input.attempt), 10));
  const rawExp = Math.min(base * 2 ** safeAttempt, maxBackoffMs);
  if (jitterRatio === 0) return Math.round(rawExp);

  // Bounded jitter in [1 - jitterRatio, 1 + jitterRatio], still capped at maxBackoffMs
  const sample = Math.max(0, Math.min(rand(), 1));
  const factor = 1 + (sample * 2 - 1) * jitterRatio;
  return Math.max(0, Math.min(Math.round(rawExp * factor), maxBackoffMs));
}

/**
 * Sleeps for `ms`, rejecting immediately if `signal` aborts.
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('EXECUTION_CANCELLED: aborted'));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('EXECUTION_CANCELLED: aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Returns remaining elapsed retry budget in ms (0 when exhausted).
 */
export function computeRemainingRetryBudgetMs(
  startedAtMs: number,
  maxTotalRetryElapsedMs: number,
  nowMs = Date.now()
): number {
  if (!Number.isFinite(maxTotalRetryElapsedMs) || maxTotalRetryElapsedMs <= 0) return 0;
  return Math.max(0, maxTotalRetryElapsedMs - Math.max(0, nowMs - startedAtMs));
}

const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi;
const BASIC_AUTH_RE = /Basic\s+[A-Za-z0-9+/=_-]{6,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_KEY_RE = /\b(?:AIza[0-9A-Za-z_-]{10,}|ya29\.[0-9A-Za-z._-]+|sk-[A-Za-z0-9_-]{10,})\b/g;
const SECRET_KV_RE = /\b(api[_-]?key|token|secret|password|authorization|cookie|signature|x-goog-[a-z-]+)\s*[:=]\s*[^\s&;,]+/gi;
const SENSITIVE_QUERY_RE = /([?&](?:token|key|api_?key|secret|sig|signature|auth|password|access_token|id_token)=)[^&#\s]+/gi;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const INTL_PHONE_RE = /(?<!\w)\+[1-9]\d{0,2}[-\s]?(?:\(\d{2,5}\)|\d{2,5})[-\s]?\d{3,5}[-\s]?\d{3,5}(?!\w)/g;
const IN_MOBILE_RE = /(?:\+91[-\s]?)?[6-9]\d{9}\b/g;

/**
 * Redacts PII, tokens, secrets, Basic auth headers, bare JWTs, emails,
 * Indian and international phone numbers, and sensitive URL query parameters.
 */
export function redactSensitiveText(input: string, maxLen = 300): string {
  return input
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(BASIC_AUTH_RE, 'Basic [redacted]')
    .replace(JWT_RE, '[redacted-jwt]')
    .replace(API_KEY_RE, '[redacted-key]')
    .replace(SENSITIVE_QUERY_RE, '$1[redacted]')
    .replace(SECRET_KV_RE, '$1=[redacted]')
    .replace(EMAIL_RE, '[redacted-email]')
    .replace(INTL_PHONE_RE, (m) => (m.replace(/\D/g, '').length >= 10 && m.replace(/\D/g, '').length <= 15 ? '[redacted-phone]' : m))
    .replace(IN_MOBILE_RE, '[redacted-phone]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}
