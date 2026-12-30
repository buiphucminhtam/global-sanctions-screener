import assert from 'node:assert/strict';
import test from 'node:test';
import {
    parseCsvText,
    parseOfacAltStream,
    parseOfacPrimaryStream,
    parseUkFcdoStream,
    parseUnXmlText,
} from '../src/parsers.js';
import { normalizeName, scoreNames } from '../src/matcher.js';
import { buildQueryQueue, FREE_TIER_MAX_ENTITIES, runPipeline } from '../src/pipeline.js';

function makeStreamResponse(text, chunkSize = 17) {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(text);
    let offset = 0;
    const body = new ReadableStream({
        pull(controller) {
            if (offset >= bytes.length) {
                controller.close();
                return;
            }
            const end = Math.min(bytes.length, offset + chunkSize);
            controller.enqueue(bytes.slice(offset, end));
            offset = end;
        },
    });
    return {
        ok: true,
        status: 200,
        body,
        text: async () => text,
    };
}

const SAMPLE_SDN = [
    '36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
    '173,"ANGLO-CARIBBEAN CO., LTD.",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"a.k.a. ""AVIA IMPORT""; notes, with comma."',
    '\u001a',
].join('\r\n');

const SAMPLE_ALT = [
    '36,12,"aka","AERO-CARIBBEAN",-0- ',
    '173,57,"aka","AVIA IMPORT",-0- ',
    '\u001a',
].join('\r\n');

const SAMPLE_CONS = '15268,"BANK OF KUNLUN CO LTD",-0- ,"561-Related",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"SWIFT/BIC CKLBCNBJ"\r\n\u001a';
const SAMPLE_CONS_ALT = '15268,9001,"aka","KUNLUN BANKING GROUP",-0- \r\n\u001a';

const SAMPLE_UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST dateGenerated="2026-12-30T00:00:00Z">
  <INDIVIDUALS>
    <INDIVIDUAL>
      <DATAID>1001</DATAID>
      <FIRST_NAME>JOHN</FIRST_NAME>
      <SECOND_NAME>ALPHA</SECOND_NAME>
      <THIRD_NAME>BETA</THIRD_NAME>
      <UN_LIST_TYPE>DRC</UN_LIST_TYPE>
      <REFERENCE_NUMBER>CDi.901</REFERENCE_NUMBER>
      <LISTED_ON>2020-01-15</LISTED_ON>
      <COMMENTS1>Sample &amp; note for &quot;testing&quot;.</COMMENTS1>
      <INDIVIDUAL_ALIAS>
        <QUALITY>Good</QUALITY>
        <ALIAS_NAME>BETA, John Alpha</ALIAS_NAME>
      </INDIVIDUAL_ALIAS>
      <INDIVIDUAL_ALIAS>
        <QUALITY/>
        <ALIAS_NAME/>
      </INDIVIDUAL_ALIAS>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <DATAID>2002</DATAID>
      <FIRST_NAME>NORTH STAR TRADING</FIRST_NAME>
      <UN_LIST_TYPE>DPRK</UN_LIST_TYPE>
      <REFERENCE_NUMBER>KPe.902</REFERENCE_NUMBER>
      <LISTED_ON>2021-06-01</LISTED_ON>
      <COMMENTS1>Shell entity &lt;sample&gt;.</COMMENTS1>
      <ENTITY_ALIAS>
        <QUALITY>a.k.a.</QUALITY>
        <ALIAS_NAME>Star North Maritime</ALIAS_NAME>
      </ENTITY_ALIAS>
    </ENTITY>
  </ENTITIES>
</CONSOLIDATED_LIST>`;

const SAMPLE_UK_CSV = [
    'Report Date: 30-Dec-2026',
    'Last Updated,Unique ID,OFSI Group ID,UN Reference Number,Name 6,Name 1,Name 2,Name 3,Name 4,Name 5,Name type,Regime Name,Designation Type,Sanctions Imposed,Date Designated',
    '04/08/2026,UK0001,10001,UNe.001,"ORION SHIPPING, LTD",,,,,,Primary Name,"The Global Sanctions Regulations 2020",Entity,"Asset freeze, Trust services",01/02/2024',
    '04/08/2026,UK0001,10001,UNe.001,"ORION MARITIME GROUP",,,,,,AKA,"The Global Sanctions Regulations 2020",Entity,"Asset freeze",01/02/2024',
    '04/08/2026,UK0002,10002,,VALE,SAMUEL,THOMAS,,,,Primary Name,"The Global Sanctions Regulations 2020",Individual,"Asset freeze",12/03/2025',
].join('\r\n');

test('parseCsvText handles quoted fields, commas inside quotes, escaped quotes, CRLF, and EOF marker', () => {
    const rows = parseCsvText(SAMPLE_SDN);
    assert.equal(rows.length, 2);
    assert.equal(rows[0][0], '36');
    assert.equal(rows[0][1], 'AEROCARIBBEAN AIRLINES');
    assert.equal(rows[1][1], 'ANGLO-CARIBBEAN CO., LTD.');
    assert.equal(rows[1][11], 'a.k.a. "AVIA IMPORT"; notes, with comma.');
});

test('parseOfacAltStream and parseOfacPrimaryStream merge aliases across chunk boundaries', async () => {
    const altMap = await parseOfacAltStream(makeStreamResponse(SAMPLE_ALT, 11));
    const entries = await parseOfacPrimaryStream(makeStreamResponse(SAMPLE_SDN, 13), { list: 'ofac_sdn', altMap });
    assert.equal(entries.length, 2);
    assert.deepEqual(entries[0].aliases, ['AERO-CARIBBEAN']);
    assert.deepEqual(entries[0].programs, ['CUBA']);
    assert.deepEqual(entries[1].aliases, ['AVIA IMPORT']);
    assert.equal(entries[1].entryType, 'entity');
});

test('parseUnXmlText parses individuals, entities, aliases, and XML entities', () => {
    const entries = parseUnXmlText(SAMPLE_UN_XML);
    assert.equal(entries.length, 2);

    const ind = entries.find((e) => e.entryType === 'individual');
    assert.equal(ind.id, '1001');
    assert.equal(ind.name, 'JOHN ALPHA BETA');
    assert.deepEqual(ind.aliases, ['BETA, John Alpha']);
    assert.equal(ind.remarks, 'Sample & note for "testing".');

    const ent = entries.find((e) => e.entryType === 'entity');
    assert.equal(ent.id, '2002');
    assert.equal(ent.name, 'NORTH STAR TRADING');
    assert.deepEqual(ent.aliases, ['Star North Maritime']);
    assert.equal(ent.reference, 'KPe.902');
    assert.equal(ent.remarks, 'Shell entity <sample>.');
});

test('parseUkFcdoStream skips preamble line and collapses multi-row aliases by Unique ID', async () => {
    const entries = await parseUkFcdoStream(makeStreamResponse(SAMPLE_UK_CSV, 29));
    assert.equal(entries.length, 2);
    assert.equal(entries[0].id, 'UK0001');
    assert.equal(entries[0].name, 'ORION SHIPPING, LTD');
    assert.deepEqual(entries[0].aliases, ['ORION MARITIME GROUP']);
    assert.equal(entries[1].id, 'UK0002');
    assert.equal(entries[1].name, 'SAMUEL THOMAS VALE');
    assert.equal(entries[1].entryType, 'individual');
});

test('fuzzy and token matching handles exact, suffix stripping, reordering, typos, and rejects unrelated names', () => {
    assert.equal(normalizeName('Anglo-Caribbean Co., Ltd.').core, 'anglo caribbean');
    assert.equal(scoreNames('Aerocaribbean Airlines', 'AEROCARIBBEAN AIRLINES'), 100);
    assert.equal(scoreNames('John Alpha Beta', 'BETA, John Alpha'), 100);
    assert.equal(scoreNames('Bank of Kunlun', 'BANK OF KUNLUN CO LTD'), 100);
    assert.ok(scoreNames('Aerocaribean Airlines', 'AEROCARIBBEAN AIRLINES') >= 90);
    assert.ok(scoreNames('Acme Test Corp', 'AEROCARIBBEAN AIRLINES') < 50);
    assert.ok(scoreNames('Acme Test Corp', 'Acme Corp') < 80);
});

test('buildQueryQueue deduplicates normalized names and ignores blank entries', () => {
    const q = buildQueryQueue({
        names: ['  Aerocaribbean Airlines ', 'aerocaribbean airlines', '', '   ', 'Acme Test Corp'],
    });
    assert.equal(q.length, 2);
    assert.equal(q[0].query, 'Aerocaribbean Airlines');
    assert.equal(q[1].query, 'Acme Test Corp');
});

test('runPipeline exits with 0 rows, 0 fetches, and 0 charges on empty input', async () => {
    const charges = [];
    const results = [];
    const summary = await runPipeline(
        {},
        {
            fetchImpl: async () => {
                throw new Error('Should not download lists for empty input');
            },
            onResult: async (r) => results.push(r),
            onCharge: async (eventName, count) => {
                charges.push({ eventName, count });
                return { eventChargeLimitReached: false };
            },
        }
    );

    assert.equal(summary.totalRequested, 0);
    assert.equal(summary.totalProcessed, 0);
    assert.equal(results.length, 0);
    assert.equal(charges.length, 0);
    assert.equal(summary.charges['sanctions-check'], 0);
});

function createMockFetch(overrides = {}) {
    const hits = new Map();
    const fn = async (url) => {
        const u = String(url);
        hits.set(u, (hits.get(u) ?? 0) + 1);
        if (overrides[u]) return overrides[u]();
        if (u.includes('CONS_PRIM.CSV')) return makeStreamResponse(SAMPLE_CONS);
        if (u.includes('CONS_ALT.CSV')) return makeStreamResponse(SAMPLE_CONS_ALT);
        if (u.includes('SDN.CSV')) return makeStreamResponse(SAMPLE_SDN);
        if (u.includes('ALT.CSV')) return makeStreamResponse(SAMPLE_ALT);
        if (u.includes('consolidated.xml')) return makeStreamResponse(SAMPLE_UN_XML);
        if (u.includes('UK-Sanctions-List.csv')) return makeStreamResponse(SAMPLE_UK_CSV);
        return { ok: false, status: 404, text: async () => 'Not Found' };
    };
    fn.hits = hits;
    return fn;
}

test('runPipeline caches each list once and never falsely reports CLEAR on partial list failure', async () => {
    const mockFetch = createMockFetch({
        'https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv': () => ({
            ok: false,
            status: 500,
            text: async () => 'Upstream error',
        }),
    });

    const charges = [];
    const summary = await runPipeline(
        {
            names: ['Aerocaribbean Airlines', 'Acme Test Corp'],
            lists: ['ofac_sdn', 'ofac_non_sdn', 'un_consolidated', 'uk_fcdo'],
        },
        {
            fetchImpl: mockFetch,
            onCharge: async (eventName, count) => {
                charges.push({ eventName, count });
                return { eventChargeLimitReached: false };
            },
        }
    );

    assert.equal(mockFetch.hits.get('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV'), 1);
    assert.equal(mockFetch.hits.get('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV'), 1);
    assert.equal(mockFetch.hits.get('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV'), 1);
    assert.equal(mockFetch.hits.get('https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ALT.CSV'), 1);
    assert.equal(mockFetch.hits.get('https://scsanctions.un.org/resources/xml/en/consolidated.xml'), 1);

    assert.equal(summary.listStatus.ofac_sdn, 'ok');
    assert.equal(summary.listStatus.ofac_non_sdn, 'ok');
    assert.equal(summary.listStatus.un_consolidated, 'ok');
    assert.equal(summary.listStatus.uk_fcdo, 'error');
    assert.ok(summary.listErrors.uk_fcdo);
    assert.equal(summary.overallStatus, 'INCOMPLETE');

    const aero = summary.results.find((r) => r.query === 'Aerocaribbean Airlines');
    const acme = summary.results.find((r) => r.query === 'Acme Test Corp');

    assert.equal(aero.screeningStatus, 'MATCH');
    assert.ok(aero.hitCount >= 1);
    assert.equal(acme.screeningStatus, 'INCOMPLETE');
    assert.equal(acme.hitCount, 0);
    // MATCH is charged; INCOMPLETE is uncharged.
    assert.equal(charges.length, 1);
    assert.equal(summary.charges['sanctions-check'], 1);
});

test('runPipeline charges 0 when all selected lists fail to load', async () => {
    const mockFetch = async () => ({ ok: false, status: 503, text: async () => 'Down' });
    const charges = [];
    const summary = await runPipeline(
        {
            names: ['Acme Test Corp'],
            lists: ['un_consolidated'],
        },
        {
            fetchImpl: mockFetch,
            onCharge: async (eventName, count) => {
                charges.push({ eventName, count });
                return { eventChargeLimitReached: false };
            },
        }
    );

    assert.equal(summary.totalProcessed, 1);
    assert.equal(summary.results[0].screeningStatus, 'INCOMPLETE');
    assert.equal(summary.listStatus.un_consolidated, 'error');
    assert.equal(summary.listStatus.ofac_sdn, 'skipped');
    assert.equal(charges.length, 0);
    assert.equal(summary.charges['sanctions-check'], 0);
});

test('runPipeline reports CLEAR only when every selected list loads cleanly and finds no hit', async () => {
    const mockFetch = createMockFetch();
    const summary = await runPipeline(
        {
            names: ['Acme Test Corp'],
            lists: ['ofac_sdn', 'ofac_non_sdn', 'un_consolidated', 'uk_fcdo'],
        },
        { fetchImpl: mockFetch }
    );

    assert.equal(summary.overallStatus, 'OK');
    assert.equal(summary.results[0].screeningStatus, 'CLEAR');
    assert.equal(summary.results[0].hitCount, 0);
    assert.equal(summary.results[0].highestScore, null);
});

test('runPipeline marks ofac_sdn error when ALT.CSV fails while still catching primary hits', async () => {
    const mockFetch = createMockFetch({
        'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/ALT.CSV': () => ({
            ok: false,
            status: 500,
            text: async () => 'ALT down',
        }),
    });

    const charges = [];
    const summary = await runPipeline(
        {
            names: ['Aerocaribbean Airlines', 'Acme Test Corp'],
            lists: ['ofac_sdn'],
        },
        {
            fetchImpl: mockFetch,
            onCharge: async (eventName, count) => {
                charges.push({ eventName, count });
                return { eventChargeLimitReached: false };
            },
        }
    );

    assert.equal(summary.listStatus.ofac_sdn, 'error');
    assert.equal(summary.results[0].screeningStatus, 'MATCH');
    assert.equal(summary.results[1].screeningStatus, 'INCOMPLETE');
    assert.equal(charges.length, 0);
});

test('runPipeline enforces free-tier cap, paying maxEntities truncatedCount, and stops before pushing uncharged row on chargedCount=0', async () => {
    const mockFetch = createMockFetch();
    const freeSummary = await runPipeline(
        {
            names: ['Entity One', 'Entity Two', 'Entity Three', 'Entity Four', 'Entity Five', 'Entity Six', 'Entity Seven'],
            lists: ['ofac_sdn'],
        },
        {
            fetchImpl: mockFetch,
            isPayingUser: false,
        }
    );
    assert.equal(freeSummary.totalRequested, 7);
    assert.equal(freeSummary.totalProcessed, FREE_TIER_MAX_ENTITIES);
    assert.equal(freeSummary.truncatedCount, 2);

    const paidTruncated = await runPipeline(
        {
            names: ['One', 'Two', 'Three', 'Four'],
            lists: ['ofac_sdn'],
            maxEntities: 2,
        },
        {
            fetchImpl: mockFetch,
            isPayingUser: true,
        }
    );
    assert.equal(paidTruncated.totalProcessed, 2);
    assert.equal(paidTruncated.truncatedCount, 2);

    const limitedCharges = [];
    const pushedRows = [];
    const limitedSummary = await runPipeline(
        {
            names: ['Entity One', 'Entity Two', 'Entity Three', 'Entity Four'],
            lists: ['ofac_sdn'],
        },
        {
            fetchImpl: mockFetch,
            isPayingUser: true,
            onResult: async (r) => pushedRows.push(r),
            onCharge: async (eventName, count) => {
                limitedCharges.push({ eventName, count });
                if (limitedCharges.length >= 3) {
                    return { eventChargeLimitReached: true, chargedCount: 0 };
                }
                return { eventChargeLimitReached: false, chargedCount: 1 };
            },
        }
    );
    assert.equal(limitedSummary.stoppedEarly, true);
    assert.equal(limitedSummary.totalProcessed, 2);
    assert.equal(pushedRows.length, 2);
    assert.equal(limitedSummary.charges['sanctions-check'], 2);
});

test('normalizeName folds non-decomposing Latin characters using pure ASCII escapes', () => {
    assert.equal(normalizeName('\u0110\u0111 \u0141\u0142 \u00d8\u00f8 \u00df \u00c6\u00e6 \u0152\u0153').basic, 'dd ll oo ss aeae oeoe');
    assert.equal(scoreNames('Dordevic', '\u0110or\u0111evi\u0107'), 100);
    assert.equal(scoreNames('Strasse GmbH', 'Stra\u00dfe GmbH'), 100);
});

test('buildQueryQueue and runPipeline emit uncharged INCOMPLETE for non-Latin scripts without dropping them', async () => {
    const cyrillic = '\u0422\u0435\u0441\u0442 \u041a\u043e\u043c\u043f\u0430\u043d\u0438';
    const mockFetch = createMockFetch();
    const charges = [];
    const mixed = await runPipeline(
        {
            names: [cyrillic, 'Aerocaribbean Airlines'],
            lists: ['ofac_sdn'],
        },
        {
            fetchImpl: mockFetch,
            onCharge: async (eventName, count) => {
                charges.push({ eventName, count });
                return { eventChargeLimitReached: false, chargedCount: 1 };
            },
        }
    );

    assert.equal(mixed.totalRequested, 2);
    assert.equal(mixed.totalProcessed, 2);
    assert.equal(mixed.overallStatus, 'INCOMPLETE');
    const nonLatinRow = mixed.results.find((r) => r.query === cyrillic);
    assert.ok(nonLatinRow, 'Non-Latin query must not be dropped');
    assert.equal(nonLatinRow.screeningStatus, 'INCOMPLETE');
    assert.ok(nonLatinRow.listErrors._script);
    assert.equal(mixed.results.find((r) => r.query === 'Aerocaribbean Airlines').screeningStatus, 'MATCH');
    assert.equal(charges.length, 1);

    const onlyCyrillicCharges = [];
    const onlyCyrillic = await runPipeline(
        { names: [cyrillic], lists: ['ofac_sdn'] },
        {
            fetchImpl: async () => {
                throw new Error('Should skip downloads when all names are non-Latin');
            },
            onCharge: async () => {
                onlyCyrillicCharges.push(1);
                return { eventChargeLimitReached: false, chargedCount: 1 };
            },
        }
    );
    assert.equal(onlyCyrillic.totalIncomplete, 1);
    assert.equal(onlyCyrillic.allListsFailed, false);
    assert.equal(onlyCyrillicCharges.length, 0);
});

test('ofac_non_sdn merges CONS_ALT.CSV aliases and marks error when CONS_ALT.CSV fails', async () => {
    const okFetch = createMockFetch();
    const okSummary = await runPipeline(
        {
            names: ['Kunlun Banking Group'],
            lists: ['ofac_non_sdn'],
        },
        { fetchImpl: okFetch }
    );
    assert.equal(okSummary.listStatus.ofac_non_sdn, 'ok');
    assert.equal(okSummary.results[0].screeningStatus, 'MATCH');
    assert.equal(okSummary.results[0].matches[0].matchType, 'exact_alias');

    const failAltFetch = createMockFetch({
        'https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_ALT.CSV': () => ({
            ok: false,
            status: 500,
            text: async () => 'CONS_ALT down',
        }),
    });
    const failSummary = await runPipeline(
        {
            names: ['Acme Test Corp'],
            lists: ['ofac_non_sdn'],
        },
        { fetchImpl: failAltFetch }
    );
    assert.equal(failSummary.listStatus.ofac_non_sdn, 'error');
    assert.equal(failSummary.results[0].screeningStatus, 'INCOMPLETE');
    assert.equal(failSummary.charges['sanctions-check'], 0);
});

test('truncated CSV, truncated XML, and HTML 200 responses fail cleanly instead of reporting CLEAR', async () => {
    assert.throws(() => parseCsvText('36,"UNCLOSED FIELD'), /Truncated CSV/i);
    assert.deepEqual(parseCsvText('36,"CLOSED FIELD"'), [['36', 'CLOSED FIELD']]);
    assert.throws(() => parseUnXmlText('<CONSOLIDATED_LIST><ENTITIES></ENTITIES>'), /Truncated UN XML/i);

    const htmlFetch = createMockFetch({
        'https://scsanctions.un.org/resources/xml/en/consolidated.xml': () => ({
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
            text: async () => 'Upstream maintenance page',
        }),
    });
    const charges = [];
    const htmlSummary = await runPipeline(
        { names: ['Acme Test Corp'], lists: ['un_consolidated'] },
        {
            fetchImpl: htmlFetch,
            onCharge: async () => {
                charges.push(1);
                return { eventChargeLimitReached: false, chargedCount: 1 };
            },
        }
    );
    assert.equal(htmlSummary.listStatus.un_consolidated, 'error');
    assert.equal(htmlSummary.results[0].screeningStatus, 'INCOMPLETE');
    assert.equal(htmlSummary.allListsFailed, true);
    assert.equal(charges.length, 0);
});
