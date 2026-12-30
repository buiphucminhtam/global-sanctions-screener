# Global Sanctions Screener (OFAC SDN, Non-SDN, UN & UK FCDO)

Screen companies and individuals in **one API or MCP tool call** against **four official government sanctions lists**. This pure-HTTP Node.js Apify Actor downloads each selected list once per run using memory-safe streaming parsers (`128-512 MB`), caches normalized records in memory, and returns deterministic match scores, aliases, programs, list health status, and official source citations.

No headless browser overhead. No proxy costs. Zero `sanctions-check` charges on empty input or when all selected lists fail to load (Apify's `$0.00005` actor-start fee applies per run).

## Official Sanctions Lists Covered

1. **U.S. OFAC SDN List (`ofac_sdn`)** - `SDN.CSV` merged with `ALT.CSV` alias records from `sanctionslistservice.ofac.treas.gov`.
2. **U.S. OFAC Non-SDN Consolidated List (`ofac_non_sdn`)** - `CONS_PRIM.CSV` merged with `CONS_ALT.CSV` alias records from `sanctionslistservice.ofac.treas.gov`.
3. **UN Security Council Consolidated List (`un_consolidated`)** - `consolidated.xml` (individuals and entities, including aliases) from `scsanctions.un.org`.
4. **UK FCDO Sanctions List (`uk_fcdo`)** - `UK-Sanctions-List.csv` streamed and collapsed by `Unique ID` to preserve aliases without inflating memory usage, from `sanctionslist.fcdo.gov.uk`.

Each selected list is fetched **once per run**, regardless of how many names you screen.

## Fail-Safe KYB Screening Status

Every output item carries `screeningStatus`, `listStatus`, and `listErrors`:

- `MATCH`: One or more candidate hits met `minMatchScore` (even if another selected list failed; check `listStatus` and `listErrors` for full coverage details).
- `CLEAR`: Zero hits found AND every selected list downloaded and parsed cleanly with non-zero records.
- `INCOMPLETE`: Zero hits found AND at least one selected list failed to download or parse (including when OFAC `ALT.CSV` alias enrichment fails). The Actor never falsely reports `CLEAR` when a selected list errored.

The run-level `SUMMARY` key-value store record also reports `overallStatus` (`OK` or `INCOMPLETE`), `listCounts`, `listStatus`, `listErrors`, and `charges`.

## Transparent Pay-Per-Event Pricing

| Event | Price (USD) | When Charged |
| :--- | :--- | :--- |
| `apify-actor-start` | `$0.00005` | Once per run start (minimum 1 event per GB of memory, default `0.125-0.5 GB`) |
| `sanctions-check` (Primary) | `$0.015` | Once per unique name returning a `MATCH` or `CLEAR` result. Zero charge on empty input, non-Latin unsupported scripts, or `INCOMPLETE` results when any selected list failed to load. |

## Copy-Paste Input Example

```json
{
  "names": [
    "Aerocaribbean Airlines",
    "Acme Test Corp"
  ],
  "lists": [
    "ofac_sdn",
    "ofac_non_sdn",
    "un_consolidated",
    "uk_fcdo"
  ],
  "minMatchScore": 80,
  "maxMatchesPerEntity": 5,
  "maxEntities": 25
}
```

Duplicate names (after case, punctuation, diacritic, and whitespace normalization) are removed automatically before screening and billing.

## Real Live Sample Output (`Aerocaribbean Airlines`)

```json
{
  "query": "Aerocaribbean Airlines",
  "normalizedQuery": "aerocaribbean airlines",
  "screeningStatus": "MATCH",
  "hitCount": 1,
  "highestScore": 100,
  "listsChecked": [
    "ofac_sdn",
    "ofac_non_sdn",
    "un_consolidated",
    "uk_fcdo"
  ],
  "listStatus": {
    "ofac_sdn": "ok",
    "ofac_non_sdn": "ok",
    "un_consolidated": "ok",
    "uk_fcdo": "ok"
  },
  "listErrors": {},
  "matches": [
    {
      "list": "ofac_sdn",
      "entryId": "36",
      "reference": "36",
      "name": "AEROCARIBBEAN AIRLINES",
      "matchedName": "AEROCARIBBEAN AIRLINES",
      "matchType": "exact",
      "score": 100,
      "entryType": "entity",
      "programs": [
        "CUBA"
      ],
      "listedOn": null,
      "aliases": [
        "AERO-CARIBBEAN"
      ],
      "remarks": null
    }
  ],
  "citations": [
    {
      "list": "ofac_sdn",
      "url": "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.CSV",
      "recordCount": 19635,
      "status": "ok"
    },
    {
      "list": "ofac_non_sdn",
      "url": "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/CONS_PRIM.CSV",
      "recordCount": 486,
      "status": "ok"
    },
    {
      "list": "un_consolidated",
      "url": "https://scsanctions.un.org/resources/xml/en/consolidated.xml",
      "recordCount": 1008,
      "status": "ok"
    },
    {
      "list": "uk_fcdo",
      "url": "https://sanctionslist.fcdo.gov.uk/docs/UK-Sanctions-List.csv",
      "recordCount": 6478,
      "status": "ok"
    }
  ],
  "fetchedAt": "2026-12-30T16:26:16.627Z"
}
```

## AI Agent & MCP Usage

This Actor runs with **Limited permissions**, zero browser overhead (`128-512 MB`), and deterministic JSON output ready for autonomous workflows, n8n, Make, Claude, ChatGPT, or the Apify MCP Server.

- Pass `names` and select only the `lists` required for faster runs when screening against a single jurisdiction (for example, `["ofac_sdn", "uk_fcdo"]`).
- Always inspect `screeningStatus` and `listStatus` before treating an empty `matches` array as cleared.
- Every record includes official `citations` URLs, `recordCount`, and an ISO `fetchedAt` timestamp so downstream agents and reviewers can audit results directly.

## Matching Method

- Normalizes case, punctuation, diacritics, and common corporate legal suffixes (`Inc`, `Corp`, `Ltd`, `LLC`, `PLC`, `GmbH`, `SA`, and similar).
- Evaluates exact match, compact match (ignoring spaces), token-sorted edit similarity (handles `LAST, First` name order), direct Levenshtein similarity, and length-weighted token F1 matching across primary names and aliases.
- Reports `matchType` as `exact`, `exact_alias`, `fuzzy`, or `fuzzy_alias`.

## Free-Plan Handling

Apify Free-plan runs are capped cleanly at **5 unique names per run** with a warning log message and `truncatedCount` in `SUMMARY`. Paid plans can screen up to `500` unique names per run. If all selected lists fail to load on searchable input, the run writes `SUMMARY` and exits failed so monitoring and MCP clients never mistake an outage for a clean screen.

## Legal Disclaimer

This Actor provides automated public-list string matching for research, workflow triage, and software integration only. Automated sanctions screening is **not** legal, financial, or regulatory compliance advice, and does not replace qualified compliance review, secondary identifier verification (DOB, nationality, address, vessel/IMO, or registration number), or official government portals. Always verify potential hits and coverage status directly against the cited official government sources.

## Apify MCP Server Config

```json
{
  "mcpServers": {
    "apify": {
      "url": "https://mcp.apify.com/?actors=straightforward_quicklime_xfp/global-sanctions-screener",
      "headers": {
        "Authorization": "Bearer YOUR_APIFY_TOKEN"
      }
    }
  }
}
```

## Related B2B Compliance & Intelligence Actors

| Actor | Best For | Primary Price |
| :--- | :--- | :--- |
| [B2B Entity & Counterparty Intelligence](https://apify.com/straightforward_quicklime_xfp/b2b-entity-intel) | GLEIF LEI + SEC EDGAR + USAspending + OpenFDA KYB dossier | `$0.025` / entity |
| [Global Sanctions Screener](https://apify.com/straightforward_quicklime_xfp/global-sanctions-screener) | OFAC SDN, Non-SDN, UN & UK FCDO watchlist screening | `$0.015` / check |
| [US Bank Risk & Failure Intelligence](https://apify.com/straightforward_quicklime_xfp/us-bank-risk-intel) | FDIC BankFind financials, failures, GLEIF & SEC holding-co checks | `$0.02` / bank |
| [EU, UK & US Public Tenders & Federal Contracts](https://apify.com/straightforward_quicklime_xfp/eu-us-tender-intel) | EU TED v3, UK OCDS 1.1 & US federal procurement search | `$0.005` / record |
| [SEC Form D Fundraising & Form 4 Insider Leads](https://apify.com/straightforward_quicklime_xfp/sec-form-d-leads) | Live private-placement fundraising & insider transaction leads | `$0.01` / lead |
