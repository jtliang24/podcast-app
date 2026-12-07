/**
 * The Cloudflare Worker for the online deployment. It serves the feed relays that the Vite server provides locally,
 * and leaves every other path to the static assets built in dist/.
 */
import { feedRelayEndpoint, feedRelayHeader } from '../src/services/feedRelay.ts';
import { isPrivateSubstackFeed, substackFeedEndpoint, substackFeedHeader } from '../src/services/substackFeed.ts';
import { MAX_BYTES, MAX_REDIRECTS, REDIRECTS, TIMEOUT_MS } from './relayLimits.ts';
import { relaySubstackFeed } from './substackRelay.ts';

interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
}

const relayHeaders = {
  'Cache-Control': 'no-store',
  'Content-Type': 'text/plain; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
};

function reply(status: number, body: ReadableStream<Uint8Array> | null = null, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...relayHeaders, ...headers } });
}

/**
 * HTTP(S) on the default port, without credentials, and addressed by host name. A Worker cannot reach private
 * networks, and refusing IP literals keeps the relay to named public hosts. The URL parser normalizes every IPv4
 * spelling (such as `http://2130706433/`) to dotted form, so this check sees them all.
 */
export function allowedWorkerTarget(url: URL): boolean {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  if (url.port || url.username || url.password) return false;
  const host = url.hostname;
  return host.length > 0 && !host.startsWith('[') && !/^\d+\.\d+\.\d+\.\d+$/.test(host);
}

/** Reads the target URL from a relay request's header, or returns the response that refuses it. */
function relayTarget(request: Request, header: string): URL | Response {
  if (request.method !== 'POST') return reply(405, null, { Allow: 'POST' });
  try {
    return new URL(request.headers.get(header) ?? '');
  } catch {
    return reply(400);
  }
}

/** Passes the body through until it exceeds the size limit, then fails the stream. */
function capped(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let size = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) controller.error(new Error('Response too large'));
      else controller.enqueue(chunk);
    },
  }));
}

async function relayPublicFeed(request: Request): Promise<Response> {
  let target = relayTarget(request, feedRelayHeader);
  if (target instanceof Response) return target;
  if (!allowedWorkerTarget(target)) return reply(400);
  const requested = request.headers.get('Accept');
  const accept = requested && requested.length <= 256 ? requested : '*/*';

  try {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    for (let redirects = 0; redirects <= MAX_REDIRECTS && allowedWorkerTarget(target); redirects++) {
      const upstream = await fetch(target, {
        headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (compatible; podcast feed relay)' },
        redirect: 'manual',
        signal,
      });
      const location = upstream.headers.get('location');
      if (REDIRECTS.includes(upstream.status) && location) {
        await upstream.body?.cancel();
        target = new URL(location, target);
        continue;
      }
      if (upstream.status !== 200 || !upstream.body) {
        await upstream.body?.cancel();
        return reply(upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502);
      }
      if (Number(upstream.headers.get('content-length')) > MAX_BYTES) {
        await upstream.body.cancel();
        return reply(413);
      }
      return reply(200, capped(upstream.body));
    }
  } catch {
    // A failed upstream request is reported as a gateway error below.
  }
  return reply(502);
}

async function relayPrivateSubstackFeed(request: Request): Promise<Response> {
  const target = relayTarget(request, substackFeedHeader);
  if (target instanceof Response) return target;
  if (!isPrivateSubstackFeed(target)) return reply(400);
  try {
    const response = await relaySubstackFeed(target, AbortSignal.timeout(TIMEOUT_MS));
    return reply(response.status, response.ok ? response.body : null);
  } catch {
    // Upstream errors can contain the private URL. Return only the status.
    return reply(502);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === feedRelayEndpoint) return relayPublicFeed(request);
    if (pathname === substackFeedEndpoint) return relayPrivateSubstackFeed(request);
    return env.ASSETS.fetch(request);
  },
};
