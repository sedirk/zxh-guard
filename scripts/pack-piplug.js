'use strict';

// Pure Node.js ZIP STORE (method=0) packer and verifier for PI-Desktop .piplug archives.
// PI-Desktop rejects DEFLATE (method=8) with:
//   PLUGIN_INVALID: only store-compressed piplug supported
// Note: PowerShell Compress-Archive and .NET ZipArchive (even with NoCompression) can emit method=8.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function dosTimeDate(date) {
  const y = Math.max(1980, date.getFullYear());
  const dosDate = ((y - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosTime, dosDate };
}

function walkFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to pack symlink: ${full}`);
    }
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, base));
    } else if (entry.isFile()) {
      const rel = path.relative(base, full).replace(/\\/g, '/');
      out.push({ full, rel });
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function writeStorePiplug(sourceDir, outZip) {
  const absSource = path.resolve(sourceDir);
  const absOut = path.resolve(outZip);
  const files = walkFiles(absSource);
  if (!files.length) {
    throw new Error(`No files found under source directory: ${absSource}`);
  }
  if (!files.some((f) => f.rel === 'manifest.json')) {
    throw new Error(`Source directory is missing top-level manifest.json: ${absSource}`);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const data = fs.readFileSync(f.full);
    const stat = fs.statSync(f.full);
    const nameBuf = Buffer.from(f.rel, 'utf8');
    const isAscii = f.rel.split('').every((ch) => ch.charCodeAt(0) < 128);
    const flags = isAscii ? 0 : 0x0800;
    const crc = crc32(data);
    const { dosTime, dosDate } = dosTimeDate(stat.mtime);

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed: 2.0
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(0, 8); // method: 0 (STORE)
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, data);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(0, 10); // method: 0 (STORE)
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(data.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, Buffer.concat([...localParts, centralBuf, eocd]));
  return verifyStorePiplug(absOut, files.length);
}

function verifyStorePiplug(zipPath, expectedCount = null) {
  const buf = fs.readFileSync(zipPath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  assert.ok(eocd >= 0, `${zipPath}: EOCD signature missing`);

  const cdCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);

  // 1) Sequential Local File Header scan (matches PI-Desktop host-core installer expectations)
  let seqPos = 0;
  let seqCount = 0;
  while (seqPos + 30 <= cdOffset && buf.readUInt32LE(seqPos) === 0x04034b50) {
    const flags = buf.readUInt16LE(seqPos + 6);
    const method = buf.readUInt16LE(seqPos + 8);
    const crc = buf.readUInt32LE(seqPos + 14);
    const compSize = buf.readUInt32LE(seqPos + 18);
    const uncompSize = buf.readUInt32LE(seqPos + 22);
    const nlen = buf.readUInt16LE(seqPos + 26);
    const elen = buf.readUInt16LE(seqPos + 28);
    const name = buf.subarray(seqPos + 30, seqPos + 30 + nlen).toString('utf8');
    assert.strictEqual(method, 0, `${zipPath}: local header "${name}" uses non-STORE method=${method}`);
    assert.strictEqual(flags & ~0x0800, 0, `${zipPath}: local header "${name}" uses unsupported flags=0x${flags.toString(16)}`);
    assert.strictEqual(compSize, uncompSize, `${zipPath}: local header "${name}" compSize != uncompSize`);
    assert.ok(!name.includes('\\'), `${zipPath}: entry "${name}" contains backslash path separator`);
    const dataStart = seqPos + 30 + nlen + elen;
    const data = buf.subarray(dataStart, dataStart + uncompSize);
    assert.strictEqual(crc32(data), crc, `${zipPath}: CRC-32 mismatch on "${name}"`);
    seqPos = dataStart + compSize;
    seqCount += 1;
  }
  assert.strictEqual(seqPos, cdOffset, `${zipPath}: sequential local entries do not end at central directory offset`);

  // 2) Central Directory scan
  let pos = cdOffset;
  let count = 0;
  let hasManifest = false;
  while (pos < cdOffset + cdSize) {
    assert.strictEqual(buf.readUInt32LE(pos), 0x02014b50, `${zipPath}: invalid CDH signature at ${pos}`);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nlen = buf.readUInt16LE(pos + 28);
    const elen = buf.readUInt16LE(pos + 30);
    const clen = buf.readUInt16LE(pos + 32);
    const lho = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nlen).toString('utf8');
    if (name === 'manifest.json') hasManifest = true;

    assert.strictEqual(method, 0, `${zipPath}: central dir "${name}" uses non-STORE method=${method}`);
    assert.strictEqual(flags & ~0x0800, 0, `${zipPath}: central dir "${name}" uses unsupported flags=0x${flags.toString(16)}`);
    assert.strictEqual(compSize, uncompSize, `${zipPath}: central dir "${name}" compSize != uncompSize`);
    assert.strictEqual(buf.readUInt32LE(lho), 0x04034b50, `${zipPath}: invalid LFH pointer for "${name}"`);
    assert.strictEqual(buf.readUInt16LE(lho + 8), 0, `${zipPath}: LFH "${name}" uses non-STORE method`);

    count += 1;
    pos += 46 + nlen + elen + clen;
  }

  assert.strictEqual(count, cdCount, `${zipPath}: CD entry count mismatch`);
  assert.strictEqual(count, seqCount, `${zipPath}: local vs central entry count mismatch`);
  if (expectedCount !== null) {
    assert.strictEqual(count, expectedCount, `${zipPath}: unexpected entry count`);
  }
  assert.ok(hasManifest, `${zipPath}: missing top-level manifest.json`);

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { file: path.resolve(zipPath), entries: count, bytes: buf.length, sha256 };
}

function usage() {
  console.error(
    'Usage:\n'
    + '  node scripts/pack-piplug.js --source <dir> --out <file.piplug>\n'
    + '  node scripts/pack-piplug.js --verify <file1.piplug> [file2.piplug ...]'
  );
  process.exit(2);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--verify') {
    const targets = args.slice(1);
    if (!targets.length) usage();
    for (const t of targets) {
      const res = verifyStorePiplug(t);
      console.log(`STORE VERIFIED: ${path.basename(res.file)} (${res.entries} entries, ${res.bytes} bytes, sha256=${res.sha256})`);
    }
  } else {
    const srcIdx = args.indexOf('--source');
    const outIdx = args.indexOf('--out');
    if (srcIdx < 0 || outIdx < 0 || !args[srcIdx + 1] || !args[outIdx + 1]) usage();
    const res = writeStorePiplug(args[srcIdx + 1], args[outIdx + 1]);
    console.log(`STORE PACKED & VERIFIED: ${path.basename(res.file)} (${res.entries} entries, ${res.bytes} bytes, sha256=${res.sha256})`);
  }
}

module.exports = { crc32, writeStorePiplug, verifyStorePiplug };
