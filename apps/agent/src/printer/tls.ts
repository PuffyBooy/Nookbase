import { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import {
  isPrivateIpv4,
  PRINTER_PORT_LIST,
  type PrinterCertInfo,
  type PrinterCertPin,
} from '@hz/shared';

/**
 * TLS to a Bambu printer. The printer presents a certificate of Bambu's own CA
 * with its serial number as name, reached by an IP address: neither system CAs
 * nor the host name check can verify it. Instead the admin confirms the leaf
 * fingerprint once (trust on first use) and every later connection must present
 * exactly that leaf: the stored chain is the only trust anchor (`ca`, partial
 * chain allowed so the stored leaf itself may anchor) and the fingerprint check
 * replaces the host name check. Verification is never switched off, except in
 * probeCertificate, which sends nothing.
 */

export class PrinterTlsError extends Error {
  constructor(
    readonly reason: 'pin_mismatch' | 'unreachable' | 'timeout' | 'bad_target',
    message: string = reason,
  ) {
    super(message);
    this.name = 'PrinterTlsError';
  }
}

/**
 * Where the agent may connect. Production: private IPv4 literals and the fixed
 * PRINTER_PORTS. `loopback` and other ports exist only for the fake printer in
 * tests (constructor injection, never from config or the wire).
 */
export interface TargetPolicy {
  ports: readonly number[];
  loopback: boolean;
}
export const DEFAULT_POLICY: TargetPolicy = { ports: PRINTER_PORT_LIST, loopback: false };

function hostAllowed(host: string, policy: TargetPolicy): boolean {
  return isPrivateIpv4(host) || (policy.loopback && host === '127.0.0.1');
}

/** Refuses anything but a private IPv4 literal and the fixed printer ports. */
export function assertTarget(
  host: string,
  port: number,
  policy: TargetPolicy = DEFAULT_POLICY,
): void {
  if (!hostAllowed(host, policy) || !policy.ports.includes(port)) {
    throw new PrinterTlsError('bad_target', 'target not allowed');
  }
}

const PIN_MISMATCH = 'HZ_PIN_MISMATCH';

function pinCheck(
  fingerprint: string,
): (host: string, cert: tls.PeerCertificate) => Error | undefined {
  return (_host, cert) =>
    cert.fingerprint256 === fingerprint
      ? undefined
      : Object.assign(new Error(PIN_MISMATCH), { code: PIN_MISMATCH });
}

function mapError(err: unknown): PrinterTlsError {
  if (err instanceof PrinterTlsError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const msg = err instanceof Error ? err.message : '';
  // A different certificate fails either the chain (another CA) or the pin check.
  if (
    code === PIN_MISMATCH ||
    msg === PIN_MISMATCH ||
    (typeof code === 'string' &&
      /CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS_CERT|DEPTH_ZERO|SIGNATURE/.test(code))
  ) {
    return new PrinterTlsError('pin_mismatch', 'certificate does not match the pinned one');
  }
  return new PrinterTlsError('unreachable', 'printer not reachable');
}

export interface PinnedConnectOptions {
  host: string;
  port: number;
  pin: PrinterCertPin;
  timeoutMs: number;
  /** TLS session of the control connection (FTPS data channel reuse). */
  session?: Buffer | undefined;
  /**
   * FTPS passive data connection: any port >= 1024, but only on the host of the
   * control connection (the caller passes that host, never the PASV address).
   */
  dataPort?: boolean;
  policy?: TargetPolicy;
}

/** Opens a verified TLS connection (fingerprint and chain must match the pin). */
export function connectPinned(opts: PinnedConnectOptions): Promise<tls.TLSSocket> {
  const policy = opts.policy ?? DEFAULT_POLICY;
  if (opts.dataPort) {
    if (!hostAllowed(opts.host, policy) || opts.port < 1024 || opts.port > 65535) {
      return Promise.reject(new PrinterTlsError('bad_target', 'target not allowed'));
    }
  } else {
    try {
      assertTarget(opts.host, opts.port, policy);
    } catch (err) {
      return Promise.reject(err as Error);
    }
  }
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: opts.host,
      port: opts.port,
      ca: opts.pin.pem,
      allowPartialTrustChain: true,
      rejectUnauthorized: true,
      checkServerIdentity: pinCheck(opts.pin.fingerprint),
      minVersion: 'TLSv1.2',
      ...(opts.session ? { session: opts.session } : {}),
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new PrinterTlsError('timeout', 'printer not reachable (timeout)'));
    }, opts.timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      // Belt and braces: the handshake verified, and the leaf is the pinned one.
      if (
        !socket.authorized ||
        socket.getPeerCertificate().fingerprint256 !== opts.pin.fingerprint
      ) {
        socket.destroy();
        reject(new PrinterTlsError('pin_mismatch', 'certificate does not match the pinned one'));
        return;
      }
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(mapError(err));
    });
  });
}

function shortName(dn: string): string {
  const cn = /(?:^|\n)CN=([^\n]+)/.exec(dn)?.[1];
  return (cn ?? dn.replace(/\n/g, ', ')).slice(0, 200);
}

function toPem(der: Buffer): string {
  const b64 = der.toString('base64').replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}-----END CERTIFICATE-----\n`;
}

function chainOf(peer: tls.DetailedPeerCertificate): Buffer[] {
  const out: Buffer[] = [];
  let cur: tls.DetailedPeerCertificate | undefined = peer;
  while (cur?.raw && out.length < 3) {
    out.push(cur.raw);
    if (cur.issuerCertificate === cur || cur.issuerCertificate === undefined) break;
    cur = cur.issuerCertificate;
  }
  return out;
}

/**
 * Trust on first use: completes one handshake, reads the presented chain and
 * destroys the socket. Not a single byte of application data is written, so the
 * access code never reaches an unverified peer. Normal connections never come here.
 */
export function probeCertificate(
  host: string,
  port: number,
  timeoutMs: number,
  policy: TargetPolicy = DEFAULT_POLICY,
): Promise<PrinterCertInfo> {
  try {
    assertTarget(host, port, policy);
  } catch (err) {
    return Promise.reject(err as Error);
  }
  return new Promise((resolve, reject) => {
    // nosemgrep
    const socket = tls.connect({
      host,
      port,
      // Read-only probe: a self-signed printer certificate must complete the
      // handshake so the admin can compare its fingerprint. Nothing is sent and
      // the socket is destroyed right after the handshake.
      // nosemgrep
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new PrinterTlsError('timeout'));
    }, timeoutMs);
    socket.once('secureConnect', () => {
      clearTimeout(timer);
      try {
        const chain = chainOf(socket.getPeerCertificate(true));
        socket.destroy();
        const leafDer = chain[0];
        if (!leafDer) throw new PrinterTlsError('unreachable');
        const leaf = new X509Certificate(leafDer);
        resolve({
          fingerprint: leaf.fingerprint256,
          subject: shortName(leaf.subject),
          issuer: shortName(leaf.issuer),
          validTo: new Date(leaf.validTo).toISOString(),
          pem: chain.map(toPem).join(''),
        });
      } catch (err) {
        socket.destroy();
        reject(mapError(err));
      }
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      socket.destroy();
      reject(mapError(err));
    });
  });
}
