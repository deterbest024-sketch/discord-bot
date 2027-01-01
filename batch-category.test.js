const test = require('node:test');
const assert = require('node:assert/strict');
const { batchCategory } = require('./batch-category');

test('groups by topic and estimated potential', () => {
  assert.deepEqual(batchCategory({ name: 'Pet Factory Simulator', score: 90 }),
    { topic: 'simulator', potential: 'high', key: 'simulator:high' });
  assert.equal(batchCategory({ name: 'Haunted Obby', score: 84 }).key, 'horror:medium');
  assert.equal(batchCategory({ name: 'Tree Tycoon', score: 69 }).key, 'tycoon:low');
  assert.equal(batchCategory({ name: 'Unknown', score: 70 }).key, 'other:medium');
  assert.equal(batchCategory({ name: 'Unknown', score: 85 }).potential, 'high');
});
