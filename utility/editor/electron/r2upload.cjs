'use strict';

/**
 * Uploads a folder to a Cloudflare R2 bucket through R2's S3-compatible API, for the editor's
 * "Upload to R2" command. Runs in the main process: Node's crypto has the MD5 R2 reports object
 * contents by, and requests from here are not subject to the page's CORS.
 *
 * - Files are uploaded in parallel, each with a Content-Type browsers accept (module scripts and
 *   WebAssembly are refused under a wrong one).
 * - Files whose content R2 already holds are skipped, so uploading a new build again only sends
 *   what changed.
 * - With deleteStale, objects under the prefix the folder no longer has are removed.
 * - The upload can be limited to some of the folder's files, and take files made for it that are
 *   not on disk (a project's file list).
 * - The files can instead be packed into one zip archive (see zipwriter.cjs) and that uploaded,
 *   in parts when it is large.
 */

const { createHash, createHmac } = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { writeZip } = require('./zipwriter.cjs');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.ktx2': 'image/ktx2',
  '.hdr': 'image/vnd.radiance',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.zip': 'application/zip'
};

const MAX_ATTEMPTS = 4;

function contentTypeOf(rel, body) {
  const known = CONTENT_TYPES[path.extname(rel).toLowerCase()];
  if (known) {
    return known;
  }
  // Zephyr3d's own formats (.zscn, .zmtl, .zprefab, .zpreload, text .zmsh) are JSON; the binary
  // ones (.zsdf, compiled .zmsh) are not. Decide by the first character.
  let i = 0;
  while (
    i < body.length &&
    i < 64 &&
    (body[i] === 0x20 || body[i] === 0x0a || body[i] === 0x0d || body[i] === 0x09)
  ) {
    i++;
  }
  if (body[i] === 0x7b || body[i] === 0x5b) {
    return 'application/json';
  }
  if (!path.extname(rel)) {
    // LICENSE, README and the like
    const sample = body.subarray(0, 512);
    if (sample.every((b) => b === 0x09 || b === 0x0a || b === 0x0d || b >= 0x20)) {
      return 'text/plain; charset=utf-8';
    }
  }
  return 'application/octet-stream';
}

async function listLocalFiles(root) {
  const files = [];
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isFile()) {
      const full = path.join(entry.parentPath ?? entry.path, entry.name);
      files.push({ full, rel: path.relative(root, full).split(path.sep).join('/') });
    }
  }
  return files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/** A "/"-separated path under the root, or null for one that is empty or leaves it */
function normalizeRelativePath(rel) {
  const parts = String(rel ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.');
  return parts.length > 0 && !parts.includes('..') && !/^[a-zA-Z]:$/.test(parts[0]) ? parts.join('/') : null;
}

/**
 * The files to upload: those under `root`, or only the `files` given; then the `extraFiles`, which
 * are in memory and take the place of a file of the same path. Each is { rel, full } or { rel, body }.
 */
async function collectFiles(root, files, extraFiles) {
  let local;
  if (files) {
    const seen = new Set();
    local = [];
    for (const file of files) {
      const rel = normalizeRelativePath(file);
      if (!rel) {
        throw new Error(`"${file}" is not a path in the folder`);
      }
      if (!seen.has(rel)) {
        seen.add(rel);
        local.push({ rel, full: path.join(root, ...rel.split('/')) });
      }
    }
  } else {
    local = await listLocalFiles(root);
  }
  const extra = new Map();
  for (const file of extraFiles ?? []) {
    const rel = normalizeRelativePath(file?.path);
    if (!rel) {
      throw new Error(`"${file?.path}" is not a path in the folder`);
    }
    extra.set(rel, { rel, body: Buffer.from(String(file.content ?? ''), 'utf8') });
  }
  return [...local.filter((f) => !extra.has(f.rel)), ...extra.values()].sort((a, b) =>
    a.rel < b.rel ? -1 : 1
  );
}

// --- AWS Signature Version 4, as R2's S3 API takes it ---

const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding S3 expects; "/" kept for object paths */
function uriEncode(str, keepSlash) {
  const encoded = encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return keepSlash ? encoded.replace(/%2F/g, '/') : encoded;
}

/**
 * Signs a request. `headers` are lower-case names; host, x-amz-date and x-amz-content-sha256 are
 * added. Returns the headers to send, Authorization included, and the canonical query string.
 */
function signRequest({
  method,
  host,
  path: urlPath,
  query = {},
  headers = {},
  payloadHash,
  accessKeyId,
  secretAccessKey,
  region,
  now
}) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const all = { ...headers, host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash };
  const names = Object.keys(all).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(all[n]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(String(query[k]))}`)
    .join('&');
  const canonicalRequest = [
    method,
    urlPath,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');
  const scope = `${date}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return {
    headers: {
      ...all,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
    },
    canonicalQuery
  };
}

function unescapeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function escapeXml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason ?? new Error('Cancelled'));
      },
      { once: true }
    );
  });

class R2Client {
  constructor({ accountId, accessKeyId, secretAccessKey, bucket, signal }) {
    this.accountId = accountId;
    this.host = `${accountId}.r2.cloudflarestorage.com`;
    this.bucket = bucket;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.signal = signal;
  }
  /** The same client without the signal, to clean up after a cancelled upload */
  unsignalled() {
    const { accountId, accessKeyId, secretAccessKey, bucket } = this;
    return new R2Client({ accountId, accessKeyId, secretAccessKey, bucket });
  }
  async request(method, key, options) {
    return (await this.send(method, key, options)).text;
  }
  /** Sends a request, again where that is worth it; resolves with the response's text and headers */
  async send(method, key, { query, headers, body } = {}) {
    const urlPath = `/${uriEncode(this.bucket, false)}${key === null ? '' : `/${uriEncode(key, true)}`}`;
    const payloadHash = sha256Hex(body ?? '');
    for (let attempt = 1; ; attempt++) {
      this.signal?.throwIfAborted();
      const signed = signRequest({
        method,
        host: this.host,
        path: urlPath,
        query,
        headers,
        payloadHash,
        accessKeyId: this.accessKeyId,
        secretAccessKey: this.secretAccessKey,
        region: 'auto',
        now: new Date()
      });
      delete signed.headers.host;
      const url = `https://${this.host}${urlPath}${signed.canonicalQuery ? `?${signed.canonicalQuery}` : ''}`;
      let res;
      try {
        res = await fetch(url, { method, headers: signed.headers, body, signal: this.signal });
      } catch (err) {
        if (this.signal?.aborted) {
          throw this.signal.reason ?? err;
        }
        // Network failure: worth another try
        if (attempt < MAX_ATTEMPTS) {
          await sleep(500 * 2 ** attempt, this.signal);
          continue;
        }
        // A wrong account id fails here too, its host refusing the TLS handshake
        throw new Error(
          `Cannot reach ${this.host}; check the account id and the network (${err.cause?.message ?? err.message})`
        );
      }
      const text = await res.text();
      if (res.ok) {
        return { text, headers: res.headers };
      }
      // Throttling and server errors are worth another try; anything else is the caller's to fix
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_ATTEMPTS) {
        await sleep(500 * 2 ** attempt, this.signal);
        continue;
      }
      const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
      const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1];
      throw new Error(
        `${method} ${key ?? this.bucket}: HTTP ${res.status}${code ? ` ${code}` : ''}${message ? `: ${message}` : ''}`
      );
    }
  }
  /** Every object under a prefix: key -> { etag, size } */
  async list(prefix) {
    const objects = new Map();
    let token;
    do {
      const query = { 'list-type': '2', prefix, 'max-keys': '1000' };
      if (token) {
        query['continuation-token'] = token;
      }
      const xml = await this.request('GET', null, { query });
      for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = unescapeXml(/<Key>([\s\S]*?)<\/Key>/.exec(item)[1]);
        const etag = unescapeXml(/<ETag>([\s\S]*?)<\/ETag>/.exec(item)?.[1] ?? '').replace(/"/g, '');
        const size = Number(/<Size>(\d+)<\/Size>/.exec(item)?.[1] ?? -1);
        objects.set(key, { etag, size });
      }
      token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? unescapeXml(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '')
        : undefined;
    } while (token);
    return objects;
  }
  put(key, body, contentType, md5, cacheControl) {
    const headers = {
      'content-type': contentType,
      // R2 checks the body against it, so a corrupted upload is refused rather than stored
      'content-md5': md5.toString('base64')
    };
    if (cacheControl) {
      headers['cache-control'] = cacheControl;
    }
    return this.request('PUT', key, { headers, body });
  }
  delete(key) {
    return this.request('DELETE', key);
  }

  // --- Multipart upload, for an object too large to send in one request ---

  /** Starts a multipart upload; resolves with its upload id */
  async createMultipartUpload(key, contentType, cacheControl) {
    const headers = { 'content-type': contentType };
    if (cacheControl) {
      headers['cache-control'] = cacheControl;
    }
    const xml = await this.request('POST', key, { query: { uploads: '' }, headers });
    const uploadId = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(xml)?.[1];
    if (!uploadId) {
      throw new Error(`POST ${key}: no upload id in the response`);
    }
    return unescapeXml(uploadId);
  }
  /** Sends one part, numbered from 1; resolves with its ETag, which completing the upload names it by */
  async uploadPart(key, uploadId, partNumber, body, md5) {
    const { headers } = await this.send('PUT', key, {
      query: { partNumber: String(partNumber), uploadId },
      headers: { 'content-md5': md5.toString('base64') },
      body
    });
    const etag = headers.get('etag');
    if (!etag) {
      throw new Error(`PUT ${key} part ${partNumber}: no ETag in the response`);
    }
    return etag;
  }
  /** Joins the parts, given by their ETags in order, into the object */
  async completeMultipartUpload(key, uploadId, etags) {
    const parts = etags
      .map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`)
      .join('');
    const xml = await this.request('POST', key, {
      query: { uploadId },
      headers: { 'content-type': 'application/xml' },
      body: Buffer.from(`<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`, 'utf8')
    });
    // The status is sent before the parts are joined, so a failure to join comes as a 200 whose
    // body is an error
    if (/<Error>/.test(xml)) {
      const code = /<Code>([^<]*)<\/Code>/.exec(xml)?.[1];
      const message = /<Message>([^<]*)<\/Message>/.exec(xml)?.[1];
      throw new Error(`POST ${key}: ${code ?? 'Error'}${message ? `: ${message}` : ''}`);
    }
  }
  /** Drops an upload that will not be completed, with the parts it holds */
  abortMultipartUpload(key, uploadId) {
    return this.request('DELETE', key, { query: { uploadId } });
  }
  /** Multipart uploads started and neither completed nor dropped, of the keys under a prefix */
  async listMultipartUploads(prefix) {
    const uploads = [];
    let markers = null;
    do {
      const query = { uploads: '', prefix };
      if (markers) {
        query['key-marker'] = markers.key;
        query['upload-id-marker'] = markers.uploadId;
      }
      const xml = await this.request('GET', null, { query });
      for (const [, item] of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(item)?.[1];
        const uploadId = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(item)?.[1];
        if (key !== undefined && uploadId) {
          uploads.push({ key: unescapeXml(key), uploadId: unescapeXml(uploadId) });
        }
      }
      markers = /<IsTruncated>true<\/IsTruncated>/.test(xml)
        ? {
            key: unescapeXml(/<NextKeyMarker>([\s\S]*?)<\/NextKeyMarker>/.exec(xml)?.[1] ?? ''),
            uploadId: unescapeXml(/<NextUploadIdMarker>([\s\S]*?)<\/NextUploadIdMarker>/.exec(xml)?.[1] ?? '')
          }
        : null;
    } while (markers?.key);
    return uploads;
  }
}

async function runPool(items, concurrency, signal, worker) {
  let next = 0;
  const failures = [];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length && !signal?.aborted) {
        const item = items[next++];
        try {
          await worker(item);
        } catch (err) {
          if (signal?.aborted) {
            return;
          }
          failures.push(err instanceof Error ? err.message : String(err));
        }
      }
    })
  );
  return failures;
}

/** Bucket and prefix from "bucket/folder/sub", the prefix with a trailing slash or empty */
function parseDestination(destination) {
  const target = String(destination ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const slash = target.indexOf('/');
  const bucket = slash < 0 ? target : target.slice(0, slash);
  const prefix = (slash < 0 ? '' : target.slice(slash + 1)).replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
  return { bucket, prefix: prefix ? `${prefix}/` : '' };
}

/** Archives larger than this go up in parts, so none of them is read into memory whole */
const MULTIPART_THRESHOLD = 64 << 20;
/** Size of every part but the last, which R2 wants the same */
const PART_SIZE = 16 << 20;
const MAX_PARTS = 10000;
const PART_CONCURRENCY = 4;

async function readRange(handle, position, length) {
  const buf = Buffer.alloc(length);
  for (let read = 0; read < length; ) {
    const { bytesRead } = await handle.read(buf, read, length - read, position + read);
    if (bytesRead === 0) {
      throw new Error('The archive ended before its size');
    }
    read += bytesRead;
  }
  return buf;
}

/**
 * Packs the files into one zip archive in a temporary folder and uploads it as `prefix + archive`,
 * unless the bucket already holds the same archive. Archives past MULTIPART_THRESHOLD are sent in
 * parts.
 */
async function uploadArchive(options, local, client, report, started) {
  const { prefix, archive, signal } = options;
  const key = prefix + archive;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zephyr3d-r2-'));
  try {
    const file = path.join(dir, archive);
    const zip = await writeZip(file, local, {
      signal,
      onProgress: (progress) => report({ phase: 'compress', ...progress })
    });
    report({ phase: 'list', done: 0, total: 1, file: archive });
    const existing = (await client.list(key)).get(key);

    // Hash it as a whole and part by part: the object's ETag is the MD5 of the content when sent at
    // once, or the MD5 of the parts' MD5s followed by the number of parts when sent in parts
    const size = zip.size;
    const multipart = size > MULTIPART_THRESHOLD;
    const partSize = multipart ? Math.max(PART_SIZE, Math.ceil(size / MAX_PARTS)) : size;
    const partCount = multipart ? Math.ceil(size / partSize) : 1;
    const handle = await fs.open(file, 'r');
    try {
      const whole = createHash('md5');
      const partMd5s = [];
      let body = null;
      for (let i = 0; i < partCount; i++) {
        signal?.throwIfAborted();
        report({ phase: 'compare', done: i, total: partCount, file: archive });
        const chunk = await readRange(handle, i * partSize, Math.min(partSize, size - i * partSize));
        whole.update(chunk);
        partMd5s.push(createHash('md5').update(chunk).digest());
        body = multipart ? null : chunk;
      }
      const etags = [whole.digest('hex')];
      if (multipart) {
        etags.push(`${createHash('md5').update(Buffer.concat(partMd5s)).digest('hex')}-${partCount}`);
      }
      const unchanged = !!existing && existing.size === size && etags.includes(existing.etag);
      if (!unchanged) {
        let bytesDone = 0;
        const progress = () =>
          report({
            phase: 'upload',
            done: bytesDone === size ? 1 : 0,
            total: 1,
            bytesDone,
            bytesTotal: size,
            unchanged: 0,
            file: archive
          });
        progress();
        if (!multipart) {
          await client.put(key, body, contentTypeOf(archive, body), partMd5s[0], options.cacheControl);
          bytesDone = size;
          progress();
        } else {
          // Not cut short by the signal: once R2 has started the upload, only its id lets us drop
          // it, so a cancel while it is being started waits for the id and drops it below
          const uploadId = await client
            .unsignalled()
            .createMultipartUpload(key, 'application/zip', options.cacheControl);
          try {
            signal?.throwIfAborted();
            const partEtags = new Array(partCount);
            let next = 0;
            let failure = null;
            await Promise.all(
              Array.from({ length: Math.min(PART_CONCURRENCY, partCount) }, async () => {
                // A part that failed after its retries fails the upload: stop taking more
                while (next < partCount && !failure && !signal?.aborted) {
                  const i = next++;
                  const length = Math.min(partSize, size - i * partSize);
                  try {
                    const part = await readRange(handle, i * partSize, length);
                    partEtags[i] = await client.uploadPart(key, uploadId, i + 1, part, partMd5s[i]);
                    bytesDone += length;
                    progress();
                  } catch (err) {
                    failure ??= err;
                  }
                }
              })
            );
            signal?.throwIfAborted();
            if (failure) {
              throw failure;
            }
            await client.completeMultipartUpload(key, uploadId, partEtags);
          } catch (err) {
            // Parts left behind take space until dropped; the client's signal may be the reason
            // we are here, so drop them without it. One not dropped now is dropped by the next
            // upload of the archive.
            await client
              .unsignalled()
              .abortMultipartUpload(key, uploadId)
              .catch((abortErr) =>
                console.warn(`Dropping the multipart upload of ${key} failed: ${abortErr}`)
              );
            throw err;
          }
        }
      }
      // Uploads of this archive an earlier attempt left unfinished: stopped as it began, the editor
      // closed midway, or a start retried after R2 had started it. They hold space and show in the
      // bucket; the archive is in place now, so drop them.
      const failures = [];
      let dropped = 0;
      try {
        const cleaner = client.unsignalled();
        for (const upload of await cleaner.listMultipartUploads(key)) {
          if (upload.key === key) {
            await cleaner.abortMultipartUpload(key, upload.uploadId);
            dropped++;
          }
        }
      } catch (err) {
        failures.push(
          `Dropping unfinished uploads of ${archive} failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return {
        files: local.length,
        uploaded: unchanged ? 0 : 1,
        unchanged: unchanged ? 1 : 0,
        deleted: 0,
        bytes: unchanged ? 0 : size,
        failures,
        seconds: (Date.now() - started) / 1000,
        archive: { name: archive, size, sourceBytes: zip.sourceBytes, dropped }
      };
    } finally {
      await handle.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Uploads every file under `root` to `bucket` under `prefix`.
 *
 * @param {object} options
 * @param {string} options.root - Local folder
 * @param {string} options.bucket - Bucket name
 * @param {string} options.prefix - Key prefix, empty or ending in "/"
 * @param {string} options.accountId - Cloudflare account id
 * @param {string} options.accessKeyId - R2 API token access key id
 * @param {string} options.secretAccessKey - R2 API token secret
 * @param {string[]} [options.files] - Paths under `root` to upload, "/"-separated; all its files
 *   when absent
 * @param {{ path: string, content: string }[]} [options.extraFiles] - Text files made for the
 *   upload, by path under `root`; one replaces a file of the same path
 * @param {string} [options.archive] - Pack the files into one zip archive of this file name and
 *   upload that under the prefix instead; deleteStale does not apply to it
 * @param {boolean} [options.deleteStale] - Remove objects under the prefix the upload does not have
 * @param {string} [options.cacheControl] - Cache-Control of every object
 * @param {number} [options.concurrency] - Parallel requests
 * @param {AbortSignal} [options.signal] - Cancels the upload
 * @param {(progress: object) => void} [options.onProgress] - Called as the upload advances
 */
async function uploadFolderToR2(options) {
  const { root, bucket, prefix, accountId, accessKeyId, secretAccessKey, signal } = options;
  const concurrency = Math.max(1, Math.min(32, options.concurrency ?? 8));
  const report = (progress) => options.onProgress?.(progress);
  const started = Date.now();
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('The R2 account id, access key id and secret access key are required');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
    throw new Error(`"${bucket}" is not a valid bucket name`);
  }
  if (
    options.archive !== undefined &&
    (typeof options.archive !== 'string' ||
      /[\\/]/.test(options.archive) ||
      normalizeRelativePath(options.archive) !== options.archive)
  ) {
    throw new Error(`"${options.archive}" is not a file name for the archive`);
  }
  const stat = await fs.stat(root).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new Error(`${root} is not a folder`);
  }

  report({ phase: 'scan', done: 0, total: 0 });
  const local = await collectFiles(root, options.files, options.extraFiles);
  const client = new R2Client({ accountId, accessKeyId, secretAccessKey, bucket, signal });
  if (options.archive) {
    return uploadArchive(options, local, client, report, started);
  }
  report({ phase: 'list', done: 0, total: local.length });
  const remote = await client.list(prefix);

  // Hash every file to tell the changed ones; the bodies are read again when sent
  const uploads = [];
  let unchanged = 0;
  for (let i = 0; i < local.length; i++) {
    signal?.throwIfAborted();
    const file = local[i];
    report({ phase: 'compare', done: i, total: local.length, file: file.rel });
    let body = file.body;
    if (!body) {
      try {
        body = await fs.readFile(file.full);
      } catch (err) {
        throw new Error(`Cannot read ${file.rel}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
      }
    }
    const md5 = createHash('md5').update(body).digest();
    const key = prefix + file.rel;
    const existing = remote.get(key);
    if (existing && existing.size === body.length && existing.etag === md5.toString('hex')) {
      unchanged++;
      continue;
    }
    uploads.push({ key, rel: file.rel, full: file.full, body: file.body, size: body.length, md5 });
  }
  const localKeys = new Set(local.map((f) => prefix + f.rel));
  const stale = options.deleteStale ? [...remote.keys()].filter((key) => !localKeys.has(key)).sort() : [];

  const bytesTotal = uploads.reduce((sum, u) => sum + u.size, 0);
  let uploaded = 0;
  let bytesDone = 0;
  report({ phase: 'upload', done: 0, total: uploads.length, bytesDone, bytesTotal, unchanged });
  const uploadFailures = await runPool(uploads, concurrency, signal, async (u) => {
    const body = u.body ?? (await fs.readFile(u.full));
    await client.put(u.key, body, contentTypeOf(u.rel, body), u.md5, options.cacheControl);
    uploaded++;
    bytesDone += u.size;
    report({
      phase: 'upload',
      done: uploaded,
      total: uploads.length,
      bytesDone,
      bytesTotal,
      unchanged,
      file: u.rel
    });
  });
  signal?.throwIfAborted();

  let deleted = 0;
  const deleteFailures = await runPool(stale, concurrency, signal, async (key) => {
    await client.delete(key);
    deleted++;
    report({ phase: 'delete', done: deleted, total: stale.length, file: key });
  });
  signal?.throwIfAborted();

  return {
    files: local.length,
    uploaded,
    unchanged,
    deleted,
    bytes: bytesDone,
    failures: [...uploadFailures, ...deleteFailures],
    seconds: (Date.now() - started) / 1000
  };
}

module.exports = { uploadFolderToR2, parseDestination, signRequest, contentTypeOf };
