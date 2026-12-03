import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchPodcastFeed } from '../src/services/podcastService.ts';
import { feedRelayEndpoint, feedRelayHeader } from '../src/services/feedRelay.ts';
import { feedRelayPlugin, isPublicAddress } from '../server/feedRelay.ts';

const xml = `<rss version="2.0"><channel><title>Public show</title><item>
  <title>Episode</title><guid isPermaLink="false">1</guid>
  <enclosure url="https://audio.example/one.mp3" type="audio/mpeg"/>
</item></channel></rss>`;

test('a public feed blocked by browser CORS loads through the app relay', async t => {
  const feed = 'https://audioboom.com/channels/5174627.rss';
  const calls = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === feed) throw new TypeError('Failed to fetch');
    assert.equal(url, feedRelayEndpoint);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers[feedRelayHeader], feed);
    return new Response(xml);
  });
  const { podcast, episodes } = await fetchPodcastFeed(feed);
  assert.equal(calls.mock.callCount(), 2);
  assert.equal(podcast.title, 'Public show');
  assert.equal(episodes[0].audioUrl, 'https://audio.example/one.mp3');
});

test('the relay treats loopback, private, and link-local addresses as non-public', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.153', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', 'not-an-ip']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['93.184.216.34', '2606:4700::1111']) assert.equal(isPublicAddress(address), true, address);
});

async function relay(headers, method = 'POST') {
  let handle;
  feedRelayPlugin.configurePreviewServer({
    middlewares: { use(path, middleware) { assert.equal(path, feedRelayEndpoint); handle = middleware; } },
  });
  const res = {
    headersSent: false,
    destroyed: false,
    setHeader() {},
    writeHead(status) { this.status = status; this.headersSent = true; return this; },
    end() {},
    destroy() { this.destroyed = true; },
  };
  await handle({ method, headers }, res);
  return res.status;
}

test('the relay only accepts POST requests for public HTTP(S) URLs on default ports', async () => {
  assert.equal(await relay({ [feedRelayHeader]: 'https://example.com/feed' }, 'GET'), 405);
  for (const url of ['', 'file:///etc/passwd', 'ftp://example.com/feed', 'https://example.com:8443/feed',
    'https://user:pass@example.com/feed', 'http://127.0.0.1/feed', 'http://[::1]/feed', 'http://192.168.1.1/feed']) {
    assert.equal(await relay({ [feedRelayHeader]: url }), 400, url);
  }
});

test('the relay refuses host names that resolve to non-public addresses', async () => {
  assert.equal(await relay({ [feedRelayHeader]: 'http://localhost/feed' }), 502);
});
