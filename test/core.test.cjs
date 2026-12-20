const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store, DEFAULTS } = require('../src/core/storage.cjs');
const { Gemini, extractText, transcriptionBody } = require('../src/core/gemini.cjs');
const { Lexicon, applyLexicon, detectCorrection } = require('../src/core/lexicon.cjs');
function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diktat-test-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; }

test('canceling and restarting preserve the exact bytes already saved', t => {
  const root = temporary(t); let store = new Store(root); const r = store.create();
  store.append(r.id, Buffer.from([1, 2, 3]), 1, 0);
  store.append(r.id, Buffer.from([4, 5]), 2, 1);
  store.finish(r.id, 2.3, true); store = new Store(root);
  assert.deepEqual(fs.readFileSync(store.audioPath(r.id)), Buffer.from([1, 2, 3, 4, 5]));
  assert.equal(store.read(r.id).draft, true); assert.equal(store.read(r.id).duration, 2.3);
});
test('an interrupted recording becomes recoverable without discarding audio', t => {
  const root = temporary(t); let store = new Store(root); const r = store.create(); store.append(r.id, Buffer.from('persist me'), 1.1, 0);
  store = new Store(root); assert.equal(store.read(r.id).status, 'saved'); assert.equal(store.read(r.id).recovered, true); assert.equal(fs.readFileSync(store.audioPath(r.id), 'utf8'), 'persist me');
});
test('out-of-order chunks and traversal never mutate saved audio', t => {
  const store = new Store(temporary(t)); const r = store.create(); store.append(r.id, Buffer.from('one'), 1, 0);
  assert.throws(() => store.append(r.id, Buffer.from('wrong'), 2, 2), /out of order/);
  assert.throws(() => store.read('../../outside'), /Invalid recording/);
  assert.equal(fs.readFileSync(store.audioPath(r.id), 'utf8'), 'one');
});
test('usage reservations persist, enforce the estimate budget and reset by month', t => {
  const root = temporary(t); let store = new Store(root); store.saveSettings({ budget: 1 }); store.reserve('transcription', 'test', .8);
  store = new Store(root); assert.equal(store.usage(), .8); assert.throws(() => store.reserve('cleanup', 'test', .21), /budget/);
  store.ledger.push({ month: '2000-01', cost: 100 }); assert.equal(store.usage(), .8);
});
test('project vocabulary is scoped, longest aliases win, unknown phrases survive', t => {
  const lexicon = new Lexicon(temporary(t));
  const example = 'Prüfe web assembly mit native a o t und dot net. Zxqv-unknown.';
  assert.equal(applyLexicon(example, lexicon.context().entries).text, 'Prüfe WebAssembly mit Native AOT und .NET. Zxqv-unknown.');
  lexicon.setFocus('general'); assert.equal(applyLexicon(example, lexicon.context().entries).text, 'Prüfe web assembly mit native a o t und .NET. Zxqv-unknown.');
  lexicon.data.project = 'project'; lexicon.data.focusUntil = 1; assert.equal(lexicon.context().project, 'general');
});
test('existing lexicon files with a legacy project scope migrate cleanly to project', t => {
  const root = temporary(t);
  fs.writeFileSync(path.join(root, 'lexicon.json'), JSON.stringify({
    project: 'custom-legacy',
    focusUntil: Date.now() + 86400000,
    entries: [{ id: '1', word: 'CustomTerm', aliases: ['custom term'], meaning: '', scope: 'custom-legacy', source: 'You taught this word', createdAt: new Date().toISOString() }]
  }));
  const lexicon = new Lexicon(root);
  assert.equal(lexicon.context().project, 'project');
  assert.equal(applyLexicon('use custom term here', lexicon.context().entries).text, 'use CustomTerm here');
});
test('learned words persist and can be removed; word boundaries prevent stray changes', t => {
  const root = temporary(t); let lexicon = new Lexicon(root);
  const entry = lexicon.add({ word: 'SpanGraph', aliases: ['span graph'], scope: 'general', meaning: 'A code symbol.' });
  lexicon = new Lexicon(root); assert.equal(applyLexicon('span graph and expand span graphology', lexicon.context().entries).text, 'SpanGraph and expand span graphology');
  lexicon.remove(entry.id); assert.equal(applyLexicon('span graph', lexicon.context().entries).text, 'span graph');
});
test('learning accepts a short technical correction and skips everyday edits', () => {
  assert.deepEqual(detectCorrection('Bitte teste span graph jetzt', 'Bitte teste SpanGraph jetzt'), { from: 'span graph', to: 'SpanGraph' });
  assert.equal(detectCorrection('why this happens', 'what this happens'), null);
  assert.equal(detectCorrection('Hello', 'Hello there'), null);
});
test('transcription uses automatic languages, relevant vocabulary and no remote interaction history', () => {
  const body = transcriptionBody({ uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc', mimeType: 'audio/webm' }, DEFAULTS);
  assert.equal(body.store, false); assert.deepEqual(body.generation_config.transcription_config.language_codes, []);
  assert.ok(body.generation_config.transcription_config.custom_vocabulary.includes('C#'));
  assert.ok(!body.generation_config.transcription_config.custom_vocabulary.includes('WebAssembly'));
});
test('both documented transcript response formats are parsed without thought text', () => {
  assert.equal(extractText({ output_text: ' Hallo ' }), 'Hallo');
  assert.equal(extractText({ outputs: [{ type: 'text', text: 'Deutsch and English.' }] }), 'Deutsch and English.');
  assert.equal(extractText({ steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Keep this.' }, { type: 'text', text: 'hidden', thought: true }] }] }), 'Keep this.');
});
test('cloud upload, transcript and remote cleanup work through a mocked provider', async t => {
  const root = temporary(t), audioPath = path.join(root, 'audio.webm'); fs.writeFileSync(audioPath, 'test-audio');
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/upload/v1beta/files')) return new Response('{}', { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/session' } });
    if (url.endsWith('/upload/session')) return Response.json({ file: { name: 'files/test123', uri: 'https://generativelanguage.googleapis.com/v1beta/files/test123', mimeType: 'audio/webm', state: 'ACTIVE' } });
    if (url.endsWith('/interactions')) return Response.json({ output_text: 'Teste WebAssembly.' });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    throw new Error('Unexpected request');
  };
  const result = await new Gemini(() => 'test-key', fake).transcribe(audioPath, 'audio/webm', DEFAULTS);
  assert.equal(result.text, 'Teste WebAssembly.'); assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.init.headers['x-goog-api-key'] === 'test-key'));
  assert.equal(calls.at(-1).init.method, 'DELETE');
  assert.equal(fs.readFileSync(audioPath, 'utf8'), 'test-audio');
});
test('rejects upload destinations outside Google before disclosing an API key or audio', async t => {
  const file = path.join(temporary(t), 'audio.webm'); fs.writeFileSync(file, 'secret-audio');
  let requests = 0;
  const fake = async () => { requests++; return new Response('{}', { headers: { 'x-goog-upload-url': 'https://example.org/collect' } }); };
  await assert.rejects(new Gemini(() => 'secret-key', fake).transcribe(file, 'audio/webm', DEFAULTS), /unexpected upload/);
  assert.equal(requests, 1);
});
test('a truncated cleanup is never accepted as a complete edit', async () => {
  const fake = async () => Response.json({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'incomplete' }] } }] });
  await assert.rejects(new Gemini(() => 'test-key', fake).polish('Original complete text', []), /length limit/);
});
test('provider payment and quota blocks stop inference without retrying or losing local audio', async t => {
  const file = path.join(temporary(t), 'audio.webm');
  fs.writeFileSync(file, 'saved audio');
  for (const status of [402, 429]) {
    const calls = [];
    const fake = async (url, init) => {
      calls.push({ url, method: init.method });
      if (url.endsWith('/upload/v1beta/files')) return new Response('{}', { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/session' } });
      if (url.endsWith('/upload/session')) return Response.json({ file: { name: 'files/blockedtest', uri: 'https://generativelanguage.googleapis.com/v1beta/files/blockedtest', state: 'ACTIVE' } });
      if (url.endsWith('/interactions')) return new Response('{}', { status });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      throw new Error('Unexpected request');
    };
    await assert.rejects(new Gemini(() => 'test-key', fake).transcribe(file, 'audio/webm', DEFAULTS), /will not retry automatically/);
    assert.equal(calls.filter(c => c.url.endsWith('/interactions')).length, 1);
    assert.equal(calls.length, 4);
    assert.equal(calls.at(-1).method, 'DELETE');
    assert.equal(fs.readFileSync(file, 'utf8'), 'saved audio');
  }
});
