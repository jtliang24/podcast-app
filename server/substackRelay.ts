import { isSubstackHost } from '../src/services/substackFeed.ts';
import { REDIRECTS } from './relayLimits.ts';

const MAX_SUBSTACK_REDIRECTS = 5;

/**
 * Fetches a private Substack feed, following redirects only to Substack HTTPS hosts. Returns the upstream response
 * when it succeeds, otherwise an empty response with the status to report. Uses only web APIs, so the Vite server
 * and the Cloudflare Worker share it.
 */
export async function relaySubstackFeed(target: URL, signal: AbortSignal): Promise<Response> {
  for (let redirects = 0; redirects <= MAX_SUBSTACK_REDIRECTS; redirects++) {
    if (target.protocol !== 'https:' || target.port || target.username || target.password || !isSubstackHost(target)) break;
    const response = await fetch(target, {
      headers: { Accept: 'application/rss+xml, application/xml, text/xml' },
      redirect: 'manual',
      signal,
    });
    if (response.ok && response.body) return response;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (location && REDIRECTS.includes(response.status)) {
      target = new URL(location, target);
      continue;
    }
    return new Response(null, { status: response.status >= 400 ? response.status : 502 });
  }
  return new Response(null, { status: 502 });
}
