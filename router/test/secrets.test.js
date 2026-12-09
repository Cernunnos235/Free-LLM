// Where the secrets live, and what happens to them on disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const posix = process.platform !== 'win32';
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'free-llm-secrets-'));
const mode = (p) => fs.statSync(p).mode & 0o777;

/** A fresh copy of config.js, so FREE_LLM_HOME and the master key apply to it. */
async function freshConfig(tag) {
  const m = await import(`../src/config.js?${tag}=${Date.now()}-${Math.random()}`);
  return m;
}

/** A value as version 1.6.2 wrote it: AES-256-GCM under a single SHA-256 of the passphrase. */
function legacyValue(plain, passphrase) {
  const key = crypto.createHash('sha256').update(passphrase).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `enc:v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${ct.toString('base64')}`;
}

/** The opposite: open a value the way pre-1.6.3 did, with one SHA-256 of the passphrase. */
function legacyDecrypt(value, passphrase) {
  const [, , iv, tag, ct] = value.split(':');
  const key = crypto.createHash('sha256').update(passphrase).digest();
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
}

test('a passphrase from the environment is stretched with scrypt, and old values still open', async () => {
  const home = tmpHome();
  process.env.FREE_LLM_HOME = home;
  process.env.FREE_LLM_NO_ENV_IMPORT = '1';
  const passphrase = 'correct horse battery staple';
  const prev = process.env.FREE_LLM_MASTER_KEY;
  process.env.FREE_LLM_MASTER_KEY = passphrase;
  try {
    const cfg = await freshConfig('kdf');
    const sealed = cfg.encrypt('gsk_secret_key');
    assert.match(sealed, /^enc:v1:/);
    assert.equal(cfg.decrypt(sealed), 'gsk_secret_key');
    // …and it must not be openable with the fast derivation alone: that is the point of scrypt.
    assert.throws(() => legacyDecrypt(sealed, passphrase), 'a value sealed now must not fall back to a plain SHA-256 of the passphrase');

    // A config written by 1.6.2 must keep working instead of silently losing the key.
    assert.equal(cfg.decrypt(legacyValue('gsk_old_key', passphrase)), 'gsk_old_key');
    assert.equal(legacyDecrypt(legacyValue('gsk_old_key', passphrase), passphrase), 'gsk_old_key');

    // Another passphrase opens neither.
    process.env.FREE_LLM_MASTER_KEY = 'a different passphrase';
    const other = await freshConfig('kdf2');
    assert.throws(() => other.decrypt(sealed));
    assert.throws(() => other.decrypt(legacyValue('gsk_old_key', passphrase)));
  } finally {
    if (prev === undefined) delete process.env.FREE_LLM_MASTER_KEY;
    else process.env.FREE_LLM_MASTER_KEY = prev;
  }
});

test('a home or a key file left readable by others is tightened when the config is loaded', { skip: !posix }, async () => {
  const home = tmpHome();
  fs.chmodSync(home, 0o755); // as an older version (or a careless umask) would leave it
  fs.writeFileSync(path.join(home, 'master.key'), crypto.randomBytes(32).toString('base64'), { mode: 0o644 });
  fs.writeFileSync(path.join(home, 'requests.jsonl'), '{"id":"req_1"}\n', { mode: 0o644 });
  process.env.FREE_LLM_HOME = home;
  process.env.FREE_LLM_NO_ENV_IMPORT = '1';
  const prev = process.env.FREE_LLM_MASTER_KEY;
  delete process.env.FREE_LLM_MASTER_KEY;
  try {
    const cfg = await freshConfig('modes');
    cfg.loadConfig();
    assert.equal(mode(home), 0o700);
    assert.equal(mode(path.join(home, 'master.key')), 0o600);
    assert.equal(mode(path.join(home, 'requests.jsonl')), 0o600);
    assert.equal(mode(path.join(home, 'backups')), 0o700);
  } finally {
    if (prev !== undefined) process.env.FREE_LLM_MASTER_KEY = prev;
  }
});

test('the startup banner keeps the router key out of a pipe (a daemon writes it to its log)', async () => {
  const home = tmpHome();
  process.env.FREE_LLM_HOME = home;
  process.env.FREE_LLM_NO_ENV_IMPORT = '1';
  const { loadConfig } = await freshConfig('banner-cfg');
  const { printBanner } = await import('../src/server.js');
  const cfg = loadConfig();
  assert.match(cfg.api_key, /^fllm-/);

  const seen = [];
  const real = console.log;
  const realIsTTY = process.stdout.isTTY;
  console.log = (...args) => seen.push(args.join(' '));
  try {
    process.stdout.isTTY = false; // what a daemon (or `| tee`) looks like
    printBanner(cfg);
    const piped = seen.join('\n');
    assert.ok(!piped.includes(cfg.api_key), 'the key must not be printed when the output may be logged');
    assert.match(piped, /hidden here/);

    seen.length = 0;
    process.stdout.isTTY = true; // a human at the terminal still gets it
    printBanner(cfg);
    assert.ok(seen.join('\n').includes(cfg.api_key));
  } finally {
    console.log = real;
    process.stdout.isTTY = realIsTTY;
  }
});
