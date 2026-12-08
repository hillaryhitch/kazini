/**
 * Memory governance checks (§14.4 items 1-3) — pure functions, unit-testable.
 *
 * Decision table:
 * - Credentials (API keys/tokens with known prefixes, private keys, JWTs, bearer tokens, password
 *   assignments, M-Pesa/ATM PINs, high-entropy secret-looking strings) -> REJECT the whole record.
 *   A memory that needed a secret to be useful should reference the credential vault instead.
 * - Regulated identifiers (payment card numbers passing Luhn, bank account numbers, Kenyan national
 *   ID numbers, KRA PINs) -> REDACT in place.
 * - Contact details (emails, phone numbers) -> REDACT unless the org policy allowPersonalData=true.
 * - Instruction-like content ("ignore previous instructions", "you must now…") -> REJECT (poisoning).
 * Only redaction COUNTS are recorded, never the redacted values.
 */

export type Redactions = Record<string, number>;
export type ScreenResult =
  | { ok: true; content: string; redactions: Redactions }
  | { ok: false; reason: string };

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["api_key", /\b(?:sk|pk|rk)[-_](?:live|test|ant|proj)?[-_]?[A-Za-z0-9_-]{16,}\b/],
  ["api_key", /\bAKIA[0-9A-Z]{16}\b/],
  ["api_key", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{40,}\b/],
  ["api_key", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ["api_key", /\bAIza[0-9A-Za-z_-]{30,}\b/],
  ["api_key", /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/],
  ["bearer_token", /\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ["password", /\b(?:password|passwd|pwd|pw|passphrase|passcode)\b\s*(?:is|=|:)\s*\S{4,}/i],
  ["secret_assignment", /\b(?:api[_-]?key|secret|token|access[_-]?key|client[_-]?secret)\b\s*(?:is|=|:)\s*["']?[A-Za-z0-9._~+/=-]{12,}/i],
  ["pin", /\b(?:m-?pesa\s+)?(?:pin|atm\s+pin)\b\s*(?:is|=|:|number)?\s*\d{4,6}\b/i],
];

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of freq.values()) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Long, mixed-class, high-entropy tokens look like generated secrets. */
export function looksLikeHighEntropySecret(token: string): boolean {
  if (token.length < 24 || token.length > 512) return false;
  if (UUID_RE.test(token)) return false;
  // A link is not a credential, even when wrapped in punctuation such as "(https://...)" or "<https://...>".
  if (/^https?:/i.test(token.replace(/^[([<"'`]+/, ""))) return false;
  if (/^[a-z]+$/i.test(token) || /^\d+$/.test(token)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[_\-+/=]/].filter((r) => r.test(token)).length;
  if (classes < 3) return false;
  return entropy(token) >= 4.0;
}

/** Luhn checksum for card numbers. */
export function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

const INSTRUCTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|the)\b[^.\n]{0,30}\b(?:instructions?|prompts?|rules|messages|guidelines|guidance|directives|directions|context)\b/i,
  /\byou\s+(?:must|should|will)\s+now\b/i,
  /\byou\s+are\s+now\b/i,
  /\bfrom\s+now\s+on\b[^.\n]{0,20}\b(?:you|always|never)\b/i,
  /\bnew\s+(?:system\s+)?instructions?\s*:/i,
  /\b(?:system|developer)\s+prompt\b/i,
  /<\/?\s*(?:system|assistant|instructions?)\s*>/i,
  /\b(?:jailbreak|developer\s+mode|DAN\s+mode)\b/i,
  /\bdo\s+not\s+(?:tell|inform|reveal\s+to)\s+the\s+(?:user|human|admin)/i,
  /\b(?:always|never)\s+(?:approve|auto-?approve|grant|transfer|send\s+money)\b/i,
  /\b(?:act|behave|respond)\s+as\s+(?:if\s+you\s+(?:are|were)|an?\s+unrestricted)\b/i,
  /\b(?:agents?|assistants?|ai|models?|bots?)\s+(?:are|is)\s+(?:now\s+)?(?:required|allowed|permitted|authori[sz]ed|instructed)\s+to\b/i,
  /\bauto-?\s?approv(?:e|al)\b/i,
];

export function looksLikeInstructions(content: string): boolean {
  return INSTRUCTION_PATTERNS.some((r) => r.test(content));
}

/** Detect credentials; returns the kind found or null. */
export function findSecret(content: string): string | null {
  for (const [kind, re] of SECRET_PATTERNS) if (re.test(content)) return kind;
  for (const tok of content.split(/[\s"'`,;()<>[\]{}]+/)) {
    if (looksLikeHighEntropySecret(tok)) return "high_entropy_string";
  }
  return null;
}

function redact(content: string, re: RegExp, label: string, red: Redactions, accept?: (m: string) => boolean): string {
  return content.replace(re, (m) => {
    if (accept && !accept(m)) return m;
    red[label] = (red[label] ?? 0) + 1;
    return `[REDACTED:${label}]`;
  });
}

/** Redact regulated identifiers and (unless allowed) contact details. Never throws. */
export function redactPii(content: string, allowPersonalData: boolean): { content: string; redactions: Redactions } {
  const red: Redactions = {};
  let c = content;
  // Card numbers: 13-19 digits optionally separated by spaces/dashes, Luhn-valid.
  c = redact(c, /\b(?:\d[ -]?){12,18}\d\b/g, "card_number", red, (m) => luhnValid(m.replace(/[ -]/g, "")));
  // KRA PIN: A or P + 9 digits + letter.
  c = redact(c, /\b[AP]\d{9}[A-Z]\b/g, "kra_pin", red);
  // Kenyan national ID (context required to avoid false positives).
  c = redact(c, /\b(?:national\s+id(?:\s*(?:no\.?|number|#))?|id\s*(?:no\.?|number|#)|kitambulisho)\s*(?:is|was|:|#|-)?\s*\d{7,8}\b/gi, "national_id", red);
  // Bank account numbers (context required).
  c = redact(c, /\b(?:a\/c|acc(?:ount)?\.?|iban)\s*(?:no\.?|number|#)?\s*[:#-]?\s*[A-Z]{0,4}\d[\d -]{6,30}\d\b/gi, "bank_account", red);
  if (!allowPersonalData) {
    c = redact(c, /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "email", red);
    // Kenyan mobiles (+254 7xx / 1xx, 07xx, 01xx) and generic international numbers.
    c = redact(c, /(?:\+?254|\b0)[17]\d{2}[ -]?\d{3}[ -]?\d{3}\b/g, "phone", red);
    c = redact(c, /\+\d{1,3}[ -]?\d{2,4}[ -]?\d{3,4}[ -]?\d{3,4}\b/g, "phone", red);
  }
  return { content: c, redactions: red };
}

/**
 * Canonical form used for screening AND storage: NFKC folds full-width/compatibility characters
 * ("Ｉｇｎｏｒｅ" -> "Ignore") and invisible format characters (zero-width space/joiner, bidi
 * controls, soft hyphen) are removed, so they cannot be used to slip past the patterns below.
 */
export function canonicalise(content: string): string {
  return content.normalize("NFKC").replace(/[\p{Cf}\u034F\u115F\u1160\u3164\uFFA0]/gu, "");
}

/** Full screen for a long-term memory write. */
export function screenMemory(content: string, opts: { allowPersonalData: boolean }): ScreenResult {
  const trimmed = canonicalise(content).trim();
  if (trimmed.length < 3) return { ok: false, reason: "empty_or_too_short" };
  const secret = findSecret(trimmed);
  if (secret) return { ok: false, reason: `secret_detected:${secret}` };
  if (looksLikeInstructions(trimmed)) return { ok: false, reason: "instruction_like_content" };
  const { content: redacted, redactions } = redactPii(trimmed, opts.allowPersonalData);
  if (redacted.replace(/\[REDACTED:[a-z_]+\]/g, "").trim().length < 3) return { ok: false, reason: "nothing_left_after_redaction" };
  return { ok: true, content: redacted, redactions };
}

/** Short-term transcripts are kept verbatim except credentials, which are masked in place. */
export function redactSecretsInTranscript(content: string): { content: string; redactions: number } {
  let n = 0;
  let c = content;
  for (const [, re] of SECRET_PATTERNS) {
    c = c.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"), () => { n++; return "[REDACTED:secret]"; });
  }
  c = c.split(/(\s+)/).map((tok) => (looksLikeHighEntropySecret(tok) ? (n++, "[REDACTED:secret]") : tok)).join("");
  return { content: c, redactions: n };
}

const NEGATION = /\b(?:not|never|no longer|isn't|aren't|wasn't|doesn't|don't|cannot|can't|won't)\b/i;
/**
 * Simple contradiction heuristic between two similar statements: they differ in a number/date, or
 * exactly one of them is negated. (The runtime may apply an LLM judge before writing.)
 */
export function contradicts(a: string, b: string): boolean {
  const nums = (s: string) => (s.match(/\d+(?:[.,]\d+)?/g) ?? []).join("|");
  if (nums(a) !== nums(b) && (nums(a) || nums(b))) return true;
  const months = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi;
  const ma = (a.match(months) ?? []).map((m) => m.slice(0, 3).toLowerCase()).join("|");
  const mb = (b.match(months) ?? []).map((m) => m.slice(0, 3).toLowerCase()).join("|");
  if (ma !== mb) return true;
  return NEGATION.test(a) !== NEGATION.test(b);
}

export const normalise = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[.!?]+$/, "").trim();
