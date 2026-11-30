// Test double for ffmpeg (apps/agent/src/printer/rtsps.ts): one RTSP DESCRIBE with Basic
// auth over plain TCP to the -i URL (the agent's local bridge), the answer's body (a
// JPEG) on stdout. Exit 0 only on "200". Exit 3 when the argv is not the fixed one.
import { connect } from 'node:net';

const args = process.argv.slice(2);
const i = args.indexOf('-i');
const expected = [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-rtsp_transport',
  'tcp',
  '-i',
  '<url>',
  '-frames:v',
  '1',
  '-f',
  'image2pipe',
  '-c:v',
  'mjpeg',
  '-q:v',
  '5',
  'pipe:1',
];
const seen = args.map((a, n) => (n === i + 1 ? '<url>' : a));
if (i < 0 || JSON.stringify(seen) !== JSON.stringify(expected)) process.exit(3);

const url = new URL(args[i + 1]);
const auth = Buffer.from(
  `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`,
).toString('base64');
let buf = Buffer.alloc(0);
let done = false;
const s = connect(Number(url.port), url.hostname, () => {
  s.write(
    `DESCRIBE rtsp://${url.host}${url.pathname} RTSP/1.0\r\nCSeq: 1\r\nAuthorization: Basic ${auth}\r\n\r\n`,
  );
});
s.on('data', (c) => {
  buf = Buffer.concat([buf, c]);
  const end = buf.indexOf('\r\n\r\n');
  if (end < 0) return;
  const head = buf.subarray(0, end).toString('latin1');
  if (!head.startsWith('RTSP/1.0 200')) {
    done = true;
    process.exit(1);
  }
  const len = Number(/content-length:\s*(\d+)/i.exec(head)?.[1] ?? '0');
  const body = buf.subarray(end + 4);
  if (body.length < len) return;
  done = true;
  process.stdout.write(body.subarray(0, len), () => process.exit(0));
});
s.on('error', () => process.exit(1));
s.on('close', () => {
  if (!done) process.exit(1);
});
