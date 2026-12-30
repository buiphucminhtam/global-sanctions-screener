import { readResponseText, streamUtf8Chunks } from './http.js';

const MAX_FIELD_LEN = 65536;
const MAX_REMARKS_LEN = 240;

export function createCsvRowParser(onRow) {
    let field = '';
    let row = [];
    let inQuotes = false;
    let pendingQuote = false;
    let afterCR = false;

    const pushField = () => {
        row.push(field);
        field = '';
    };

    const emitRow = () => {
        if (row.length === 1 && row[0].replace(/\u001a/g, '').trim() === '') {
            row = [];
            return;
        }
        onRow(row);
        row = [];
    };

    const feed = (chunk) => {
        const len = chunk.length;
        for (let i = 0; i < len; i++) {
            const ch = chunk[i];

            if (pendingQuote) {
                pendingQuote = false;
                if (ch === '"') {
                    if (field.length < MAX_FIELD_LEN) field += '"';
                    continue;
                }
                inQuotes = false;
                // Fall through to handle separator or newline outside quotes.
            }

            if (afterCR) {
                afterCR = false;
                if (ch === '\n') continue;
            }

            if (inQuotes) {
                if (ch === '"') {
                    pendingQuote = true;
                } else if (field.length < MAX_FIELD_LEN) {
                    field += ch;
                }
                continue;
            }

            if (ch === '"' && field.length === 0) {
                inQuotes = true;
            } else if (ch === ',') {
                pushField();
            } else if (ch === '\r') {
                pushField();
                emitRow();
                afterCR = true;
            } else if (ch === '\n') {
                pushField();
                emitRow();
            } else if (ch !== '\u001a') {
                if (field.length < MAX_FIELD_LEN) field += ch;
            }
        }
    };

    const finish = () => {
        if (pendingQuote) {
            pendingQuote = false;
            inQuotes = false;
        }
        if (inQuotes) {
            throw new Error('Truncated CSV: unclosed quoted field at EOF');
        }
        if (field.length > 0 || row.length > 0) {
            pushField();
            emitRow();
        }
    };

    return { feed, finish };
}

export function parseCsvText(text) {
    const rows = [];
    const parser = createCsvRowParser((row) => rows.push(row));
    parser.feed(String(text ?? ''));
    parser.finish();
    return rows;
}

export async function parseCsvStream(resp, onRow) {
    const parser = createCsvRowParser(onRow);
    await streamUtf8Chunks(resp, (chunk) => parser.feed(chunk));
    parser.finish();
}

export function cleanOfacField(raw) {
    const trimmed = String(raw ?? '').replace(/\u001a/g, '').trim();
    if (!trimmed || trimmed === '-0-') return '';
    return trimmed;
}

export function splitOfacPrograms(raw) {
    const cleaned = cleanOfacField(raw);
    if (!cleaned) return [];
    return cleaned
        .replace(/^\[|\]$/g, '')
        .split(/\]\s*\[/)
        .map((p) => p.trim())
        .filter(Boolean);
}

export function truncateText(raw, maxLen = MAX_REMARKS_LEN) {
    const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text;
}

export function pushUniqueAlias(target, seen, candidate, primaryLower) {
    const clean = String(candidate ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (key === primaryLower || seen.has(key)) return;
    seen.add(key);
    target.push(clean);
}

export async function parseOfacAltStream(resp) {
    const altMap = new Map();
    const seenById = new Map();

    await parseCsvStream(resp, (cols) => {
        if (cols.length < 4) return;
        const entId = cleanOfacField(cols[0]);
        const altName = cleanOfacField(cols[3]);
        if (!entId || !altName) return;

        let list = altMap.get(entId);
        let seen = seenById.get(entId);
        if (!list) {
            list = [];
            seen = new Set();
            altMap.set(entId, list);
            seenById.set(entId, seen);
        }
        const key = altName.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            list.push(altName);
        }
    });

    return altMap;
}

export async function parseOfacPrimaryStream(resp, options = {}) {
    const { list = 'ofac_sdn', altMap = null } = options;
    const entries = [];

    await parseCsvStream(resp, (cols) => {
        if (cols.length < 4) return;
        const id = cleanOfacField(cols[0]);
        const name = cleanOfacField(cols[1]);
        if (!id || !name || !/^\d+$/.test(id)) return;

        const rawType = cleanOfacField(cols[2]);
        const entryType = rawType ? rawType.toLowerCase() : 'entity';
        const programs = splitOfacPrograms(cols[3]);
        const remarks = cols.length >= 12 ? truncateText(cleanOfacField(cols[11])) : null;

        const aliases = [];
        const seen = new Set();
        const primaryLower = name.toLowerCase();
        if (altMap?.has(id)) {
            for (const alias of altMap.get(id)) {
                pushUniqueAlias(aliases, seen, alias, primaryLower);
            }
        }

        entries.push({
            list,
            id,
            name,
            aliases,
            entryType,
            programs,
            listedOn: null,
            reference: id,
            remarks,
        });
    });

    if (entries.length === 0) {
        throw new Error(`Parsed 0 records from ${list}`);
    }

    return entries;
}

export function decodeXmlEntities(text) {
    return String(text ?? '')
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
            const code = parseInt(hex, 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : '';
        })
        .replace(/&#(\d+);/g, (_, dec) => {
            const code = parseInt(dec, 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : '';
        })
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function findXmlTagBodies(block, tagName, stopAfterFirst = false) {
    const lower = block.toLowerCase();
    const openToken = `<${tagName.toLowerCase()}`;
    const closeToken = `</${tagName.toLowerCase()}>`;
    const results = [];
    let cursor = 0;

    while (cursor < block.length) {
        const start = lower.indexOf(openToken, cursor);
        if (start === -1) break;

        const nextIdx = start + openToken.length;
        const nextCh = lower[nextIdx];
        if (nextCh !== '>' && nextCh !== '/' && nextCh !== ' ' && nextCh !== '\t' && nextCh !== '\r' && nextCh !== '\n') {
            cursor = nextIdx;
            continue;
        }

        const openEnd = lower.indexOf('>', nextIdx);
        if (openEnd === -1) break;

        if (block[openEnd - 1] === '/') {
            cursor = openEnd + 1;
            continue;
        }

        const closeStart = lower.indexOf(closeToken, openEnd + 1);
        if (closeStart === -1) break;

        const val = decodeXmlEntities(block.slice(openEnd + 1, closeStart)).replace(/\s+/g, ' ').trim();
        cursor = closeStart + closeToken.length;
        if (val) {
            results.push(val);
            if (stopAfterFirst) break;
        }
    }

    return results;
}

function extractXmlTag(block, tagName) {
    const found = findXmlTagBodies(block, tagName, true);
    return found.length > 0 ? found[0] : '';
}

function extractXmlAllTags(block, tagName) {
    return findXmlTagBodies(block, tagName, false);
}

function parseUnBlock(block, entryType) {
    const id = extractXmlTag(block, 'DATAID');
    const nameParts = entryType === 'individual'
        ? [
            extractXmlTag(block, 'FIRST_NAME'),
            extractXmlTag(block, 'SECOND_NAME'),
            extractXmlTag(block, 'THIRD_NAME'),
            extractXmlTag(block, 'FOURTH_NAME'),
        ].filter(Boolean)
        : [extractXmlTag(block, 'FIRST_NAME')].filter(Boolean);

    const name = nameParts.join(' ').trim();
    if (!id || !name) return null;

    const aliasContainerTag = entryType === 'individual' ? 'INDIVIDUAL_ALIAS' : 'ENTITY_ALIAS';
    const aliases = [];
    const seen = new Set();
    const primaryLower = name.toLowerCase();

    for (const aliasBlock of extractXmlAllTags(block, aliasContainerTag)) {
        const aliasName = extractXmlTag(aliasBlock, 'ALIAS_NAME');
        pushUniqueAlias(aliases, seen, aliasName, primaryLower);
    }

    const originalScript = extractXmlTag(block, 'NAME_ORIGINAL_SCRIPT');
    if (originalScript) {
        pushUniqueAlias(aliases, seen, originalScript, primaryLower);
    }

    const listType = extractXmlTag(block, 'UN_LIST_TYPE');
    const reference = extractXmlTag(block, 'REFERENCE_NUMBER') || id;
    const listedOn = extractXmlTag(block, 'LISTED_ON') || null;
    const remarks = truncateText(extractXmlTag(block, 'COMMENTS1'));

    return {
        list: 'un_consolidated',
        id,
        name,
        aliases,
        entryType,
        programs: listType ? [listType] : [],
        listedOn,
        reference,
        remarks,
    };
}

export function parseUnXmlText(xmlText) {
    const xml = String(xmlText ?? '');
    if (!/<CONSOLIDATED_LIST[\s>]/i.test(xml)) {
        throw new Error('Invalid UN XML: missing CONSOLIDATED_LIST root element');
    }
    if (!/<\/CONSOLIDATED_LIST\s*>/i.test(xml)) {
        throw new Error('Truncated UN XML: missing closing CONSOLIDATED_LIST element');
    }

    const entries = [];

    const indRe = /<INDIVIDUAL>([\s\S]*?)<\/INDIVIDUAL>/gi;
    let match;
    while ((match = indRe.exec(xml)) !== null) {
        const entry = parseUnBlock(match[1], 'individual');
        if (entry) entries.push(entry);
    }

    const entRe = /<ENTITY>([\s\S]*?)<\/ENTITY>/gi;
    while ((match = entRe.exec(xml)) !== null) {
        const entry = parseUnBlock(match[1], 'entity');
        if (entry) entries.push(entry);
    }

    if (entries.length === 0) {
        throw new Error('Parsed 0 records from un_consolidated');
    }

    return entries;
}

export async function parseUnXmlStream(resp) {
    const xml = await readResponseText(resp);
    return parseUnXmlText(xml);
}

function buildHeaderIndex(cols) {
    const index = new Map();
    cols.forEach((col, i) => {
        const key = String(col ?? '').replace(/\u001a/g, '').trim().toLowerCase();
        if (key && !index.has(key)) {
            index.set(key, i);
        }
    });
    return index;
}

function getCol(cols, headerMap, headerName) {
    const idx = headerMap.get(headerName);
    if (idx === undefined || idx >= cols.length) return '';
    return String(cols[idx] ?? '').trim();
}

export async function parseUkFcdoStream(resp) {
    let headerMap = null;
    const byUniqueId = new Map();
    const aliasSeenById = new Map();

    await parseCsvStream(resp, (cols) => {
        if (!headerMap) {
            const candidate = buildHeaderIndex(cols);
            if (candidate.has('unique id') && candidate.has('name 6')) {
                headerMap = candidate;
            }
            return;
        }

        const uniqueId = getCol(cols, headerMap, 'unique id');
        if (!uniqueId) return;

        const nameParts = [
            getCol(cols, headerMap, 'name 1'),
            getCol(cols, headerMap, 'name 2'),
            getCol(cols, headerMap, 'name 3'),
            getCol(cols, headerMap, 'name 4'),
            getCol(cols, headerMap, 'name 5'),
            getCol(cols, headerMap, 'name 6'),
        ].filter(Boolean);
        const fullName = nameParts.join(' ').replace(/\s+/g, ' ').trim();
        if (!fullName) return;

        const nameType = getCol(cols, headerMap, 'name type').toLowerCase();
        const isPrimary = nameType.includes('primary name') && !nameType.includes('variation');

        let record = byUniqueId.get(uniqueId);
        let seen = aliasSeenById.get(uniqueId);
        if (!record) {
            const regime = getCol(cols, headerMap, 'regime name');
            const designationType = getCol(cols, headerMap, 'designation type').toLowerCase() || 'entity';
            const dateDesignated = getCol(cols, headerMap, 'date designated') || null;
            const unRef = getCol(cols, headerMap, 'un reference number');
            const groupId = getCol(cols, headerMap, 'ofsi group id');
            const sanctionsImposed = getCol(cols, headerMap, 'sanctions imposed');

            record = {
                list: 'uk_fcdo',
                id: uniqueId,
                name: fullName,
                aliases: [],
                entryType: designationType,
                programs: regime ? [regime] : [],
                listedOn: dateDesignated,
                reference: unRef || groupId || uniqueId,
                remarks: truncateText(sanctionsImposed),
                _hasPrimary: isPrimary,
            };
            seen = new Set();
            byUniqueId.set(uniqueId, record);
            aliasSeenById.set(uniqueId, seen);
            return;
        }

        if (isPrimary && !record._hasPrimary) {
            const prevName = record.name;
            record.name = fullName;
            record._hasPrimary = true;
            pushUniqueAlias(record.aliases, seen, prevName, fullName.toLowerCase());
        } else {
            pushUniqueAlias(record.aliases, seen, fullName, record.name.toLowerCase());
        }
    });

    if (!headerMap) {
        throw new Error('Invalid UK FCDO CSV: header row with Unique ID and Name 6 not found');
    }

    const entries = [];
    for (const record of byUniqueId.values()) {
        delete record._hasPrimary;
        entries.push(record);
    }

    if (entries.length === 0) {
        throw new Error('Parsed 0 records from uk_fcdo');
    }

    return entries;
}
