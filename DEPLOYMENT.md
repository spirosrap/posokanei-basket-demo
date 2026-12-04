# Deployment Notes

Primary target:

```text
https://kalathitimon.com/
```

Compatibility mirror:

```text
https://agenticspiros.com/demo/posokanei-basket/
```

Static artifact:

```text
deploy/posokanei-basket-dist.zip
```

Live status:

```text
Dedicated production domain launched on 2026-07-16 with HTTPS.
The original subpath remains online as a compatibility mirror.
```

Example Plesk primary target path:

```text
/var/www/vhosts/<subscription>/<kalathitimon-document-root>/
```

The primary FTP account should be scoped to the domain document root, so its
remote upload path is:

```text
/
```

Upload shape:

```bash
npm run build
curl --ftp-create-dirs -T dist/index.html \
  ftp://<production-ftp-host>/index.html
curl --ftp-create-dirs -T dist/assets/<asset-file> \
  ftp://<production-ftp-host>/assets/<asset-file>
```

If using Plesk File Manager instead, upload and extract:

```text
deploy/posokanei-basket-dist.zip
```

into the document root of `kalathitimon.com`.

The normal production build uses root assets (`base: "/"`) and targets older
Safari-compatible syntax. `npm run build:legacy` creates the old
`/demo/posokanei-basket/` subpath build when that mirror needs a full app update.
The generated `.htaccess` disables PageSpeed, redirects `www` to the apex domain,
routes `/s/<code>` through the basket opener, and keeps the SPA fallback on
`index.html`. It prefers committed build-time Brotli files, falls back to Gzip,
and preserves identity responses for clients that do not support compression.

Live application support uses these build outputs:

```text
dist/api/posokanei.php
dist/api/update-status.php
dist/api/branches.php
```

The normal hourly refresh uses an isolated staging directory that is not touched
by Vite builds:

```text
.cache/catalog-refresh-output/catalog.json
.cache/catalog-refresh-output/catalog-meta.json
.cache/catalog-refresh-output/refresh-status.json
```

`posokanei.php` is a same-origin proxy for the public PosoKanei catalogue
endpoints. It exists because `https://api.posokanei.gov.gr` currently rejects
browser CORS requests from the production site.

Current production caveat, checked on 2026-06-23: the upstream API also returns
`HTTP 403` to the Plesk server. Vercel Node, Vercel Edge, and Cloudflare Worker
probes also returned upstream `403`. `posokanei.php` therefore falls back
server-side to `data/catalog.json`, which is refreshed by an external scheduled
sync, and returns only the requested page/search results to the browser. The UI shows an
amber catalogue freshness notice with the latest sync time. Restoring true
request-time live production requests needs an upstream unblock/allowlist or a
proxy network that the upstream accepts.

`update-status.php` samples catalog stats and representative product searches
when the upstream is reachable. When the upstream is blocked, it reads
`../data/catalog.json` and reports `status: "snapshot"` plus the script-built
snapshot timestamp so the UI can show the actual deployed data freshness.

`branches.php` accepts browser-approved coordinates with a POST request, sets
`Cache-Control: no-store`, and queries OpenStreetMap/Overpass for nearby
`shop=supermarket` locations. It supports the optional proximity UI and is not
part of the PosoKanei product/price refresh path.

`data/catalog.json` is a same-origin catalogue snapshot built by the refresh
script from PosoKanei API responses; it is not AI-generated.
`data/catalog-meta.json` is a smaller script-built metadata file for stats,
retailers, and categories. The PHP API uses both as a fallback when the upstream
PosoKanei API rejects server-side requests, so the frontend does not need to
download the full catalogue on first load.

Both sites link to the primary site's `api/catalogue-archive.php`. After a
verified primary refresh, the scheduler queues the first direct PosoKanei
catalogue for each Athens calendar day. It publishes a single ZIP under
`data/catalogue-archive/YYYY/`, then downloads it to verify the bytes. The PHP
selector lists the ZIPs on disk. An archive upload failure leaves a pending copy
on the scheduler. Each scheduled run retries queued ZIPs, including runs where
the upstream price collection fails.

To add recovered full JSON snapshots from the site's records, or retry queued
files without collecting prices, run these commands from the refresh checkout.

```sh
python3 scripts/stage-catalogue-archive.py .cache/catalogue-archive /path/to/catalog.json
node scripts/refresh-live-catalog.mjs --archive-only
```

`data/refresh-status.json` records the latest scheduled refresh result. On
success it stores the new catalogue timestamp; on upstream failure it stores the
failed attempt time and a short error such as `Upstream returned HTTP 403`.
`update-status.php` merges this into the UI status response.

`data/daily-bargain.json` contains the featured daily suggestion plus eight
additional bargains used by `/bargains/`. They are generated in one daily request
on the Mac from public catalogue facts using `gpt-5.6-sol` with `high` reasoning,
then uploaded like the other static data files. Every product ID is validated for
uniqueness and membership in the code-built candidate list. Displayed prices,
retailers, and savings are computed and validated by code; AI only selects the
verified candidates and writes the Greek editorial text.

Scheduled update check:

```bash
npm run check:updates
```

This check exits nonzero for failed refreshes, a catalogue older than three
hours, a stopped scheduler, malformed metadata, or a success receipt newer than
the deployed catalogue. HTTP 200 alone is not success. A fresh scheduled snapshot
is healthy even when the Plesk request-time proxy is blocked. Configure the age
limit with `POSOKANEI_MAX_AGE_SECONDS` (default `10800`). Its local JSON receipt
includes `health.healthy`, reasons, catalogue age, and observation time; connection
failures overwrite the old receipt instead of leaving a previous success behind.

Snapshot refresh before deploying:

```bash
npm run catalog:snapshot
npm run build
```

Refresh and upload only the production fallback snapshot from a network that can
reach the upstream API:

```bash
npm run live:refresh
```

Build and deploy the static app and PHP endpoints while preserving the current
production data directory:

```bash
npm run build
npm run live:deploy
```

For a first installation or an intentional complete restore, include the built
data directory explicitly:

```bash
DEPLOY_INCLUDE_DATA=1 npm run live:deploy
```

`live:deploy` parses `.env.local` without sourcing it as shell code and reads the
FTP password from either `FTP_PASS` or the configured macOS Keychain item.
Every file is first uploaded under a unique temporary FTP name and then renamed
over the destination. This keeps the previous complete file available throughout
the transfer and prevents PHP or a browser from reading partially uploaded JSON.
By default, the script excludes `dist/data/` so a UI release cannot replace a newer
live catalogue with an older local build artifact. Use `npm run live:refresh` for
normal catalogue, refresh-status, and daily-bargain publishing.

`live:refresh` writes its complete generation under the isolated
`.cache/catalog-refresh-output/` staging directory, updates the staged
`daily-bargain.json` once per Athens calendar day, publishes the
data files to the primary domain, and verifies the public catalogue and suggestion
timestamps. Optional `FTP_MIRROR_*` and `POSOKANEI_MIRROR_PUBLIC_CATALOG_URL`
settings publish and verify the same files on the old subpath as a best-effort mirror. Configure
targets with environment variables or the ignored `.env.local`, based on
`.env.example`. Use either `FTP_PASS` or `FTP_KEYCHAIN_SERVICE` for primary FTP
authentication; the mirror has matching legacy variables.

Keeping refresh staging outside `dist/` is intentional: `vite build` recreates
`dist/`, while the hourly refresh may still be downloading or publishing a
catalogue. The separate directory prevents either process from deleting or
replacing the other's files. The compression-only recovery command continues to
use an explicitly prepared `dist/data/` generation.

Every successful refresh also creates `.br` and `.gz` companions for the full,
metadata, runtime, bootstrap, full and preview price-change JSON/CSV, and daily-bargain files. Raw
files remain the source of truth and the status file is still published last. To
backfill compression without contacting PosoKanei or changing any catalogue value,
use:

```bash
npm run live:deploy:compression
```

This command first requires the local and public catalogue generation timestamps
to match, uploads only compressed companions, and verifies Brotli and Gzip delivery.
The normal UI deployment also includes precompressed hashed JavaScript/CSS and a
versioned `sw.js`. The worker caches only the HTML app shell after first load; data,
API, and `/s/<code>` requests are deliberately excluded.

The recent-changes UI first reads `data/price-changes-preview.json`, containing the
newest 80 rows plus full summary counts and the retailer directory. Search,
filtering, non-default sorting, and pagination then load the complete
`data/price-changes.json`. The normal hourly refresh publishes and verifies both.
To regenerate and publish only the preview from an already verified local full feed:

```bash
npm run price-changes:preview
npm run live:deploy:preview
npm run live:deploy:preview:mirror
```

To publish only a regenerated compact runtime search catalogue and its compressed
variants without changing prices or any other catalogue artifact, use:

```bash
npm run catalog:runtime
npm run live:deploy:runtime
npm run live:deploy:runtime:mirror
```

Every production build also runs `npm run check:performance`. It requires the
recent-changes UI to remain a lazy route chunk and enforces raw and Brotli budgets
for both that chunk and the main application bundle.

After a headers-only Apache configuration adjustment, publish just `.htaccess`
without re-uploading application or catalogue files:

```bash
npm run live:deploy:config
npm run live:deploy:config:mirror
```

Keep `OPENAI_API_KEY` only in the private environment of the Mac running the
LaunchAgent, or store it in the macOS Keychain service
`posokanei-basket-openai-api-key` under the local macOS account. The key is not
required on Plesk and must never be copied into `public/`, `dist/`, FTP, `.env.local`,
or the repository. Only public product data is sent in
the once-daily model request, with `store: false`; user baskets and locations are
not part of this pipeline.

The installer runs the refresh through an interactive login shell so an existing
key exported by the private local shell setup is available to the scheduled daily
bargain step. It does not write the key into the LaunchAgent plist.

Manual daily suggestion generation:

```bash
npm run bargain:daily
npm run bargain:daily -- --force
```

The first command is date-guarded. The second is intended for an explicit manual
replacement of the current day's suggestion.

The ignored `.cache/daily-bargain-attempt.json` file records that the automatic AI
request was attempted for the current Athens date. This prevents an API failure
from being retried on every hourly catalogue refresh. A deliberate `--force` run
bypasses both the successful-generation and attempt guards.

When the upstream blocks refresh requests, the script exits non-zero but still
uploads `data/refresh-status.json` so production can show the failed refresh
attempt while continuing to serve the last successful catalogue.

When the local/deployment network is blocked but another trusted machine can
reach `api.posokanei.gov.gr`, set `POSOKANEI_REFRESH_HOST=<ssh-host>`. The
script copies the snapshot builder to that host, builds the catalogue there,
pulls back `catalog.json` and `catalog-meta.json`, then uploads them locally.
FTP credentials are not copied to the remote host.

For resilience, set `POSOKANEI_REFRESH_HOSTS=runner-a,runner-b,runner-c` instead
of a single host. The refresh script tries each SSH runner in order and uses the
first one that successfully builds the snapshot. An offline or unreachable
runner does not prevent a later runner from completing the refresh. An explicit
upstream 401, 403 or rate limit ends the fleet attempt for this cycle.

List lightweight runners in both `POSOKANEI_REFRESH_HOSTS` and
`POSOKANEI_DOWNLOAD_ONLY_HOSTS` (use `local` for the scheduler machine).
Set `POSOKANEI_DOWNLOAD_ONLY_HOSTS=*` to use this mode for the entire configured list.
These runners need Python 3, not Node or a project checkout. They use the
public catalogue pages with wget when installed, otherwise Python's HTTP
client. Each category's distinct product count must match its reported total.
Only the compressed raw data returns to the scheduler. It builds and checks
the price history, publishes to the configured sites and verifies the public
files. The homepage download links to this same catalogue, not a separate copy.

Each runner starts at `/meta/stats` with the same client as the crawl.
If a validated refresh is interrupted during upload, `node scripts/refresh-live-catalog.mjs
--publish-staged` checks that the staged catalogue and data files share a
generation, then republishes them without contacting the source. Add
`--mirror-only` to finish an interrupted mirror upload. The command verifies
the public files and retries pending daily archive ZIPs.
On 2026-12-01, GNU Wget 1.21.4 returned HTTP 200 from Dell, HP EliteBook,
Pop!_OS, Fujitsu Mint, and ThinkBook where curl returned HTTP 403. The
download-only mode selects `wget` from the remote user's `PATH`. Keep a tested
copy at `~/.local/bin/wget` on each runner and verify that noninteractive SSH
finds it before adding that runner to `POSOKANEI_REFRESH_HOSTS`. A 403 from one
runner now allows the next configured runner to try, while a 429 still stops
the cycle. Each full download remains subject to the catalogue coverage and
publication checks.
If the upstream summary times out or returns a temporary server error, the
Python downloader still requires fresh categories, retailers and every product
page. After checking the page totals it can derive counts from the collected
catalogue. Such counts carry `counts_source: "collected_catalogue"`. A missing
product page fails the refresh. The third-party archive fallback requires
`POSOKANEI_ALLOW_ARCHIVE_FALLBACK=1`; leave it unset for direct-source operation.

Only full build runners need a copy of the previous catalogue. Failed runs keep diagnostics for every attempted runner
(public receipts use ordinal numbers) and do not replace catalogue prices or their
timestamp. SSH keepalives bound disconnected sessions. The hourly scheduler retries
normally after access returns; a 403 is not repeatedly retried within a crawl.

When a full collection fails with a transient upstream error, the scheduler can
read the available unsorted Τρόφιμα pages from the same runner. It updates only
existing Greek offers matched by product and retailer with a newer source
timestamp. Other offers keep their saved prices and dates. The published
catalogue and metadata record the partial observation in `partial_refresh`.
A successful partial publication has receipt status `partial`. The refresh receipt keeps the last full timestamp in `generated_at` and the
mixed catalogue generation in `published_at`. A repeat with no newer offers
leaves the catalogue in place. Daily full-catalogue ZIPs exclude partial updates.
Run `node scripts/refresh-live-catalog.mjs --food-page` to apply this fallback directly.

Runner diagnostics are appended to `.cache/refresh-runner-diagnostics.jsonl`
on the scheduler machine (owner-only permissions, never uploaded). Each attempt
records the run ID, host, stage, exit code/signal, and credential-redacted error,
stderr, stdout, stack and cause. Output fields above 64 KiB retain their beginning
and end with an explicit truncation marker. Failed attempts remain in this journal
even when a later runner succeeds or a subsequent refresh replaces the public
status. If the journal cannot be written, the same record goes to the private
launchd error log. Existing historical generic errors cannot be reconstructed.

Look for `Likely PosoKanei service problem` in the hourly refresh error log or
the journal's `assessment` field. It appears when two distinct hosts receive
HTTP 502, 503, or 504 from the same PosoKanei endpoint in one run. At that
point, pause manual browser and query variations and let the scheduled refresh
retry. For timeouts alone, check whether the same request works from a separate
network. A 403 records an access refusal. Confirm catalogue recovery when a
full refresh passes coverage checks and its new generation is verified on the
public site.

Public failure receipts contain only runner ordinals, stages, safe error codes
and summaries, known API endpoints, and exit codes/signals. Source request timeouts
are `upstream_timeout`; FTP publication timeouts are `publication_timeout`.
Unclassified errors retain their real details locally without leaking SSH hosts,
paths, command output, or credentials into public diagnostics.

Incident diagnosed 2026-09-21: the catalogue had stopped updating on 2026-09-19
at 07:25 UTC. Identical stats and search requests on Dell and HP succeeded over
HTTP/1.1 while stats over HTTP/2 returned 403. The snapshot curl client now explicitly
uses `--http1.1`, with TLS verification unchanged. Other tested internet routes,
including the Mac VPN route, still returned 403 over HTTP/1.1; this was not a
universal PosoKanei outage. Verify the actual API, not just the homepage, and compare
protocols on the same runner before attributing a denial solely to an exit node.

The same incident exposed an independent hosting problem: Imunify360's
informational rule `77138486` logged successful service-worker requests, and the
`plesk-modsecurity` Fail2Ban jail counted those audit events toward its three-event
ban threshold. In Plesk, the domains `kalathitimon.com` and `agenticspiros.com`
exclude only rule `77138486` under Web Application Firewall > Security rule IDs.
The WAF stays On, and Fail2Ban stays enabled. Preserve this domain setting when
migrating hosting. Do not put `SecRuleRemoveById` in `.htaccess`: this host rejects
it there with HTTP 500. Verify recovery using repeated `/sw.js` requests with a
`Service-Worker: script` header, followed by a ban-list check and catalogue search.

The snapshot builder sends a browser-like `User-Agent` by default because the
upstream API can return `HTTP 403` to obvious automation client strings. Override
it with `POSOKANEI_USER_AGENT` only when the upstream rules change.

Install the hourly macOS LaunchAgent refresh:

```bash
npm run live:install-refresh
```

The installer prints the scheduler and log paths for the local machine.

The frontend retries transient HTTP/network failures and allows up to 45 seconds
for the full snapshot fallback. A rejected snapshot request is cleared from the
in-memory cache so a later action can recover in the same browser session.

Plesk scheduled task equivalent:

```bash
curl -fsS 'https://kalathitimon.com/api/update-status.php?refresh=1' >/dev/null
```

That Plesk task only works when Plesk can reach `api.posokanei.gov.gr`. While
Plesk is blocked, run `npm run live:refresh` from a separate environment that can
reach the upstream API.

Run headless browser tests against the local preview. For a production smoke
test, open the homepage in a regular browser, switch languages, check the chain
selector, and open the catalogue health page. On 19 November 2026, the hosting
firewall flagged headless browser requests under Imunify360 rule 77350396 and
Fail2Ban blocked the tester’s entire public connection.

Use these HTTP checks for the published files and endpoints:

```bash
curl -L https://kalathitimon.com/
curl -L https://kalathitimon.com/assets/<asset-file>
curl -L https://kalathitimon.com/data/catalog.json
curl -L https://kalathitimon.com/data/catalog-meta.json
curl -L https://kalathitimon.com/data/price-changes-preview.json
curl -L https://kalathitimon.com/data/refresh-status.json
curl -L 'https://kalathitimon.com/api/posokanei.php?resource=stats'
curl -L 'https://kalathitimon.com/api/update-status.php?refresh=1'
curl -L 'https://kalathitimon.com/api/posokanei.php?resource=search&title=%CE%B3%CE%AC%CE%BB%CE%B1&page=1&page_size=2'
curl -fsS -X POST 'https://kalathitimon.com/api/branches.php' \
  -H 'Content-Type: application/json' \
  --data '{"lat":37.9838,"lon":23.7275,"radiusKm":2}'
```

The same catalogue timestamps can be checked on the compatibility mirror after a
refresh. Primary publishing is required; a mirror failure is reported but does not
invalidate a successful primary update.

Catalogue files and their verification now finish on both targets before image
fallback uploads begin. Scheduled image publication has a two-minute work budget
per target (an in-flight transfer may finish after the budget), with remaining
images left for future scans. Image failures do not invalidate published prices.
Explicit `live:publish-images` runs still process the full staged batch. FTP
operations have connection, stall, and total timeouts; image uploads use one
attempt with a shorter timeout. A live refresh keeps its lock regardless of age;
only an abandoned lock can be recovered by another run.

## Partial retailer outages

Since v0.38.2, one completely missing retailer feed can be isolated when it
previously had at least 100 offers, represented no more than 20% of all offers,
and at least two other chains remain. Only that feed is removed from the
comparison baseline; all other category, retailer, offer and product-count
publication guards still apply. Broader failures remain blocked.

Products exclusive to the missing retailer retain their IDs and descriptions
with empty prices, preserving saved baskets without treating stale prices as
current. They cannot enter a shopping plan and sort after priced products.
Metadata records the unavailable retailer, its last available timestamp and the
number of retained unpriced products. The app displays the outage even after a
successful refresh; check:updates reports retailer_unavailable until recovery.
A returning feed must recover at least 80% of its previous offer count before the
warning clears. A partial reappearance below that threshold remains guarded.

The September 28 incident was a missing Lidl feed on independent runners, not a
connection failure. Do not bypass coverage guards or change network settings to
resolve this condition. The existing hourly refresh handles isolation and recovery.

### Full catalogue through Firefox

The hourly job tries the usual downloader first. Set `POSOKANEI_FIREFOX_FALLBACK_HOST=dell-pc` to enable the agreed full-catalogue fallback after an upstream 403, temporary server error or connection failure. A rate limit ends the attempt. The Linux runner needs Node with native WebSocket support, Sway and regular Firefox. A user-local Firefox installation can be placed at `~/.local/share/kalathitimon-firefox/current/firefox`. Each run opens a fresh profile on a temporary Wayland display, reads one page at a time, and checks product IDs, category totals, retailer keys, prices and source timestamps. A failed browser read leaves the last published catalogue in place.

The published catalogue, health and refresh receipt record `collection_method` as `direct_api` or `firefox_fallback`. A Firefox receipt includes the direct failure code in `fallback_reason`. The runner saves the most recent complete, unmerged Firefox response set as `last-firefox-source.json.gz` alongside the staged catalogue. The catalogue process uses no model tokens. A Firefox run can update prices on existing daily bargains and skips AI selection of new bargains.

### Hourly retailer fallback

On the refresh host, set `POSOKANEI_RETAILER_DATABASE` to the independent hourly collector’s SQLite database and `POSOKANEI_PRICEFEED_SRC` to its Python source directory. The interpreter and optional pickup browser settings are in `.env.example`. The hourly job tries the full feed first. With this fallback enabled, an upstream refusal or service error triggers the retailer check immediately.

The job joins the latest completed snapshot for each retailer against `config/verified-retailer-matches.csv`. A review binds one retailer SKU and exact pack to one existing Greek catalogue offer. A changed source identity, an unavailable pack or an observation over 90 minutes old is ineligible. The supplemental AB list is capped at two batches. A changed price requires matching single-pack prices at two named pickup stores. Each hour the job can check up to four new AB differences across Athens, Patras and Thessaloniki. The independent Market In and Halkiadakis snapshots currently provide one storefront context each. Their matching prices count as confirmations and any new difference stays pending. The Halkiadakis coffee SKU 759 stays outside the fallback.

A published partial receipt records per-retailer coverage, changed amounts, and the last full refresh. Only covered offers receive new observation times. A successful full feed takes the usual full-publication path on the next check.

When exactly the same published offers are checked again at unchanged prices on the same Athens date, the job uploads only `data/refresh-status.json`. Its `retailer_recheck.observations` groups exact product IDs by retailer and observation time. The catalogue generation and last full-refresh timestamp retain their original values. A change in price, verified coverage or calendar day uses normal catalogue publication.
