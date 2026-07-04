## Selected API

- Endpoint: `https://www.seloger.com/serp-bff/search`
- Method: `POST`
- Auth: None
- Pagination: request body `paging.page`, `paging.size`, `paging.order`
- Details endpoint: `https://www.seloger.com/classifiedList/{comma-separated-ids}`
- Details method: `GET`
- Headers required: browser-like `user-agent`, `accept: application/json`, `accept-language`, `origin`, and `referer`
- HTTP/2: disabled during actor requests
- Proxy: optional. Direct HTTP worked locally; input proxy is used when available and falls back to direct when unavailable.
- Can stay fully HTTP-based without Playwright: Yes

## Fields Available

The details endpoint returns a rich listing object with these useful groups:

- Listing identity: `id`, `metadata.legacyId`, `status`, `metadata.creationDate`, `metadata.updateDate`, `brand`, `portal`, `url`
- Property facts: `hardFacts.title`, `hardFacts.keyfacts`, `hardFacts.facts`, `rawData.propertyType`, `rawData.propertyTypeLabel`, `rawData.distributionType`, `rawData.nbroom`, `rawData.nbbedroom`, `rawData.surface.main`, `rawData.surface.plot`
- Pricing: `rawData.price`, `hardFacts.price.value`, `hardFacts.price.formatted`, `hardFacts.price.modifiers`, `hardFacts.price.additionalInformation`, `hardFacts.price.chargesLabel`
- Location: `location.address.country`, `location.address.city`, `location.address.zipCode`, `location.address.district`, `location.isAddressPublished`, `tracking.region`
- Provider: `provider.intermediaryCard.title`, `provider.intermediaryCard.subtitle`, `provider.profileUrl`, `provider.intermediaryCard.logoUrl`, `provider.address`, `provider.publisherType`, `provider.isPrivateOwner`, `provider.phoneNumbers`
- Media and tags: `gallery.images`, `gallery.floorplans`, `tags.isNew`, `tags.has3DVisit`, `tags.isExclusive`, `tags.hasBrokerageFee`, `energyClass`
- Description: `mainDescription.headline`, `mainDescription.description`, `mainDescription.metadata.language`

Field count in actor output after rewrite: 57 fields, compared with 33 documented output fields before the update.

## Currently Missing Before Rewrite

- `legacy_id`
- `status`
- `created_at`
- `updated_at`
- `has_ai_enrichment`
- `portal`
- `description_language`
- `price_value_text`
- `price_modifiers`
- `price_charges_label`
- `bedrooms`
- `floor`
- `region`
- `agency_logo_url`
- `agency_publisher_type`
- `is_private_owner`
- `floorplan_count`
- `floorplan_urls`

## Candidate Matrix

| Candidate | Header profile | Status/body marker | Fields | Pagination | Decision |
|---|---|---:|---:|---|---|
| Desktop search page HTML | Desktop Chrome | `403` DataDome challenge | 0 | URL page param | Rejected |
| iOS search page HTML | iOS Safari | `200`, contains `__UFRN_FETCHER__` | High | URL page param | Backup only; requires HTML payload parsing |
| Android-style search page HTML | `okhttp/4.12.0` | `200`, contains `__UFRN_FETCHER__` | High | URL page param | Backup only; returns HTML not direct JSON |
| URLScan public scans | Public scan result API | Recent scans mostly challenge or homepage traffic; no stable richer listing endpoint found | Low for target search | Unknown | Rejected |
| `POST /serp-bff/search` | Desktop Chrome API headers | `200`, JSON with `totalCount` and `classifieds` IDs | Search IDs | `paging.page` | Selected for search pagination |
| `GET /classifiedList/{ids}` | Desktop Chrome API headers | `200`, JSON array of full listings | 57 useful actor fields | Batched IDs from search API | Selected for listing details |

## Scoring

| Score factor | Points |
|---|---:|
| Returns JSON directly | 30 |
| Has more than 15 useful fields | 25 |
| No auth required | 20 |
| Has pagination support | 15 |
| Matches and extends current fields | 10 |
| **Total** | **100** |

## Test Notes

- Direct search test returned `200 application/json` with `totalCount` and 30 listing IDs.
- Direct details test returned `200 application/json` with full listing records.
- Pagination test for page 2 returned `200` and 30 additional IDs.
- Local actor run completed successfully with 20 records in a few seconds.
- Dataset inspection found 20 unique IDs, no duplicate records, no explicit `null`, `undefined`, or empty-string values, and 57 output fields.
