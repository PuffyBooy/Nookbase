import { z } from 'zod';

/**
 * M30 3D-Drucker Bambu Lab: agent actions for a printer in the LAN of a server
 * (docs/M30-BAMBU-PLAN.md). Kept apart from agent-protocol.ts like agent-docker.ts;
 * this file must not import agent-protocol.ts (it is spread into rpcParamsByAction
 * at module load).
 *
 * The printer speaks MQTT over TLS (port 8883, user `bblp`, password = access
 * code, topics `device/<serial>/report|request`), FTPS with implicit TLS (port 990)
 * for files on its storage and, on the P1/A1 families, a JPEG stream over TLS on
 * port 6000. The agent of a server in the same LAN opens these connections, never
 * the core, never the browser.
 *
 * Rules every handler enforces on the agent:
 * - Targets are private IPv4 literals only (10/8, 172.16/12, 192.168/16), ports
 *   only PRINTER_PORTS. No host names (no DNS rebinding), no public addresses.
 * - TLS is always verified against the certificate the admin confirmed (trust on
 *   first use): the presented leaf must have exactly the pinned SHA-256
 *   fingerprint. Only `printer.probe` completes a handshake without that check,
 *   writes nothing to the socket and closes it at once (no access code is sent).
 * - The core never sends MQTT payloads, G-code or paths. `printer.command` takes one
 *   of PRINTER_COMMANDS; the agent builds the fixed JSON itself. File names are
 *   checked with printerFileNameSchema (no directories, only .3mf/.gcode).
 * - The access code lives only in the agent's memory (never on disk, never in a
 *   log line, never in a result or an error message).
 * - Reports from the printer are normalized into printerStatusDataSchema (known
 *   fields only, bounded strings); raw printer JSON never reaches the core.
 */

/** The only ports the agent ever connects to for a printer. */
export const PRINTER_PORTS = { mqtt: 8883, ftps: 990, rtsps: 322, camera: 6000 } as const;
export const PRINTER_PORT_LIST: readonly number[] = Object.values(PRINTER_PORTS);
/** Printers one agent manages at most. */
export const PRINTER_MAX_PER_AGENT = 4;
/** Largest file the Zentrale uploads to a printer. */
export const PRINTER_UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/** Raw bytes per printer.upload.chunk (base64 stays well below MAX_MESSAGE_BYTES). */
export const PRINTER_UPLOAD_CHUNK_BYTES = 512 * 1024;
/** An upload without a chunk for this long is aborted by the agent (file deleted). */
export const PRINTER_UPLOAD_IDLE_MS = 60_000;
/** Largest camera frame passed on (JPEG bytes). */
export const PRINTER_CAMERA_MAX_BYTES = 1024 * 1024;
/** The agent opens the camera of one printer at most this often. */
export const PRINTER_CAMERA_MIN_GAP_MS = 2_000;

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 (dotted quad, no leading zeros). */
export function isPrivateIpv4(ip: string): boolean {
  if (!IPV4.test(ip)) return false;
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export const printerHostSchema = z
  .string()
  .max(15)
  .refine(isPrivateIpv4, { message: 'private IPv4-Adresse im LAN erwartet' });

/** Id the core gives a printer (lower-case token). */
export const printerIdSchema = z.string().regex(/^[a-z0-9]{8,32}$/);
/** Serial number as shown on the printer (Einstellungen -> Gerät), e.g. 01P00A123456789. */
export const printerSerialSchema = z.string().regex(/^[A-Z0-9]{8,20}$/, {
  message: 'Seriennummer: 8 bis 20 Großbuchstaben oder Ziffern',
});
/** LAN access code (8 characters on current firmware; letters on some models). */
export const printerAccessCodeSchema = z.string().regex(/^[A-Za-z0-9]{6,16}$/, {
  message: 'Zugangscode: 6 bis 16 Buchstaben oder Ziffern',
});
export const printerFingerprintSchema = z
  .string()
  .regex(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/, { message: 'SHA-256-Fingerabdruck erwartet' });
/** PEM chain of the confirmed certificate (leaf first, at most 3). */
export const printerPemSchema = z
  .string()
  .max(12_000)
  .regex(
    /^(-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*){1,3}$/,
  );

/**
 * File on the printer's storage: a plain name (no directories), ending in .3mf or
 * .gcode (Bambu Studio exports `name.gcode.3mf`). Letters, digits, space, `._()-`.
 */
export const printerFileNameSchema = z
  .string()
  .min(5)
  .max(120)
  .regex(/^[A-Za-z0-9_()-][A-Za-z0-9 _.()-]*\.(?:3mf|gcode)$/i, {
    message: 'Nur .3mf oder .gcode, ohne Ordner',
  })
  .refine((n) => !n.includes('..') && !n.endsWith(' '), { message: 'Ungültiger Dateiname' });

/** Upload id (core generated, same alphabet as rpc ids). */
export const printerUploadIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);

/**
 * Model families. Differences live in PRINTER_MODELS, nowhere else. `verified`
 * false: protocol details taken from the family it resembles, still to be checked
 * on a real device (P2S, see docs/M30-BAMBU-PLAN.md).
 */
export const printerModelSchema = z.enum(['x1', 'p1', 'p2s', 'a1', 'h2']);
export type PrinterModel = z.infer<typeof printerModelSchema>;

export const printerCameraKindSchema = z.enum(['jpeg', 'rtsps', 'none']);
export type PrinterCameraKind = z.infer<typeof printerCameraKindSchema>;

export interface PrinterModelProfile {
  label: string;
  /** jpeg: TLS JPEG stream on port 6000; rtsps: RTSP over TLS on port 322. */
  camera: PrinterCameraKind;
  /** The printer reports a chamber temperature. */
  chamber: boolean;
  /** Folder on the printer storage that FTPS lists and uploads to. */
  storageDir: '/';
  verified: boolean;
}

export const PRINTER_MODELS: Record<PrinterModel, PrinterModelProfile> = {
  x1: {
    label: 'X1 / X1 Carbon / X1E',
    camera: 'rtsps',
    chamber: true,
    storageDir: '/',
    verified: true,
  },
  p1: { label: 'P1P / P1S', camera: 'jpeg', chamber: false, storageDir: '/', verified: true },
  p2s: { label: 'P2S', camera: 'rtsps', chamber: true, storageDir: '/', verified: false },
  a1: { label: 'A1 / A1 mini', camera: 'jpeg', chamber: false, storageDir: '/', verified: true },
  h2: { label: 'H2D / H2S', camera: 'rtsps', chamber: true, storageDir: '/', verified: false },
};

/** Print speed levels of the printer (`print_speed` param 1..4). */
export const printerSpeedSchema = z.enum(['silent', 'standard', 'sport', 'ludicrous']);
export type PrinterSpeed = z.infer<typeof printerSpeedSchema>;
export const PRINTER_SPEED_LEVEL: Record<PrinterSpeed, 1 | 2 | 3 | 4> = {
  silent: 1,
  standard: 2,
  sport: 3,
  ludicrous: 4,
};

/** Plate number inside a .3mf (Metadata/plate_<n>.gcode). */
export const printerPlateSchema = z.number().int().min(1).max(32);

/** Start a print of a file on the printer storage (`project_file` / `gcode_file`). */
export const printerPrintJobSchema = z.strictObject({
  file: printerFileNameSchema,
  plate: printerPlateSchema.default(1),
  useAms: z.boolean().default(true),
  /** Tray per filament of the file (AMS unit * 4 + slot), -1 = external spool. */
  amsMapping: z.array(z.number().int().min(-1).max(15)).max(16).default([]),
  bedLeveling: z.boolean().default(true),
  timelapse: z.boolean().default(false),
});
export type PrinterPrintJob = z.infer<typeof printerPrintJobSchema>;

/**
 * The command allowlist. Everything the agent may publish on the request topic,
 * besides `pushall` (status refresh, sent by the agent itself after connect).
 */
export const printerCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pause') }),
  z.strictObject({ kind: z.literal('resume') }),
  z.strictObject({ kind: z.literal('stop') }),
  z.strictObject({ kind: z.literal('light'), on: z.boolean() }),
  z.strictObject({ kind: z.literal('speed'), level: printerSpeedSchema }),
  z.strictObject({ kind: z.literal('print'), job: printerPrintJobSchema }),
]);
export type PrinterCommand = z.infer<typeof printerCommandSchema>;
export const PRINTER_COMMANDS = ['pause', 'resume', 'stop', 'light', 'speed', 'print'] as const;

const certPinSchema = z.strictObject({
  fingerprint: printerFingerprintSchema,
  pem: printerPemSchema,
});
export type PrinterCertPin = z.infer<typeof certPinSchema>;

export const printerRpcParams = {
  /**
   * Trust on first use: reads the certificate each printer port presents (MQTT,
   * FTPS, camera) and closes at once. Sends nothing. Result: printerProbeDataSchema.
   */
  'printer.probe': z.strictObject({
    host: printerHostSchema,
    /** Which camera port to read: 6000 (jpeg, default) or 322 (rtsps); none skips it. */
    camera: printerCameraKindSchema.optional(),
  }),
  /**
   * Configures (or replaces) the MQTT session to one printer and keeps it open
   * with reconnects. The access code stays in memory only. Result: printerStatusDataSchema.
   */
  'printer.connect': z.strictObject({
    printerId: printerIdSchema,
    host: printerHostSchema,
    serial: printerSerialSchema,
    accessCode: printerAccessCodeSchema,
    model: printerModelSchema,
    /** Camera kind (admin setting or model default); missing: the model default. */
    camera: printerCameraKindSchema.optional(),
    pins: z.strictObject({
      mqtt: certPinSchema,
      ftps: certPinSchema.nullable(),
      camera: certPinSchema.nullable(),
    }),
  }),
  /** Closes the session and forgets the access code. Result: null. */
  'printer.disconnect': z.strictObject({ printerId: printerIdSchema }),
  /** Current normalized state. `not_found` when not connected (core sends connect). */
  'printer.status': z.strictObject({ printerId: printerIdSchema }),
  /** One allowlisted command. `busy` while offline. Result: null. */
  'printer.command': z.strictObject({ printerId: printerIdSchema, command: printerCommandSchema }),
  /** .3mf/.gcode files in the storage folder (FTPS). Result: printerFilesDataSchema. */
  'printer.files': z.strictObject({ printerId: printerIdSchema }),
  /** Deletes one file (the core allows only files it uploaded). Result: null. */
  'printer.file.delete': z.strictObject({
    printerId: printerIdSchema,
    name: printerFileNameSchema,
  }),
  /** Opens an FTPS upload of `bytes` bytes as `name`. One upload per printer (`busy`). */
  'printer.upload.begin': z.strictObject({
    printerId: printerIdSchema,
    uploadId: printerUploadIdSchema,
    name: printerFileNameSchema,
    bytes: z.number().int().min(1).max(PRINTER_UPLOAD_MAX_BYTES),
  }),
  /** Next piece, in order (seq from 0), at most PRINTER_UPLOAD_CHUNK_BYTES. Result: null. */
  'printer.upload.chunk': z.strictObject({
    uploadId: printerUploadIdSchema,
    seq: z
      .number()
      .int()
      .min(0)
      .max(Math.ceil(PRINTER_UPLOAD_MAX_BYTES / 4096)),
    data: z
      .string()
      .min(4)
      .max(Math.ceil(PRINTER_UPLOAD_CHUNK_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }),
  /** Finishes the upload; size and sha256 must match or the file is deleted. Result: null. */
  'printer.upload.end': z.strictObject({
    uploadId: printerUploadIdSchema,
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  /** Aborts and deletes the partial file. Result: null. */
  'printer.upload.abort': z.strictObject({ uploadId: printerUploadIdSchema }),
  /** One camera frame (jpeg models). Result: printerCameraDataSchema. */
  'printer.camera': z.strictObject({ printerId: printerIdSchema }),
} as const;

// Results -------------------------------------------------------------------------

const isoTs = z.iso.datetime();
const temp = z.number().finite().min(-50).max(500);

export const printerCertInfoSchema = z.strictObject({
  fingerprint: printerFingerprintSchema,
  subject: z.string().max(200),
  issuer: z.string().max(200),
  validTo: isoTs,
  pem: printerPemSchema,
});
export type PrinterCertInfo = z.infer<typeof printerCertInfoSchema>;

export const printerProbeDataSchema = z.strictObject({
  mqtt: printerCertInfoSchema.nullable(),
  ftps: printerCertInfoSchema.nullable(),
  camera: printerCertInfoSchema.nullable(),
});
export type PrinterProbeData = z.infer<typeof printerProbeDataSchema>;

/**
 * connecting: first connect running; online: MQTT up; offline: no answer (retrying);
 * auth_failed: wrong access code (no more retries until a new connect);
 * pin_mismatch: certificate differs from the pinned one (no retries).
 */
export const printerConnectionSchema = z.enum([
  'connecting',
  'online',
  'offline',
  'auth_failed',
  'pin_mismatch',
]);
export type PrinterConnection = z.infer<typeof printerConnectionSchema>;

export const printerJobStateSchema = z.enum([
  'idle',
  'prepare',
  'printing',
  'paused',
  'finished',
  'failed',
  'unknown',
]);
export type PrinterJobState = z.infer<typeof printerJobStateSchema>;

export const printerTraySchema = z.strictObject({
  /** 0..3 inside the unit. */
  slot: z.number().int().min(0).max(3),
  type: z.string().max(20).nullable(),
  /** #RRGGBB. */
  color: z
    .string()
    .regex(/^#[0-9A-F]{6}$/)
    .nullable(),
  /** Remaining filament in percent (-1 from the printer = unknown -> null). */
  remain: z.number().int().min(0).max(100).nullable(),
  active: z.boolean(),
});
export type PrinterTray = z.infer<typeof printerTraySchema>;

export const printerAmsSchema = z.strictObject({
  unit: z.number().int().min(0).max(3),
  /** 1 (wet) .. 5 (dry) as the printer reports it. */
  humidity: z.number().int().min(0).max(5).nullable(),
  temp: temp.nullable(),
  trays: z.array(printerTraySchema).max(4),
});

export const printerTempPairSchema = z.strictObject({ current: temp, target: temp });

export const printerCameraStateSchema = z.enum(['ready', 'no_ffmpeg', 'none']);
export type PrinterCameraState = z.infer<typeof printerCameraStateSchema>;

export const printerStatusDataSchema = z.strictObject({
  connection: printerConnectionSchema,
  /** Last MQTT report (any field). */
  lastReportAt: isoTs.nullable(),
  state: printerJobStateSchema,
  /** File or task name of the current/last print (printable characters only). */
  fileName: z.string().max(200).nullable(),
  progress: z.number().int().min(0).max(100).nullable(),
  remainingMin: z.number().int().min(0).max(100_000).nullable(),
  layer: z.number().int().min(0).max(100_000).nullable(),
  totalLayers: z.number().int().min(0).max(100_000).nullable(),
  nozzle: printerTempPairSchema.nullable(),
  bed: printerTempPairSchema.nullable(),
  chamber: temp.nullable(),
  speed: printerSpeedSchema.nullable(),
  light: z.boolean().nullable(),
  ams: z.array(printerAmsSchema).max(4),
  /** print_error of the printer (0 = none). */
  errorCode: z.number().int().min(0).max(0xffffffff).nullable(),
  /** HMS codes, formatted HMS_AAAA_BBBB_CCCC_DDDD. */
  hms: z.array(z.string().regex(/^HMS_[0-9A-F]{4}_[0-9A-F]{4}_[0-9A-F]{4}_[0-9A-F]{4}$/)).max(10),
  /**
   * Camera on this agent: ready, no_ffmpeg (rtsps models need ffmpeg in the agent),
   * none (no camera or no pinned camera certificate).
   */
  cameraState: printerCameraStateSchema.default('none'),
});
export type PrinterStatusData = z.infer<typeof printerStatusDataSchema>;

export const printerFileSchema = z.strictObject({
  name: printerFileNameSchema,
  bytes: z.number().int().nonnegative(),
  modifiedAt: isoTs.nullable(),
});
export type PrinterFile = z.infer<typeof printerFileSchema>;
export const printerFilesDataSchema = z.strictObject({
  files: z.array(printerFileSchema).max(500),
});
export type PrinterFilesData = z.infer<typeof printerFilesDataSchema>;

export const printerCameraDataSchema = z.strictObject({
  /** base64 JPEG. */
  jpeg: z
    .string()
    .max(Math.ceil(PRINTER_CAMERA_MAX_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  at: isoTs,
});
export type PrinterCameraData = z.infer<typeof printerCameraDataSchema>;

/**
 * MQTT `request` payload for one allowlisted command. The only place that builds
 * printer commands (agent and tests use it); sequence ids are counters.
 */
export function printerCommandPayload(cmd: PrinterCommand, seq: number): Record<string, unknown> {
  const sequence_id = String(seq);
  switch (cmd.kind) {
    case 'pause':
    case 'resume':
    case 'stop':
      return { print: { sequence_id, command: cmd.kind, param: '' } };
    case 'speed':
      return {
        print: {
          sequence_id,
          command: 'print_speed',
          param: String(PRINTER_SPEED_LEVEL[cmd.level]),
        },
      };
    case 'light':
      return {
        system: {
          sequence_id,
          command: 'ledctrl',
          led_node: 'chamber_light',
          led_mode: cmd.on ? 'on' : 'off',
          led_on_time: 500,
          led_off_time: 500,
          loop_times: 0,
          interval_time: 0,
        },
      };
    case 'print': {
      const j = cmd.job;
      if (/\.gcode$/i.test(j.file)) {
        return { print: { sequence_id, command: 'gcode_file', param: `/sdcard/${j.file}` } };
      }
      return {
        print: {
          sequence_id,
          command: 'project_file',
          param: `Metadata/plate_${j.plate}.gcode`,
          url: `file:///sdcard/${j.file}`,
          subtask_name: j.file.replace(/(?:\.gcode)?\.3mf$/i, ''),
          md5: '',
          profile_id: '0',
          project_id: '0',
          subtask_id: '0',
          task_id: '0',
          use_ams: j.useAms,
          ams_mapping: j.amsMapping,
          bed_leveling: j.bedLeveling,
          bed_type: 'auto',
          flow_cali: false,
          vibration_cali: false,
          layer_inspect: false,
          timelapse: j.timelapse,
        },
      };
    }
  }
}
