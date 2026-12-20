const test = require('node:test');
const assert = require('node:assert/strict');
const { validGeminiKey } = require('../src/core/credentials.cjs');
test('only the expected ASCII API key format is admitted to the connection flow', () => {
  assert.equal(validGeminiKey('AIza' + 'a'.repeat(35)), true);
  for (const invalid of ['', null, 'random string', 'AI\ufffda'+'a'.repeat(35), 'AIza'+'a'.repeat(35)+'\r\nExtra: field']) assert.equal(validGeminiKey(invalid), false);
});
