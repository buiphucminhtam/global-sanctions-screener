import assert from 'node:assert/strict';
import test from 'node:test';
import { runPipeline } from '../src/pipeline.js';

test('live smoke test downloads OFAC SDN list and matches Aerocaribbean Airlines', async () => {
    const charges = [];
    const summary = await runPipeline(
        {
            names: ['Aerocaribbean Airlines', 'Zzzyyyxxx Unlisted Test Co 98765'],
            lists: ['ofac_sdn'],
            minMatchScore: 80,
            maxMatchesPerEntity: 5,
            maxEntities: 5,
        },
        {
            onCharge: async (eventName, count) => {
                charges.push({ eventName, count });
                return { eventChargeLimitReached: false };
            },
        }
    );

    assert.equal(summary.listStatus.ofac_sdn, 'ok');
    assert.ok(summary.listCounts.ofac_sdn > 1000, `Expected >1000 OFAC SDN rows, got ${summary.listCounts.ofac_sdn}`);
    assert.equal(summary.overallStatus, 'OK');
    assert.equal(summary.totalProcessed, 2);

    const aero = summary.results.find((r) => r.query === 'Aerocaribbean Airlines');
    assert.ok(aero, 'Aerocaribbean Airlines result missing');
    assert.equal(aero.screeningStatus, 'MATCH');
    assert.ok(aero.hitCount >= 1);
    assert.equal(aero.highestScore, 100);
    assert.ok(aero.matches[0].aliases.some((a) => a.toUpperCase().includes('AERO-CARIBBEAN')));

    const clear = summary.results.find((r) => r.query === 'Zzzyyyxxx Unlisted Test Co 98765');
    assert.ok(clear, 'Clear control result missing');
    assert.equal(clear.screeningStatus, 'CLEAR');
    assert.equal(clear.hitCount, 0);

    assert.equal(charges.length, 2);
    assert.equal(summary.charges['sanctions-check'], 2);
});
