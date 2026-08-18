import { readdir, readFile } from 'node:fs/promises';

import { Actor, log } from 'apify';
import { Impit } from 'impit';
import { chromium } from 'patchright';
import { CookieJar } from 'tough-cookie';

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
            accept: 'application/json, text/plain, */*',
            'accept-language': 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7',
            origin: BASE_URL,
            'sec-ch-ua': '"Chromium";v="142", "Google Chrome";v="142", "Not:A-Brand";v="24"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Windows"',
            'sec-fetch-site': 'same-origin',
            'sec-fetch-mode': 'cors',
            'sec-fetch-dest': 'empty',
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
                values.push(
                    ...paramValue
                        .split(',')
                        .map((value) => value.trim())
                        .filter(Boolean),
                );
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
    if (
        criteria.projectTypes.length === 0 &&
        criteria.distributionTypes.some((type) => type.toLowerCase() === 'rent')
    ) {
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

function isBlockedResponse(statusCode, responseHeaders, body) {
    if (statusCode !== 403) return false;

    const datadomeHeader = String(responseHeaders?.get?.('x-datadome') || '').toLowerCase();
    if (datadomeHeader === 'protected') return true;

    return /Please enable JS|captcha-delivery|DataDome|datadome|interstitial/i.test(body || '');
}

let cookieJar;
let impitClient;
let activeFingerprint;
let searchApiUrl;
let criteria;

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function shouldRetry(statusCode, error) {
    return (
        RETRYABLE_STATUS_CODES.has(statusCode) ||
        /timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(error?.message || '')
    );
}

function createImpitClient(proxyUrl) {
    return new Impit({
        browser: 'chrome',
        ignoreTlsErrors: true,
        cookieJar,
        ...(proxyUrl && { proxyUrl }),
    });
}

async function warmUpSession(client, label = 'Session') {
    try {
        const response = await client.fetch(initialUrl, { timeout: 30000 });
        await response.text();
        const jarCookies = await cookieJar.getCookieString(BASE_URL);
        const hasDataDome = jarCookies.toLowerCase().includes('datadome');
        log.info(
            `${label} warm-up returned status ${response.status} (datadome cookie ${hasDataDome ? 'acquired' : 'missing'}).`,
        );
        return hasDataDome;
    } catch (error) {
        log.warning(`${label} warm-up failed: ${error.message}`);
        return false;
    }
}

async function refreshSessionForNewIp(client, proxyUrl, targetApiUrl, searchCriteria) {
    if (typeof cookieJar.removeAllCookies === 'function') {
        try {
            await cookieJar.removeAllCookies();
        } catch {
            // Continue even if cookie clearing fails
        }
    }

    const browserSession = await acquireSessionViaBrowser(proxyUrl, targetApiUrl, searchCriteria);
    if (browserSession.acquired) {
        return true;
    }
    return warmUpSession(client);
}

async function acquireSessionViaBrowser(proxyUrl, targetApiUrl, searchCriteria) {
    let context;
    try {
        context = await chromium.launchPersistentContext('./user_data', {
            channel: 'chrome',
            headless: false,
            noViewport: true,
            ...(proxyUrl && { proxy: { server: proxyUrl } }),
        });

        await context.clearCookies();

        const page = await context.newPage();

        await page.route('**/*', (route) => {
            const type = route.request().resourceType();
            const url = route.request().url();
            if (
                ['image', 'font', 'media'].includes(type) ||
                /google-analytics|googletagmanager|doubleclick|scorecardresearch|quantcast/i.test(url)
            ) {
                return route.abort();
            }
            return route.continue();
        });

        await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 90000 });

        const challengeResolved = await page
            .waitForFunction(() => !window.location.href.includes('captcha-delivery'), {
                timeout: 45000,
                polling: 1000,
            })
            .then(() => true)
            .catch(() => false);

        if (!challengeResolved) {
            log.warning('Browser could not auto-solve the DataDome challenge; falling back to HTTP warm-up.');
            return { acquired: false, verified: false };
        }

        await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});

        const cookies = await context.cookies(BASE_URL);
        const datadomeCookie = cookies.find((cookie) => cookie.name.toLowerCase() === 'datadome' && cookie.value);
        if (!datadomeCookie) {
            log.warning('Browser solved the challenge but no datadome cookie was found; falling back to HTTP warm-up.');
            return { acquired: false, verified: false };
        }

        for (const cookie of cookies) {
            try {
                const domain = cookie.domain.startsWith('.') ? cookie.domain : `.${cookie.domain}`;
                const cookieString = [
                    `${cookie.name}=${cookie.value}`,
                    `Domain=${domain}`,
                    `Path=${cookie.path || '/'}`,
                    ...(cookie.expires && cookie.expires > 0
                        ? [`Expires=${new Date(cookie.expires * 1000).toUTCString()}`]
                        : []),
                    ...(cookie.secure ? ['Secure'] : []),
                ].join('; ');
                await cookieJar.setCookie(cookieString, BASE_URL);
            } catch {
                // Ignore cookies that cannot be imported
            }
        }

        activeFingerprint = await page
            .evaluate(() => {
                const { userAgent } = navigator;
                let secChUa =
                    navigator.userAgentData?.brands
                        ?.map((brand) => `${JSON.stringify(brand.brand)};v="${brand.version}"`)
                        .join(', ') || '';
                if (!secChUa) {
                    const chromeVersion = userAgent.match(/Chrome\/(\d+)/)?.[1];
                    if (chromeVersion) {
                        secChUa = `"Chromium";v="${chromeVersion}", "Google Chrome";v="${chromeVersion}", "Not(A:Brand";v="24"`;
                    }
                }
                return {
                    userAgent,
                    secChUa,
                    mobile: navigator.userAgentData?.mobile ? '?1' : '?0',
                    platform: navigator.userAgentData?.platform || '',
                };
            })
            .catch(() => ({ userAgent: undefined, secChUa: '', mobile: '?0', platform: '' }));

        let verified = false;
        if (targetApiUrl && searchCriteria) {
            try {
                const payload = {
                    criteria: searchCriteria,
                    paging: { page: 1, size: PAGE_SIZE, order: 'Default' },
                };
                const status = await page.evaluate(
                    async (args) => {
                        try {
                            const response = await fetch(args.apiUrl, {
                                method: 'POST',
                                headers: {
                                    accept: 'application/json, text/plain, */*',
                                    'content-type': 'application/json; charset=utf-8',
                                },
                                body: JSON.stringify(args.payload),
                            });
                            return response.status;
                        } catch {
                            return 0;
                        }
                    },
                    { apiUrl: targetApiUrl, payload },
                );
                verified = status === 200;
            } catch {
                verified = false;
            }
        }

        log.info(
            `Browser session acquired: challenge solved, ${cookies.length} cookies imported, API ${verified ? 'verified (200)' : 'not verified (fallback still proceeds)'}.`,
        );
        return { acquired: true, verified };
    } catch (error) {
        log.warning(`Browser-based session acquisition failed: ${error.message}`);
        return { acquired: false, verified: false };
    } finally {
        if (context) {
            await context.close().catch(() => {});
        }
    }
}

async function requestJson(url, { method = 'GET', json, referer, proxyConfiguration, label }) {
    let lastError;
    let needsSessionRefresh = false;

    for (let attempt = 1; attempt <= REQUEST_RETRIES; attempt += 1) {
        const profile = HEADER_PROFILES[(attempt - 1) % HEADER_PROFILES.length];
        const headers = {
            ...profile.headers,
            referer,
        };
        if (activeFingerprint) {
            headers['user-agent'] = activeFingerprint.userAgent;
            if (activeFingerprint.secChUa) headers['sec-ch-ua'] = activeFingerprint.secChUa;
            if (activeFingerprint.mobile) headers['sec-ch-ua-mobile'] = activeFingerprint.mobile;
            if (activeFingerprint.platform) headers['sec-ch-ua-platform'] = activeFingerprint.platform;
        }
        if (method === 'POST') {
            headers['content-type'] = 'application/json; charset=utf-8';
        }

        let client = impitClient;
        let newIpSession = false;
        let retryProxyUrl;

        if (attempt > 1 && proxyConfiguration) {
            retryProxyUrl = await getProxyUrl(proxyConfiguration, attempt);
            if (retryProxyUrl) {
                client = createImpitClient(retryProxyUrl);
                newIpSession = true;
            }
        }

        if (needsSessionRefresh) {
            if (newIpSession) {
                await refreshSessionForNewIp(client, retryProxyUrl, searchApiUrl, criteria);
            } else {
                await warmUpSession(client);
            }
            needsSessionRefresh = false;
        }

        try {
            const fetchOptions = {
                method,
                headers,
            };
            if (method === 'POST' && json) {
                fetchOptions.body = JSON.stringify(json);
            }

            const response = await client.fetch(url, fetchOptions);
            const text = await response.text();
            const blocked = isBlockedResponse(response.status, response.headers, text);

            if (response.ok) {
                try {
                    return JSON.parse(text);
                } catch (error) {
                    lastError = new Error(`${label} returned invalid JSON: ${error.message}`);
                    log.warning(`${label} returned malformed JSON. Preview: ${text.slice(0, 220)}`);
                }
            } else {
                lastError = new Error(
                    `${label} returned status ${response.status}${blocked ? ' with anti-bot challenge' : ''}. Preview: ${text.slice(0, 220)}`,
                );
                if (blocked) {
                    needsSessionRefresh = true;
                } else if (!shouldRetry(response.status, lastError)) {
                    log.warning(`${label} failed with non-retryable status ${response.status}: ${text.slice(0, 220)}`);
                    return undefined;
                }
            }
        } catch (error) {
            lastError = error;
        }

        log.warning(`${label} failed (attempt ${attempt}/${REQUEST_RETRIES}): ${lastError.message}`);
        if (attempt < REQUEST_RETRIES) {
            await sleep(750 * attempt ** 2);
        }
    }

    log.warning(`${label} skipped after ${REQUEST_RETRIES} failed attempts: ${lastError?.message || 'Unknown error'}`);
    return undefined;
}

async function fetchSearchPage(searchCriteria, pageNumber, proxyConfiguration, apiUrl) {
    const payload = {
        criteria: searchCriteria,
        paging: {
            page: pageNumber,
            size: PAGE_SIZE,
            order: 'Default',
        },
    };

    return requestJson(apiUrl, {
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
        ? facts.find(
              (item) => String(getObjectValueCaseInsensitive(item, 'type') || '').toLowerCase() === type.toLowerCase(),
          )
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
        legacy_id:
            getPathValueCaseInsensitive(listing, 'metadata.legacyId') ??
            getPathValueCaseInsensitive(listing, 'tracking.legacy_id'),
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
        price:
            getPathValueCaseInsensitive(listing, 'rawData.price') ??
            getPathValueCaseInsensitive(listing, 'tracking.price'),
        price_value_text: getPathValueCaseInsensitive(listing, 'hardFacts.price.value'),
        price_formatted: getPathValueCaseInsensitive(listing, 'hardFacts.price.formatted'),
        price_modifiers: getPathValueCaseInsensitive(listing, 'hardFacts.price.modifiers'),
        price_additional_information: getPathValueCaseInsensitive(listing, 'hardFacts.price.additionalInformation'),
        price_charges_label: getPathValueCaseInsensitive(listing, 'hardFacts.price.chargesLabel'),
        rooms: getPathValueCaseInsensitive(listing, 'rawData.nbroom') ?? getFactValue(facts, 'numberOfRooms'),
        bedrooms: getPathValueCaseInsensitive(listing, 'rawData.nbbedroom') ?? getFactValue(facts, 'numberOfBedrooms'),
        living_area_m2:
            getPathValueCaseInsensitive(listing, 'rawData.surface.main') ?? getFactValue(facts, 'livingSpace'),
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
    searchApiUrl = normalizeStartUrl(discoveryConfig.searchApiUrl) || SEARCH_API_URL;
    const detailsEndpointTemplate =
        discoveryConfig.detailsEndpointTemplate || `${BASE_URL}/classifiedList/{comma-separated-ids}`;
    criteria = parseSearchCriteria(initialUrl);
    const proxyConfiguration = await createProxyConfiguration();

    const initialProxyUrl = proxyConfiguration ? await getProxyUrl(proxyConfiguration, 1) : undefined;
    cookieJar = new CookieJar();
    impitClient = createImpitClient(initialProxyUrl);

    log.info(`Using direct API criteria: ${JSON.stringify(criteria)}`);
    log.info(`Run limits: resultsWanted=${resultsWanted}, maxPages=${maxPages}.`);

    const browserSession = await acquireSessionViaBrowser(initialProxyUrl, searchApiUrl, criteria);
    if (browserSession.acquired) {
        log.info(
            `Session warm-up via browser: challenge solved (API ${browserSession.verified ? 'verified with 200' : 'not verified'}).`,
        );
    } else {
        await warmUpSession(impitClient, 'Session');
    }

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
            log.warning(
                `Skipping search page ${pageNumber}; expected classifieds array but found keys: ${Object.keys(searchData).join(', ')}`,
            );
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
