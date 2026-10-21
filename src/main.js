import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Actor, log } from 'apify';
import { Impit } from 'impit';
import { chromium } from 'patchright';
import { CookieJar } from 'tough-cookie';

const BASE_URL = 'https://www.seloger.com';
const DEFAULT_START_URL =
    'https://www.seloger.com/classified-search?distributionTypes=Rent&estateTypes=Apartment&locations=AD02FR1';
const SEARCH_ENDPOINT = '/serp-bff/search';
const DETAILS_ENDPOINT = '/classifiedList';
const PAGE_SIZE = 100;
const MAX_DETAIL_BATCH = 60;
const MAX_REQUEST_ATTEMPTS = 4;
const MAX_SESSION_REFRESHES = 2;
const NAVIGATION_TIMEOUT_MS = 60000;
const CHALLENGE_TIMEOUT_MS = 45000;
const CHALLENGE_POLL_MS = 2000;
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const CHROME_PROFILE_MAP = [
    [151, 'chrome151'],
    [142, 'chrome142'],
    [136, 'chrome136'],
    [131, 'chrome131'],
    [125, 'chrome125'],
    [124, 'chrome124'],
    [116, 'chrome116'],
    [110, 'chrome110'],
    [107, 'chrome107'],
    [104, 'chrome104'],
    [101, 'chrome101'],
    [100, 'chrome100'],
];

await Actor.init();

const input = (await Actor.getInput()) || {};
const {
    startUrl,
    start_url: startUrlLegacy,
    results_wanted: resultsWantedRaw,
    max_pages: maxPagesRaw,
    proxyConfiguration: proxyConfig,
} = input;

const initialUrl = normalizeStartUrl(startUrl || startUrlLegacy) || DEFAULT_START_URL;
const resultsWanted = toPositiveInteger(resultsWantedRaw, 20, 100000);
const maxPages = toPositiveInteger(maxPagesRaw, 10, 500);
const seenIds = new Set();

let totalSaved = 0;
let runError;
let browserContext;
let browserPage;
let browserUserDataDir;
let cookieJar;
let impitClient;
let impitProfile = 'chrome';
let sessionFingerprint;
let embeddedSerpData;
let searchCriteria;
let paginationParam = 'page';
let proxyConfiguration;
let currentProxyUrl;
let sessionRefreshCount = 0;
let consecutiveBrowserFallbacks = 0;
let preferBrowser = false;

function toPositiveInteger(value, fallback, maximum) {
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, maximum);
}

function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function summarizeText(value, maxLength = 160) {
    return String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLength);
}

function normalizeStartUrl(value) {
    if (!value || typeof value !== 'string') return undefined;

    const trimmed = value.trim();
    if (!trimmed) return undefined;

    try {
        const parsed = new URL(trimmed, BASE_URL);
        if (!/(^|\.)seloger\.com$/i.test(parsed.hostname)) {
            log.warning(`Unsupported start URL host, using the default SeLoger search instead: ${parsed.hostname}`);
            return undefined;
        }
        return parsed.href;
    } catch {
        log.warning(`Invalid start URL provided, using the default SeLoger search instead: ${trimmed.slice(0, 160)}`);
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

function findClassifieds(data) {
    const direct = getObjectValueCaseInsensitive(data, 'classifieds');
    if (Array.isArray(direct)) return direct;

    const nested = getPathValueCaseInsensitive(data, 'data.classifieds');
    if (Array.isArray(nested)) {
        log.warning('The search response used a nested data.classifieds envelope.');
        return nested;
    }

    return undefined;
}

function normalizeDetailsResponse(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return undefined;

    for (const key of ['classifieds', 'data', 'items', 'results', 'listings']) {
        const value = getObjectValueCaseInsensitive(data, key);
        if (Array.isArray(value)) {
            log.warning(`The details response used a ${key} envelope.`);
            return value;
        }
    }

    for (const key of ['classifieds', 'items', 'results', 'listings']) {
        const nested = getPathValueCaseInsensitive(data, `data.${key}`);
        if (Array.isArray(nested)) {
            log.warning(`The details response used a data.${key} envelope.`);
            return nested;
        }
    }

    return undefined;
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

function normalizeDistributionType(value) {
    const normalized = String(value || '').toLowerCase();
    if (normalized === 'rent' || normalized === 'location') return 'Rent';
    if (normalized === 'buy' || normalized === 'achat') return 'Buy';
    return value;
}

function normalizeEstateType(value) {
    const normalized = String(value || '').toLowerCase();
    const mapping = new Map([
        ['apartment', 'Apartment'],
        ['appartement', 'Apartment'],
        ['appartements', 'Apartment'],
        ['house', 'House'],
        ['maison', 'House'],
        ['maisons', 'House'],
        ['plot', 'Plot'],
        ['terrain', 'Plot'],
        ['terrains', 'Plot'],
        ['parking', 'Parking'],
        ['parkings', 'Parking'],
        ['office', 'Office'],
        ['bureau', 'Office'],
        ['bureaux', 'Office'],
        ['trading', 'Trading'],
        ['commerce', 'Trading'],
        ['commerces', 'Trading'],
    ]);
    return mapping.get(normalized) || value;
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
    if (pathSegments.includes('location') || pathSegments.includes('locations') || pathSegments.includes('louer')) {
        distributionFromPath = 'Rent';
    } else if (pathSegments.includes('achat') || pathSegments.includes('vente')) {
        distributionFromPath = 'Buy';
    }

    const estateTypeMap = new Map([
        ['appartement', 'Apartment'],
        ['appartements', 'Apartment'],
        ['maison', 'House'],
        ['maisons', 'House'],
        ['terrain', 'Plot'],
        ['terrains', 'Plot'],
        ['parking', 'Parking'],
        ['parkings', 'Parking'],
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
        distributionTypes: getAll('distributionTypes').map(normalizeDistributionType),
        estateTypes: getAll('estateTypes').map(normalizeEstateType),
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
        log.warning(
            'Could not detect a SeLoger place ID from the start URL. Using the default SeLoger search criteria.',
        );
        return parseSearchCriteria(DEFAULT_START_URL);
    }
    if (
        criteria.projectTypes.length === 0 &&
        criteria.distributionTypes.some((type) => String(type).toLowerCase() === 'rent')
    ) {
        criteria.projectTypes = ['Flatsharing', 'Stock'];
    }

    return criteria;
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
    if (!proxyConfig || typeof proxyConfig !== 'object') return undefined;

    const normalized = normalizeProxyConfiguration(proxyConfig);
    const hasCustomProxyUrls = Array.isArray(normalized.proxyUrls) && normalized.proxyUrls.length > 0;
    if (!normalized.useApifyProxy && !hasCustomProxyUrls) return undefined;

    try {
        return await Actor.createProxyConfiguration(normalized);
    } catch (error) {
        log.warning(`Could not initialize the proxy configuration, continuing without a proxy: ${error.message}`);
        return undefined;
    }
}

async function getProxyUrl(configuration, attempt) {
    if (!configuration || typeof configuration.newUrl !== 'function') return undefined;

    try {
        return await configuration.newUrl(`seloger_${attempt}_${randomUUID().slice(0, 8)}`);
    } catch (error) {
        log.warning(`Could not create a proxy URL, continuing without a proxy for this request: ${error.message}`);
        return undefined;
    }
}

function toPlaywrightProxy(proxyUrl) {
    if (!proxyUrl) return undefined;

    try {
        const parsed = new URL(proxyUrl);
        return {
            server: `${parsed.protocol}//${parsed.host}`,
            ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
            ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
        };
    } catch (error) {
        log.warning(`Could not parse the proxy URL for the browser session: ${error.message}`);
        return undefined;
    }
}

async function buildCookieJar(cookies) {
    const jar = new CookieJar();

    for (const cookie of cookies) {
        if (!cookie?.name || cookie.value === undefined) continue;

        let domain = '.seloger.com';
        if (cookie.domain) {
            domain = cookie.domain.startsWith('.') ? cookie.domain : `.${cookie.domain}`;
        }
        const parts = [`${cookie.name}=${cookie.value}`, `Domain=${domain}`, `Path=${cookie.path || '/'}`];
        if (cookie.expires && cookie.expires > 0) {
            parts.push(`Expires=${new Date(cookie.expires * 1000).toUTCString()}`);
        }
        if (cookie.secure) parts.push('Secure');
        if (cookie.httpOnly) parts.push('HttpOnly');

        try {
            await jar.setCookie(parts.join('; '), `${BASE_URL}/`);
        } catch {
            // Ignore cookies that cannot be imported.
        }
    }

    return jar;
}

function formatAcceptLanguage(languages) {
    if (!Array.isArray(languages) || languages.length === 0) return 'fr-FR,fr;q=0.9,en;q=0.8';

    return languages
        .map((language, index) => {
            if (index === 0) return language;
            const quality = Math.max(0.1, 1 - index * 0.1).toFixed(1);
            return `${language};q=${quality}`;
        })
        .join(',');
}

function pickImpitProfile(userAgent) {
    const major = Number.parseInt(String(userAgent).match(/Chrome\/(\d+)/)?.[1] || '', 10);
    if (!Number.isFinite(major)) return 'chrome';

    const match = CHROME_PROFILE_MAP.find(([minimum]) => major >= minimum);
    return match ? match[1] : 'chrome';
}

function createImpitClient(proxyUrl) {
    const options = {
        browser: impitProfile,
        cookieJar,
        ...(proxyUrl ? { proxyUrl } : {}),
    };

    try {
        return new Impit(options);
    } catch (error) {
        log.warning(
            `Impit profile ${impitProfile} could not be used, falling back to the default Chrome profile: ${error.message}`,
        );
        impitProfile = 'chrome';
        return new Impit({ ...options, browser: 'chrome' });
    }
}

function buildRequestHeaders(method) {
    const headers = {
        accept: '*/*',
        'accept-language': formatAcceptLanguage(sessionFingerprint?.languages),
        'user-agent': sessionFingerprint?.userAgent || '',
        origin: BASE_URL,
        referer: initialUrl,
    };

    if (sessionFingerprint?.reducedBrands) headers['sec-ch-ua'] = sessionFingerprint.reducedBrands;
    if (sessionFingerprint?.mobile) headers['sec-ch-ua-mobile'] = sessionFingerprint.mobile;
    if (sessionFingerprint?.platform) headers['sec-ch-ua-platform'] = JSON.stringify(sessionFingerprint.platform);
    if (sessionFingerprint?.platformVersion) {
        headers['sec-ch-ua-platform-version'] = JSON.stringify(sessionFingerprint.platformVersion);
    }
    if (sessionFingerprint?.architecture) headers['sec-ch-ua-arch'] = JSON.stringify(sessionFingerprint.architecture);
    if (sessionFingerprint?.bitness) headers['sec-ch-ua-bitness'] = JSON.stringify(sessionFingerprint.bitness);
    if (sessionFingerprint?.model !== undefined) headers['sec-ch-ua-model'] = JSON.stringify(sessionFingerprint.model);
    if (sessionFingerprint?.fullBrands) headers['sec-ch-ua-full-version-list'] = sessionFingerprint.fullBrands;
    if (sessionFingerprint?.deviceMemory) headers['sec-ch-device-memory'] = sessionFingerprint.deviceMemory;
    if (method === 'POST') headers['content-type'] = 'application/json';

    return headers;
}

async function closeBrowser() {
    if (browserContext) {
        try {
            await browserContext.close();
        } catch {
            // The browser may already be closed.
        }
        browserContext = undefined;
        browserPage = undefined;
    }

    if (browserUserDataDir) {
        try {
            await rm(browserUserDataDir, { recursive: true, force: true });
        } catch {
            // Temporary profile directories can be removed later by the operating system.
        }
        browserUserDataDir = undefined;
    }
}

async function readFingerprint(page) {
    return page.evaluate(async () => {
        const { userAgentData } = navigator;
        let highEntropy = {};

        if (userAgentData?.getHighEntropyValues) {
            try {
                highEntropy = await userAgentData.getHighEntropyValues([
                    'architecture',
                    'bitness',
                    'model',
                    'platformVersion',
                    'uaFullVersion',
                    'fullVersionList',
                ]);
            } catch {
                highEntropy = {};
            }
        }

        const brands = Array.isArray(userAgentData?.brands) ? userAgentData.brands : [];
        const fullList = Array.isArray(highEntropy.fullVersionList) ? highEntropy.fullVersionList : [];
        const fullVersionByBrand = new Map(fullList.map((entry) => [entry.brand, entry.version]));
        const buildBrandList = (lookup) =>
            brands
                .map((entry) => {
                    const version = lookup ? lookup.get(entry.brand) || entry.version : entry.version;
                    return `${JSON.stringify(entry.brand)};v="${version}"`;
                })
                .join(', ');

        return {
            userAgent: navigator.userAgent,
            languages:
                Array.isArray(navigator.languages) && navigator.languages.length > 0
                    ? [...navigator.languages]
                    : [navigator.language],
            reducedBrands: buildBrandList(),
            fullBrands: buildBrandList(fullVersionByBrand),
            mobile: userAgentData?.mobile ? '?1' : '?0',
            platform: userAgentData?.platform || 'Windows',
            platformVersion: highEntropy.platformVersion || '',
            architecture: highEntropy.architecture || '',
            bitness: highEntropy.bitness || '',
            model: highEntropy.model || '',
            deviceMemory: navigator.deviceMemory ? String(navigator.deviceMemory) : '',
        };
    });
}

function extractEmbeddedSerpData(html) {
    if (!html || typeof html !== 'string') return undefined;

    const ufrnMatch = html.match(/window\[["']__UFRN_FETCHER__["']\]\s*=\s*JSON\.parse\("((?:[^"\\]|\\.)*)"\)/);

    if (ufrnMatch) {
        try {
            const decoded = JSON.parse(`"${ufrnMatch[1]}"`);
            const parsed = JSON.parse(decoded);
            const serpData = parsed?.data?.['classified-serp-data'];
            if (serpData && Array.isArray(serpData.classifieds)) return serpData;
        } catch {
            // Continue to the Next.js payload check.
        }
    }

    const nextDataMatch = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextDataMatch) {
        try {
            const parsed = JSON.parse(nextDataMatch[1]);
            const serialized = JSON.stringify(parsed);
            const nested = JSON.parse(serialized)?.props?.pageProps?.['classified-serp-data'];
            if (nested && Array.isArray(nested.classifieds)) return nested;
        } catch {
            // No usable embedded search payload.
        }
    }

    return undefined;
}

function normalizeEmbeddedSerpData(serpData) {
    if (!serpData || !Array.isArray(serpData.classifieds)) return undefined;

    const ids = [];
    const records = new Map();

    for (const entry of serpData.classifieds) {
        if (typeof entry === 'string') {
            ids.push(entry);
            const record = serpData.classifiedsData?.[entry];
            if (record) records.set(entry, record);
        } else if (entry && typeof entry === 'object' && entry.id) {
            ids.push(entry.id);
            records.set(entry.id, entry);
        }
    }

    if (ids.length === 0) return undefined;

    return {
        ids,
        records,
        page: Number.isFinite(serpData.page) ? serpData.page : undefined,
        pageSize: ids.length,
        totalCount: Number.isFinite(serpData.totalCount) ? serpData.totalCount : undefined,
    };
}

function buildSearchPayload(pageNumber, size = PAGE_SIZE) {
    return {
        criteria: searchCriteria,
        paging: {
            page: pageNumber,
            size,
            order: 'Default',
        },
    };
}

async function fetchViaBrowser({ method, path, payload }) {
    if (!browserPage || browserPage.isClosed()) return undefined;

    try {
        return await browserPage.evaluate(
            async ({ requestMethod, requestPath, requestPayload }) => {
                try {
                    const response = await fetch(requestPath, {
                        method: requestMethod,
                        ...(requestMethod === 'POST' ? { headers: { 'content-type': 'application/json' } } : {}),
                        ...(requestPayload ? { body: JSON.stringify(requestPayload) } : {}),
                    });
                    const text = await response.text();
                    let json;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        json = null;
                    }
                    return {
                        status: response.status,
                        json,
                        textLength: text.length,
                        preview: json === null ? text.slice(0, 160) : '',
                    };
                } catch (error) {
                    return { status: 0, error: error.message };
                }
            },
            { requestMethod: method, requestPath: path, requestPayload: payload },
        );
    } catch (error) {
        log.warning(`Browser request failed: ${error.message}`);
        return undefined;
    }
}

async function syncCookiesFromBrowser() {
    if (!browserContext || preferBrowser) return;

    try {
        const cookies = await browserContext.cookies(BASE_URL);
        if (!Array.isArray(cookies) || cookies.length === 0) return;
        cookieJar = await buildCookieJar(cookies);
        impitClient = createImpitClient(currentProxyUrl);
    } catch (error) {
        log.warning(`Could not refresh cookies from the browser session: ${error.message}`);
    }
}

async function requestViaBrowser({ method, path, payload, label, expectArray = false }) {
    const result = await fetchViaBrowser({ method, path, payload });

    if (result?.status >= 200 && result.status < 300 && result.json !== null) {
        if (expectArray && !Array.isArray(result.json)) {
            log.warning(`${label} browser fallback returned a non-array JSON response.`);
            return undefined;
        }
        await syncCookiesFromBrowser();
        log.warning(`${label} served through the browser fallback.`);
        return result.json;
    }

    if (result?.status === 403) {
        log.warning(`${label} browser fallback was blocked (HTTP 403).`);
    } else if (result?.error) {
        log.warning(`${label} browser fallback failed: ${result.error}`);
    } else if (result?.status) {
        log.warning(`${label} browser fallback returned HTTP ${result.status}.`);
    }

    return undefined;
}

function isBlockedResponse(statusCode, responseHeaders, body) {
    if (!statusCode) return false;

    const datadomeHeader = String(responseHeaders?.get?.('x-datadome') || '').toLowerCase();
    if (datadomeHeader === 'protected') return true;

    return /captcha-delivery|Please enable JS|geo\.captcha-delivery/i.test(body || '');
}

function isRetryableError(error) {
    return /timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|socket hang up|Failed to connect|Connection reset|network|fetch failed|aborted/i.test(
        error?.message || '',
    );
}

function getRetryDelay(attempt, headers) {
    const retryAfter = headers?.get?.('retry-after');
    if (retryAfter) {
        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 15000);

        const date = Date.parse(retryAfter);
        if (Number.isFinite(date)) return Math.min(Math.max(0, date - Date.now()), 15000);
    }

    return Math.min(1000 * attempt + Math.round(Math.random() * 400), 8000);
}

async function requestImpit({ method, path, payload }) {
    const url = path.startsWith('http') ? path : `${BASE_URL}${path}`;
    const response = await impitClient.fetch(url, {
        method,
        headers: buildRequestHeaders(method),
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        timeout: 30000,
    });
    const text = await response.text();

    return { status: response.status, headers: response.headers, text };
}

async function startSession() {
    const session = await acquireBrowserSession();
    browserContext = session.context;
    browserPage = session.page;
    browserUserDataDir = session.userDataDir;
    sessionFingerprint = session.fingerprint;
    cookieJar = session.cookieJar;
    embeddedSerpData = session.embeddedSerpData;
    currentProxyUrl = session.proxyUrl;
    impitProfile = pickImpitProfile(sessionFingerprint.userAgent);
    impitClient = createImpitClient(currentProxyUrl);
    consecutiveBrowserFallbacks = 0;
    preferBrowser = false;
    paginationParam = await discoverPaginationParam(session.page);

    log.info(
        `Session ready | chrome=${sessionFingerprint.userAgent.match(/Chrome\/([\d.]+)/)?.[1] || 'unknown'} | impit=${impitProfile} | pagination=${paginationParam} | embedded=${embeddedSerpData?.ids.length || 0} listings.`,
    );
}

async function refreshSession(reason) {
    if (sessionRefreshCount >= MAX_SESSION_REFRESHES) {
        log.warning(`Session refresh limit reached (${MAX_SESSION_REFRESHES}).`);
        return false;
    }

    sessionRefreshCount += 1;
    log.warning(`Refreshing session (${sessionRefreshCount}/${MAX_SESSION_REFRESHES}): ${reason}`);
    await closeBrowser();

    if (proxyConfiguration) {
        currentProxyUrl = await getProxyUrl(proxyConfiguration, sessionRefreshCount + 1);
    }

    try {
        await startSession();
        return true;
    } catch (error) {
        log.error(`Session refresh failed: ${error.message}`);
        return false;
    }
}

async function requestJson({ method, path, payload, label, expectArray = false }) {
    let lastError;

    for (let attempt = 1; attempt <= MAX_REQUEST_ATTEMPTS; attempt += 1) {
        if (preferBrowser && browserPage) {
            const browserData = await requestViaBrowser({ method, path, payload, label, expectArray });
            if (browserData !== undefined) return browserData;
            log.warning(`${label} browser transport did not answer; retrying the API transport.`);
            preferBrowser = false;
        }

        try {
            const { status, headers, text } = await requestImpit({ method, path, payload });

            if (status >= 200 && status < 300) {
                try {
                    const data = JSON.parse(text);
                    if (expectArray && !Array.isArray(data)) {
                        lastError = new Error(`${label} returned a non-array JSON response`);
                        log.warning(lastError.message);
                        return undefined;
                    }
                    consecutiveBrowserFallbacks = 0;
                    return data;
                } catch (error) {
                    lastError = new Error(`${label} returned invalid JSON: ${error.message}`);
                    log.warning(`${lastError.message}. Preview: ${summarizeText(text)}`);
                    return undefined;
                }
            }

            const blocked = isBlockedResponse(status, headers, text);
            if (blocked) {
                lastError = new Error(`${label} was blocked by anti-bot protection (HTTP ${status})`);
                log.warning(lastError.message);

                const browserData = await requestViaBrowser({ method, path, payload, label, expectArray });
                if (browserData !== undefined) {
                    consecutiveBrowserFallbacks += 1;
                    if (consecutiveBrowserFallbacks >= 2) {
                        preferBrowser = true;
                        log.warning('Switching to the browser transport for the remaining requests.');
                    }
                    return browserData;
                }

                if (await refreshSession(lastError.message)) continue;
                return undefined;
            }

            if ([400, 401, 404, 405, 422].includes(status)) {
                log.warning(`${label} failed with non-retryable HTTP ${status}. Preview: ${summarizeText(text)}`);
                return undefined;
            }

            if (!RETRYABLE_STATUS_CODES.has(status)) {
                log.warning(`${label} failed with HTTP ${status}. Preview: ${summarizeText(text)}`);
                return undefined;
            }

            lastError = new Error(`${label} returned HTTP ${status}`);
            if (attempt >= MAX_REQUEST_ATTEMPTS) break;
            const delay = getRetryDelay(attempt, headers);
            log.warning(`${label} retry ${attempt}/${MAX_REQUEST_ATTEMPTS} after HTTP ${status} in ${delay}ms.`);
            await sleep(delay);
        } catch (error) {
            lastError = error;
            if (!isRetryableError(error)) {
                log.warning(`${label} failed: ${error.message}`);
                break;
            }
            if (attempt >= MAX_REQUEST_ATTEMPTS) break;
            const delay = getRetryDelay(attempt);
            log.warning(
                `${label} retry ${attempt}/${MAX_REQUEST_ATTEMPTS} after error: ${error.message} (waiting ${delay}ms).`,
            );
            await sleep(delay);
        }
    }

    const browserData = await requestViaBrowser({ method, path, payload, label, expectArray });
    if (browserData !== undefined) return browserData;

    log.warning(`${label} skipped: ${lastError?.message || 'unknown error'}`);
    return undefined;
}

async function discoverPaginationParam(page) {
    try {
        const param = await page.evaluate(() => {
            const candidates = new Set();
            for (const anchor of document.querySelectorAll('a[href]')) {
                const href = anchor.getAttribute('href');
                if (!href) continue;
                try {
                    const url = new URL(href, window.location.origin);
                    for (const key of url.searchParams.keys()) {
                        if (/^(page|p|searchpage|pagenumber)$/i.test(key)) candidates.add(key);
                    }
                } catch {
                    // Ignore malformed links.
                }
            }
            return [...candidates][0] || 'page';
        });
        return param;
    } catch {
        return 'page';
    }
}

async function fetchEmbeddedSearchPage(pageNumber) {
    if (!browserPage || browserPage.isClosed()) return undefined;

    try {
        const url = new URL(initialUrl);
        url.searchParams.set(paginationParam, String(pageNumber));
        log.warning(`Trying the browser navigation fallback for search page ${pageNumber}.`);
        await browserPage.goto(url.href, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });

        const solved = await waitForChallenge(browserPage, { requireSearchPayload: true });
        if (!solved) {
            log.warning(`The browser navigation fallback did not load search page ${pageNumber}.`);
            return undefined;
        }

        const html = await browserPage.content();
        const embedded = normalizeEmbeddedSerpData(extractEmbeddedSerpData(html));
        if (!embedded) {
            log.warning(`The browser navigation fallback did not contain listing data for page ${pageNumber}.`);
            return undefined;
        }
        if (embedded.page !== undefined && embedded.page !== pageNumber) {
            log.warning(
                `The browser navigation fallback loaded page ${embedded.page} instead of page ${pageNumber}. The pagination parameter may have changed.`,
            );
            return undefined;
        }

        await syncCookiesFromBrowser();
        return embedded;
    } catch (error) {
        log.warning(`The browser navigation fallback failed for page ${pageNumber}: ${error.message}`);
        return undefined;
    }
}

async function fetchSearchPage(pageNumber) {
    const payload = buildSearchPayload(pageNumber);
    const data = await requestJson({
        method: 'POST',
        path: SEARCH_ENDPOINT,
        payload,
        label: `Search page ${pageNumber}`,
    });

    if (data && typeof data === 'object') {
        const classifieds = findClassifieds(data);
        if (Array.isArray(classifieds)) {
            const totalCountValue = getObjectValueCaseInsensitive(data, 'totalCount');
            return {
                ids: classifieds
                    .map(
                        (item) =>
                            getObjectValueCaseInsensitive(item, 'id') || (typeof item === 'string' ? item : undefined),
                    )
                    .filter(Boolean),
                records: new Map(),
                pageSize: PAGE_SIZE,
                totalCount: Number.isFinite(totalCountValue) ? totalCountValue : undefined,
            };
        }

        log.warning(
            `Search page ${pageNumber} did not contain a classifieds array. Keys: ${Object.keys(data).slice(0, 12).join(', ')}`,
        );
    }

    if (pageNumber === 1 && embeddedSerpData) {
        log.warning('Using the embedded search payload from the browser session for page 1.');
        return embeddedSerpData;
    }

    return fetchEmbeddedSearchPage(pageNumber);
}

async function fetchDetailsBatch(ids) {
    const data = await requestJson({
        method: 'GET',
        path: `${DETAILS_ENDPOINT}/${ids.join(',')}`,
        label: `Details batch (${ids.length} listings)`,
    });

    return normalizeDetailsResponse(data);
}

async function fetchDetails(ids, embeddedRecords) {
    if (!Array.isArray(ids) || ids.length === 0) return [];

    const results = [];

    for (let index = 0; index < ids.length; index += MAX_DETAIL_BATCH) {
        const batch = ids.slice(index, index + MAX_DETAIL_BATCH);
        const data = await fetchDetailsBatch(batch);

        if (Array.isArray(data) && data.length > 0) {
            results.push(...data);
            continue;
        }

        if (batch.length > 1) {
            const splitAt = Math.ceil(batch.length / 2);
            log.warning(`Details batch of ${batch.length} failed; splitting into smaller batches.`);
            const left = await fetchDetails(batch.slice(0, splitAt), embeddedRecords);
            const right = await fetchDetails(batch.slice(splitAt), embeddedRecords);
            results.push(...left, ...right);
            continue;
        }

        const [listingId] = batch;
        const embeddedRecord = embeddedRecords?.get(listingId);
        if (embeddedRecord) {
            results.push(embeddedRecord);
            log.warning(`Used the embedded record for listing ${listingId}.`);
        } else {
            log.warning(`Skipped listing ${listingId}; no details were returned.`);
        }
    }

    return results;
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

async function acquireBrowserSession() {
    const attempts = [
        { headless: false, label: 'headful-search', warmup: false, rotateProxy: false },
        { headless: false, label: 'headful-home-first', warmup: true, rotateProxy: true },
        { headless: true, label: 'headless-fallback', warmup: false, rotateProxy: true, launchErrorOnly: true },
    ];
    let lastError;
    let lastLaunchError;

    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex += 1) {
        const attempt = attempts[attemptIndex];

        if (attempt.launchErrorOnly && !lastLaunchError) continue;

        let context;
        let userDataDir;
        let browserLaunched = false;

        if (attempt.rotateProxy && proxyConfiguration) {
            currentProxyUrl = await getProxyUrl(proxyConfiguration, sessionRefreshCount + attemptIndex + 2);
        }

        try {
            userDataDir = await mkdtemp(join(tmpdir(), 'seloger-browser-'));
            const proxy = toPlaywrightProxy(currentProxyUrl);
            context = await chromium.launchPersistentContext(userDataDir, {
                channel: 'chrome',
                headless: attempt.headless,
                noViewport: true,
                locale: 'fr-FR',
                timezoneId: 'Europe/Paris',
                args: ['--disable-dev-shm-usage'],
                ...(proxy ? { proxy } : {}),
            });
            browserLaunched = true;

            const page = context.pages()[0] || (await context.newPage());
            page.setDefaultTimeout(NAVIGATION_TIMEOUT_MS);

            await page.route('**/*', (route) => {
                const resourceType = route.request().resourceType();
                const url = route.request().url();
                if (
                    ['image', 'font', 'media'].includes(resourceType) ||
                    /google-analytics|googletagmanager|doubleclick|scorecardresearch|quantcast|ekonsilio/i.test(url)
                ) {
                    return route.abort();
                }
                return route.continue();
            });

            if (attempt.warmup) {
                log.info('Warming up the SeLoger home page before opening the search results.');
                await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
                await waitForChallenge(page, { requireSearchPayload: false });
            }

            await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
            const solved = await waitForChallenge(page, { requireSearchPayload: true });
            if (!solved) {
                throw new Error('the SeLoger challenge was not solved in time');
            }

            const cookies = await context.cookies(BASE_URL);
            const hasDataDomeCookie = cookies.some((cookie) => cookie.name === 'datadome' && cookie.value);
            if (!hasDataDomeCookie) {
                throw new Error('the session cookie was not issued');
            }

            const fingerprint = await readFingerprint(page);
            const html = await page.content();
            const embeddedSerpDataValue = normalizeEmbeddedSerpData(extractEmbeddedSerpData(html));
            const jar = await buildCookieJar(cookies);

            log.info(
                `Browser session acquired (${attempt.label}) | cookies=${cookies.length} | embedded=${
                    embeddedSerpDataValue?.ids.length || 0
                }.`,
            );

            return {
                context,
                page,
                userDataDir,
                fingerprint,
                cookieJar: jar,
                embeddedSerpData: embeddedSerpDataValue,
                proxyUrl: currentProxyUrl,
            };
        } catch (error) {
            lastError = error;
            if (!browserLaunched) lastLaunchError = error;
            log.warning(`Browser session attempt (${attempt.label}) failed: ${error.message}`);

            if (context) {
                try {
                    await context.close();
                } catch {
                    // The browser may already be closed.
                }
            }
            if (userDataDir) {
                try {
                    await rm(userDataDir, { recursive: true, force: true });
                } catch {
                    // Temporary profile directories can be removed later.
                }
            }

            await sleep(2500);
        }
    }

    throw new Error(
        `Could not establish a SeLoger browser session: ${
            lastError?.message || 'unknown error'
        }. If this persists, configure a residential proxy and retry.`,
    );
}

async function waitForChallenge(page, { requireSearchPayload }) {
    const deadline = Date.now() + CHALLENGE_TIMEOUT_MS;
    let reloaded = false;

    while (Date.now() < deadline) {
        let html = '';
        try {
            html = await page.content();
        } catch {
            html = '';
        }

        const blocked = /captcha-delivery|Please enable JS|geo\.captcha-delivery/i.test(html);
        const hasSearchPayload = /__UFRN_FETCHER__|classified-serp-data/.test(html);
        const ready =
            html.length > 50000 && !blocked && (requireSearchPayload ? hasSearchPayload : html.length > 100000);
        if (ready) return true;

        if (blocked && !reloaded && Date.now() > deadline - CHALLENGE_TIMEOUT_MS + 15000) {
            reloaded = true;
            log.info('Reloading the page once to refresh the SeLoger session.');
            try {
                await page.reload({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
            } catch {
                // The next poll will report whether the page recovered.
            }
        }

        await sleep(CHALLENGE_POLL_MS);
    }

    return false;
}

async function run() {
    searchCriteria = parseSearchCriteria(initialUrl);
    proxyConfiguration = await createProxyConfiguration();
    currentProxyUrl = proxyConfiguration ? await getProxyUrl(proxyConfiguration, 1) : undefined;

    log.info(`Starting SeLoger collection | results=${resultsWanted} | max_pages=${maxPages} | source=${initialUrl}`);
    log.info(`Search criteria: ${JSON.stringify(searchCriteria)}`);

    await startSession();

    let stopReason = 'max_pages';

    for (let pageNumber = 1; pageNumber <= maxPages && totalSaved < resultsWanted; pageNumber += 1) {
        log.info(`Fetching search page ${pageNumber}.`);
        const searchPage = await fetchSearchPage(pageNumber);

        if (!searchPage) {
            log.warning(`Skipping search page ${pageNumber} because the response was empty or malformed.`);
            continue;
        }

        if (searchPage.ids.length === 0) {
            log.info('No more listings were returned. Stopping pagination.');
            stopReason = 'no_more_results';
            break;
        }

        const remaining = resultsWanted - totalSaved;
        const ids = searchPage.ids.slice(0, remaining);
        log.info(`Search page ${pageNumber} returned ${searchPage.ids.length} listing IDs.`);

        const details = await fetchDetails(ids, searchPage.records);
        if (details.length === 0) {
            log.warning(`No listing details were available for search page ${pageNumber}.`);
            continue;
        }

        const records = [];

        for (const listing of details) {
            if (totalSaved + records.length >= resultsWanted) break;

            if (!listing || typeof listing !== 'object') {
                log.warning(`Skipped a malformed listing on page ${pageNumber}.`);
                continue;
            }

            const listingId = getObjectValueCaseInsensitive(listing, 'id');
            if (!listingId || seenIds.has(listingId)) {
                log.warning(`Skipped a duplicate or missing listing ID on page ${pageNumber}.`);
                continue;
            }

            let cleaned;
            try {
                cleaned = cleanData(
                    mapListing(listing, {
                        pageNumber,
                        totalCount: searchPage.totalCount,
                        searchUrl: initialUrl,
                    }),
                );
            } catch (error) {
                log.warning(`Skipped listing ${listingId}; mapping failed: ${error.message}`);
                continue;
            }

            if (!cleaned || Object.keys(cleaned).length === 0) {
                log.warning(`Skipped listing ${listingId}; the mapped record was empty.`);
                continue;
            }

            seenIds.add(listingId);
            records.push(cleaned);
        }

        if (records.length === 0) {
            log.info(`No new complete records to save on page ${pageNumber}.`);
            continue;
        }

        await Actor.pushData(records);
        totalSaved += records.length;
        log.info(`Saved ${records.length} listings from page ${pageNumber} (${totalSaved}/${resultsWanted}).`);

        const effectivePageSize = searchPage.pageSize || PAGE_SIZE;

        if (searchPage.ids.length < effectivePageSize) {
            stopReason = 'last_page';
            break;
        }
        if (Number.isFinite(searchPage.totalCount) && pageNumber * effectivePageSize >= searchPage.totalCount) {
            stopReason = 'total_reached';
            break;
        }
    }

    if (totalSaved >= resultsWanted) stopReason = 'results_wanted';

    return stopReason;
}

try {
    const stopReason = await run();
    log.info(`Finished. Saved ${totalSaved} listings. Stop reason: ${stopReason}.`);
} catch (error) {
    runError = error;
    log.error(`Run failed: ${error.stack || error.message}`);
} finally {
    await closeBrowser();

    if (runError) {
        await Actor.fail(runError.message);
    } else {
        await Actor.exit();
    }
}
