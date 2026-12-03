import { connect } from 'node:net';
import type { Env } from '../env';

/**
 * Virus scanning with ClamAV (clamd), over its INSTREAM protocol. Turned on by setting CLAMAV_HOST on the server
 * (see GO-LIVE.md, Fax Centre › Virus scanning). When it's on, a file that can't be scanned is not accepted.
 */
export type ScanResult = { status: 'Clean' | 'Infected' | ''; detail: string };

export const scannerConfigured = (env: Env) => !!env.CLAMAV_HOST;

export function scanBytes(env: Env, bytes: Uint8Array): Promise<ScanResult> {
  if (!env.CLAMAV_HOST) return Promise.resolve({ status: '', detail: 'No virus scanner is configured.' });
  return new Promise((resolve, reject) => {
    const sock = connect({ host: env.CLAMAV_HOST, port: Number(env.CLAMAV_PORT || 3310) });
    let reply = '';
    const done = (fn: () => void) => { sock.destroy(); fn(); };
    sock.setTimeout(60_000, () => done(() => reject(new Error('The virus scanner didn’t answer in time.'))));
    sock.on('error', e => done(() => reject(new Error(`The virus scanner couldn’t be reached (${e.message}).`))));
    sock.on('data', d => { reply += d.toString('utf8'); });
    sock.on('end', () => {
      const r = reply.replace(/\0/g, '').trim();
      if (/:\s*OK$/.test(r)) resolve({ status: 'Clean', detail: 'ClamAV: no threats found' });
      else if (/FOUND$/.test(r)) resolve({ status: 'Infected', detail: r.replace(/^stream:\s*/, '').replace(/\s*FOUND$/, '') });
      else reject(new Error(`The virus scanner returned an error: ${r.slice(0, 200) || 'no answer'}`));
    });
    sock.on('connect', () => {
      sock.write('zINSTREAM\0');
      const CHUNK = 64 * 1024;
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const part = bytes.subarray(i, i + CHUNK), len = Buffer.alloc(4);
        len.writeUInt32BE(part.length);
        sock.write(len); sock.write(part);
      }
      sock.end(Buffer.alloc(4));   // zero length ends the stream
    });
  });
}
