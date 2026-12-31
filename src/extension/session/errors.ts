const MAX_ERROR_SUMMARY = 240;

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; data?: unknown };
    if (typeof record.message === 'string' && record.message) return record.message;
    if (record.data && typeof record.data === 'object') {
      const nested = (record.data as { message?: unknown }).message;
      if (typeof nested === 'string' && nested) return nested;
    }
  }
  return typeof error === 'string' ? error : 'Unknown error';
}

function allText(error: unknown): string {
  let extra = '';
  if (error && typeof error === 'object') {
    const data = (error as { data?: unknown }).data;
    if (typeof data === 'string') extra = data.slice(0, 2000);
    else if (data && typeof data === 'object') {
      const m = (data as { message?: unknown; detail?: unknown });
      if (typeof m.message === 'string') extra += ' ' + m.message.slice(0, 1000);
      if (typeof m.detail === 'string') extra += ' ' + m.detail.slice(0, 1000);
    }
  }
  return rawMessage(error) + ' ' + extra;
}

/** Explicit credential failure evidence only; ACP internalError alone never matches. */
export function hasExplicitCredentialEvidence(error: unknown): boolean {
  const text = allText(error);
  return [
    /authentication required/i,
    /\bunauthorized\b/i,
    /\binvalid\s+(?:api[\s_-]?key|credentials?|access\s+token)\b/i,
    /\b(?:api[\s_-]?key|credentials?|access\s+token)\s+(?:is\s+)?(?:missing|invalid|incorrect|expired|not\s+(?:set|found|configured|provided))\b/i,
    /\b(?:missing|no)\s+(?:api[\s_-]?key|credentials?)\b/i,
    /\binvalid_grant\b/i,
    /\b(?:http|status)\s*401\b/i,
  ].some(pattern => pattern.test(text));
}

/** Redact credentials/tokens and bound length before anything reaches state or logs. */
export function redactedErrorSummary(error: unknown, maxLength = MAX_ERROR_SUMMARY): string {
  let text = rawMessage(error);
  text = text
    .replace(/bearer\s+[a-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[a-z0-9_-]{6,}\b/gi, '[redacted-key]')
    .replace(/\b(api[_-]?key|token|secret|password|authorization)(\s*[=:]\s*)\S+/gi, '$1$2[redacted]')
    .replace(/\b[a-z0-9_-]{36,}\b/gi, '[redacted]');
  // Strip C0/C1 control characters and line breaks, then collapse whitespace.
  text = Array.from(text, ch => ch.charCodeAt(0) < 32 || (ch.charCodeAt(0) >= 127 && ch.charCodeAt(0) <= 159) ? ' ' : ch).join('');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) text = 'Request failed';
  const limit = Math.max(32, Math.min(1000, maxLength));
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
}
