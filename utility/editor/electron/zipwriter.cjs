'use strict';

/**
 * Writes a zip archive of files on disk and in memory, for uploading a folder as one archive.
 *
 * Follows the .ZIP File Format Specification (PKWARE APPNOTE.TXT 6.3.10): entries are deflated
 * (method 8) or stored (method 0), names are UTF-8 (general purpose bit 11), and the Zip64
 * extensions (4.3.14, 4.3.15, 4.5.3) are used where a size, an offset or the number of entries
 * does not fit the classic fields. Files are streamed from disk, and each local header is filled in
 * once its data is written, so neither a large file nor the archive is held in memory.
 */

const fs = require('fs/promises');
const { createReadStream } = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { promisify } = require('util');

const deflateRaw = promisify(zlib.deflateRaw);

/** Formats compressed already: deflating them again spends time for next to nothing */
const STORED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ktx2',
  '.basis',
  '.mp3',
  '.ogg',
  '.m4a',
  '.mp4',
  '.webm',
  '.woff',
  '.woff2',
  '.zip',
  '.gz',
  '.br',
  '.zst',
  '.7z',
  '.rar'
]);

const MAX16 = 0xffff;
const MAX32 = 0xffffffff;
const VERSION_DEFLATE = 20;
const VERSION_ZIP64 = 45;
const FLAG_UTF8 = 0x0800;

let crcTable = null;

/** CRC-32 of the zip format, continuing from `value`; zlib has it from Node 22.2 */
function crc32(data, value = 0) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(data, value);
  }
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c;
    }
  }
  let crc = ~value;
  for (let i = 0; i < data.length; i++) {
    crc = crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return ~crc >>> 0;
}

/** MS-DOS time and date (APPNOTE 4.4.6), which cannot go before 1980 */
function dosDateTime(when) {
  const d = when.getFullYear() < 1980 ? new Date(1980, 0, 1) : when;
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((Math.min(d.getFullYear(), 2107) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

/** Upper bound of what deflate makes of `size` bytes that do not compress: stored blocks of 64 KB */
function deflateBound(size) {
  return size + Math.ceil(size / 16384) * 5 + 64;
}

/**
 * Writes a zip archive.
 *
 * @param {string} out - Path of the archive
 * @param {{ rel: string, full?: string, body?: Buffer }[]} files - Entries by their "/"-separated
 *   names, read from `full` on disk or given as `body`
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] - Stops the writing
 * @param {(progress: { done: number, total: number, bytesDone: number, bytesTotal: number, file: string }) => void} [options.onProgress]
 * @param {number} [options.level] - Deflate level, 6 by default
 * @param {boolean} [options.forceZip64] - Zip64 fields on every entry and record, to test readers
 * @returns {Promise<{ size: number, sourceBytes: number, entries: number }>} The size of the
 *   archive and of the files in it
 */
async function writeZip(out, files, options = {}) {
  const { signal, onProgress } = options;
  const level = options.level ?? 6;
  const force = !!options.forceZip64;

  // Sizes up front, for the progress and to tell which entries need Zip64 in their local header
  const entries = [];
  let bytesTotal = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    let size = file.body?.length ?? 0;
    let mtime = new Date();
    if (!file.body) {
      try {
        const stat = await fs.stat(file.full);
        size = stat.size;
        mtime = stat.mtime;
      } catch (err) {
        throw new Error(`Cannot read ${file.rel}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
      }
    }
    entries.push({ file, size, mtime });
    bytesTotal += size;
  }

  let bytesDone = 0;
  let lastReport = 0;
  const report = (done, file, always) => {
    const now = Date.now();
    if (onProgress && (always || now - lastReport >= 100)) {
      lastReport = now;
      onProgress({ done, total: entries.length, bytesDone, bytesTotal, file });
    }
  };

  const handle = await fs.open(out, 'w');
  let offset = 0;
  const writeAt = async (buf, position) => {
    for (let written = 0; written < buf.length; ) {
      const { bytesWritten } = await handle.write(buf, written, buf.length - written, position + written);
      written += bytesWritten;
    }
  };
  const append = async (buf) => {
    await writeAt(buf, offset);
    offset += buf.length;
  };

  const central = [];
  try {
    for (let i = 0; i < entries.length; i++) {
      signal?.throwIfAborted();
      const { file, size, mtime } = entries[i];
      report(i, file.rel, true);
      const name = Buffer.from(file.rel, 'utf8');
      if (name.length > MAX16) {
        throw new Error(`The path of ${file.rel} is too long for a zip archive`);
      }
      const method = STORED_EXTENSIONS.has(path.extname(file.rel).toLowerCase()) ? 0 : 8;
      // Whether the local header carries Zip64 sizes is settled before the data is written
      const zip64Local = force || deflateBound(size) >= MAX32;
      const { time, date } = dosDateTime(mtime);
      const headerOffset = offset;

      // Local file header (4.3.7); CRC and sizes are filled in after the data
      const header = Buffer.alloc(30 + name.length + (zip64Local ? 20 : 0));
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(zip64Local ? VERSION_ZIP64 : VERSION_DEFLATE, 4);
      header.writeUInt16LE(FLAG_UTF8, 6);
      header.writeUInt16LE(method, 8);
      header.writeUInt16LE(time, 10);
      header.writeUInt16LE(date, 12);
      header.writeUInt16LE(name.length, 26);
      header.writeUInt16LE(zip64Local ? 20 : 0, 28);
      name.copy(header, 30);
      if (zip64Local) {
        // Zip64 extended information (4.5.3); in a local header it holds both sizes
        header.writeUInt16LE(0x0001, 30 + name.length);
        header.writeUInt16LE(16, 32 + name.length);
      }
      await append(header);

      let crc = 0;
      let uncompressed = 0;
      let compressed = 0;
      const count = (chunk) => {
        crc = crc32(chunk, crc);
        uncompressed += chunk.length;
        bytesDone += chunk.length;
        report(i, file.rel, false);
      };
      if (file.body) {
        count(file.body);
        const data = method === 8 ? await deflateRaw(file.body, { level }) : file.body;
        await append(data);
        compressed = data.length;
      } else {
        const stages = [
          createReadStream(file.full, { highWaterMark: 1 << 20 }),
          async function* (source) {
            for await (const chunk of source) {
              count(chunk);
              yield chunk;
            }
          }
        ];
        if (method === 8) {
          stages.push(zlib.createDeflateRaw({ level }));
        }
        stages.push(async (source) => {
          for await (const chunk of source) {
            await append(chunk);
            compressed += chunk.length;
          }
        });
        await pipeline(...stages, ...(signal ? [{ signal }] : []));
      }
      if (!zip64Local && (uncompressed >= MAX32 || compressed >= MAX32)) {
        throw new Error(`${file.rel} grew past 4 GB while it was packed`);
      }

      const sizes = Buffer.alloc(12);
      sizes.writeUInt32LE(crc, 0);
      sizes.writeUInt32LE(zip64Local ? MAX32 : compressed, 4);
      sizes.writeUInt32LE(zip64Local ? MAX32 : uncompressed, 8);
      await writeAt(sizes, headerOffset + 14);
      if (zip64Local) {
        const zip64Sizes = Buffer.alloc(16);
        zip64Sizes.writeBigUInt64LE(BigInt(uncompressed), 0);
        zip64Sizes.writeBigUInt64LE(BigInt(compressed), 8);
        await writeAt(zip64Sizes, headerOffset + 34 + name.length);
      }
      central.push({ name, method, time, date, crc, uncompressed, compressed, headerOffset, zip64Local });
    }
    report(entries.length, '', true);

    // Central directory (4.3.12); a field that does not fit moves to the Zip64 extra field, which
    // holds only those, in the order uncompressed size, compressed size, offset (4.5.3)
    const cdOffset = offset;
    const records = [];
    for (const e of central) {
      const big = [];
      const uncompressed64 = force || e.uncompressed >= MAX32;
      const compressed64 = force || e.compressed >= MAX32;
      const offset64 = force || e.headerOffset >= MAX32;
      if (uncompressed64) {
        big.push(e.uncompressed);
      }
      if (compressed64) {
        big.push(e.compressed);
      }
      if (offset64) {
        big.push(e.headerOffset);
      }
      const extraLength = big.length > 0 ? 4 + big.length * 8 : 0;
      const record = Buffer.alloc(46 + e.name.length + extraLength);
      const zip64 = e.zip64Local || big.length > 0;
      record.writeUInt32LE(0x02014b50, 0);
      record.writeUInt16LE(VERSION_ZIP64, 4);
      record.writeUInt16LE(zip64 ? VERSION_ZIP64 : VERSION_DEFLATE, 6);
      record.writeUInt16LE(FLAG_UTF8, 8);
      record.writeUInt16LE(e.method, 10);
      record.writeUInt16LE(e.time, 12);
      record.writeUInt16LE(e.date, 14);
      record.writeUInt32LE(e.crc, 16);
      record.writeUInt32LE(compressed64 ? MAX32 : e.compressed, 20);
      record.writeUInt32LE(uncompressed64 ? MAX32 : e.uncompressed, 24);
      record.writeUInt16LE(e.name.length, 28);
      record.writeUInt16LE(extraLength, 30);
      record.writeUInt32LE(offset64 ? MAX32 : e.headerOffset, 42);
      e.name.copy(record, 46);
      if (big.length > 0) {
        const at = 46 + e.name.length;
        record.writeUInt16LE(0x0001, at);
        record.writeUInt16LE(big.length * 8, at + 2);
        big.forEach((value, k) => record.writeBigUInt64LE(BigInt(value), at + 4 + k * 8));
      }
      records.push(record);
    }
    // Written in batches rather than one buffer for a project of many files
    for (let k = 0; k < records.length; k += 1024) {
      await append(Buffer.concat(records.slice(k, k + 1024)));
    }
    const cdSize = offset - cdOffset;

    if (force || central.length >= MAX16 || cdSize >= MAX32 || cdOffset >= MAX32) {
      // Zip64 end of central directory record (4.3.14) and its locator (4.3.15)
      const zip64EndOffset = offset;
      const zip64End = Buffer.alloc(56 + 20);
      zip64End.writeUInt32LE(0x06064b50, 0);
      zip64End.writeBigUInt64LE(44n, 4);
      zip64End.writeUInt16LE(VERSION_ZIP64, 12);
      zip64End.writeUInt16LE(VERSION_ZIP64, 14);
      zip64End.writeBigUInt64LE(BigInt(central.length), 24);
      zip64End.writeBigUInt64LE(BigInt(central.length), 32);
      zip64End.writeBigUInt64LE(BigInt(cdSize), 40);
      zip64End.writeBigUInt64LE(BigInt(cdOffset), 48);
      zip64End.writeUInt32LE(0x07064b50, 56);
      zip64End.writeBigUInt64LE(BigInt(zip64EndOffset), 64);
      zip64End.writeUInt32LE(1, 72);
      await append(zip64End);
    }
    // End of central directory record (4.3.16); fields that do not fit are -1 (4.4.1.4)
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(force ? MAX16 : Math.min(central.length, MAX16), 8);
    end.writeUInt16LE(force ? MAX16 : Math.min(central.length, MAX16), 10);
    end.writeUInt32LE(force ? MAX32 : Math.min(cdSize, MAX32), 12);
    end.writeUInt32LE(force ? MAX32 : Math.min(cdOffset, MAX32), 16);
    await append(end);
  } finally {
    await handle.close();
  }
  return { size: offset, sourceBytes: bytesDone, entries: central.length };
}

module.exports = { writeZip, crc32 };
