# SeLoger API Discovery

Last verified: 2026-12-16

This file records the request flow that the Actor actually uses. Read this before changing endpoints, headers, pagination, or session handling.

## Selected flow

- Start page: browser navigation to the submitted SeLoger search URL
- Pagination: browser navigation with the `page` query parameter (`?page=2`, `?page=3`, ...)
- Data source: the server-rendered `window["__UFRN_FETCHER__"]` payload in the search page HTML
- Listing records: `data["classified-serp-data"].classifiedsData` (full listing records, 30 per search page)
- Details fallback: `GET https://www.seloger.com/classifiedList/{comma-separated-ids}` from the browser page context, only for IDs missing from the embedded records
- Authentication: no username, password, API key, or bearer token
- Access gate: a valid DataDome session cookie from a real Chrome session
- Proxy: optional. When a proxy is supplied, the whole browser session uses one proxy URL because the session cookie is tied to that connection

## Search page payload

The search page HTML includes:

```js
window["__UFRN_FETCHER__"] = JSON.parse("{...}");
```

Useful path after parsing:

```text
data["classified-serp-data"]
```

It contains:

- `page`: current page number (1-based; matches the `page` query parameter)
- `totalCount`: total matching listings
- `classifieds`: array of listing IDs for the rendered page (30 IDs on a full page)
- `classifiedsData`: object keyed by listing ID with full records equivalent to the details endpoint
- `searchModel`: parsed search criteria used by the site

Example record fields verified in `classifiedsData` on 2026-12-16:
`rawData.price`, `rawData.surface.main`, `rawData.nbroom`, `rawData.nbbedroom`,
`hardFacts.title`, `hardFacts.facts`, `hardFacts.price`, `location.address.*`,
`tracking.region`, `provider.*`, `metadata.*`, `tags`, `energyClass`,
`mainDescription.headline`, `mainDescription.description`, `gallery.images`.

The Actor maps these fields into the existing output contract without renaming output fields.

## Why the direct search API is no longer used

- `POST https://www.seloger.com/serp-bff/search` returned HTTP 403 with `x-datadome: protected` on 2026-12-16, including when called by the real page's own client JavaScript during pagination.
- Every 403 response rotated the `datadome` cookie; repeating the request kept returning 403.
- The server-rendered search page with `?page=N` still returned HTTP 200 after the DataDome challenge and contained the full embedded records. Navigation is therefore both the primary and fallback transport.
- `/serp-bff/analytics/*`, `/search-mfe-bff/*`, and `/serp-bff/places*` endpoints are site-internal and not needed by the Actor.
- Old rejected candidates: `https://api.seloger.com/` (403), `https://api.aviv-group.com/` (404), `https://ws.seloger.com/` (DNS failure), `search-mfe-bff/v1/search` (404), `classified-list/{id}` (404), `classified-detail/{id}` (404).

## DataDome challenge flow

1. Open the search URL in a real Chrome session with a fresh temporary profile.
2. The first navigation can return HTTP 403 challenge HTML (`geo.captcha-delivery.com` interstitial).
3. DataDome's interstitial resolves and navigates the same page to the target URL with HTTP 200 (about 6 seconds locally and on Apify Cloud in December 2026 testing).
4. Read cookies and require the `datadome` cookie, then parse the embedded payload from the final HTML.
5. For later pages, navigate in the same browser session to the search URL with `page=N`; the server renders that page with its embedded payload.

Important: polling `page.content()` while the DataDome device check is running kept the challenge unsolved in local tests, and reloading at 15 seconds reset it. The Actor waits for the 200 navigation response event and only then reads the HTML.

## Verified profile and proxy matrix (2026-12-16)

| Setup | Result |
|---|---|
| Local Chrome 158, no proxy, search page navigation | 200 after challenge; 30 embedded records |
| Apify Cloud build 1.0.9 (Node 22.24, xvfb-run), no proxy, `{}` input | Succeeded, 20 records, ~7 seconds |
| Apify Cloud build 1.0.9, `results_wanted: 60`, `max_pages: 3` | Succeeded, 60 records across 3 pages |
| Local Apify Proxy datacenter group | 403 challenge did not auto-resolve |
| Local Apify Proxy `RESIDENTIAL` + country `FR` | Succeeded, 20 records, same flow |
| Local browser page fetch of `/classifiedList/{id}` | 200 JSON array |
| Local browser page fetch of `POST /serp-bff/search` | 403 `x-datadome: protected` |
| Local polling `page.content()` during challenge | Challenge remained unsolved after 60 seconds |
| Local fixed wait, no polling during challenge | Challenge solved in about 6 seconds |

## Runtime request pattern

1. Read input via `Actor.getInput()` (missing input falls back to the documented default search).
2. Normalize the start URL (SeLoger host only; removes any `page` parameter so collection starts at page 1).
3. Create the optional proxy configuration and one proxy URL for the session.
4. Launch Chrome with a temporary profile (headful first; home-page warmup fallback; headless only if launch failed) using the same proxy URL.
5. Navigate to the start URL and wait for the 200 navigation response after the DataDome challenge.
6. Require the `datadome` cookie and parse page 1 embedded records.
7. For each page up to `max_pages` and `results_wanted`, use embedded records first; fetch details from `/classifiedList/{ids}` in batches only for missing IDs.
8. On a failed page load, refresh the session (bounded to 2 refreshes, with proxy rotation if configured) and retry the page once.
9. Push each validated page batch to the dataset immediately; deduplicate listing IDs across pages.
10. On terminal failure, log the cause and call `Actor.fail()`; on success, call `Actor.exit()`.

## Test notes

- Local run: 20 records in a few seconds; 60 records across 2 pages in ~16 seconds.
- Apify Cloud run 1.0.9: `{}` input Succeeded with 20 records (~7 seconds); 60-record run Succeeded with 60 unique records across pages 1-3.
- Browser page size is 30 records; `max_pages` therefore caps collection at 30 × `max_pages` records.
- Empty input local smoke run used the default search and Succeeded with 20 records.

## Failure log

| Date | Symptom | Cause | Fix |
|---|---|---|---|
| 2026-12-16 | Actor failed with `the SeLoger challenge was not solved in time` after opening the search page | `waitForChallenge` polled `page.content()` every 2 seconds during the DataDome device check and reloaded the page at 15 seconds, which reset the challenge | Wait for the HTTP 200 navigation response event; inspect HTML only after load; no reload |
| 2026-12-16 | `POST /serp-bff/search` returned 403 with rotated `datadome` cookie, including from the browser page | DataDome now protects the search XHR; direct API path no longer works | Use server-rendered search pages with `?page=N` and embedded `classifiedsData` records; remove impit API transport |
| 2026-12-16 | Apify SDK 4 `Actor.getInput()` threw `NOT_FOUND` when no local input existed | SDK 4 changed missing-input behavior | Catch `NOT_FOUND` and use the documented default search |
| 2026-12-16 | Apify Proxy datacenter group stopped at a 403 challenge | DataDome blocks the datacenter proxy IP | Use `RESIDENTIAL` proxy group with country `FR` when a proxy is needed |
| 2026-12-16 | Cloud build `3cF4lQSDmzslULCDt` logged SDK 3.7.0 and reloaded before timing out | The supplied log differs from this SDK 4 checkout. Actual cloud proxy use is unknown. | Verify the deployed build and startup log. Two local direct runs saved 200 distinct IDs each across seven pages for `AD02FR1` (rent, apartment, 10-page cap). |
| 2026-12-16 | Invalid proxy URL still produced a successful direct run | Proxy setup errors returned `undefined` | Stop before browser launch if proxy setup fails. `npm test` checks failure and credential redaction. |

## Output contract

The output field names and dataset structure are unchanged. The mapping removes empty values and never emits `null`, `undefined`, or empty strings.
