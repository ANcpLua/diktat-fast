const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');

test('build-app.py APP_FILES covers every root runtime file and excludes dev/git artifacts', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'build-app.py'), 'utf8');
  const match = source.match(/APP_FILES\s*=\s*\(([\s\S]*?)\)/);
  assert.ok(match, 'APP_FILES tuple not found in build-app.py');
  const listed = [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort();

  const expected = fs.readdirSync(repoRoot)
    .filter(name => /\.(cjs|js|html|css)$/.test(name) || ['package.json', 'connection-test.json', 'connection-test.pcm', 'connection-test.wav'].includes(name))
    .sort();

  assert.deepEqual(listed, expected);
  for (const excluded of ['.git', '.github', 'test', 'build-app.py', 'README.md', 'LICENSE', 'bun.lock']) {
    assert.ok(!listed.includes(excluded), `Unexpected non-runtime entry in APP_FILES: ${excluded}`);
  }
});

test('build-app.py refuses to overwrite an existing output without --force and rejects invalid runtime bundles', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diktat-build-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeRuntime = path.join(tmp, 'Fake.app');
  fs.mkdirSync(path.join(fakeRuntime, 'Contents/MacOS'), { recursive: true });
  const existingOut = path.join(tmp, 'Existing.app');
  fs.mkdirSync(existingOut, { recursive: true });

  assert.throws(
    () => execFileSync('python3', [path.join(repoRoot, 'build-app.py'), '--runtime-app', fakeRuntime, '--output', existingOut], { stdio: 'pipe' }),
    /Expected an Electron \.app bundle/
  );

  fs.writeFileSync(path.join(fakeRuntime, 'Contents/MacOS/Electron'), '');
  assert.throws(
    () => execFileSync('python3', [path.join(repoRoot, 'build-app.py'), '--runtime-app', fakeRuntime, '--output', existingOut], { stdio: 'pipe' }),
    /Output exists/
  );
});
