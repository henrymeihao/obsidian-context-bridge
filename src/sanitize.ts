// Shared sanitization and validation helpers for untrusted note/record outputs,
// multiline inputs, consent labels, and HTTP(S) source URIs.

// Unicode Tags (U+E0000..U+E007F), BiDi overrides/isolates/marks, ANSI CSI/OSC escapes,
// and C0/DEL controls (excluding \t, \n, \r).
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const INVISIBLE_OR_CONTROL_RE = /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu;
const DISPLAY_STRIP_RE = /[\u{E0000}-\u{E007F}\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\x00-\x1f\x7f-\x9f]/gu;
const DISALLOWED_MULTILINE_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * Strip invisible prompt-injection characters (Unicode Tag block, BiDi controls),
 * ANSI escape sequences, and disallowed C0/DEL control bytes from untrusted read
 * outputs while preserving tabs and line breaks.
 */
export function sanitizeUntrustedText(text: string): string {
  if (!text) return text;
  return text.replace(ANSI_ESCAPE_RE, '').replace(INVISIBLE_OR_CONTROL_RE, '');
}

/**
 * Check whether a multiline write input contains NUL or disallowed C0/DEL control
 * bytes (preserving \t, \n, \r).
 */
export function hasDisallowedMultilineControl(text: string): boolean {
  return DISALLOWED_MULTILINE_CONTROL_RE.test(text);
}

/**
 * Sanitize and cap untrusted display strings (such as OAuth client names on the
 * consent screen) by stripping BiDi/tag/control characters and clamping codepoints.
 */
export function sanitizeDisplayLabel(text: string, maxChars = 120): string {
  const cleaned = text.replace(DISPLAY_STRIP_RE, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join('');
}

/**
 * Permit only http:// or https:// URLs for external source_uri references.
 */
export function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
