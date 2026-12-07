import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { Plugin, PreviewServer, ViteDevServer } from 'vite';
import { isPrivateSubstackFeed, substackFeedEndpoint, substackFeedHeader } from '../src/services/substackFeed.ts';
import { TIMEOUT_MS } from './relayLimits.ts';
import { relaySubstackFeed } from './substackRelay.ts';

async function serveFeed(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.writeHead(405).end();
    return;
  }

  const header = req.headers[substackFeedHeader];
  let target: URL;
  try {
    target = new URL(typeof header === 'string' ? header : '');
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (!isPrivateSubstackFeed(target)) {
    res.writeHead(400).end();
    return;
  }

  try {
    const response = await relaySubstackFeed(target, AbortSignal.timeout(TIMEOUT_MS));
    if (response.ok && response.body) {
      await pipeline(response.body, res);
      return;
    }
    res.writeHead(response.status).end();
    return;
  } catch {
    // Upstream errors can contain the private URL. Return only the status.
  }
  if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
}

function install(server: ViteDevServer | PreviewServer) {
  server.middlewares.use(substackFeedEndpoint, serveFeed);
}

export const substackFeedPlugin: Plugin = {
  name: 'private-substack-feed',
  configureServer: install,
  configurePreviewServer: install,
};
