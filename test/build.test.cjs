const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const buildScript = path.join(repoRoot, 'scripts', 'build-app.py');

test('scripts/build-app.py RUNTIME_ENTRIES covers runtime trees and excludes dev/git artifacts', () => {
  const source = fs.readFileSync(buildScript, 'utf8');
  const match = source.match(/RUNTIME_ENTRIES\s*=\s*\(([\s\S]*?)\)/);
  assert.ok(match, 'RUNTIME_ENTRIES tuple not found in scripts/build-app.py');
  const listed = [...match[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort();

  assert.deepEqual(listed, ['assets', 'package.json', 'src']);
  for (const entry of listed) {
    assert.ok(fs.existsSync(path.join(repoRoot, entry)), `Missing runtime entry: ${entry}`);
  }
  for (const excluded of ['.git', '.github', 'test', 'scripts', 'README.md', 'LICENSE', 'bun.lock']) {
    assert.ok(!listed.includes(excluded), `Unexpected non-runtime entry in RUNTIME_ENTRIES: ${excluded}`);
  }

  // No loose runtime source files left in the repository root.
  const rootRuntimeFiles = fs.readdirSync(repoRoot).filter(name => /\.(cjs|js|html|css|pcm|wav)$/.test(name));
  assert.deepEqual(rootRuntimeFiles, []);
});

test('scripts/build-app.py refuses to overwrite an existing output without --force and rejects invalid runtime bundles', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diktat-build-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeRuntime = path.join(tmp, 'Fake.app');
  fs.mkdirSync(path.join(fakeRuntime, 'Contents/MacOS'), { recursive: true });
  const existingOut = path.join(tmp, 'Existing.app');
  fs.mkdirSync(existingOut, { recursive: true });

  assert.throws(
    () => execFileSync('python3', [buildScript, '--runtime-app', fakeRuntime, '--output', existingOut], { stdio: 'pipe' }),
    /Expected an Electron \.app bundle/,
  );

  fs.writeFileSync(path.join(fakeRuntime, 'Contents/MacOS/Electron'), '');
  assert.throws(
    () => execFileSync('python3', [buildScript, '--runtime-app', fakeRuntime, '--output', existingOut], { stdio: 'pipe' }),
    /Output exists/,
  );
});
