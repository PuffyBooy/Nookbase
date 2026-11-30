/**
 * The redactor (docs/M24-KI-PLAN.md, Grundsatz 3). It runs over the finished
 * text right before it leaves the core, after the typed snapshot already left
 * out everything that is not an allowed field. Belt and braces: whatever slips
 * into an allowed field (an image name with credentials, a token in a name) is
 * replaced here.
 */

export const REDACTED = '[geschwärzt]';

interface Pattern {
  re: RegExp;
  replace: string | ((m: string, ...groups: string[]) => string);
}

const PATTERNS: Pattern[] = [
  // PEM private keys (RSA, EC, OPENSSH, ...).
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replace: REDACTED,
  },
  // URLs with user info: scheme://user:pass@host
  { re: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/@:"]+:[^\s/@"]*@/gi, replace: `$1${REDACTED}@` },
  // Well-known token prefixes (GitHub, Tailscale, OpenAI/Anthropic, Slack, GitLab, HF, Stripe, npm).
  {
    re: /\b(?:gh[pousr]_|github_pat_|tskey-|sk-ant-|sk-proj-|sk-|xox[abprs]-|glpat-|hf_|rk_live_|sk_live_|npm_)[A-Za-z0-9_-]{8,}/g,
    replace: REDACTED,
  },
  // AWS access key ids.
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: REDACTED },
  // JWTs.
  { re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, replace: REDACTED },
  // key=value with a secret-ish key.
  {
    re: /\b((?:password|passwd|pwd|secret|token|api[_-]?key|apikey|rcon[_-]?password|auth)[A-Za-z0-9_-]{0,20}\s*[=:]\s*)("?)[^\s"',;}]+\2/gi,
    replace: `$1${REDACTED}`,
  },
  // Tailscale addresses (100.64.0.0/10 and the tailnet IPv6 prefix).
  {
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
    replace: '[tailnet-ip]',
  },
  { re: /\bfd7a:115c:a1e0:[0-9a-f:]*/gi, replace: '[tailnet-ip]' },
  // Long random-looking strings (keys, hashes of secrets): 32+ chars with letters and digits.
  {
    re: /[A-Za-z0-9+/_-]{32,}={0,2}/g,
    replace: (m: string) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? REDACTED : m),
  },
];

export interface Redacted {
  text: string;
  count: number;
}

export function redact(input: string): Redacted {
  let text = input;
  let count = 0;
  for (const p of PATTERNS) {
    text = text.replace(p.re, (...args: unknown[]) => {
      const m = String(args[0]);
      const out =
        typeof p.replace === 'string'
          ? p.replace.replace(/\$(\d)/g, (_s, n: string) => String(args[Number(n)] ?? ''))
          : p.replace(m);
      if (out !== m) count += 1;
      return out;
    });
  }
  return { text, count };
}
