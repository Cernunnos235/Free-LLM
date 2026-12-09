// The archive reader used by `free-llm upgrade`: it must unpack what npm packs, and refuse
// anything that could write outside the target directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readTarGz, extractTarGz, safeEntryPath, digestFrom, verifyDigest, sha256 } from '../src/archive.js';

const BLOCK = 512;

function header({ name, size = 0, mode = 0o644, type = '0', linkname = '' }) {
  const b = Buffer.alloc(BLOCK);
  b.write(name, 0, 100, 'utf8');
  b.write(mode.toString(8).padStart(7, '0') + '\0', 100);
  b.write('0000000\0', 108); // uid
  b.write('0000000\0', 116); // gid
  b.write(size.toString(8).padStart(11, '0') + '\0', 124);
  b.write('00000000000\0', 136); // mtime
  b.write('        ', 148); // checksum, as spaces while summing
  b.write(type, 156);
  b.write(linkname, 157, 100, 'utf8');
  b.write('ustar\0' + '00', 257);
  let sum = 0;
  for (const c of b) sum += c;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return b;
}

const pad = (data) => Buffer.concat([data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)]);

/** A pax record: "<total length> <key>=<value>\n", where the length counts itself. */
function paxRecord(key, value) {
  for (let digits = 1; ; digits++) {
    const body = ` ${key}=${value}\n`;
    if (String(digits + body.length).length === digits) return `${digits + body.length}${body}`;
  }
}

function tarball(entries) {
  const parts = [];
  for (const e of entries) {
    if (e.paxPath) {
      const record = paxRecord('path', e.paxPath);
      parts.push(header({ name: 'pax', size: record.length, type: 'x' }), pad(Buffer.from(record)));
    }
    const data = Buffer.from(e.content ?? '');
    parts.push(header({ name: e.name, size: e.type === '5' ? 0 : data.length, mode: e.mode, type: e.type ?? '0', linkname: e.linkname }), pad(data));
  }
  return zlib.gzipSync(Buffer.concat([...parts, Buffer.alloc(BLOCK * 2)]));
}

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'free-llm-archive-'));

test('extracts a packed tree, keeps contents and the executable bit', () => {
  const dir = tmpdir();
  const gz = tarball([
    { name: 'package/', type: '5', mode: 0o755 },
    { name: 'package/package.json', content: '{"name":"free-llm"}' },
    { name: 'package/router/bin/free-llm.js', content: '#!/usr/bin/env node\n', mode: 0o755 },
  ]);
  assert.equal(extractTarGz(gz, dir), 2);
  assert.equal(fs.readFileSync(path.join(dir, 'package/package.json'), 'utf8'), '{"name":"free-llm"}');
  const bin = path.join(dir, 'package/router/bin/free-llm.js');
  assert.equal(fs.readFileSync(bin, 'utf8'), '#!/usr/bin/env node\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(bin).mode & 0o777, 0o755);
});

test('reads a long path, which npm packs store in a pax header', () => {
  const long = `package/${'a/'.repeat(70)}deep.txt`;
  const gz = tarball([{ name: 'package/short.txt', content: 'placeholder', paxPath: long }]);
  const entries = readTarGz(gz);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].path, long);
  const dir = tmpdir();
  assert.equal(extractTarGz(gz, dir), 1);
  assert.equal(fs.readFileSync(path.join(dir, long), 'utf8'), 'placeholder');
});

test('refuses a member that escapes the target directory, and writes nothing', () => {
  const dir = tmpdir();
  const parent = path.dirname(dir);
  const before = fs.readdirSync(parent).length;
  assert.throws(() => extractTarGz(tarball([{ name: 'package/ok.txt', content: 'fine' }, { name: '../evil.txt', content: 'owned' }]), dir), /escapes the target directory/);
  assert.equal(fs.readdirSync(parent).length, before, 'no directory may be created outside the target');
  assert.ok(!fs.existsSync(path.join(parent, 'evil.txt')));
  assert.ok(!fs.existsSync(path.join(dir, 'package/ok.txt')), 'nothing is written when the archive is rejected');
});

test('refuses an absolute path, a symlink and a damaged header', () => {
  assert.throws(() => safeEntryPath('/etc/passwd'), /absolute path/);
  assert.throws(() => safeEntryPath('C:/Windows/system32/x.dll'), /absolute path/);
  assert.throws(() => safeEntryPath('a/../../b'), /escapes/);
  assert.throws(() => readTarGz(tarball([{ name: 'package/link', type: '2', content: '', linkname: '/etc/passwd' }])), /unsupported entry/);
  const raw = zlib.gunzipSync(tarball([{ name: 'package/x.txt', content: 'x' }]));
  raw[0] ^= 0xff; // the first header no longer matches its checksum
  assert.throws(() => readTarGz(zlib.gzipSync(raw)), /damaged/);
});

test('a digest is read from a checksum file and a mismatch is reported', () => {
  const buf = Buffer.from('free-llm');
  const hex = sha256(buf);
  assert.equal(hex.length, 64);
  assert.equal(digestFrom(`${hex}  free-llm.tgz\n`), hex);
  assert.equal(digestFrom(`SHA256 (free-llm.tgz) = ${hex.toUpperCase()}`), hex);
  assert.equal(digestFrom('no digest here'), null);
  assert.equal(verifyDigest(buf, hex), hex);
  assert.throws(() => verifyDigest(buf, 'a'.repeat(64)), /damaged or was tampered with/);
  assert.throws(() => verifyDigest(buf, ''), /no SHA-256/);
});
