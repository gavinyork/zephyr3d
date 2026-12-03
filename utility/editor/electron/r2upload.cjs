'use strict';

/**
 * Uploads a folder to a Cloudflare R2 bucket through R2's S3-compatible API, for the editor's
 * "Build and Upload to R2" command. Runs in the main process: Node's crypto has the MD5 R2 reports
 * object contents by, and requests from here are not subject to the page's CORS.
 *
 * - Files are uploaded in parallel, each with a Content-Type browsers accept (module scripts and
 *   WebAssembly are refused under a wrong one).
 * - Files whose content R2 already holds are skipped, so uploading a new build again only sends
 *   what changed.
 * - With deleteStale, objects under the prefix the folder no longer has are removed.
 */

const { createHash, createHmac } = require('crypto');
const fs = require('fs/promises');
const path = require('path');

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
  '.otf': 'font/otf'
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
    this.host = `${accountId}.r2.cloudflarestorage.com`;
    this.bucket = bucket;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.signal = signal;
  }
  async request(method, key, { query, headers, body } = {}) {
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
        return text;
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
 * @param {boolean} [options.deleteStale] - Remove objects under the prefix the folder does not have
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
  const stat = await fs.stat(root).catch(() => null);
  if (!stat?.isDirectory()) {
    throw new Error(`${root} is not a folder`);
  }

  report({ phase: 'scan', done: 0, total: 0 });
  const local = await listLocalFiles(root);
  const client = new R2Client({ accountId, accessKeyId, secretAccessKey, bucket, signal });
  report({ phase: 'list', done: 0, total: local.length });
  const remote = await client.list(prefix);

  // Hash every file to tell the changed ones; the bodies are read again when sent
  const uploads = [];
  let unchanged = 0;
  for (let i = 0; i < local.length; i++) {
    signal?.throwIfAborted();
    const file = local[i];
    report({ phase: 'compare', done: i, total: local.length, file: file.rel });
    const body = await fs.readFile(file.full);
    const md5 = createHash('md5').update(body).digest();
    const key = prefix + file.rel;
    const existing = remote.get(key);
    if (existing && existing.size === body.length && existing.etag === md5.toString('hex')) {
      unchanged++;
      continue;
    }
    uploads.push({ key, rel: file.rel, full: file.full, size: body.length, md5 });
  }
  const localKeys = new Set(local.map((f) => prefix + f.rel));
  const stale = options.deleteStale ? [...remote.keys()].filter((key) => !localKeys.has(key)).sort() : [];

  const bytesTotal = uploads.reduce((sum, u) => sum + u.size, 0);
  let uploaded = 0;
  let bytesDone = 0;
  report({ phase: 'upload', done: 0, total: uploads.length, bytesDone, bytesTotal, unchanged });
  const uploadFailures = await runPool(uploads, concurrency, signal, async (u) => {
    const body = await fs.readFile(u.full);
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
