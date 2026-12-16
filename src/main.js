import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Actor, log } from 'apify';
import { chromium } from 'patchright';

const BASE_URL = 'https://www.seloger.com';
const DEFAULT_START_URL =
    'https://www.seloger.com/classified-search?distributionTypes=Rent&estateTypes=Apartment&locations=AD02FR1';
const DETAILS_ENDPOINT = '/classifiedList';
const MAX_DETAIL_BATCH = 60;
const MAX_SESSION_REFRESHES = 2;
const NAVIGATION_TIMEOUT_MS = 60000;
const CHALLENGE_TIMEOUT_MS = 45000;

await Actor.init();

async function readInput() {
    try {
        return (await Actor.getInput()) || {};
    } catch (error) {
        if (error?.code === 'NOT_FOUND') {
            log.warning('No Actor input was provided; using the default SeLoger search.');
            return {};
        }
        throw error;
    }
}

const input = await readInput();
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
let embeddedSerpData;
let proxyConfiguration;
let currentProxyUrl;
let sessionRefreshCount = 0;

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
        parsed.searchParams.delete('page');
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

function normalizeProxyConfiguration(config) {
    if (!config || typeof config !== 'object') return undefined;

    const normalized = { ...config };
    if (!normalized.groups && Array.isArray(normalized.apifyProxyGroups)) {
        normalized.groups = normalized.apifyProxyGroups;
    }
    if (!normalized.countryCode && typeof normalized.apifyProxyCountry === 'string') {
        normalized.countryCode = normalized.apifyProxyCountry;
    }
    delete normalized.apifyProxyGroups;
    delete normalized.apifyProxyCountry;

    if (normalized.useApifyProxy === undefined && (normalized.groups || normalized.countryCode)) {
        normalized.useApifyProxy = true;
    }

    return normalized;
}

async function createProxyConfiguration() {
    const normalized = normalizeProxyConfiguration(proxyConfig);
    if (!normalized) return undefined;

    const hasCustomProxyUrls = Array.isArray(normalized.proxyUrls) && normalized.proxyUrls.length > 0;
    if (normalized.useApifyProxy === false && !hasCustomProxyUrls) return undefined;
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

async function navigateThroughChallenge(page, url, { requireSearchPayload }) {
    const waitingForSuccess = page
        .waitForResponse(
            (response) =>
                response.request().isNavigationRequest() &&
                response.frame() === page.mainFrame() &&
                response.status() === 200,
            { timeout: CHALLENGE_TIMEOUT_MS },
        )
        .catch(() => null);

    let initialResponse;
    try {
        initialResponse = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    } catch (error) {
        log.warning(`Navigation to ${url} failed: ${error.message}`);
    }

    const finalResponse = initialResponse?.status() === 200 ? initialResponse : await waitingForSuccess;
    if (!finalResponse || finalResponse.status() !== 200) {
        return { ok: false, reason: `navigation returned HTTP ${initialResponse?.status() ?? 'unknown'}` };
    }

    // Do not poll page.content() while DataDome's device check is running; repeated CDP
    // evaluations during the challenge keep it unsolved. Check quietly after the 200 load.
    let lastReason = 'the page content was not ready';
    for (let attempt = 0; attempt < 4; attempt += 1) {
        await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        const html = await page.content().catch(() => '');
        const blocked = /captcha-delivery|Please enable JS|geo\.captcha-delivery/i.test(html);
        const ready =
            html.length > 50000 &&
            !blocked &&
            (!requireSearchPayload || /__UFRN_FETCHER__|classified-serp-data/.test(html));
        if (ready) return { ok: true, html };
        lastReason = blocked ? 'the SeLoger challenge was not solved in time' : 'the page content was not ready';
        if (attempt < 3) await sleep(1500);
    }

    return { ok: false, reason: lastReason };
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

async function fetchViaBrowser(path) {
    if (!browserPage || browserPage.isClosed()) return undefined;

    try {
        return await browserPage.evaluate(async (requestPath) => {
            try {
                const response = await fetch(requestPath);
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
        }, path);
    } catch (error) {
        log.warning(`Browser request failed: ${error.message}`);
        return undefined;
    }
}

async function startSession() {
    const session = await acquireBrowserSession();
    browserContext = session.context;
    browserPage = session.page;
    browserUserDataDir = session.userDataDir;
    embeddedSerpData = session.embeddedSerpData;
    currentProxyUrl = session.proxyUrl;

    log.info(
        `Session ready | page=${embeddedSerpData?.page ?? 'unknown'} | listings=${embeddedSerpData?.ids.length || 0}.`,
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

async function extractEmbeddedPageData(pageNumber) {
    if (!browserPage || browserPage.isClosed()) return undefined;

    const url = new URL(initialUrl);
    url.searchParams.set('page', String(pageNumber));
    const nav = await navigateThroughChallenge(browserPage, url.href, { requireSearchPayload: true });
    if (!nav.ok) {
        log.warning(`Could not load search page ${pageNumber}: ${nav.reason}.`);
        return undefined;
    }

    const embedded = normalizeEmbeddedSerpData(extractEmbeddedSerpData(nav.html));
    if (!embedded) {
        log.warning(`Search page ${pageNumber} did not contain embedded listing data.`);
        return undefined;
    }
    if (embedded.page !== undefined && embedded.page !== pageNumber) {
        log.warning(
            `Search page ${pageNumber} loaded page ${embedded.page} instead; the page parameter may have changed.`,
        );
        return undefined;
    }

    return embedded;
}

async function fetchSearchPage(pageNumber) {
    if (pageNumber === 1 && embeddedSerpData) return embeddedSerpData;
    return extractEmbeddedPageData(pageNumber);
}

async function fetchDetailsBatch(ids) {
    const result = await fetchViaBrowser(`${DETAILS_ENDPOINT}/${ids.join(',')}`);
    if (!result) return undefined;
    if (result.error) {
        log.warning(`Details batch (${ids.length} listings) failed: ${result.error}`);
        return undefined;
    }
    if (result.status < 200 || result.status >= 300 || result.json === null) {
        log.warning(`Details batch (${ids.length} listings) returned HTTP ${result.status}.`);
        return undefined;
    }

    return normalizeDetailsResponse(result.json);
}

async function fetchDetails(ids, embeddedRecords) {
    if (!Array.isArray(ids) || ids.length === 0) return [];

    const results = [];
    const missingIds = [];
    for (const id of ids) {
        const record = embeddedRecords?.get(id);
        if (record) results.push(record);
        else missingIds.push(id);
    }

    const fetchMissing = async (batch) => {
        const data = await fetchDetailsBatch(batch);
        if (Array.isArray(data) && data.length > 0) {
            results.push(...data);
            return;
        }
        if (batch.length > 1) {
            const splitAt = Math.ceil(batch.length / 2);
            log.warning(`Details batch of ${batch.length} failed; splitting into smaller batches.`);
            await fetchMissing(batch.slice(0, splitAt));
            await fetchMissing(batch.slice(splitAt));
            return;
        }
        log.warning(`Skipped listing ${batch[0]}; no details were returned.`);
    };

    for (let index = 0; index < missingIds.length; index += MAX_DETAIL_BATCH) {
        await fetchMissing(missingIds.slice(index, index + MAX_DETAIL_BATCH));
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

            if (attempt.warmup) {
                log.info('Warming up the SeLoger home page before opening the search results.');
                const warmup = await navigateThroughChallenge(page, BASE_URL, { requireSearchPayload: false });
                if (!warmup.ok) {
                    log.warning(`Warmup navigation failed (${warmup.reason}); continuing with the search page.`);
                }
            }

            const nav = await navigateThroughChallenge(page, initialUrl, { requireSearchPayload: true });
            if (!nav.ok) {
                throw new Error(nav.reason);
            }

            const cookies = await context.cookies(BASE_URL);
            const hasDataDomeCookie = cookies.some((cookie) => cookie.name === 'datadome' && cookie.value);
            if (!hasDataDomeCookie) {
                throw new Error('the session cookie was not issued');
            }

            const embeddedSerpDataValue = normalizeEmbeddedSerpData(extractEmbeddedSerpData(nav.html));
            if (!embeddedSerpDataValue) {
                throw new Error('the search page did not contain embedded listing data');
            }

            log.info(
                `Browser session acquired (${attempt.label}) | cookies=${cookies.length} | embedded=${
                    embeddedSerpDataValue.ids.length
                }.`,
            );

            return {
                context,
                page,
                userDataDir,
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

async function run() {
    proxyConfiguration = await createProxyConfiguration();
    currentProxyUrl = proxyConfiguration ? await getProxyUrl(proxyConfiguration, 1) : undefined;

    log.info(
        `Starting SeLoger collection | results=${resultsWanted} | max_pages=${maxPages} | proxy=${
            proxyConfiguration ? 'enabled' : 'disabled'
        } | source=${initialUrl}`,
    );

    await startSession();

    let stopReason = 'max_pages';

    for (let pageNumber = 1; pageNumber <= maxPages && totalSaved < resultsWanted; pageNumber += 1) {
        log.info(`Fetching search page ${pageNumber}.`);
        let searchPage = await fetchSearchPage(pageNumber);
        if (!searchPage && sessionRefreshCount < MAX_SESSION_REFRESHES) {
            if (await refreshSession(`search page ${pageNumber} could not be loaded`)) {
                searchPage = await fetchSearchPage(pageNumber);
            }
        }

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

        const effectivePageSize = searchPage.pageSize || searchPage.ids.length;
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
