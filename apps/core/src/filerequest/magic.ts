import type { FileTypeId } from '@hz/shared';

/** Bytes kept from the start of every upload for the content check. */
export const HEAD_BYTES = 4096;

const ZIP = [0x50, 0x4b, 0x03, 0x04];
const ZIP_EMPTY = [0x50, 0x4b, 0x05, 0x06];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];

function startsWith(head: Uint8Array, sig: readonly number[]): boolean {
  return head.length >= sig.length && sig.every((b, i) => head[i] === b);
}

function ascii(head: Uint8Array, text: string, from = 0): boolean {
  if (head.length < from + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (head[from + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Start after an optional UTF-8 BOM and leading whitespace. */
function skipSpace(head: Uint8Array): number {
  let i = startsWith(head, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while (i < head.length && [0x09, 0x0a, 0x0d, 0x20].includes(head[i] ?? 0)) i += 1;
  return i;
}

/**
 * Plain text: no NUL and no control characters other than tab, newline, form feed and
 * carriage return (bytes >= 0x80 are UTF-8 and fine). Checked on the head only.
 */
export function looksLikeText(head: Uint8Array): boolean {
  if (head.length === 0) return false;
  for (const b of head) {
    if (b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) return false;
  }
  return true;
}

/** Binary STL: 80-byte header, uint32 triangle count, 50 bytes per triangle. */
function binaryStl(head: Uint8Array, size: number): boolean {
  if (size < 84 || head.length < 84) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const count = view.getUint32(80, true);
  return size === 84 + 50 * count;
}

/**
 * Content check by magic bytes (the extension was checked before). `head` holds the
 * first HEAD_BYTES of the file (or all of it), `size` the full size.
 */
export function magicOk(type: FileTypeId, head: Uint8Array, size: number): boolean {
  switch (type) {
    case '3mf':
      return startsWith(head, ZIP);
    case 'zip':
      return startsWith(head, ZIP) || startsWith(head, ZIP_EMPTY);
    case 'pdf':
      return ascii(head, '%PDF-');
    case 'png':
      return startsWith(head, PNG);
    case 'jpg':
      return startsWith(head, JPEG);
    case 'step':
      return ascii(head, 'ISO-10303-21;', skipSpace(head));
    case 'stl':
      // Some binary STLs start their header with "solid" too: size decides first.
      if (binaryStl(head, size)) return true;
      return ascii(head, 'solid', skipSpace(head)) && looksLikeText(head);
    case 'obj':
    case 'gcode':
    case 'txt':
      return looksLikeText(head);
  }
}
