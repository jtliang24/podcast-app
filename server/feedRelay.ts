import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Plugin, PreviewServer, ViteDevServer } from 'vite';
import { feedRelayEndpoint, feedRelayHeader } from '../src/services/feedRelay.ts';

/** Matches the Fetch standard's limit; podcast hosts often chain analytics prefixes and CDN hops. */
const MAX_REDIRECTS = 20;
/** Large back catalogs make some feeds tens of megabytes. */
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const REDIRECTS = [301, 302, 303, 307, 308];

/** Addresses the relay never connects to, so it cannot reach this machine or its local network. */
const nonPublic = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) nonPublic.addSubnet(network, prefix, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  return family !== 0 && !nonPublic.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/** Resolves like the default lookup but fails when any address is not public, so the checked address is the one used. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 0);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(Object.assign(new Error('Address is not public'), { code: 'ENOTPUBLIC' }), '', 0);
    }
    if (options.all) return (callback as unknown as (error: null, addresses: LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

/** HTTP(S) on the default port, without credentials, and not an IP literal outside the public internet. */
function allowedTarget(url: URL): boolean {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.port || url.username || url.password) return false;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  return isIP(host) ? isPublicAddress(host) : host.length > 0;
}

function request(target: URL, accept: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    client.get(target, {
      headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; podcast feed relay)' },
      lookup: publicLookup,
      signal,
    }, resolve).on('error', reject);
  });
}

async function serveFeed(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.writeHead(405).end();
    return;
  }

  const header = req.headers[feedRelayHeader];
  let target: URL;
  try {
    target = new URL(typeof header === 'string' ? header : '');
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!allowedTarget(target)) {
    res.writeHead(400).end();
    return;
  }
  const accept = typeof req.headers.accept === 'string' && req.headers.accept.length <= 256 ? req.headers.accept : '*/*';

  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    for (let redirects = 0; redirects <= MAX_REDIRECTS && allowedTarget(target); redirects++) {
      const upstream = await request(target, accept, signal);
      const status = upstream.statusCode ?? 502;
      const location = upstream.headers.location;
      if (REDIRECTS.includes(status) && location) {
        upstream.resume();
        target = new URL(location, target);
        continue;
      }
      if (status !== 200) {
        upstream.resume();
        res.writeHead(status >= 400 && status <= 599 ? status : 502).end();
        return;
      }
      if (Number(upstream.headers['content-length']) > MAX_BYTES) {
        upstream.destroy();
        res.writeHead(413).end();
        return;
      }
      let size = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length;
          callback(size > MAX_BYTES ? new Error('Response too large') : null, chunk);
        },
      });
      res.writeHead(200);
      await pipeline(upstream, limit, res);
      return;
    }
  } catch {
    // A failed upstream request is reported as a gateway error below.
  }
  if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
  else res.destroy();
}

function install(server: ViteDevServer | PreviewServer) {
  server.middlewares.use(feedRelayEndpoint, serveFeed);
}

export const feedRelayPlugin: Plugin = {
  name: 'public-feed-relay',
  configureServer: install,
  configurePreviewServer: install,
};
