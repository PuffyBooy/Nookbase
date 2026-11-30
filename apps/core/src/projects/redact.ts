/**
 * M28: secrets out of streamed build/deploy output. Longest secret first (a secret that
 * contains another is never left half visible), and across chunk boundaries: the end of
 * a stream that could still be the start of a secret stays back until the next chunk or
 * flush(), so a secret split over two chunks is still replaced.
 */

export const REDACTED = '***';

function sortedSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets)].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
}

/** Replaces every secret (any length >= 1), longest first. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of sortedSecrets(secrets)) out = out.split(s).join(REDACTED);
  return out;
}

/**
 * Where `buf` may be cut so that the head can be redacted on its own: before the first
 * tail that is a proper prefix of a secret, and never inside a whole secret.
 */
export function safeCut(buf: string, secrets: readonly string[]): number {
  const longest = secrets.reduce((m, s) => Math.max(m, s.length), 0);
  let cut = buf.length;
  for (let i = Math.max(0, buf.length - longest + 1); i < buf.length; i++) {
    const rest = buf.slice(i);
    if (secrets.some((s) => s.length > rest.length && s.startsWith(rest))) {
      cut = i;
      break;
    }
  }
  for (let moved = true; moved;) {
    moved = false;
    for (const s of secrets) {
      let j = buf.indexOf(s, Math.max(0, cut - s.length + 1));
      while (j !== -1 && j < cut) {
        if (j + s.length > cut) {
          cut = j;
          moved = true;
          break;
        }
        j = buf.indexOf(s, j + 1);
      }
    }
  }
  return cut;
}

export class StreamRedactor {
  private readonly secrets: string[];
  private readonly pending = new Map<string, string>();

  constructor(secrets: readonly string[]) {
    this.secrets = sortedSecrets(secrets);
  }

  /** Clean text that can be shown now for `channel` (may hold back a few characters). */
  push(channel: string, text: string): string {
    const buf = (this.pending.get(channel) ?? '') + text;
    const cut = safeCut(buf, this.secrets);
    if (cut < buf.length) this.pending.set(channel, buf.slice(cut));
    else this.pending.delete(channel);
    return redact(buf.slice(0, cut), this.secrets);
  }

  /** Everything still held back, cleaned (end of the stream). */
  flush(channel: string): string {
    const buf = this.pending.get(channel) ?? '';
    this.pending.delete(channel);
    return redact(buf, this.secrets);
  }

  channels(): string[] {
    return [...this.pending.keys()];
  }
}
