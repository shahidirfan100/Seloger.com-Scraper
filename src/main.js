import { readdir, readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { gotScraping } from 'got-scraping';

const DEFAULT_START_URL =
    'https://www.seloger.com/classified-search?distributionTypes=Rent&estateTypes=Apartment&locations=AD02FR1';

const SEARCH_API_URL = 'https://www.seloger.com/serp-bff/search';
const BASE_URL = 'https://www.seloger.com';
const PAGE_SIZE = 30;
const REQUEST_RETRIES = 3;
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

const HEADER_PROFILES = [
    {
        name: 'desktop-chrome',
        headers: {
            'user-agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36',
            accept: 'application/json',
            'accept-language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
            origin: BASE_URL,
        },
    },
    {
        name: 'ios-safari',
        headers: {
            'user-agent':
                'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
            accept: 'application/json',
            'accept-language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
            origin: BASE_URL,
        },
    },
];

await Actor.init();

const input = (await Actor.getInput()) || {};
const {
    startUrl,
    start_url: startUrlLegacy,
    results_wanted: resultsWantedRaw = 20,
    max_pages: maxPagesRaw = 10,
    proxyConfiguration: proxyConfig,
} = input;

const initialUrl = normalizeStartUrl(startUrl || startUrlLegacy) || DEFAULT_START_URL;
const resultsWanted = toPositiveInteger(resultsWantedRaw, 20);
const maxPages = toPositiveInteger(maxPagesRaw, 10);
const seenIds = new Set();

let totalSaved = 0;
let runError;

function toPositiveInteger(value, fallback) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeStartUrl(value) {
    if (!value || typeof value !== 'string') return undefined;

    const trimmed = value.trim();
    if (!trimmed) return undefined;

    try {
        return new URL(trimmed, BASE_URL).href;
    } catch {
        log.warning(`Invalid start URL provided, using default search URL instead: ${trimmed.slice(0, 160)}`);
        return undefined;
    }
}

function toAbsoluteUrl(url) {
    if (!url || typeof url !== 'string') return undefined;
    try {
        return new URL(url, BASE_URL).href;
    } catch {
        return undefined;
    }
}

function getObjectValueCaseInsensitive(object, key) {
    if (!object || typeof object !== 'object') return undefined;
    if (Object.hasOwn(object, key)) return object[key];

    const matchedKey = Object.keys(object).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
    return matchedKey ? object[matchedKey] : undefined;
}

function getPathValueCaseInsensitive(object, path) {
    return path.split('.').reduce((current, key) => getObjectValueCaseInsensitive(current, key), object);
}

function cleanData(value) {
    if (value === null || value === undefined || value === '') return undefined;

    if (Array.isArray(value)) {
        const cleanedArray = value.map((entry) => cleanData(entry)).filter((entry) => entry !== undefined);
        return cleanedArray.length > 0 ? cleanedArray : undefined;
    }

    if (typeof value === 'object') {
        const cleanedEntries = Object.entries(value)
            .map(([key, val]) => [key, cleanData(val)])
            .filter(([, val]) => val !== undefined);
        return cleanedEntries.length > 0 ? Object.fromEntries(cleanedEntries) : undefined;
    }

    return value;
}

function parseSearchCriteria(url) {
    let parsed;
    try {
        parsed = new URL(url, BASE_URL);
    } catch {
        log.warning(`Could not parse start URL, using default criteria: ${String(url).slice(0, 160)}`);
        parsed = new URL(DEFAULT_START_URL);
    }

    const getAll = (key) => {
        const values = [];
        const requestedKey = key.toLowerCase();
        for (const [paramKey, paramValue] of parsed.searchParams.entries()) {
            if (paramKey.toLowerCase() === requestedKey) {
                values.push(...paramValue.split(',').map((value) => value.trim()).filter(Boolean));
            }
        }
        return values;
    };

    const path = parsed.pathname.toLowerCase();
    const pathSegments = path.split('/').filter(Boolean);
    let distributionFromPath;
    if (pathSegments.includes('location')) {
        distributionFromPath = 'Rent';
    } else if (pathSegments.includes('achat')) {
        distributionFromPath = 'Buy';
    }

    const estateTypeMap = new Map([
        ['appartement', 'Apartment'],
        ['maison', 'House'],
        ['terrain', 'Plot'],
        ['parking', 'Parking'],
        ['bureau', 'Office'],
        ['bureaux', 'Office'],
        ['commerce', 'Trading'],
        ['commerces', 'Trading'],
    ]);
    const estateFromPath = pathSegments.find((segment) => estateTypeMap.has(segment));
    const placeIdFromPath =
        parsed.pathname.match(/\/(ad\d+fr\d+)(?:[/?#]|$)/i)?.[1]?.toUpperCase() ??
        pathSegments.find((segment) => /^ad\d+fr\d+$/i.test(segment))?.toUpperCase();

    const criteria = {
        distributionTypes: getAll('distributionTypes'),
        estateTypes: getAll('estateTypes'),
        location: {
            placeIds: getAll('locations').map((id) => id.toUpperCase()),
        },
        projectTypes: getAll('projectTypes'),
    };

    if (criteria.distributionTypes.length === 0 && distributionFromPath) {
        criteria.distributionTypes = [distributionFromPath];
    }
    if (criteria.estateTypes.length === 0 && estateFromPath) {
        criteria.estateTypes = [estateTypeMap.get(estateFromPath)];
    }
    if (criteria.location.placeIds.length === 0 && placeIdFromPath) {
        criteria.location.placeIds = [placeIdFromPath];
    }

    if (criteria.distributionTypes.length === 0) criteria.distributionTypes = ['Rent'];
    if (criteria.estateTypes.length === 0) criteria.estateTypes = ['Apartment'];
    if (criteria.location.placeIds.length === 0) {
        log.warning('Could not detect SeLoger place ID from URL. Falling back to default SeLoger search criteria.');
        return parseSearchCriteria(DEFAULT_START_URL);
    }
    if (criteria.projectTypes.length === 0 && criteria.distributionTypes.some((type) => type.toLowerCase() === 'rent')) {
        criteria.projectTypes = ['Flatsharing', 'Stock'];
    }

    return criteria;
}

async function readApiDiscoveryConfig() {
    try {
        const files = await readdir('.');
        const discoveryFile = files.find((file) => file.toLowerCase() === 'api_discovery.md');
        if (!discoveryFile) return {};

        const content = await readFile(discoveryFile, 'utf8');
        const lines = content.split(/\r?\n/);
        const config = {};

        for (const line of lines) {
            const endpointMatch = line.match(/^\s*-\s*endpoint\s*:\s*`?([^`]+?)`?\s*$/i);
            if (endpointMatch) {
                config.searchApiUrl = endpointMatch[1].trim();
                continue;
            }

            const detailsMatch = line.match(/^\s*-\s*details\s+endpoint\s*:\s*`?([^`]+?)`?\s*$/i);
            if (detailsMatch) {
                config.detailsEndpointTemplate = detailsMatch[1].trim();
            }
        }

        return config;
    } catch (error) {
        log.warning(`Could not read API discovery file, using built-in endpoints: ${error.message}`);
        return {};
    }
}

function normalizeProxyConfiguration(config) {
    if (!config || typeof config !== 'object') return config;

    const normalized = { ...config };
    if (!normalized.groups && Array.isArray(normalized.apifyProxyGroups)) {
        normalized.groups = normalized.apifyProxyGroups;
    }
    if (!normalized.countryCode && typeof normalized.apifyProxyCountry === 'string') {
        normalized.countryCode = normalized.apifyProxyCountry;
    }

    return normalized;
}

async function createProxyConfiguration() {
    if (!proxyConfig) return undefined;

    try {
        return await Actor.createProxyConfiguration(normalizeProxyConfiguration(proxyConfig));
    } catch (error) {
        log.warning(`Could not initialize proxy configuration, continuing without proxy: ${error.message}`);
        return undefined;
    }
}

async function getProxyUrl(proxyConfiguration, attempt) {
    if (!proxyConfiguration || typeof proxyConfiguration.newUrl !== 'function') return undefined;

    try {
        const sessionId = `seloger_${Date.now()}_${attempt}_${Math.random().toString(36).slice(2, 8)}`;
        return await proxyConfiguration.newUrl(sessionId);
    } catch (error) {
        log.warning(`Could not create proxy URL, continuing without proxy for this request: ${error.message}`);
        return undefined;
    }
}

function isBlockedResponse(statusCode, body) {
    return statusCode === 403 && /Please enable JS|captcha-delivery|DataDome|datadome/i.test(body || '');
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function shouldRetry(statusCode, error) {
    return RETRYABLE_STATUS_CODES.has(statusCode) || /timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(error?.message || '');
}

async function requestJson(url, { method = 'GET', json, referer, proxyConfiguration, label }) {
    let lastError;

    for (let attempt = 1; attempt <= REQUEST_RETRIES; attempt += 1) {
        const profile = HEADER_PROFILES[(attempt - 1) % HEADER_PROFILES.length];
        const proxyUrl = await getProxyUrl(proxyConfiguration, attempt);
        const headers = {
            ...profile.headers,
            referer,
        };
        if (method === 'POST') {
            headers['content-type'] = 'application/json; charset=utf-8';
        }

        try {
            const response = await gotScraping(url, {
                method,
                json,
                proxyUrl,
                http2: false,
                useHeaderGenerator: false,
                throwHttpErrors: false,
                headers,
                timeout: { request: 20_000 },
            });

            const body = response.body || '';
            if (response.statusCode === 200) {
                try {
                    return JSON.parse(body);
                } catch (error) {
                    lastError = new Error(`${label} returned invalid JSON: ${error.message}`);
                    log.warning(`${label} returned malformed JSON. Preview: ${body.slice(0, 220)}`);
                }
            } else {
                const blocked = isBlockedResponse(response.statusCode, body);
                lastError = new Error(
                    `${label} returned status ${response.statusCode}${blocked ? ' with anti-bot challenge' : ''}. Preview: ${body.slice(0, 220)}`,
                );
                if (!shouldRetry(response.statusCode, lastError) && !blocked) {
                    log.warning(`${label} failed with non-retryable status ${response.statusCode}: ${body.slice(0, 220)}`);
                    return undefined;
                }
            }
        } catch (error) {
            lastError = error;
        }

        log.warning(`${label} failed (attempt ${attempt}/${REQUEST_RETRIES}, profile ${profile.name}): ${lastError.message}`);
        if (attempt < REQUEST_RETRIES) {
            await sleep(750 * attempt ** 2);
        }
    }

    log.warning(`${label} skipped after ${REQUEST_RETRIES} failed attempts: ${lastError?.message || 'Unknown error'}`);
    return undefined;
}

async function fetchSearchPage(criteria, pageNumber, proxyConfiguration, searchApiUrl) {
    const payload = {
        criteria,
        paging: {
            page: pageNumber,
            size: PAGE_SIZE,
            order: 'Default',
        },
    };

    return requestJson(searchApiUrl, {
        method: 'POST',
        json: payload,
        referer: initialUrl,
        proxyConfiguration,
        label: `Search API page ${pageNumber}`,
    });
}

async function fetchClassifiedList(ids, proxyConfiguration, detailsEndpointTemplate) {
    const url = /\{comma-separated-ids\}/i.test(detailsEndpointTemplate)
        ? detailsEndpointTemplate.replace(/\{comma-separated-ids\}/i, ids.join(','))
        : `${BASE_URL}/classifiedList/${ids.join(',')}`;
    return requestJson(url, {
        referer: initialUrl,
        proxyConfiguration,
        label: `Classified list for ${ids.length} IDs`,
    });
}

function getFactValue(facts, type) {
    const fact = Array.isArray(facts)
        ? facts.find((item) => String(getObjectValueCaseInsensitive(item, 'type') || '').toLowerCase() === type.toLowerCase())
        : undefined;
    return getObjectValueCaseInsensitive(fact, 'splitValue') ?? getObjectValueCaseInsensitive(fact, 'value');
}

function mapListing(listing, { pageNumber, totalCount, searchUrl }) {
    const imageUrls = (getPathValueCaseInsensitive(listing, 'gallery.images') || [])
        .map((image) => getObjectValueCaseInsensitive(image, 'url'))
        .filter(Boolean);
    const floorplanUrls = (getPathValueCaseInsensitive(listing, 'gallery.floorplans') || [])
        .map((image) => getObjectValueCaseInsensitive(image, 'url'))
        .filter(Boolean);
    const facts = getPathValueCaseInsensitive(listing, 'hardFacts.facts') || [];

    return {
        id: getObjectValueCaseInsensitive(listing, 'id'),
        legacy_id: getPathValueCaseInsensitive(listing, 'metadata.legacyId') ?? getPathValueCaseInsensitive(listing, 'tracking.legacy_id'),
        status: getObjectValueCaseInsensitive(listing, 'status'),
        created_at: getPathValueCaseInsensitive(listing, 'metadata.creationDate'),
        updated_at: getPathValueCaseInsensitive(listing, 'metadata.updateDate'),
        has_ai_enrichment: getObjectValueCaseInsensitive(listing, 'hasAIEnrichment'),
        url: toAbsoluteUrl(getObjectValueCaseInsensitive(listing, 'url')),
        brand: getObjectValueCaseInsensitive(listing, 'brand'),
        portal: getObjectValueCaseInsensitive(listing, 'portal'),
        listing_type: getObjectValueCaseInsensitive(listing, 'display'),
        seller_type: getObjectValueCaseInsensitive(listing, 'type'),
        property_type: getPathValueCaseInsensitive(listing, 'rawData.propertyType'),
        property_type_label: getPathValueCaseInsensitive(listing, 'rawData.propertyTypeLabel'),
        distribution_type: getPathValueCaseInsensitive(listing, 'rawData.distributionType'),
        title: getPathValueCaseInsensitive(listing, 'hardFacts.title'),
        main_description_headline: getPathValueCaseInsensitive(listing, 'mainDescription.headline'),
        description: getPathValueCaseInsensitive(listing, 'mainDescription.description'),
        description_language: getPathValueCaseInsensitive(listing, 'mainDescription.metadata.language'),
        price: getPathValueCaseInsensitive(listing, 'rawData.price') ?? getPathValueCaseInsensitive(listing, 'tracking.price'),
        price_value_text: getPathValueCaseInsensitive(listing, 'hardFacts.price.value'),
        price_formatted: getPathValueCaseInsensitive(listing, 'hardFacts.price.formatted'),
        price_modifiers: getPathValueCaseInsensitive(listing, 'hardFacts.price.modifiers'),
        price_additional_information: getPathValueCaseInsensitive(listing, 'hardFacts.price.additionalInformation'),
        price_charges_label: getPathValueCaseInsensitive(listing, 'hardFacts.price.chargesLabel'),
        rooms: getPathValueCaseInsensitive(listing, 'rawData.nbroom') ?? getFactValue(facts, 'numberOfRooms'),
        bedrooms: getPathValueCaseInsensitive(listing, 'rawData.nbbedroom') ?? getFactValue(facts, 'numberOfBedrooms'),
        living_area_m2: getPathValueCaseInsensitive(listing, 'rawData.surface.main') ?? getFactValue(facts, 'livingSpace'),
        land_area_m2: getPathValueCaseInsensitive(listing, 'rawData.surface.plot'),
        floor: getFactValue(facts, 'numberOfFloors'),
        energy_class: getObjectValueCaseInsensitive(listing, 'energyClass'),
        keyfacts: getPathValueCaseInsensitive(listing, 'hardFacts.keyfacts'),
        facts,
        is_new: getPathValueCaseInsensitive(listing, 'tags.isNew'),
        has_3d_visit: getPathValueCaseInsensitive(listing, 'tags.has3DVisit'),
        is_exclusive: getPathValueCaseInsensitive(listing, 'tags.isExclusive'),
        has_brokerage_fee: getPathValueCaseInsensitive(listing, 'tags.hasBrokerageFee'),
        country: getPathValueCaseInsensitive(listing, 'location.address.country'),
        city: getPathValueCaseInsensitive(listing, 'location.address.city'),
        region: getPathValueCaseInsensitive(listing, 'tracking.region'),
        zip_code: getPathValueCaseInsensitive(listing, 'location.address.zipCode'),
        district: getPathValueCaseInsensitive(listing, 'location.address.district'),
        is_address_published: getPathValueCaseInsensitive(listing, 'location.isAddressPublished'),
        agency_name: getPathValueCaseInsensitive(listing, 'provider.intermediaryCard.title'),
        agency_type: getPathValueCaseInsensitive(listing, 'provider.intermediaryCard.subtitle'),
        agency_profile_url: toAbsoluteUrl(
            getPathValueCaseInsensitive(listing, 'provider.profileUrl') ??
                getPathValueCaseInsensitive(listing, 'provider.intermediaryCard.logoHref'),
        ),
        agency_logo_url: getPathValueCaseInsensitive(listing, 'provider.intermediaryCard.logoUrl'),
        agency_address: getPathValueCaseInsensitive(listing, 'provider.address'),
        agency_publisher_type: getPathValueCaseInsensitive(listing, 'provider.publisherType'),
        is_private_owner: getPathValueCaseInsensitive(listing, 'provider.isPrivateOwner'),
        phone_numbers: getPathValueCaseInsensitive(listing, 'provider.phoneNumbers'),
        image_count: imageUrls.length,
        image_urls: imageUrls,
        floorplan_count: floorplanUrls.length,
        floorplan_urls: floorplanUrls,
        page: pageNumber,
        total_results: totalCount,
        search_url: searchUrl,
        scraped_at: new Date().toISOString(),
    };
}

try {
    const discoveryConfig = await readApiDiscoveryConfig();
    const searchApiUrl = normalizeStartUrl(discoveryConfig.searchApiUrl) || SEARCH_API_URL;
    const detailsEndpointTemplate = discoveryConfig.detailsEndpointTemplate || `${BASE_URL}/classifiedList/{comma-separated-ids}`;
    const criteria = parseSearchCriteria(initialUrl);
    const proxyConfiguration = await createProxyConfiguration();

    log.info(`Using direct API criteria: ${JSON.stringify(criteria)}`);
    log.info(`Run limits: resultsWanted=${resultsWanted}, maxPages=${maxPages}.`);

    for (let pageNumber = 1; pageNumber <= maxPages && totalSaved < resultsWanted; pageNumber += 1) {
        log.info(`Fetching search page ${pageNumber}...`);
        const searchData = await fetchSearchPage(criteria, pageNumber, proxyConfiguration, searchApiUrl);
        if (!searchData || typeof searchData !== 'object') {
            log.warning(`Skipping search page ${pageNumber} because the search response was empty or malformed.`);
            continue;
        }

        const totalCountValue = getObjectValueCaseInsensitive(searchData, 'totalCount');
        const totalCount = Number.isFinite(totalCountValue) ? totalCountValue : undefined;
        const classifieds = getObjectValueCaseInsensitive(searchData, 'classifieds');
        if (!Array.isArray(classifieds)) {
            log.warning(`Skipping search page ${pageNumber}; expected classifieds array but found keys: ${Object.keys(searchData).join(', ')}`);
            continue;
        }

        const ids = classifieds
            .map((item) => getObjectValueCaseInsensitive(item, 'id'))
            .filter((id) => id && !seenIds.has(id));

        const skippedIds = classifieds.length - ids.length;
        if (skippedIds > 0) {
            log.warning(`Skipped ${skippedIds} duplicate or missing listing IDs on page ${pageNumber}.`);
        }

        log.info(`Search page ${pageNumber} returned ${ids.length} new listing IDs.`);
        if (ids.length === 0) {
            continue;
        }

        const remaining = resultsWanted - totalSaved;
        let details = await fetchClassifiedList(ids.slice(0, remaining), proxyConfiguration, detailsEndpointTemplate);
        if (!Array.isArray(details) || details.length === 0) {
            log.warning(`Batched classified details failed for page ${pageNumber}; retrying items individually.`);
            const individualDetails = [];
            for (const id of ids.slice(0, remaining)) {
                const singleDetail = await fetchClassifiedList([id], proxyConfiguration, detailsEndpointTemplate);
                if (Array.isArray(singleDetail) && singleDetail.length > 0) {
                    individualDetails.push(...singleDetail);
                } else {
                    log.warning(`Skipped listing ${id}; details response was empty or malformed.`);
                }
            }
            details = individualDetails;
        }

        if (!Array.isArray(details) || details.length === 0) {
            log.warning(`No classified details available for page ${pageNumber}.`);
            continue;
        }

        const records = [];
        for (const listing of details) {
            if (totalSaved + records.length >= resultsWanted) break;

            if (!listing || typeof listing !== 'object') {
                log.warning(`Skipped malformed listing on page ${pageNumber}.`);
                continue;
            }

            const listingId = getObjectValueCaseInsensitive(listing, 'id');
            if (!listingId || seenIds.has(listingId)) {
                log.warning(`Skipped duplicate or missing listing ID on page ${pageNumber}.`);
                continue;
            }

            let cleaned;
            try {
                cleaned = cleanData(mapListing(listing, { pageNumber, totalCount, searchUrl: initialUrl }));
            } catch (error) {
                log.warning(`Skipped listing ${listingId}; mapping failed: ${error.message}`);
                continue;
            }

            if (!cleaned || Object.keys(cleaned).length === 0) {
                log.warning(`Skipped listing ${listingId}; mapped record was empty.`);
                continue;
            }

            seenIds.add(listingId);
            records.push(cleaned);
        }

        if (records.length === 0) {
            log.info(`No complete, non-duplicate records to save on page ${pageNumber}.`);
            continue;
        }

        await Actor.pushData(records);
        totalSaved += records.length;
        log.info(`Saved ${records.length} listings from page ${pageNumber} (${totalSaved}/${resultsWanted}).`);

        if (ids.length < PAGE_SIZE) break;
    }
} catch (error) {
    runError = error;
    log.error(`Run failed: ${error.stack || error.message}`);
} finally {
    log.info(`Finished. Saved ${totalSaved} listings.`);
    if (runError) {
        await Actor.fail(runError.message);
    } else {
        await Actor.exit();
    }
}
