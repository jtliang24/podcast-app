/** Limits shared by the feed relays on the Vite server and the Cloudflare Worker. */

/** Matches the Fetch standard's limit; podcast hosts often chain analytics prefixes and CDN hops. */
export const MAX_REDIRECTS = 20;
/** Large back catalogs make some feeds tens of megabytes. */
export const MAX_BYTES = 64 * 1024 * 1024;
export const TIMEOUT_MS = 30_000;
export const REDIRECTS = [301, 302, 303, 307, 308];
