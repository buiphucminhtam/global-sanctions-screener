import { ALL_LISTS, fetchAndConsumeWithRetry, LIST_SOURCES } from './http.js';
import { cleanBasicName, prepareEntryIndex, screenQueryAgainstIndex } from './matcher.js';
import {
    parseOfacAltStream,
    parseOfacPrimaryStream,
    parseUkFcdoStream,
    parseUnXmlStream,
} from './parsers.js';

export { ALL_LISTS };
export const FREE_TIER_MAX_ENTITIES = 5;

export function buildQueryQueue(input = {}) {
    const rawNames = Array.isArray(input.names) ? input.names : [];
    const queue = [];
    const seen = new Set();

    for (const raw of rawNames) {
        const display = String(raw ?? '').trim();
        if (!display) continue;
        const normalized = cleanBasicName(display);
        const dedupeKey = normalized || display.toLowerCase();
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        queue.push({
            query: display,
            normalizedQuery: normalized || display.toLowerCase(),
            isSearchable: Boolean(normalized),
        });
    }

    return queue;
}

export function resolveSelectedLists(input = {}) {
    if (!Array.isArray(input.lists) || input.lists.length === 0) {
        return { selectedLists: [...ALL_LISTS], invalidLists: [] };
    }

    const seen = new Set();
    const selectedLists = [];
    const invalidLists = [];

    for (const raw of input.lists) {
        const id = String(raw ?? '').trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        if (ALL_LISTS.includes(id)) {
            selectedLists.push(id);
        } else {
            invalidLists.push(id);
        }
    }

    return { selectedLists, invalidLists };
}

function clampInt(value, fallback, min, max) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
}

function attachOfacAliases(entries, altMap) {
    if (!altMap || altMap.size === 0) return;
    for (const entry of entries) {
        const extra = altMap.get(entry.id);
        if (!extra) continue;
        const seen = new Set(entry.aliases.map((a) => a.toLowerCase()));
        const primaryLower = entry.name.toLowerCase();
        for (const alias of extra) {
            const key = alias.toLowerCase();
            if (key === primaryLower || seen.has(key)) continue;
            seen.add(key);
            entry.aliases.push(alias);
        }
    }
}

async function loadSingleList(listId, { fetchImpl }) {
    const meta = LIST_SOURCES[listId];
    const reqOpts = { timeoutMs: meta.timeoutMs, fetchImpl };

    if (listId === 'ofac_sdn' || listId === 'ofac_non_sdn') {
        const entries = await fetchAndConsumeWithRetry(
            meta.url,
            reqOpts,
            (resp) => parseOfacPrimaryStream(resp, { list: listId, altMap: null })
        );
        let altError = null;
        if (meta.altUrl) {
            try {
                const altMap = await fetchAndConsumeWithRetry(
                    meta.altUrl,
                    reqOpts,
                    (resp) => parseOfacAltStream(resp)
                );
                attachOfacAliases(entries, altMap);
            } catch (err) {
                altError = String(err?.message ?? err).slice(0, 180);
            }
        }
        return { entries, altError };
    }

    if (listId === 'un_consolidated') {
        const entries = await fetchAndConsumeWithRetry(
            meta.url,
            reqOpts,
            (resp) => parseUnXmlStream(resp)
        );
        return { entries, altError: null };
    }

    if (listId === 'uk_fcdo') {
        const entries = await fetchAndConsumeWithRetry(
            meta.url,
            reqOpts,
            (resp) => parseUkFcdoStream(resp)
        );
        return { entries, altError: null };
    }

    throw new Error(`Unsupported sanctions list: ${listId}`);
}

export async function loadSanctionsLists(selectedLists, options = {}) {
    const {
        fetchImpl = globalThis.fetch,
        log = { info: () => {}, warning: () => {} },
    } = options;

    const listStatus = {};
    const listCounts = {};
    const listErrors = {};
    const listIndices = [];

    for (const id of ALL_LISTS) {
        listStatus[id] = selectedLists.includes(id) ? 'pending' : 'skipped';
        listCounts[id] = 0;
    }

    // Load sequentially to keep peak RAM well within 128-512 MB (especially for the UK FCDO CSV stream).
    for (const listId of selectedLists) {
        try {
            log.info(`Downloading and parsing ${listId}...`);
            const { entries, altError } = await loadSingleList(listId, { fetchImpl });
            const indexed = entries.map((entry) => prepareEntryIndex(entry));
            listIndices.push(indexed);
            listCounts[listId] = entries.length;

            if (altError) {
                listStatus[listId] = 'error';
                listErrors[listId] = `Primary loaded (${entries.length}), ALT aliases failed: ${altError}`;
                log.warning(`${listId} partially loaded: ${listErrors[listId]}`);
            } else {
                listStatus[listId] = 'ok';
                log.info(`Loaded ${listId}: ${entries.length} records`);
            }
        } catch (err) {
            listStatus[listId] = 'error';
            listCounts[listId] = 0;
            listErrors[listId] = String(err?.message ?? err).slice(0, 200);
            log.warning(`Failed loading ${listId}: ${listErrors[listId]}`);
        }
    }

    return { listStatus, listCounts, listErrors, listIndices };
}

export async function runPipeline(input = {}, deps = {}) {
    const {
        onResult = async () => {},
        onCharge = async () => ({ eventChargeLimitReached: false }),
        log = { info: () => {}, warning: () => {} },
        fetchImpl = globalThis.fetch,
        isPayingUser = true,
    } = deps;

    const minMatchScore = clampInt(input.minMatchScore, 80, 60, 100);
    const maxMatchesPerEntity = clampInt(input.maxMatchesPerEntity, 5, 1, 20);
    const requestedCap = clampInt(input.maxEntities, 25, 1, 500);
    const effectiveCap = isPayingUser ? requestedCap : Math.min(requestedCap, FREE_TIER_MAX_ENTITIES);

    const fullQueue = buildQueryQueue(input);
    if (fullQueue.length === 0) {
        log.info('No names supplied. Exiting cleanly with 0 rows and 0 sanctions-check charges.');
        return {
            totalRequested: 0,
            totalProcessed: 0,
            truncatedCount: 0,
            totalMatched: 0,
            totalClear: 0,
            totalIncomplete: 0,
            allListsFailed: false,
            overallStatus: 'OK',
            listCounts: {},
            listStatus: {},
            listErrors: {},
            charges: { 'sanctions-check': 0 },
            results: [],
            stoppedEarly: false,
        };
    }

    const queue = fullQueue.slice(0, effectiveCap);
    const truncatedCount = fullQueue.length - queue.length;
    if (truncatedCount > 0) {
        if (!isPayingUser && effectiveCap === FREE_TIER_MAX_ENTITIES) {
            log.warning(`Free-plan run capped at ${FREE_TIER_MAX_ENTITIES} entities (received ${fullQueue.length}, truncated ${truncatedCount}). Upgrade to a paid Apify plan to screen up to 500 names per run.`);
        } else {
            log.warning(`Run capped at maxEntities=${effectiveCap} (received ${fullQueue.length}, truncated ${truncatedCount}). Increase maxEntities to process remaining names.`);
        }
    }

    const { selectedLists, invalidLists } = resolveSelectedLists(input);
    for (const bad of invalidLists) {
        log.warning(`Ignoring unsupported list id: ${bad}`);
    }

    const hasSearchable = queue.some((item) => item.isSearchable);
    let listStatus = {};
    let listCounts = {};
    let listErrors = {};
    let listIndices = [];

    if (hasSearchable) {
        const loaded = await loadSanctionsLists(selectedLists, { fetchImpl, log });
        listStatus = loaded.listStatus;
        listCounts = loaded.listCounts;
        listErrors = loaded.listErrors;
        listIndices = loaded.listIndices;
    } else {
        for (const id of ALL_LISTS) {
            listStatus[id] = 'skipped';
            listCounts[id] = 0;
        }
        log.warning('All supplied names use non-Latin scripts; skipping list downloads and returning uncharged INCOMPLETE results.');
    }

    if (selectedLists.length === 0) {
        listErrors._input = 'No valid sanctions lists selected';
    }

    const okLists = selectedLists.filter((id) => listStatus[id] === 'ok');
    const hasLoadedList = okLists.length >= 1;
    const allListsFailed = hasSearchable && queue.length > 0 && !hasLoadedList;
    const hasListError = selectedLists.length === 0 || (hasSearchable && selectedLists.some((id) => listStatus[id] !== 'ok'));

    const citations = selectedLists.map((id) => ({
        list: id,
        url: LIST_SOURCES[id].citationUrl,
        recordCount: listCounts[id] ?? 0,
        status: listStatus[id],
    }));

    const results = [];
    const charges = { 'sanctions-check': 0 };
    let stopEarly = false;

    for (const item of queue) {
        if (stopEarly) break;

        let matches = [];
        let screeningStatus;
        let recordListErrors = { ...listErrors };

        if (!item.isSearchable) {
            screeningStatus = 'INCOMPLETE';
            recordListErrors = {
                ...listErrors,
                _script: 'Non-Latin script requires transliteration',
            };
        } else {
            matches = screenQueryAgainstIndex(item.query, listIndices, {
                minMatchScore,
                maxMatchesPerEntity,
            });
            if (matches.length > 0) {
                screeningStatus = 'MATCH';
            } else if (hasListError) {
                screeningStatus = 'INCOMPLETE';
            } else {
                screeningStatus = 'CLEAR';
            }
        }

        const record = {
            query: item.query,
            normalizedQuery: item.normalizedQuery,
            screeningStatus,
            hitCount: matches.length,
            highestScore: matches.length > 0 ? matches[0].score : null,
            listsChecked: [...selectedLists],
            listStatus: { ...listStatus },
            listErrors: recordListErrors,
            matches,
            citations,
            fetchedAt: new Date().toISOString(),
        };

        const shouldCharge = hasLoadedList && screeningStatus !== 'INCOMPLETE';
        if (shouldCharge) {
            const chargeRes = await onCharge('sanctions-check', 1);
            const charged = typeof chargeRes?.chargedCount === 'number' ? chargeRes.chargedCount : 1;
            if (chargeRes?.eventChargeLimitReached && charged === 0) {
                stopEarly = true;
                break;
            }
            charges['sanctions-check'] += charged;
            if (chargeRes?.eventChargeLimitReached) {
                stopEarly = true;
            }
        }

        await onResult(record);
        results.push(record);
    }

    const totalMatched = results.filter((r) => r.screeningStatus === 'MATCH').length;
    const totalClear = results.filter((r) => r.screeningStatus === 'CLEAR').length;
    const totalIncomplete = results.filter((r) => r.screeningStatus === 'INCOMPLETE').length;
    const overallStatus = (hasListError || totalIncomplete > 0) ? 'INCOMPLETE' : 'OK';

    return {
        totalRequested: fullQueue.length,
        totalProcessed: results.length,
        truncatedCount,
        totalMatched,
        totalClear,
        totalIncomplete,
        allListsFailed,
        overallStatus,
        listCounts,
        listStatus,
        listErrors,
        charges,
        results,
        stoppedEarly: stopEarly,
    };
}
