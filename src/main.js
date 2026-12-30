import { Actor, log } from 'apify';
import { runPipeline } from './pipeline.js';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const isAtHome = typeof Actor.isAtHome === 'function' ? Actor.isAtHome() : false;
const isPayingUser = isAtHome
    ? process.env.APIFY_USER_IS_PAYING === '1'
    : process.env.APIFY_USER_IS_PAYING !== '0';

const safeCharge = async (eventName, count) => {
    if (isAtHome) {
        return await Actor.charge({ eventName, count });
    }
    try {
        if (typeof Actor.charge === 'function') {
            return await Actor.charge({ eventName, count });
        }
    } catch (err) {
        log.warning(`Charge skipped locally for ${eventName}: ${err.message}`);
    }
    return { eventChargeLimitReached: false, chargedCount: 0 };
};

const summary = await runPipeline(input, {
    isPayingUser,
    log,
    onResult: async (record) => {
        await Actor.pushData(record);
    },
    onCharge: safeCharge,
});

await Actor.setValue('SUMMARY', {
    totalRequested: summary.totalRequested,
    totalProcessed: summary.totalProcessed,
    truncatedCount: summary.truncatedCount,
    totalMatched: summary.totalMatched,
    totalClear: summary.totalClear,
    totalIncomplete: summary.totalIncomplete,
    allListsFailed: summary.allListsFailed,
    overallStatus: summary.overallStatus,
    listCounts: summary.listCounts,
    listStatus: summary.listStatus,
    listErrors: summary.listErrors,
    charges: summary.charges,
    stoppedEarly: summary.stoppedEarly,
    completedAt: new Date().toISOString(),
});

const statusParts = [];
if (summary.truncatedCount > 0) statusParts.push(`truncated ${summary.truncatedCount} name(s)`);
if (summary.overallStatus === 'INCOMPLETE') {
    const failedLists = Object.entries(summary.listStatus)
        .filter(([, st]) => st === 'error')
        .map(([id]) => id);
    if (failedLists.length > 0) statusParts.push(`list error(s): ${failedLists.join(', ')}`);
    else if (summary.totalIncomplete > 0) statusParts.push(`${summary.totalIncomplete} incomplete result(s)`);
}
if (summary.stoppedEarly) statusParts.push('stopped early at charge limit');

log.info(
    `Completed: processed=${summary.totalProcessed}, truncated=${summary.truncatedCount}, matched=${summary.totalMatched}, clear=${summary.totalClear}, incomplete=${summary.totalIncomplete}, status=${summary.overallStatus}, charges=${JSON.stringify(summary.charges)}`
);

if (summary.allListsFailed && typeof Actor.fail === 'function') {
    await Actor.fail(`All selected sanctions lists failed to load (${Object.keys(summary.listErrors).join(', ')}).`);
} else if (statusParts.length > 0 && typeof Actor.setStatusMessage === 'function') {
    await Actor.setStatusMessage(`Completed with warnings: ${statusParts.join('; ')}.`);
}

await Actor.exit();
