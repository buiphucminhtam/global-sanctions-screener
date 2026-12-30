const LEGAL_SUFFIX_RE = /\b(?:incorporated|inc|corp|corporation|ltd|limited|llc|plc|lp|llp|co|company|holdings|holding|group|ag|sa|sarl|sas|nv|bv|gmbh|srl|spa|jsc|ojsc|pjsc|pte|pty|fzco|fze)\b/g;

const LATIN_FOLD_MAP = {
    '\u0110': 'D',
    '\u0111': 'd',
    '\u0141': 'L',
    '\u0142': 'l',
    '\u00d8': 'O',
    '\u00f8': 'o',
    '\u00df': 'ss',
    '\u1e9e': 'SS',
    '\u00c6': 'AE',
    '\u00e6': 'ae',
    '\u0152': 'OE',
    '\u0153': 'oe',
};

const LATIN_FOLD_RE = /[\u0110\u0111\u0141\u0142\u00d8\u00f8\u00df\u1e9e\u00c6\u00e6\u0152\u0153]/g;

export function stripDiacritics(value) {
    return String(value ?? '')
        .replace(LATIN_FOLD_RE, (ch) => LATIN_FOLD_MAP[ch] ?? ch)
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '');
}

export function cleanBasicName(value) {
    return stripDiacritics(value)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function normalizeName(value) {
    const basic = cleanBasicName(value);
    if (!basic) {
        return { basic: '', core: '', sortedBasic: '', sortedCore: '', compact: '', tokens: [] };
    }

    const stripped = basic.replace(LEGAL_SUFFIX_RE, ' ').replace(/\s+/g, ' ').trim();
    const core = stripped || basic;
    const basicTokens = basic.split(' ').filter(Boolean);
    const coreTokens = core.split(' ').filter(Boolean);

    return {
        basic,
        core,
        sortedBasic: [...basicTokens].sort().join(' '),
        sortedCore: [...coreTokens].sort().join(' '),
        compact: core.replace(/\s+/g, ''),
        tokens: coreTokens,
    };
}

export function levenshteinDistance(a, b) {
    if (a === b) return 0;
    const la = a.length;
    const lb = b.length;
    if (la === 0) return lb;
    if (lb === 0) return la;

    const prev = new Array(lb + 1);
    const curr = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;

    for (let i = 1; i <= la; i++) {
        curr[0] = i;
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= lb; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            const ins = curr[j - 1] + 1;
            const del = prev[j] + 1;
            const sub = prev[j - 1] + cost;
            curr[j] = ins < del ? (ins < sub ? ins : sub) : (del < sub ? del : sub);
        }
        for (let j = 0; j <= lb; j++) prev[j] = curr[j];
    }

    return prev[lb];
}

export function similarityRatio(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 100;
    const maxLen = Math.max(a.length, b.length);
    const dist = levenshteinDistance(a, b);
    return Math.round(((maxLen - dist) / maxLen) * 100);
}

function tokenF1Score(qTokens, cTokens) {
    if (qTokens.length === 0 || cTokens.length === 0) return 0;

    const qLenTotal = qTokens.reduce((sum, t) => sum + t.length, 0);
    const cLenTotal = cTokens.reduce((sum, t) => sum + t.length, 0);
    if (qLenTotal === 0 || cLenTotal === 0) return 0;

    const used = new Array(cTokens.length).fill(false);
    let matchedWeight = 0;

    for (const qt of qTokens) {
        let bestIdx = -1;
        let bestSim = 0;
        for (let j = 0; j < cTokens.length; j++) {
            if (used[j]) continue;
            const ct = cTokens[j];
            if (qt === ct) {
                bestIdx = j;
                bestSim = 1;
                break;
            }
            if (Math.min(qt.length, ct.length) >= 4 && Math.abs(qt.length - ct.length) <= 2) {
                const ratio = similarityRatio(qt, ct) / 100;
                if (ratio >= 0.82 && ratio > bestSim) {
                    bestSim = ratio;
                    bestIdx = j;
                }
            }
        }
        if (bestIdx !== -1) {
            used[bestIdx] = true;
            const avgLen = (qt.length + cTokens[bestIdx].length) / 2;
            matchedWeight += avgLen * bestSim;
        }
    }

    if (matchedWeight === 0) return 0;
    return Math.round((2 * matchedWeight * 100) / (qLenTotal + cLenTotal));
}

function couldMatchFast(queryNorm, candNorm) {
    if (!candNorm.basic) return false;
    if (queryNorm.basic === candNorm.basic || queryNorm.core === candNorm.core) return true;
    if (queryNorm.compact.length >= 5 && queryNorm.compact === candNorm.compact) return true;

    const minQueryLen = queryNorm.core.length;
    if (minQueryLen <= 5) {
        return Math.abs(candNorm.core.length - minQueryLen) <= 2;
    }

    // Fast length-bounded prefix or shared-token filter to keep full-list screening fast.
    for (let i = 0; i < queryNorm.tokens.length; i++) {
        const qt = queryNorm.tokens[i];
        const prefix = qt.slice(0, 3);
        for (let j = 0; j < candNorm.tokens.length; j++) {
            const ct = candNorm.tokens[j];
            if (qt === ct) return true;
            if (prefix.length === 3 && ct.startsWith(prefix)) return true;
            if (ct.length >= 3 && qt.startsWith(ct.slice(0, 3))) return true;
        }
    }

    if (Math.abs(queryNorm.compact.length - candNorm.compact.length) <= 3) {
        const qp = queryNorm.compact.slice(0, 3);
        if (qp.length === 3 && candNorm.compact.includes(qp)) return true;
    }

    return false;
}

export function scoreNormalizedNames(queryNorm, candNorm) {
    if (!queryNorm.basic || !candNorm.basic) return 0;
    if (queryNorm.basic === candNorm.basic || queryNorm.core === candNorm.core) return 100;
    if (queryNorm.sortedBasic === candNorm.sortedBasic || queryNorm.sortedCore === candNorm.sortedCore) return 100;
    if (queryNorm.compact.length >= 5 && queryNorm.compact === candNorm.compact) return 100;

    if (!couldMatchFast(queryNorm, candNorm)) return 0;

    const candidates = [
        similarityRatio(queryNorm.basic, candNorm.basic),
        similarityRatio(queryNorm.core, candNorm.core),
        similarityRatio(queryNorm.sortedBasic, candNorm.sortedBasic),
        similarityRatio(queryNorm.sortedCore, candNorm.sortedCore),
        similarityRatio(queryNorm.compact, candNorm.compact),
        tokenF1Score(queryNorm.tokens, candNorm.tokens),
    ];

    return Math.max(...candidates);
}

export function scoreNames(query, candidate) {
    return scoreNormalizedNames(normalizeName(query), normalizeName(candidate));
}

export function prepareEntryIndex(entry) {
    const primaryNorm = normalizeName(entry.name);
    const aliasNorms = (entry.aliases ?? []).map((alias) => ({
        raw: alias,
        norm: normalizeName(alias),
    }));
    return {
        entry,
        primaryNorm,
        aliasNorms,
    };
}

export function matchEntry(queryNorm, indexed) {
    let bestScore = scoreNormalizedNames(queryNorm, indexed.primaryNorm);
    let matchedName = indexed.entry.name;
    let isAlias = false;

    for (let i = 0; i < indexed.aliasNorms.length; i++) {
        const aliasObj = indexed.aliasNorms[i];
        const aliasScore = scoreNormalizedNames(queryNorm, aliasObj.norm);
        if (aliasScore > bestScore) {
            bestScore = aliasScore;
            matchedName = aliasObj.raw;
            isAlias = true;
        }
        if (bestScore === 100 && !isAlias) break;
    }

    if (bestScore === 0) return null;

    let matchType;
    if (bestScore === 100) {
        matchType = isAlias ? 'exact_alias' : 'exact';
    } else {
        matchType = isAlias ? 'fuzzy_alias' : 'fuzzy';
    }

    return {
        score: bestScore,
        matchedName,
        matchType,
        isAlias,
    };
}

export function screenQueryAgainstIndex(query, listIndices, options = {}) {
    const {
        minMatchScore = 80,
        maxMatchesPerEntity = 5,
    } = options;

    const queryNorm = normalizeName(query);
    if (!queryNorm.basic) return [];

    const hits = [];
    for (const index of listIndices) {
        for (let i = 0; i < index.length; i++) {
            const indexed = index[i];
            const res = matchEntry(queryNorm, indexed);
            if (!res || res.score < minMatchScore) continue;

            const e = indexed.entry;
            hits.push({
                list: e.list,
                entryId: e.id,
                reference: e.reference,
                name: e.name,
                matchedName: res.matchedName,
                matchType: res.matchType,
                score: res.score,
                entryType: e.entryType,
                programs: e.programs,
                listedOn: e.listedOn,
                aliases: e.aliases.slice(0, 10),
                remarks: e.remarks,
            });
        }
    }

    hits.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const aExact = a.matchType === 'exact' ? 1 : 0;
        const bExact = b.matchType === 'exact' ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
        if (a.list !== b.list) return a.list.localeCompare(b.list);
        return a.name.localeCompare(b.name);
    });

    return hits.slice(0, maxMatchesPerEntity);
}
