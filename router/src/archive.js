// Reading a release archive without an external `tar` binary.
//
// `free-llm upgrade` used to run `tar -xzf` on a download: the binary was resolved from PATH,
// nothing checked the entry paths, and a `../` member could therefore land outside the target
// directory. Unpacking here makes that impossible by construction, works the same on every
// platform (Windows ships a tar.exe, but not always where we expect), and lets the same test
// suite cover the installer path and the upgrade path.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const BLOCK = 512;
const ZERO = BLOCK;

/** Octal (or GNU base-256) numeric field of a tar header. */
function num(buf) {
  if (buf[0] & 0x80) { // base-256 (GNU): big-endian two's complement
    let v = 0;
    for (let i = 1; i < buf.length; i++) v = v * 256 + buf[i];
    return v;
  }
  const s = buf.toString('ascii').replace(/[\0 ]+$/, '').trim();
  return s ? parseInt(s, 8) : 0;
}

function text(buf) {
  const s = buf.toString('utf8');
  const z = s.indexOf('\0');
  return (z < 0 ? s : s.slice(0, z)).trim();
}

/** Header checksum: the sum of all header bytes, with the checksum field read as spaces. */
function checksumOk(block, stored) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
  return sum === stored;
}

function parseHeader(block) {
  const stored = num(block.subarray(148, 156));
  if (!checksumOk(block, stored)) throw new Error('the archive is damaged (a tar header does not match its checksum)');
  const name = text(block.subarray(0, 100));
  const prefix = text(block.subarray(345, 500));
  const rawType = block.subarray(156, 157).toString('latin1');
  const type = rawType === '' || rawType === '\0' || rawType === '0' ? 'file'
    : rawType === '5' ? 'dir'
    : rawType === 'x' ? 'pax'
    : rawType === 'g' ? 'global-pax'
    : rawType === 'L' ? 'longname'
    : rawType === 'K' ? 'longlink'
    : rawType;
  return { name: prefix ? `${prefix}/${name}` : name, size: num(block.subarray(124, 136)), mode: num(block.subarray(100, 108)), type, rawType };
}

/** Records of a pax extended header: "<len> <key>=<value>\n". */
function parsePax(data) {
  const out = {};
  let s = data.toString('utf8');
  while (s.length) {
    const m = s.match(/^(\d+) /);
    if (!m) break;
    const len = Number(m[1]);
    if (!(len > 0) || len > s.length) break;
    const record = s.slice(m[1].length + 1, len - 1); // skip "<len> " and the trailing newline
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    s = s.slice(len);
  }
  return out;
}

/**
 * A path we are willing to write, relative to the destination: no absolute path, no drive
 * letter, no `..` component, no NUL. Anything else is a hostile or broken archive.
 */
export function safeEntryPath(raw) {
  const name = String(raw).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!name || name === '.') return null;
  if (name.includes('\0')) throw new Error(`the archive contains an entry with a NUL byte in its name: ${JSON.stringify(raw)}`);
  if (name.startsWith('/') || /^[a-zA-Z]:\//.test(name)) throw new Error(`the archive contains an entry with an absolute path: ${raw}`);
  if (name.split('/').some((p) => p === '..')) throw new Error(`the archive contains an entry that escapes the target directory: ${raw}`);
  return name;
}

/**
 * Entries of a .tar.gz: [{ path, type: 'file'|'dir', data, mode }].
 * Throws on an archive we cannot read, on a header checksum mismatch, and on links or
 * devices (nothing the router ships needs them, and they are how an archive escapes).
 */
export function readTarGz(buffer) {
  const tar = zlib.gunzipSync(buffer);
  const out = [];
  let off = 0;
  let paxPath = null;
  let longName = null;
  while (off + BLOCK <= tar.length) {
    if (tar.subarray(off, off + BLOCK).every((b) => b === 0)) break; // end-of-archive marker
    const h = parseHeader(tar.subarray(off, off + BLOCK));
    off += BLOCK;
    const data = tar.subarray(off, off + h.size);
    off += Math.ceil(h.size / BLOCK) * BLOCK;
    if (h.type === 'pax') { paxPath = parsePax(data).path ?? null; continue; }
    if (h.type === 'global-pax') continue;
    if (h.type === 'longname') { longName = text(data); continue; }
    if (h.type !== 'file' && h.type !== 'dir') {
      throw new Error(`the archive contains an unsupported entry (type "${h.rawType === '' ? '?' : h.rawType}"): ${h.name}. Refusing to unpack it.`);
    }
    out.push({ path: longName ?? paxPath ?? h.name, type: h.type, data, mode: h.mode });
    paxPath = longName = null;
  }
  if (!out.length) throw new Error('the archive is empty or not a .tar.gz');
  return out;
}

/**
 * Unpack a .tar.gz into `dir` (created if needed). Every entry is checked first, so a failed
 * archive writes nothing; `dir` must be a fresh directory the caller owns.
 * Returns the number of files written.
 */
export function extractTarGz(buffer, dir) {
  const entries = readTarGz(buffer);
  const root = path.resolve(dir);
  const planned = entries.map((e) => {
    const name = safeEntryPath(e.path);
    const dest = name ? path.resolve(root, name) : null;
    if (dest && dest !== root && !dest.startsWith(root + path.sep)) {
      throw new Error(`the archive contains an entry that escapes the target directory: ${e.path}`);
    }
    return { ...e, dest };
  });
  let files = 0;
  for (const e of planned) {
    if (!e.dest) continue;
    if (e.type === 'dir') { fs.mkdirSync(e.dest, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(e.dest), { recursive: true });
    fs.writeFileSync(e.dest, e.data, { mode: (e.mode || 0o644) & 0o777 }); // setuid/sticky bits are dropped
    files++;
  }
  return files;
}

/** Hex SHA-256 of a buffer or a file, lowercase. */
export function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * The digest a checksum file holds: "hex  filename", or a bare hex string.
 * Returns the lowercase hex, or null when the text holds no SHA-256.
 */
export function digestFrom(text) {
  const m = String(text || '').match(/\b([a-fA-F0-9]{64})\b/);
  return m ? m[1].toLowerCase() : null;
}

/** Throws unless `buffer` hashes to `expected` (a hex digest). */
export function verifyDigest(buffer, expected, what = 'the download') {
  const want = digestFrom(expected);
  if (!want) throw new Error(`no SHA-256 digest to check ${what} against`);
  const got = sha256(buffer);
  if (got !== want) throw new Error(`${what} is damaged or was tampered with (SHA-256 ${got.slice(0, 12)}… instead of ${want.slice(0, 12)}…). Run it again.`);
  return got;
}
