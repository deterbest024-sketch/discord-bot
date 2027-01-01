const { setTimeout: sleep } = require('node:timers/promises');

async function drainRound({ publishBatch, signal, onBatch = () => {}, wait = sleep, maxBatches = 4, delayMs = 120000 }) {
  const attempted = new Set();
  let posted = 0;
  for (let batch = 0; batch < maxBatches && !signal?.aborted; batch++) {
    const result = await publishBatch(attempted);
    if (!result.attempted.length) break;
    for (const id of result.attempted) attempted.add(id);
    posted += result.added;
    await onBatch(result);
    if (batch + 1 < maxBatches) await wait(delayMs, undefined, { signal });
  }
  return { posted, attempted: attempted.size };
}
module.exports = { drainRound };
