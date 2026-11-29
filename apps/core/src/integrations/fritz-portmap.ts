import { isPrivateLanIpv4, PORTFORWARD_MAX_ENTRIES, type PortForwardProto } from '@hz/shared';

/**
 * M32: TR-064 port mapping actions of the WAN connection service (WANIPConnection
 * or WANPPPConnection). Every argument is typed and checked here before it goes
 * into the SOAP body; values are escaped anyway. Remote texts never reach a log.
 */

export const WAN_SERVICES = {
  ip: {
    path: '/upnp/control/wanipconnection1',
    service: 'urn:dslforum-org:service:WANIPConnection:1',
  },
  ppp: {
    path: '/upnp/control/wanpppconn1',
    service: 'urn:dslforum-org:service:WANPPPConnection:1',
  },
} as const;
export type WanKind = keyof typeof WAN_SERVICES;

export type PortAction =
  | { action: 'GetStatusInfo' }
  | { action: 'GetPortMappingNumberOfEntries' }
  | { action: 'GetGenericPortMappingEntry'; index: number }
  | {
      action: 'AddPortMapping';
      port: number;
      proto: PortForwardProto;
      client: string;
      enabled: boolean;
      description: string;
      leaseS: number;
    }
  | { action: 'DeletePortMapping'; port: number; proto: PortForwardProto };

/** Thrown for a bad argument before anything is sent. */
export class PortArgumentError extends Error {
  constructor() {
    super('invalid port mapping argument');
    this.name = 'PortArgumentError';
  }
}

const DESCRIPTION_RE = /^[A-Za-z0-9 _.:-]{1,40}$/;

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function checkPort(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PortArgumentError();
  return String(port);
}

function protoArg(p: PortForwardProto): string {
  if (p !== 'tcp' && p !== 'udp') throw new PortArgumentError();
  return p.toUpperCase();
}

/** Ordered arguments of an action (TR-064 / IGD order). */
export function portActionArgs(a: PortAction): [string, string][] {
  switch (a.action) {
    case 'GetStatusInfo':
    case 'GetPortMappingNumberOfEntries':
      return [];
    case 'GetGenericPortMappingEntry':
      if (!Number.isInteger(a.index) || a.index < 0 || a.index >= PORTFORWARD_MAX_ENTRIES) {
        throw new PortArgumentError();
      }
      return [['NewPortMappingIndex', String(a.index)]];
    case 'AddPortMapping':
      if (!isPrivateLanIpv4(a.client) || !DESCRIPTION_RE.test(a.description)) {
        throw new PortArgumentError();
      }
      if (!Number.isInteger(a.leaseS) || a.leaseS < 0 || a.leaseS > 604_800) {
        throw new PortArgumentError();
      }
      return [
        ['NewRemoteHost', ''],
        ['NewExternalPort', checkPort(a.port)],
        ['NewProtocol', protoArg(a.proto)],
        ['NewInternalPort', checkPort(a.port)],
        ['NewInternalClient', a.client],
        ['NewEnabled', a.enabled ? '1' : '0'],
        ['NewPortMappingDescription', a.description],
        ['NewLeaseDuration', String(a.leaseS)],
      ];
    case 'DeletePortMapping':
      return [
        ['NewRemoteHost', ''],
        ['NewExternalPort', checkPort(a.port)],
        ['NewProtocol', protoArg(a.proto)],
      ];
  }
}

export function portSoapEnvelope(kind: WanKind, a: PortAction): string {
  const service = WAN_SERVICES[kind].service;
  const args = portActionArgs(a)
    .map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`)
    .join('');
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${a.action} xmlns:u="${service}">${args}</u:${a.action}></s:Body></s:Envelope>`
  );
}

/** UPnP error code of a SOAP fault (`<errorCode>606</errorCode>`), null if none. */
export function upnpErrorCode(xml: string): number | null {
  const m = /<(?:[A-Za-z0-9_]{1,40}:)?errorCode>\s{0,5}(\d{1,4})\s{0,5}</.exec(xml);
  return m?.[1] === undefined ? null : Number(m[1]);
}

/** Fixed German text of a UPnP error of AddPortMapping/DeletePortMapping. */
export function upnpErrorText(code: number | null): string {
  switch (code) {
    case 606:
    case 501:
    case 401:
      return 'Die FRITZ!Box lehnt ab: „Selbstständige Portfreigaben“ für den Server erlauben';
    case 718:
      return 'Port ist an der FRITZ!Box schon vergeben';
    case 714:
      return 'Freigabe gibt es nicht';
    case 725:
      return 'FRITZ!Box kennt nur dauerhafte Freigaben';
    default:
      return 'Die FRITZ!Box hat die Freigabe abgelehnt';
  }
}

export interface RawMapping {
  proto: PortForwardProto;
  externalPort: number;
  internalPort: number;
  internalClient: string;
  enabled: boolean;
  description: string;
  leaseS: number | null;
}

/** One `GetGenericPortMappingEntry` answer; null if it is not a usable entry. */
export function parseMappingEntry(value: (tag: string) => string | null): RawMapping | null {
  const proto = (value('NewProtocol') ?? '').toLowerCase();
  if (proto !== 'tcp' && proto !== 'udp') return null;
  const port = (tag: string): number | null => {
    const v = value(tag);
    if (v === null || !/^\d{1,5}$/.test(v)) return null;
    const n = Number(v);
    return n >= 1 && n <= 65535 ? n : null;
  };
  const ext = port('NewExternalPort');
  if (ext === null) return null;
  const lease = value('NewLeaseDuration');
  const client = (value('NewInternalClient') ?? '').slice(0, 45);
  const description = (value('NewPortMappingDescription') ?? '')
    .replace(/[^\p{L}\p{N} _.:()/-]/gu, '')
    .slice(0, 80);
  return {
    proto,
    externalPort: ext,
    internalPort: port('NewInternalPort') ?? ext,
    internalClient: client,
    enabled: value('NewEnabled') !== '0',
    description,
    leaseS: lease !== null && /^\d{1,9}$/.test(lease) ? Number(lease) : null,
  };
}
