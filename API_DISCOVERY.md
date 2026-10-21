# SeLoger API Discovery

Last verified: 2026-10-21

This file records the request flow that the Actor actually uses. Read this before changing endpoints, headers, pagination, or session handling.

## Selected API

- Search endpoint: `POST https://www.seloger.com/serp-bff/search`
- Details endpoint: `GET https://www.seloger.com/classifiedList/{comma-separated-ids}`
- Authentication: no username, password, API key, or bearer token
- Access gate: a valid DataDome session cookie plus request headers that match the browser session that created it
- Search pagination: JSON body `paging.page`, `paging.size`, `paging.order`
- Verified page size: 30, 60, and 100. The Actor uses 100.
- Verified details batch size: 30 and 60. A 100-ID details request returned an HTTP 403 HTML response on Apify Cloud, so the Actor uses 60 and splits a failed batch automatically.
- HTTP version: HTTP/2 through impit. No HTTP/3 requirement was observed.
- Proxy: optional. When a proxy is supplied, the browser session and all API requests must use the same proxy URL because the session cookie is tied to that connection.

### Search request body

```json
{
    "criteria": {
        "distributionTypes": ["Rent"],
        "estateTypes": ["Apartment"],
        "location": {
            "placeIds": ["AD02FR1"]
        },
        "projectTypes": ["Flatsharing", "Stock"]
    },
    "paging": {
        "page": 1,
        "size": 100,
        "order": "Default"
    }
}
```

### Search response marker

The response is JSON with `totalCount` and a `classifieds` array. Each entry contains an `id`.

```json
{
    "totalCount": 82225,
    "classifieds": [{ "id": "26SDG79ULQ55" }]
}
```

### Details response marker

The details endpoint returns a JSON array. Each record contains the full listing object, including:

- Listing identity: `brand`, `id`, `status`, `hasAIEnrichment`, `metadata`, `url`, `portal`
- Property facts: `hardFacts.title`, `hardFacts.keyfacts`, `hardFacts.facts`, `hardFacts.price`, `rawData`
- Location: `location.address`, `location.isAddressPublished`, `tracking.region`
- Provider: `provider.intermediaryCard`, `provider.profileUrl`, `provider.address`, `provider.publisherType`, `provider.isPrivateOwner`, `provider.phoneNumbers`
- Media and tags: `gallery.images`, `gallery.floorplans`, `tags`, `energyClass`
- Description: `mainDescription.headline`, `mainDescription.description`, `mainDescription.metadata.language`

The Actor maps these fields into the existing output contract (up to 57 fields) without renaming existing output fields.

## Why a browser session is required

Direct requests to `www.seloger.com` without a DataDome cookie return HTTP 403 with a challenge page. A plain `impit` request with a desktop, iOS, Android, Firefox, or okhttp profile does not receive listing data.

The working flow is:

1. Open the configured search URL in a real Chrome session.
2. Let the DataDome challenge resolve. In local testing this took about 9 to 12 seconds.
3. Read the issued cookies, especially `datadome`.
4. Read the browser's live user agent and client hints.
5. Close the browser or keep it open for fallback calls.
6. Send API requests with impit using the same cookie and the exact browser headers.

The cookie alone is not sufficient. Headers must describe the same Chrome version as the session that created the cookie. A Chrome cookie used with an older impit Chrome profile, Firefox, iOS, or okhttp produced HTTP 403.

## Verified profile matrix

The browser was local Google Chrome 155.0.8059.85 on Windows. The cookie came from that browser. Each request used the same `POST /serp-bff/search` payload.

| Transport | Profile | Headers | Result |
|---|---|---|---|
| impit | `chrome` | impit defaults | First request 200, second request 403 `x-datadome: protected` |
| impit | `chrome` | exact Chrome 155 user agent and client hints | 200 on repeated requests |
| impit | `chrome151` | exact Chrome 155 user agent and client hints | 200 on repeated requests |
| impit | `chrome142` | exact Chrome 155 user agent and client hints | 200 in one run; separate run had a transient connection reset |
| impit | `firefox144` | exact Chrome headers with Chrome cookie | 403 |
| impit | `ios18` | iOS headers with Chrome cookie | 403 |
| impit | `okhttp5` | Android headers with Chrome cookie | 403 |
| browser page fetch | Chrome 155 | browser-managed | 200 for five search pages and four details batches |
| impit | no cookie | n/a | 403 |

Conclusion: use a Chrome-family impit profile selected from the live browser major version, and always send the live browser headers. Do not rotate to Firefox, iOS, or okhttp with a Chrome cookie.

The installed impit 0.14.6 build supports `chrome100` through `chrome151`, `firefox128` through `firefox144`, `okhttp`, `okhttp3` through `okhttp5`, and `ios18`. Those names select different TLS and header versions within the same browser family; they do not change how the site treats a session. The representative tests above covered desktop Chrome, Firefox, Android okhttp, and iOS. Only Chrome-family profiles paired with headers from the same Chrome session returned data.

## Candidate matrix

| Candidate | Test result | Decision |
|---|---|---|
| `https://www.seloger.com/` | 403 DataDome challenge without a session | Rejected as a direct HTTP source |
| `https://www.seloger.com/serp-bff/search` without a cookie | 403 DataDome challenge | Requires browser bootstrap |
| `https://www.seloger.com/classifiedList/{ids}` without a cookie | 403 DataDome challenge | Requires browser bootstrap |
| `https://www.seloger.com/serp-bff/search` with cookie and exact headers | 200 JSON with `totalCount` and `classifieds` | Selected for search |
| `https://www.seloger.com/classifiedList/{ids}` with cookie and exact headers | 200 JSON array with full listing records | Selected for details |
| `https://www.seloger.com/search-mfe-bff/v1/count` | 200 for count-only payloads; 400 when paging is included | Not used for pagination |
| `https://www.seloger.com/search-mfe-bff/v1/search` | 404 | Rejected |
| `https://www.seloger.com/search-mfe-bff/search` | 404 | Rejected |
| `https://www.seloger.com/search-mfe-bff/v1/classifieds` | 404 | Rejected |
| `https://www.seloger.com/classified-list/{id}` | 404 HTML | Rejected |
| `https://www.seloger.com/classified-detail/{id}` | 404 HTML | Rejected |
| `https://api.seloger.com/` | 403 DataDome challenge | Rejected |
| `https://api.aviv-group.com/` | 404 KrakenD `no Route matched` | No public consumer route found |
| `https://ws.seloger.com/` | DNS name does not resolve | Rejected |
| `https://www.selogerneuf.com/` | 200 HTML, different new-build inventory | Not used for this Actor |
| `https://www.seloger-bureaux-commerces.com/` | 200 HTML, different commercial inventory | Not used for this Actor |
| iOS and Android user-agent probes on the public site | No direct JSON source; cookie mismatch produced 403 | Rejected |
| Embedded `window["__UFRN_FETCHER__"]` data on the search page | Contains `classified-serp-data` with page IDs and full `classifiedsData` records | Used as a page-1 fallback |

## Embedded page payload

The search page includes:

```js
window["__UFRN_FETCHER__"] = JSON.parse("{...}");
```

After parsing, the useful path is:

```text
data["classified-serp-data"]
```

It contains:

- `classifieds`: array of listing IDs for the rendered page
- `classifiedsData`: object keyed by listing ID, with the same field shape as the details endpoint
- `page`, `totalCount`, `searchModel`, `searchServiceModel`, and related display data

This payload is the fallback when the search API path or response shape changes. It represents one rendered page. The Actor can navigate the browser to the next page with the discovered pagination parameter and parse this payload, so it can continue paginating without the search API.

## Runtime request pattern

1. Normalize the start URL and extract search criteria.
2. Launch Chrome with a temporary profile. Use a headful session by default; headless Chrome was blocked by DataDome in testing.
3. Navigate to the start URL and wait for the challenge to clear.
4. Read cookies, the live user agent, `navigator.languages`, and the high-entropy client hints: architecture, bitness, model, platform version, and full version list.
5. Derive the impit profile from the browser Chrome major version. Chrome 155 maps to `chrome151`.
6. Build an impit client with the cookie jar and the same proxy URL used by the browser.
7. Send API requests with the browser's exact `user-agent`, `sec-ch-ua*`, `sec-ch-device-memory`, `accept-language`, `origin`, and `referer` values.
8. On a temporary network error, retry with bounded backoff.
9. On a 403 anti-bot response, try the already-open browser page first. If that fails, refresh the session and retry.
10. If the search API returns no usable `classifieds` array on page 1, use the embedded page payload.
11. If the search API fails on any page, navigate the browser to the same search URL with the discovered pagination parameter and parse the embedded page payload.
12. If a details batch fails, split it into smaller batches down to single IDs.
13. Push each validated page batch immediately.

## Test notes

- Browser bootstrap: 9 to 12 seconds locally; about 5 to 6 seconds on Apify Cloud.
- Apify Cloud Chrome was version 156. The Actor selected the `chrome151` impit profile and the session worked.
- Search page request through impit with exact headers: 270 to 700 ms.
- Details batch of 30: about 700 ms, roughly 260 KB.
- Details batch of 60: about 1000 ms, roughly 520 KB.
- Details batch of 100: succeeded locally; returned an HTTP 403 HTML response on Apify Cloud. The Actor now uses 60-ID batches.
- Search page size 100: 200 with 100 IDs.
- Four consecutive search pages through impit: all 200.
- Five consecutive search pages through the browser page: all 200.
- Repeated API calls with a Chrome cookie and Chrome headers: 200.
- Repeated API calls with a Chrome cookie and Firefox, iOS, or okhttp headers: 403.
- Bare HTML navigation through impit returned 403 even with the cookie. Use the browser for navigation fallback.
- Apify Cloud QA run with an empty input object: Succeeded, 20 records, about 6 seconds.
- Apify Cloud run with `results_wanted: 120` and `max_pages: 3`: Succeeded, 120 records, about 8 seconds, using 60-ID details batches.
- Browser navigation fallback test with the API path forced out of the flow: pages 1 and 2 each returned 30 embedded records, and the run saved 40 records. The pagination parameter `page` was detected and honored.

## Output contract

The output field names and dataset structure are unchanged from the previous Actor version. The mapping removes empty values and never emits `null`, `undefined`, or empty strings.
