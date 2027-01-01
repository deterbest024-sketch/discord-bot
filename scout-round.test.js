const test = require('node:test');
const assert = require('node:assert/strict');
const { drainRound } = require('./scout-round');

test('publishes multiple batches and skips attempted games', async () => {
  const games = Array.from({ length: 12 }, (_, i) => i + 1);
  let waits = 0, batches = 0;
  const result = await drainRound({
    publishBatch: async skipped => {
      const attempted = games.filter(id => !skipped.has(id)).slice(0, 5);
      return { attempted, added: attempted.filter(id => id !== 2).length };
    },
    onBatch: () => { batches++; },
    wait: async ms => { assert.equal(ms, 120000); waits++; }
  });
  assert.deepEqual(result, { posted: 11, attempted: 12 });
  assert.equal(batches, 3);
  assert.equal(waits, 3);
});

test('caps each round and stops when aborted', async () => {
  const controller = new AbortController();
  let batches = 0;
  const result = await drainRound({ signal: controller.signal, maxBatches: 2,
    publishBatch: async () => ({ attempted: [++batches], added: 1 }),
    wait: async () => controller.abort() });
  assert.equal(batches, 1);
  assert.equal(result.posted, 1);
});
