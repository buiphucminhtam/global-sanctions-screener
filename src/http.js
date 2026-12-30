export const DEFAULT_USER_AGENT = 'GlobalSanctionsScreener/1.0 (https://apify.com/store)';

export const ALL_LISTS = ['ofac_sdn', 'ofac_non_sdn', 'un_consolidated', 'uk_fcdo'];

export const LIST_SOURCES = {
    ofac_sdn: {
        id: 'ofac_sdn',
        label: 'U.S. OFAC SDN List (with ALT aliases)',
        url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV',
        altUrl: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV',
        citationUrl: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV',
        timeoutMs: 30000,
    },
    ofac_non_sdn: {
        id: 'ofac_non_sdn',
        label: 'U.S. OFAC Non-SDN Consolidated List (with CONS_ALT aliases)',
        url: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV',
        altUrl: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ALT.CSV',
        citationUrl: 'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV',
        timeoutMs: 30000,
    },
    un_consolidated: {
        id: 'un_consolidated',
        label: 'UN Security Council Consolidated List',
        url: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml',
        citationUrl: 'https://scsanctions.un.org/resources/xml/en/consolidated.xml',
        timeoutMs: 30000,
    },
    uk_fcdo: {
        id: 'uk_fcdo',
        label: 'UK FCDO Sanctions List',
        url: 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv',
        citationUrl: 'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv',
        timeoutMs: 60000,
    },
};

export async function fetchAndConsumeWithRetry(url, options, consume) {
    const {
        headers = {},
        timeoutMs = 30000,
        retries = 2,
        fetchImpl = globalThis.fetch,
    } = options ?? {};

    const reqHeaders = {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/csv, application/xml, text/xml, text/plain, */*',
        ...headers,
    };

    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let shouldRetry = false;
        try {
            const resp = await fetchImpl(url, {
                method: 'GET',
                headers: reqHeaders,
                signal: controller.signal,
            });

            if ((resp.status === 429 || resp.status >= 500) && attempt < retries) {
                shouldRetry = true;
            } else if (!resp.ok) {
                const snippet = typeof resp.text === 'function'
                    ? (await resp.text().catch(() => '')).slice(0, 160)
                    : '';
                throw new Error(`HTTP ${resp.status} for ${url}${snippet ? `: ${snippet}` : ''}`);
            } else {
                const contentType = String(resp.headers?.get?.('content-type') ?? '').toLowerCase();
                if (contentType.includes('text/html')) {
                    throw new Error(`Unexpected text/html response for ${url}`);
                }
                return await consume(resp);
            }
        } catch (err) {
            lastError = err;
            const msg = String(err?.message ?? '');
            const retryable = err?.name === 'AbortError' || /fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg);
            if (retryable && attempt < retries) {
                shouldRetry = true;
            } else {
                throw err;
            }
        } finally {
            clearTimeout(timer);
        }

        if (shouldRetry) {
            await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
        }
    }

    throw lastError ?? new Error(`Failed request for ${url}`);
}

export async function fetchResponseWithRetry(url, options = {}) {
    return fetchAndConsumeWithRetry(url, options, async (resp) => resp);
}

export async function streamUtf8Chunks(resp, onChunk) {
    if (resp?.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: false });
        let first = true;
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                let text = decoder.decode(value, { stream: true });
                if (first) {
                    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
                    first = false;
                }
                if (text.length > 0) await onChunk(text);
            }
            const tail = decoder.decode();
            if (tail.length > 0) await onChunk(tail);
        } finally {
            try {
                reader.releaseLock();
            } catch {
                // Ignore if reader already released or cancelled.
            }
        }
        return;
    }

    if (typeof resp?.text === 'function') {
        let text = await resp.text();
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        if (text.length > 0) await onChunk(text);
        return;
    }

    throw new Error('Response does not provide readable body or text()');
}

export async function readResponseText(resp) {
    const parts = [];
    await streamUtf8Chunks(resp, (chunk) => {
        parts.push(chunk);
    });
    return parts.join('');
}
