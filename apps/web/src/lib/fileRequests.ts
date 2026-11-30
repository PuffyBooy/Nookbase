import {
  FILE_REQUEST_MAX_MB,
  FILE_REQUEST_MAX_UPLOADS,
  FILE_TYPE_IDS,
  FILE_TYPES,
  fileRequestCreateResponseSchema,
  fileRequestCreateSchema,
  fileRequestFolderSchema,
  fileRequestLinkResponseSchema,
  fileRequestsResponseSchema,
  fileUploadResponseSchema,
  type FileRequestCreate,
  type FileRequestCreated,
  type FileRequestExpiry,
  type FileRequestLink,
  type FileRequestsResponse,
  type FileTypeId,
  type FileUpload,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api } from './api.js';
import { formatWhen } from './format.js';

/** M40 Datei-Sammel-Links (packages/shared/src/api/file-requests.ts). */

export const fileRequestsKey = ['file-requests'] as const;
const enc = encodeURIComponent;

export function fetchFileRequests(signal?: AbortSignal): Promise<FileRequestsResponse> {
  return api('/api/file-requests', { schema: fileRequestsResponseSchema, signal });
}

export function createFileRequest(body: FileRequestCreate): Promise<FileRequestCreated> {
  return api('/api/file-requests', {
    method: 'POST',
    body,
    schema: fileRequestCreateResponseSchema,
  });
}

export async function revokeFileRequest(id: string): Promise<FileRequestLink> {
  const res = await api(`/api/file-requests/${enc(id)}/revoke`, {
    method: 'POST',
    schema: fileRequestLinkResponseSchema,
  });
  return res.link;
}

export type UploadAction = 'release' | 'rescan' | 'delete';

export async function uploadAction(id: string, action: UploadAction): Promise<FileUpload> {
  const path = `/api/file-requests/uploads/${enc(id)}`;
  const res =
    action === 'delete'
      ? await api(path, { method: 'DELETE', schema: fileUploadResponseSchema })
      : await api(`${path}/${action}`, { method: 'POST', schema: fileUploadResponseSchema });
  return res.upload;
}

// ---- texts -------------------------------------------------------------------------

export const EXPIRY_OPTIONS: { value: FileRequestExpiry; label: string }[] = [
  { value: '1h', label: '1 Stunde' },
  { value: '1d', label: '1 Tag' },
  { value: '7d', label: '7 Tage' },
  { value: '30d', label: '30 Tage' },
];

export const SIZE_OPTIONS: { value: string; label: string }[] = [10, 50, 100, 250, 500, 1024].map(
  (mb) => ({ value: String(mb), label: mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB` }),
);

export const TYPE_OPTIONS: { id: FileTypeId; label: string; exts: string }[] = FILE_TYPE_IDS.map(
  (id) => ({
    id,
    label: FILE_TYPES[id].label,
    exts: FILE_TYPES[id].exts.map((e) => `.${e}`).join(', '),
  }),
);

/** ".3mf, .stl" */
export function typesText(types: readonly FileTypeId[]): string {
  return types.flatMap((t) => FILE_TYPES[t].exts.map((e) => `.${e}`)).join(', ');
}

export interface StateView {
  status: Status;
  tag: string;
  when: string;
}

export function linkState(l: FileRequestLink, now: Date = new Date()): StateView {
  if (l.state === 'revoked') {
    return {
      status: 'off',
      tag: 'WIDERRUFEN',
      when: l.revokedAt ? `widerrufen ${formatWhen(new Date(l.revokedAt), now)}` : 'widerrufen',
    };
  }
  if (l.state === 'expired') {
    return {
      status: 'off',
      tag: 'ABGELAUFEN',
      when: `abgelaufen ${formatWhen(new Date(l.expiresAt), now)}`,
    };
  }
  const when = `läuft ab ${formatWhen(new Date(l.expiresAt), now)}`;
  if (l.state === 'full') return { status: 'off', tag: 'VOLL', when };
  return { status: 'ok', tag: 'AKTIV', when };
}

/** Scan and place of an upload, shape plus text (never only colour). */
export function uploadState(u: FileUpload): { status: Status; tag: string; text: string } {
  if (u.state === 'deleted') return { status: 'off', tag: 'GELÖSCHT', text: 'gelöscht' };
  if (u.state === 'released') {
    return {
      status: 'ok',
      tag: 'FREI',
      text: u.queued
        ? `abgelegt in ${u.path ?? ''} · in der Druck-Warteschlange`
        : `abgelegt in ${u.path ?? ''}`,
    };
  }
  switch (u.scan) {
    case 'pending':
      return { status: 'busy', tag: 'PRÜFT', text: 'Quarantäne · Virenscan läuft' };
    case 'infected':
      return {
        status: 'crit',
        tag: 'VIRUS',
        text: `Quarantäne · Fund: ${u.scanDetail ?? 'unbekannt'}`,
      };
    case 'failed':
      return { status: 'warn', tag: 'FEHLER', text: 'Quarantäne · Virenscan fehlgeschlagen' };
    case 'unscanned':
      return {
        status: 'warn',
        tag: 'QUARANTÄNE',
        text: 'Quarantäne · nicht geprüft (kein Scanner)',
      };
    case 'clean':
      // Normally released at once; still here means no room on the target yet.
      return {
        status: 'warn',
        tag: 'SAUBER',
        text: 'Quarantäne · sauber, wartet auf Platz am Ziel',
      };
  }
}

/** Manual release: never with a finding or while the scan runs. */
export function canRelease(u: FileUpload): boolean {
  return (
    u.state === 'quarantine' &&
    (u.scan === 'unscanned' || u.scan === 'failed' || u.scan === 'clean')
  );
}

export function canRescan(u: FileUpload, scanner: 'clamav' | 'none'): boolean {
  return (
    scanner === 'clamav' &&
    u.state === 'quarantine' &&
    (u.scan === 'unscanned' || u.scan === 'failed')
  );
}

// ---- create form -------------------------------------------------------------------

export interface FileRequestDraft {
  label: string;
  folder: string;
  /** True once the admin typed a folder (then the label no longer fills it). */
  folderTouched: boolean;
  types: FileTypeId[];
  maxMb: string;
  maxUploads: string;
  expires: FileRequestExpiry;
  printQueue: boolean;
}

export const emptyDraft: FileRequestDraft = {
  label: '',
  folder: '',
  folderTouched: false,
  types: ['3mf', 'stl'],
  maxMb: '100',
  maxUploads: '10',
  expires: '7d',
  printQueue: false,
};

const UMLAUT: Record<string, string> = {
  ä: 'ae',
  ö: 'oe',
  ü: 'ue',
  Ä: 'Ae',
  Ö: 'Oe',
  Ü: 'Ue',
  ß: 'ss',
};

/** Folder name from the label: "3D-Druck für Max" -> "3D-Druck fuer Max". */
export function folderFromLabel(label: string): string {
  const s = label
    .replace(/[äöüÄÖÜß]/g, (c) => UMLAUT[c] ?? c)
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 _-]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 48)
    .trimEnd();
  return s;
}

export type DraftErrors = Partial<
  Record<'label' | 'folder' | 'types' | 'maxMb' | 'maxUploads', string | undefined>
>;

export function toggleType(types: FileTypeId[], id: FileTypeId, on: boolean): FileTypeId[] {
  const next = types.filter((t) => t !== id);
  return on ? FILE_TYPE_IDS.filter((t) => t === id || next.includes(t)) : next;
}

export function validateDraft(d: FileRequestDraft): {
  errors: DraftErrors;
  body: FileRequestCreate | null;
} {
  const errors: DraftErrors = {};
  const label = d.label.trim();
  if (label === '') errors.label = 'Bitte einen Titel angeben.';
  else if (label.length > 60) errors.label = 'Höchstens 60 Zeichen.';
  if (!fileRequestFolderSchema.safeParse(d.folder).success) {
    errors.folder =
      'Nur Buchstaben, Ziffern, Leerzeichen, - und _ (höchstens 48), am Anfang ein Buchstabe oder eine Ziffer.';
  }
  if (d.types.length === 0) errors.types = 'Mindestens einen Dateityp wählen.';
  const maxMb = Number(d.maxMb);
  if (!Number.isInteger(maxMb) || maxMb < 1 || maxMb > FILE_REQUEST_MAX_MB) {
    errors.maxMb = `1 bis ${FILE_REQUEST_MAX_MB} MB.`;
  }
  const maxUploads = Number(d.maxUploads);
  if (!/^\d+$/.test(d.maxUploads) || maxUploads < 1 || maxUploads > FILE_REQUEST_MAX_UPLOADS) {
    errors.maxUploads = `1 bis ${FILE_REQUEST_MAX_UPLOADS}.`;
  }
  if (Object.keys(errors).length > 0) return { errors, body: null };
  const parsed = fileRequestCreateSchema.safeParse({
    label,
    folder: d.folder,
    types: d.types,
    maxMb,
    maxUploads,
    expires: d.expires,
    printQueue: d.printQueue,
  });
  if (!parsed.success) return { errors: { label: 'Ungültige Eingabe.' }, body: null };
  return { errors, body: parsed.data };
}
