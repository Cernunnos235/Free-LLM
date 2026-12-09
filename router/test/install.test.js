// The one-line installer (install/install.sh). It is what people actually run with
// `curl … | sh`, so it is worth a real test: it must check what it downloads, refuse an
// archive that could write outside its folder, and never leave the user without a copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/archive.js';

const INSTALLER = fileURLToPath(new URL('../install/install.sh', import.meta.url));
const missing = ['sh', 'tar', 'curl'].find((c) => spawnSync('sh', ['-c', `command -v ${c}`]).status !== 0);
const skip = process.platform === 'win32' ? 'install.sh is POSIX only' : missing ? `needs ${missing}` : false;

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'free-llm-install-'));
const STUB = `const cmd = process.argv[2];
if (cmd === 'version') console.log('9.9.9');
else if (cmd === 'status') console.log('router not running');
else console.log('stub ' + cmd);
`;

/** A release archive as npm packs it: a top-level `package/` folder. */
function release(name, version = '9.9.9') {
  const src = path.join(ROOT, `src-${name}`);
  fs.mkdirSync(path.join(src, 'package', 'router', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(src, 'package', 'package.json'), JSON.stringify({ name: 'free-llm', version }));
  fs.writeFileSync(path.join(src, 'package', 'router', 'bin', 'free-llm.js'), STUB);
  const tgz = path.join(ROOT, `${name}.tgz`);
  const r = spawnSync('tar', ['czf', tgz, '-C', src, 'package'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return tgz;
}

const sidecar = (tgz, digest = sha256(fs.readFileSync(tgz))) => fs.writeFileSync(`${tgz}.sha256`, `${digest}  ${path.basename(tgz)}\n`);

function run(url, { home, require = false, pinned = '' } = {}) {
  return spawnSync('sh', [INSTALLER], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      FREE_LLM_HOME: path.join(home, '.free-llm'),
      FREE_LLM_NO_START: '1',
      FREE_LLM_TARBALL: url,
      FREE_LLM_ARCHIVE_SHA256: pinned,
      FREE_LLM_REQUIRE_CHECKSUM: require ? '1' : '',
      PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`, // the installer needs node >= 18
    },
  });
}

const fresh = () => fs.mkdtempSync(path.join(ROOT, 'home-'));

test('installs a signed release, verifies its SHA-256 and marks the install method', { skip }, () => {
  const tgz = release('good');
  sidecar(tgz);
  const home = fresh();
  const r = run(`file://${tgz}`, { home });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /SHA-256 verified/);
  assert.equal(fs.readFileSync(path.join(home, '.free-llm', 'app', '.install-method'), 'utf8').trim(), 'installer');
  assert.equal(fs.readFileSync(path.join(home, '.free-llm', 'app', 'router', 'bin', 'free-llm.js'), 'utf8'), STUB);
});

test('a checksum mismatch stops the install and leaves the previous version untouched', { skip }, () => {
  const tgz = release('swap');
  sidecar(tgz);
  const home = fresh();
  assert.equal(run(`file://${tgz}`, { home }).status, 0);

  const bad = release('bad');
  sidecar(bad, 'a'.repeat(64));
  const r = run(`file://${bad}`, { home });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /SHA-256 mismatch/);
  assert.equal(fs.readFileSync(path.join(home, '.free-llm', 'app', 'package.json'), 'utf8'), JSON.stringify({ name: 'free-llm', version: '9.9.9' }));
});

test('refuses an archive with an entry outside its own folder', { skip }, () => {
  const src = path.join(ROOT, 'src-abs');
  fs.mkdirSync(path.join(src, 'package'), { recursive: true });
  fs.writeFileSync(path.join(src, 'package', 'package.json'), '{"name":"free-llm"}');
  const tgz = path.join(ROOT, 'abs.tgz');
  // -P keeps the absolute member name in the archive: exactly the kind of thing to refuse.
  assert.equal(spawnSync('tar', ['czPf', tgz, '-C', ROOT, path.join(src, 'package', 'package.json')]).status, 0);
  const home = fresh();
  const r = run(`file://${tgz}`, { home });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /outside its own folder/);
  assert.ok(!fs.existsSync(path.join(home, '.free-llm', 'app')), 'nothing may be installed from a rejected archive');
});

test('refuses an archive with a link in it', { skip }, () => {
  const src = path.join(ROOT, 'src-link');
  fs.mkdirSync(path.join(src, 'package'), { recursive: true });
  fs.writeFileSync(path.join(src, 'package', 'package.json'), '{"name":"free-llm"}');
  fs.symlinkSync('/etc/passwd', path.join(src, 'package', 'innocent.txt'));
  const tgz = path.join(ROOT, 'link.tgz');
  assert.equal(spawnSync('tar', ['czf', tgz, '-C', src, 'package']).status, 0);
  const home = fresh();
  const r = run(`file://${tgz}`, { home });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /link or a device/);
  assert.ok(!fs.existsSync(path.join(home, '.free-llm', 'app')));
});

test('an unpublished checksum is a warning, or a hard stop when checksums are required', { skip }, () => {
  const tgz = release('unsigned'); // no .sha256 next to it
  const home = fresh();
  const lenient = run(`file://${tgz}`, { home });
  assert.equal(lenient.status, 0, lenient.stdout + lenient.stderr);
  assert.match(lenient.stdout, /could not be verified/);

  const strict = run(`file://${tgz}`, { home: fresh(), require: true });
  assert.notEqual(strict.status, 0);
  assert.match(strict.stdout + strict.stderr, /cannot be verified/);
});

test('a second install replaces the copy and leaves no backup directory behind', { skip }, () => {
  const tgz = release('again');
  sidecar(tgz);
  const home = fresh();
  assert.equal(run(`file://${tgz}`, { home }).status, 0);
  assert.equal(run(`file://${tgz}`, { home }).status, 0);
  const leftovers = fs.readdirSync(path.join(home, '.free-llm')).filter((f) => f.startsWith('app.old'));
  assert.deepEqual(leftovers, []);
});

test('a pinned digest from the environment is used when the release publishes none', { skip }, () => {
  const tgz = release('pinned');
  const home = fresh();
  const r = run(`file://${tgz}`, { home, pinned: sha256(fs.readFileSync(tgz)) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /SHA-256 verified/);
  const wrong = run(`file://${tgz}`, { home: fresh(), pinned: 'b'.repeat(64) });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stdout + wrong.stderr, /SHA-256 mismatch/);
});
