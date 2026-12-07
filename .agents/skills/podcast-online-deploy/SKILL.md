---
name: podcast-online-deploy
description: Check and deploy the Podcast App's online web build to Cloudflare Workers at podcast.jtliang.com, then verify that Cloudflare Access still guards it. Use for online deploys, Worker or feed relay failures, rollbacks, or checking the live site. Local development keeps using npm run dev; Android builds use the podcast-android-debug and podcast-android-release skills.
---

# Podcast App online deploy

`wrangler.jsonc` deploys the Worker in `server/worker.ts` with the built `dist/` files to the custom domain `podcast.jtliang.com`. The Worker serves the `/api/feed` and `/api/substack-feed` relays, and Cloudflare Access must guard the whole domain, because the public relay fetches any named public host for whoever reaches it. The Worker has no `workers.dev` address. First-time account, DNS, Access, and Google OAuth setup is in [Deploying online](../../../README.md#deploying-online-cloudflare); the user does the dashboard steps.

## Check

1. Confirm the working directory is the Podcast App repository. Check the branch and working tree. A deploy uploads whatever is in the checkout, including uncommitted edits, so tell the user what the deploy would include beyond `HEAD` and deploy uncommitted changes only when they confirm it. Preserve unrelated edits.
2. Run `npm ci` if the checkout needs its dependencies installed.
3. Run `npm test`, `npm run lint`, and `npm run build:online`. The online build runs `tsc -b`, which type-checks the Worker. Confirm the `<link rel="manifest">` in `dist/index.html` has `crossorigin="use-credentials"`; without it, Access blocks the manifest and the app cannot be installed. Report any failed or skipped check and stop before deploying.
4. When the change touches the Worker, the relays, or `wrangler.jsonc`, smoke-test locally. Run `npx wrangler dev --port 8787` in the background, then check:
   - `curl -s -X POST -H 'x-feed-url: https://audioboom.com/channels/5174627.rss' localhost:8787/api/feed` returns RSS with status 200.
   - The same request with `x-feed-url: http://127.0.0.1/` returns 400.
   - `curl -s localhost:8787/some/route` returns `index.html`.

   Stop the Wrangler and `workerd` processes afterwards.

## Deploy

Deploy only when the user asked for a deploy. Otherwise report the check results and stop.

1. Run `npx wrangler whoami`. If it reports no login, ask the user to run `! npx wrangler login`. Do not print account emails or tokens.
2. Run `npx wrangler deploy`. The checks already built `dist/`, so this avoids a second build; `npm run deploy` builds and deploys in one step. Record the `Current Version ID` and confirm the output lists `podcast.jtliang.com (custom domain)`.
3. Verify Access right away. Both requests must return 302 to a `*.cloudflareaccess.com` login URL:

   ```bash
   curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://podcast.jtliang.com/ | cut -d'?' -f1
   curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' -X POST -H 'x-feed-url: https://example.com/' https://podcast.jtliang.com/api/feed | cut -d'?' -f1
   ```

   If either returns anything else, especially 200, the relay is open to the public. Tell the user at once and have them restore the self-hosted Access application for `podcast.jtliang.com` under **Zero Trust → Access → Applications**. Recheck after they fix it.

`build:online` replaces `dist/`. Rebuild with `npm run build -- --mode android` before `npx cap sync android`.

## Report

Report the deployed commit (noting any uncommitted changes it included), the Worker version ID, the check results, and the Access verification. Remind the user that installed apps update on their next launch. If the deploy changed the domain or the origin, the Google OAuth client's **Authorized JavaScript origins** must include the new origin.

## Handle failures

- **Custom domain error:** the `jtliang.com` zone must be active in the same Cloudflare account Wrangler is logged into. Check `npx wrangler whoami` and the dashboard's zone list.
- **Authentication error:** the OAuth login expired. Ask the user to run `! npx wrangler login`.
- **Bad release:** list recent versions with `npx wrangler deployments list`. Roll back with `npx wrangler rollback <version-id>` only after the user confirms. Rollback restores the Worker and assets together.
- **Relay errors in the app:** a relay request redirected to Access means the user's Access session expired, and the app moves on to the next source. Reopening the app and signing in restores it. For upstream problems, reproduce with `npx wrangler dev` and the curl checks above. Use `npx wrangler tail` to stream live Worker logs while the user retries.
