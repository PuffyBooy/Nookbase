import { PRINTER_PORTS, type PrinterProbeData, type RpcAction } from '@hz/shared';
import type { PrinterManager } from '../printer/manager.js';
import { probeCertificate } from '../printer/tls.js';
import { ActionError, type ActionContext, type ActionHandler } from './types.js';

/** M30 printer actions (agent-printer.ts). The sessions live in ctx.printers. */

const PROBE_TIMEOUT_MS = 6_000;

function manager(ctx: ActionContext): PrinterManager {
  if (!ctx.printers) throw new ActionError('not_allowed', 'printer support not available');
  return ctx.printers;
}

export const printerProbe: ActionHandler<'printer.probe'> = async (p, ctx) => {
  const policy = ctx.printers?.policyForProbe();
  const ports = ctx.printers?.portsForProbe() ?? {
    mqtt: PRINTER_PORTS.mqtt,
    ftps: PRINTER_PORTS.ftps,
    camera: PRINTER_PORTS.camera,
    rtsps: PRINTER_PORTS.rtsps,
  };
  const one = (port: number) =>
    probeCertificate(p.host, port, PROBE_TIMEOUT_MS, policy).catch(() => null);
  const [mqtt, ftps, camera] = await Promise.all([
    one(ports.mqtt),
    one(ports.ftps),
    p.camera === 'none'
      ? Promise.resolve(null)
      : one(p.camera === 'rtsps' ? ports.rtsps : ports.camera),
  ]);
  const data: PrinterProbeData = { mqtt, ftps, camera };
  return data;
};

export const printerConnect: ActionHandler<'printer.connect'> = async (p, ctx) =>
  manager(ctx).connect(p);

export const printerDisconnect: ActionHandler<'printer.disconnect'> = async (p, ctx) => {
  manager(ctx).disconnect(p.printerId);
  return null;
};

export const printerStatus: ActionHandler<'printer.status'> = async (p, ctx) =>
  manager(ctx).status(p.printerId);

export const printerCommand: ActionHandler<'printer.command'> = async (p, ctx) => {
  manager(ctx).command(p.printerId, p.command);
  return null;
};

export const printerFiles: ActionHandler<'printer.files'> = async (p, ctx) => ({
  files: await manager(ctx).files(p.printerId),
});

export const printerFileDelete: ActionHandler<'printer.file.delete'> = async (p, ctx) => {
  await manager(ctx).deleteFile(p.printerId, p.name);
  return null;
};

export const printerUploadBegin: ActionHandler<'printer.upload.begin'> = async (p, ctx) => {
  await manager(ctx).uploadBegin(p);
  return null;
};

export const printerUploadChunk: ActionHandler<'printer.upload.chunk'> = async (p, ctx) => {
  await manager(ctx).uploadChunk(p);
  return null;
};

export const printerUploadEnd: ActionHandler<'printer.upload.end'> = async (p, ctx) => {
  await manager(ctx).uploadEnd(p);
  return null;
};

export const printerUploadAbort: ActionHandler<'printer.upload.abort'> = async (p, ctx) => {
  await manager(ctx).abort(p.uploadId);
  return null;
};

export const printerCamera: ActionHandler<'printer.camera'> = async (p, ctx) =>
  manager(ctx).camera(p.printerId);

type PrinterAction = Extract<RpcAction, `printer.${string}`>;

export const printerHandlers: { [A in PrinterAction]: ActionHandler<A> } = {
  'printer.probe': printerProbe,
  'printer.connect': printerConnect,
  'printer.disconnect': printerDisconnect,
  'printer.status': printerStatus,
  'printer.command': printerCommand,
  'printer.files': printerFiles,
  'printer.file.delete': printerFileDelete,
  'printer.upload.begin': printerUploadBegin,
  'printer.upload.chunk': printerUploadChunk,
  'printer.upload.end': printerUploadEnd,
  'printer.upload.abort': printerUploadAbort,
  'printer.camera': printerCamera,
};
