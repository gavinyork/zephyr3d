#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { TOOL_OUTPUT_SCHEMAS, validateInput, validateOutput } from './output-schemas/index.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IPC_TRANSPORT = !isMainThread && workerData?.transport === 'ipc';
const DEFAULT_PORT = Number(process.env.EDITOR_MCP_PORT ?? workerData?.port ?? (IPC_TRANSPORT ? 0 : 47231));
const BRIDGE_TOKEN =
  process.env.EDITOR_MCP_TOKEN || workerData?.token || crypto.randomBytes(12).toString('hex');
const DEFAULT_EDITOR_URL =
  process.env.EDITOR_URL || workerData?.editorUrl || 'http://127.0.0.1:8000/dist/index.html';
const ASSISTANT_TYPE_INDEX_PATH = path.resolve(
  __dirname,
  '..',
  'dist',
  'assistant',
  'zephyr-types-index.json'
);
const ASSISTANT_TYPES_VENDOR_ROOT = path.resolve(__dirname, '..', 'dist', 'vendor', 'zephyr3d');
const ASSISTANT_TYPE_PACKAGES = [
  'base',
  'device',
  'scene',
  'physics',
  'imgui',
  'backend-webgl',
  'backend-webgpu'
];
const MAX_TYPE_FILE_LINES = 240;
let assistantTypeIndexPromise = null;

function tokenizeSearchText(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^a-zA-Z0-9_]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function normalizeSearchValue(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

function scoreTypeEntry(entry, query, tokens) {
  const symbolLower = normalizeSearchValue(entry.symbol);
  const signatureLower = normalizeSearchValue(entry.signature);
  const docsLower = normalizeSearchValue(entry.docs);
  const jsDocLower = normalizeSearchValue(entry.jsDoc);
  let score = 0;
  if (symbolLower === query) {
    score += 120;
  } else if (symbolLower.endsWith(`.${query}`)) {
    score += 90;
  } else if (symbolLower.includes(query)) {
    score += 55;
  }
  if (signatureLower.includes(query)) {
    score += 24;
  }
  for (const token of tokens) {
    if (symbolLower.includes(token)) {
      score += 12;
    }
    if (entry.keywords?.includes(token)) {
      score += 8;
    }
    if (signatureLower.includes(token)) {
      score += 5;
    }
    if (docsLower.includes(token)) {
      score += 3;
    }
    if (jsDocLower.includes(token)) {
      score += 4;
    }
    if (entry.package === token) {
      score += 4;
    }
  }
  return score;
}

function summarizeTypeEntry(entry, score = undefined) {
  return {
    id: entry.id,
    package: entry.package,
    path: entry.path,
    symbol: entry.symbol,
    container_symbol: entry.containerSymbol,
    kind: entry.kind,
    signature: entry.signature,
    docs: entry.docs,
    js_doc: entry.jsDoc,
    start_line: entry.startLine,
    end_line: entry.endLine,
    // Only search results have a score: an undefined one would not match the output schema
    ...(score === undefined ? {} : { score })
  };
}

// The English guides: read from the documentation sources when the editor runs from a checkout,
// so edits show without a rebuild, else from the copy the build bundles
const ASSISTANT_GUIDES_PATH = path.resolve(__dirname, '..', 'dist', 'assistant', 'zephyr-guides.json');
const ASSISTANT_GUIDES_SOURCE_DIR = path.resolve(__dirname, '..', '..', '..', 'apps', 'doc', 'web', 'en');
const DEFAULT_GUIDE_LINES = 300;
const MAX_GUIDE_LINES = 1000;
let guideIndexPromise = null;

async function readGuideSources(dir, root, guides) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('_')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await readGuideSources(fullPath, root, guides);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      guides.push({
        path: path.relative(root, fullPath).replace(/\\/g, '/'),
        content: (await fs.readFile(fullPath, 'utf8')).replace(/\r\n/g, '\n')
      });
    }
  }
  return guides;
}

// Plural, -ing and -ed endings off, so that shadows finds shadow and lighting finds light
function stemGuideWord(word) {
  if (word.length > 5 && word.endsWith('ing')) {
    return word.slice(0, -3);
  }
  if (word.length > 4 && word.endsWith('ies')) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.length > 4 && /(ss|x|ch|sh)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) {
    return word.slice(0, -1);
  }
  if (word.length > 4 && word.endsWith('ed')) {
    return word.slice(0, -2);
  }
  return word;
}

function guideTerms(text) {
  return tokenizeSearchText(text)
    .filter((token) => !SEARCH_STOP_WORDS.has(token))
    .map(stemGuideWord);
}

// A guide split at its headings (#..####, not inside code fences) into sections, each indexed
// with its term counts: the heading path counts three times over the body
function parseGuide(guidePath, content) {
  const lines = content.split('\n');
  const sections = [];
  const stack = [];
  let title = '';
  let fence = false;
  let current = { heading: '', level: 0, startLine: 1 };
  const close = (endLine) => {
    if (endLine >= current.startLine) {
      sections.push({ ...current, endLine });
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    const match = fence ? null : /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (match) {
      close(i);
      const level = match[1].length;
      const text = match[2].replace(/`/g, '');
      if (level === 1 && !title) {
        title = text;
      }
      while (stack.length && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      stack.push({ level, text });
      current = { heading: stack.map((item) => item.text).join(' > '), level, startLine: i + 1 };
    }
  }
  close(lines.length);
  const guide = { path: guidePath, title: title || guidePath, lines, sections: [] };
  for (const section of sections) {
    const body = lines.slice(section.startLine - 1, section.endLine).join('\n');
    const terms = new Map();
    for (const term of guideTerms(body)) {
      terms.set(term, (terms.get(term) ?? 0) + 1);
    }
    for (const term of guideTerms(`${guide.title} ${section.heading}`)) {
      terms.set(term, (terms.get(term) ?? 0) + 3);
    }
    let length = 0;
    for (const count of terms.values()) {
      length += count;
    }
    if (length > 0) {
      guide.sections.push({ ...section, guide, terms, length });
    }
  }
  return guide;
}

async function loadGuideIndex() {
  if (!guideIndexPromise) {
    guideIndexPromise = (async () => {
      let rawGuides = null;
      let source = ASSISTANT_GUIDES_SOURCE_DIR;
      try {
        if ((await fs.stat(ASSISTANT_GUIDES_SOURCE_DIR)).isDirectory()) {
          rawGuides = await readGuideSources(ASSISTANT_GUIDES_SOURCE_DIR, ASSISTANT_GUIDES_SOURCE_DIR, []);
        }
      } catch {
        rawGuides = null;
      }
      if (!rawGuides?.length) {
        source = ASSISTANT_GUIDES_PATH;
        rawGuides = JSON.parse(await fs.readFile(ASSISTANT_GUIDES_PATH, 'utf8')).guides;
      }
      const guides = rawGuides.map((guide) => parseGuide(guide.path, guide.content));
      const sections = guides.flatMap((guide) => guide.sections);
      const documentFrequency = new Map();
      let totalLength = 0;
      for (const section of sections) {
        totalLength += section.length;
        for (const term of section.terms.keys()) {
          documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
        }
      }
      return {
        source,
        guides,
        byPath: new Map(guides.map((guide) => [guide.path.toLowerCase(), guide])),
        sections,
        documentFrequency,
        averageLength: sections.length ? totalLength / sections.length : 1
      };
    })().catch((err) => {
      guideIndexPromise = null;
      throw new Error(
        `The bundled guides are unavailable (${ASSISTANT_GUIDES_PATH}): ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }
  return await guideIndexPromise;
}

// Okapi BM25 over the sections, times the share of the keywords a section holds so that sections
// with every keyword come first
function searchGuides(index, query, limit) {
  const terms = [...new Set(guideTerms(query))];
  if (!terms.length) {
    return [];
  }
  const k1 = 1.2;
  const b = 0.75;
  const count = index.sections.length;
  const hits = [];
  for (const section of index.sections) {
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      const tf = section.terms.get(term);
      if (!tf) {
        continue;
      }
      matched++;
      const n = index.documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (count - n + 0.5) / (n + 0.5));
      score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * section.length) / index.averageLength));
    }
    if (matched) {
      hits.push({ section, score: score * (matched / terms.length) });
    }
  }
  hits.sort((x, y) => y.score - x.score);
  return hits.slice(0, limit).map((hit) => ({ ...hit, terms }));
}

// The first body line of a section that holds a keyword, for the search results
function guideSnippet(section, terms) {
  const lines = section.guide.lines.slice(section.startLine, section.endLine);
  let fence = false;
  let fallback = '';
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    const text = line.trim();
    if (!text || fence) {
      continue;
    }
    fallback ||= text;
    const words = new Set(guideTerms(text));
    if (terms.some((term) => words.has(term))) {
      return text.length > 220 ? `${text.slice(0, 219)}…` : text;
    }
  }
  return fallback.length > 220 ? `${fallback.slice(0, 219)}…` : fallback;
}

function findGuide(index, rawPath) {
  let key = String(rawPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^en\//i, '')
    .toLowerCase();
  if (key && !key.endsWith('.md')) {
    key = `${key}.md`;
  }
  return index.byPath.get(key) ?? null;
}

// Skills: Markdown instructions for kinds of tasks, with a front matter of name and description.
// The editor ships some next to this file; a project keeps its own in /skills, which take the
// place of a shipped skill of the same name.
const BUILTIN_SKILLS_DIR = path.resolve(__dirname, 'skills');
let builtinSkillsPromise = null;

function parseSkill(text, fallbackName) {
  const content = String(text ?? '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(content);
  const fields = {};
  if (match) {
    for (const line of match[1].split('\n')) {
      const field = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
      if (field) {
        fields[field[1].toLowerCase()] = field[2].trim().replace(/^(['"])(.*)\1$/, '$2');
      }
    }
  }
  return {
    name: fields.name || fallbackName,
    description: fields.description || '',
    body: match ? content.slice(match[0].length).trim() : content.trim()
  };
}

async function loadBuiltinSkills() {
  if (!builtinSkillsPromise) {
    builtinSkillsPromise = (async () => {
      let names = [];
      try {
        names = (await fs.readdir(BUILTIN_SKILLS_DIR)).filter((name) => name.toLowerCase().endsWith('.md')).sort();
      } catch {
        return [];
      }
      const skills = [];
      for (const file of names) {
        const skill = parseSkill(await fs.readFile(path.join(BUILTIN_SKILLS_DIR, file), 'utf8'), file.slice(0, -3));
        skills.push({ ...skill, name: file.slice(0, -3), source: 'builtin' });
      }
      return skills;
    })();
  }
  return await builtinSkillsPromise;
}

// The shipped skills, those of enabled editor plugins and those of the open project, each replacing
// one of the same name before it (a plugin skill a shipped one, a project skill either); the project
// ones are left out, with a note why, when no project is open
async function loadSkills() {
  const builtin = await loadBuiltinSkills();
  let project = [];
  let projectNote = null;
  try {
    const result = await bridge.send('skills_project_read', {}, 10000);
    if (result?.err) {
      projectNote = result.err;
    } else {
      project = (result?.skills ?? []).map((skill) => ({
        ...parseSkill(skill.content, skill.name),
        name: skill.name,
        source: 'project'
      }));
    }
  } catch (err) {
    projectNote = `Project skills are unavailable: ${err instanceof Error ? err.message : String(err)}`;
  }
  const byName = new Map(builtin.map((skill) => [skill.name, skill]));
  for (const skill of [...pluginSkills, ...project]) {
    byName.set(skill.name, skill);
  }
  return { skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)), projectNote };
}

async function loadAssistantTypeIndex() {
  if (!assistantTypeIndexPromise) {
    assistantTypeIndexPromise = fs
      .readFile(ASSISTANT_TYPE_INDEX_PATH, 'utf8')
      .then((text) => JSON.parse(text))
      .catch((err) => {
        assistantTypeIndexPromise = null;
        throw new Error(
          `Bundled Zephyr3D type index is unavailable at ${ASSISTANT_TYPE_INDEX_PATH}: ${err instanceof Error ? err.message : String(err)}`
        );
      });
  }
  return await assistantTypeIndexPromise;
}

function resolveBundledTypeFile(packageName, relativePath) {
  const normalizedPackage = String(packageName || '').trim();
  if (!ASSISTANT_TYPE_PACKAGES.includes(normalizedPackage)) {
    throw new Error(`Unsupported type package: ${normalizedPackage}`);
  }
  const normalizedRelativePath = String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!normalizedRelativePath) {
    throw new Error('Type file path is required');
  }
  const candidate = path.resolve(ASSISTANT_TYPES_VENDOR_ROOT, normalizedRelativePath);
  const packageRoot = path.resolve(ASSISTANT_TYPES_VENDOR_ROOT, normalizedPackage);
  if (!candidate.startsWith(`${packageRoot}${path.sep}`) || path.extname(candidate) !== '.ts') {
    throw new Error(`Invalid type file path: ${normalizedRelativePath}`);
  }
  return candidate;
}

async function readBundledTypeFileExcerpt(packageName, relativePath, startLine, endLine) {
  const filePath = resolveBundledTypeFile(packageName, relativePath);
  const text = await fs.readFile(filePath, 'utf8');
  const lines = text.replace(/\r/g, '').split('\n');
  const maxLine = lines.length;
  const normalizedStart = Math.max(1, Math.min(Number(startLine) || 1, maxLine));
  const normalizedEnd = Math.max(
    normalizedStart,
    Math.min(Number(endLine) || normalizedStart + MAX_TYPE_FILE_LINES - 1, maxLine)
  );
  const actualEnd = Math.min(normalizedEnd, normalizedStart + MAX_TYPE_FILE_LINES - 1);
  return {
    package: packageName,
    path: relativePath,
    file_path: filePath,
    total_lines: maxLine,
    start_line: normalizedStart,
    end_line: actualEnd,
    truncated: actualEnd < normalizedEnd,
    content: lines.slice(normalizedStart - 1, actualEnd).join('\n')
  };
}

function findTypeEntryByReference(index, reference, packageName) {
  const normalizedReference = String(reference || '').trim();
  if (!normalizedReference) {
    return null;
  }
  const filtered = index.entries.filter(
    (entry) =>
      (!packageName || entry.package === packageName) &&
      (entry.id === normalizedReference || entry.symbol === normalizedReference)
  );
  if (!filtered.length) {
    return null;
  }
  return filtered.sort(
    (a, b) => (a.symbol === normalizedReference ? -1 : 0) - (b.symbol === normalizedReference ? -1 : 0)
  )[0];
}

class EditorBridgeServer {
  constructor(port, token) {
    this.port = port;
    this.token = token;
    this.server = net.createServer((socket) => this.handleSocket(socket));
    this.client = null;
    this.clientInfo = null;
    // The play window of a play session: it answers play requests only, and
    // connects with a token issued for that session instead of the editor's.
    this.playClient = null;
    this.playInfo = null;
    this.playToken = null;
    this.playStopping = false;
    this.playEndReason = null;
    this.playWaiters = [];
    this.nextId = 1;
    this.pending = new Map();
    this.waiters = [];
  }

  listen() {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        if (err?.code === 'EADDRINUSE' && this.port !== 0) {
          log(`Editor MCP preferred bridge port ${this.port} is in use; falling back to an ephemeral port.`);
          this.port = 0;
          this.server.listen(0, '127.0.0.1');
          return;
        }
        reject(err);
      };
      this.server.once('error', onError);
      this.server.listen(this.port, '127.0.0.1', () => {
        this.server.off('error', onError);
        const address = this.server.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
        }
        resolve();
      });
    });
  }

  handleSocket(socket) {
    let handshake = Buffer.alloc(0);
    let websocketReady = false;
    let frameBuffer = Buffer.alloc(0);
    const fragmentedMessage = {
      opcode: 0,
      chunks: []
    };

    socket.on('data', (chunk) => {
      if (!websocketReady) {
        handshake = Buffer.concat([handshake, chunk]);
        const marker = handshake.indexOf('\r\n\r\n');
        if (marker < 0) {
          return;
        }
        const head = handshake.slice(0, marker).toString('utf8');
        const rest = handshake.slice(marker + 4);
        try {
          this.acceptWebSocket(socket, head);
          websocketReady = true;
          if (rest.length > 0) {
            frameBuffer = Buffer.concat([frameBuffer, rest]);
            frameBuffer = this.processFrames(socket, frameBuffer, fragmentedMessage);
          }
        } catch (err) {
          socket.destroy();
          log(`WebSocket handshake failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      frameBuffer = Buffer.concat([frameBuffer, chunk]);
      frameBuffer = this.processFrames(socket, frameBuffer, fragmentedMessage);
    });

    socket.on('close', () => {
      if (this.client === socket) {
        this.client = null;
        this.clientInfo = null;
        this.rejectPending(socket, 'Editor bridge disconnected');
        // The plugins that registered them went with the page
        updatePluginCatalog(null);
      }
      if (this.playClient === socket) {
        this.playClient = null;
        this.playInfo = null;
        if (!this.playStopping) {
          this.playEndReason = 'The play window closed or its page crashed';
        }
        this.rejectPending(socket, this.playEndReason ?? 'The play session stopped');
      }
    });
  }

  acceptWebSocket(socket, head) {
    const lines = head.split('\r\n');
    const request = lines.shift() || '';
    if (!request.startsWith('GET /editor-mcp ')) {
      throw new Error(`unexpected request: ${request}`);
    }
    const headers = new Map();
    for (const line of lines) {
      const index = line.indexOf(':');
      if (index > 0) {
        headers.set(line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim());
      }
    }
    const key = headers.get('sec-websocket-key');
    if (!key) {
      throw new Error('missing Sec-WebSocket-Key');
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        ''
      ].join('\r\n')
    );
  }

  processFrames(socket, buffer, fragmentedMessage) {
    let offset = 0;
    while (buffer.length - offset >= 2) {
      const first = buffer[offset];
      const second = buffer[offset + 1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let headerLength = 2;
      if (length === 126) {
        if (buffer.length - offset < 4) {
          break;
        }
        length = buffer.readUInt16BE(offset + 2);
        headerLength = 4;
      } else if (length === 127) {
        if (buffer.length - offset < 10) {
          break;
        }
        const high = buffer.readUInt32BE(offset + 2);
        const low = buffer.readUInt32BE(offset + 6);
        length = high * 2 ** 32 + low;
        headerLength = 10;
      }
      const maskLength = masked ? 4 : 0;
      const frameEnd = offset + headerLength + maskLength + length;
      if (buffer.length < frameEnd) {
        break;
      }
      let payload = buffer.slice(offset + headerLength + maskLength, frameEnd);
      if (masked) {
        const mask = buffer.slice(offset + headerLength, offset + headerLength + 4);
        payload = Buffer.from(payload.map((value, index) => value ^ mask[index % 4]));
      }
      offset = frameEnd;
      if (opcode === 0x8) {
        socket.end();
        continue;
      }
      if (opcode === 0x9) {
        socket.write(encodeWebSocketFrame(payload, 0x0a));
        continue;
      }
      if (opcode === 0x0) {
        if (!fragmentedMessage.opcode) {
          log('Ignoring unexpected WebSocket continuation frame without an active fragmented message.');
          continue;
        }
        fragmentedMessage.chunks.push(payload);
        if (fin) {
          const message = Buffer.concat(fragmentedMessage.chunks);
          const messageOpcode = fragmentedMessage.opcode;
          fragmentedMessage.opcode = 0;
          fragmentedMessage.chunks = [];
          if (messageOpcode === 0x1) {
            this.handleMessage(socket, message.toString('utf8'));
          }
        }
        continue;
      }
      if (opcode === 0x1) {
        if (!fin) {
          fragmentedMessage.opcode = opcode;
          fragmentedMessage.chunks = [payload];
          continue;
        }
        this.handleMessage(socket, payload.toString('utf8'));
      }
    }
    return buffer.slice(offset);
  }

  handleMessage(socket, text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      log(`Invalid editor bridge JSON: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (msg.type === 'hello' && msg.role === 'play') {
      if (!this.playToken || !tokenMatches(this.playToken, msg.token)) {
        log('Rejecting play bridge connection with an invalid token.');
        socket.end();
        return;
      }
      if (this.playClient && this.playClient !== socket) {
        this.playClient.end();
      }
      this.playClient = socket;
      this.playInfo = { href: msg.href ?? null, connected_at: new Date().toISOString() };
      for (const waiter of this.playWaiters.splice(0)) {
        waiter();
      }
      return;
    }
    if (msg.type === 'hello') {
      if (!tokenMatches(this.token, msg.token)) {
        log('Rejecting editor bridge connection with an invalid token.');
        socket.end();
        return;
      }
      if (this.client && this.client !== socket) {
        this.client.end();
      }
      this.client = socket;
      this.clientInfo = {
        href: msg.href ?? null,
        user_agent: msg.userAgent ?? null,
        connected_at: new Date().toISOString()
      };
      // A new page sends the toolsets of its own plugins next
      updatePluginCatalog(null);
      for (const waiter of this.waiters.splice(0)) {
        waiter();
      }
      return;
    }
    if (msg.type === 'plugin_catalog') {
      if (socket === this.client) {
        updatePluginCatalog(msg.catalog);
      }
      return;
    }
    if (Object.prototype.hasOwnProperty.call(msg, 'id')) {
      const pending = this.pending.get(msg.id);
      // Only the socket a request went to may answer it
      if (pending && pending.socket === socket) {
        clearTimeout(pending.timer);
        this.pending.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || String(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
    }
  }

  send(method, params, timeoutMs = 30000, role = 'editor') {
    const socket = role === 'play' ? this.playClient : this.client;
    if (!socket) {
      throw new Error(
        role === 'play'
          ? this.playEndReason
            ? `${this.playEndReason}; start a new session with play_start`
            : 'No play session is running; start one with play_start'
          : 'No editor window is connected. Launch the Electron editor and wait for editor_wait_ready.'
      );
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params: params ?? {} });
    socket.write(encodeWebSocketFrame(Buffer.from(payload, 'utf8'), 0x1));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            role === 'play'
              ? `The play session did not answer ${method} within ${timeoutMs} ms (a script may be stuck in a loop); call play_stop to end it`
              : `Editor bridge call timed out: ${method}`
          )
        );
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, socket });
    });
  }

  rejectPending(socket, message) {
    for (const [id, pending] of this.pending) {
      if (pending.socket === socket) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(new Error(message));
      }
    }
  }

  // Accepts a play window that connects with this token, replacing any session before.
  beginPlaySession(token) {
    this.endPlaySession();
    this.playToken = token;
    this.playStopping = false;
    this.playEndReason = null;
  }

  endPlaySession() {
    this.playToken = null;
    if (this.playClient) {
      this.playStopping = true;
      this.playEndReason = null;
      this.playClient.end();
    }
  }

  async waitForPlayClient(timeoutMs) {
    if (this.playClient) {
      return;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.playWaiters.indexOf(onReady);
        if (index >= 0) {
          this.playWaiters.splice(index, 1);
        }
        reject(new Error('The play window did not connect in time'));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.playWaiters.push(onReady);
    });
  }

  async waitForClient(timeoutMs = 30000) {
    if (this.client) {
      return this.clientInfo;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(onReady);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        reject(new Error('Timed out waiting for editor page connection'));
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.waiters.push(onReady);
    });
    return this.clientInfo;
  }

  getInfo() {
    return {
      port: this.port,
      token: this.token,
      connected: !!this.client,
      client: this.clientInfo
    };
  }

  async close() {
    const client = this.client;
    this.client = null;
    this.clientInfo = null;
    if (client && !client.destroyed) {
      client.destroy();
    }
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Editor bridge server is shutting down'));
    }
    this.pending.clear();
    for (const waiter of this.waiters.splice(0)) {
      waiter();
    }
    if (!this.server.listening) {
      return;
    }
    await new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }
}

function tokenMatches(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') {
    return false;
  }
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const actualBuffer = Buffer.from(actual, 'utf8');
  return (
    expectedBuffer.length === actualBuffer.length && crypto.timingSafeEqual(expectedBuffer, actualBuffer)
  );
}

function encodeWebSocketFrame(payload, opcode) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    header.writeUInt32BE(length >>> 0, 6);
  }
  return Buffer.concat([header, payload]);
}

const bridge = new EditorBridgeServer(DEFAULT_PORT, BRIDGE_TOKEN);
await bridge.listen();
log(`Editor MCP bridge listening on ws://127.0.0.1:${bridge.port}/editor-mcp`);
if (IPC_TRANSPORT) {
  parentPort?.postMessage({
    type: 'ready',
    bridge: bridge.getInfo()
  });
}

// PBR classes are listed first on purpose: they are the recommended default
// for realistic surfaces, and enum ordering measurably biases LLM tool calls.
const MATERIAL_CLASSES = [
  'PBRMetallicRoughnessMaterial',
  'PBRSpecularGlossinessMaterial',
  'OpenPBRMaterial',
  'UnlitMaterial',
  'LambertMaterial',
  'BlinnMaterial',
  'StandardSpriteMaterial'
];

const UV_AXIS_VALUES = ['x', 'y', 'z', '-x', '-y', '-z'];
const POSITIVE_AXIS_VALUES = ['x', 'y', 'z'];
const UV_MODE_VALUES = ['default', 'normalized', 'worldLength', 'planar', 'box', 'cylindrical', 'spherical'];
const COORDINATE_SYSTEM_SCHEMA_VALUES = ['editor', 'y_up', 'z_up'];
const COORDINATE_REMAP_SCHEMA_VALUES = ['none', 'z_up_to_y_up', 'y_up_to_z_up'];
const SURFACE_TYPE_SCHEMA_VALUES = ['bezier_patch'];
const CURVE_TYPE_SCHEMA_VALUES = ['polyline', 'bezier', 'catmull_rom', 'nurbs'];
// Asset types of asset_search, as the editor's mcpassetquery.ts classifies files by extension
const ASSET_TYPE_NAMES = [
  'texture',
  'model',
  'animation',
  'prefab',
  'mesh',
  'material',
  'blueprint',
  'scene',
  'script',
  'hair',
  'font',
  'ui',
  'atlas',
  'theme',
  'language',
  'audio',
  'video',
  'data',
  'other'
];
const SCRIPT_TARGET_VALUES = ['selected', 'scene', 'node'];
const SCRIPT_ATTACH_MODE_VALUES = ['replace_same_path', 'append', 'replace_all'];
const NODE_REPARENT_TRANSFORM_MODE_VALUES = ['preserve_world', 'preserve_local'];
const SCRIPT_CONFIG_SCHEMA = {
  oneOf: [{ type: 'object', additionalProperties: true }, { type: 'array', items: {} }, { type: 'null' }],
  description:
    'Optional JSON-serializable script config. Use an object for named scriptProp values or an array when the script expects one.'
};

function numberTupleSchema(length, description) {
  return {
    type: 'array',
    minItems: length,
    maxItems: length,
    items: { type: 'number' },
    description
  };
}

function integerSchema(minimum, maximum, description) {
  const schema = {
    type: 'integer',
    minimum
  };
  if (maximum !== undefined) {
    schema.maximum = maximum;
  }
  if (description) {
    schema.description = description;
  }
  return schema;
}

function numberSchema(options = {}) {
  const schema = {
    type: 'number'
  };
  if (options.minimum !== undefined) {
    schema.minimum = options.minimum;
  }
  if (options.maximum !== undefined) {
    schema.maximum = options.maximum;
  }
  if (options.exclusiveMinimum !== undefined) {
    schema.exclusiveMinimum = options.exclusiveMinimum;
  }
  if (options.description) {
    schema.description = options.description;
  }
  return schema;
}

function createCoordinateRemapSchema() {
  return {
    description:
      'Optional axis remap applied after coordinate_system. Use a preset string or explicit axis mapping.',
    oneOf: [
      {
        type: 'string',
        enum: COORDINATE_REMAP_SCHEMA_VALUES
      },
      {
        type: 'object',
        properties: {
          axes: {
            type: 'array',
            minItems: 3,
            maxItems: 3,
            items: { type: 'string', enum: UV_AXIS_VALUES },
            description: 'Explicit X/Y/Z source axes, for example ["x", "z", "-y"].'
          }
        },
        required: ['axes']
      }
    ]
  };
}

function createUvSpecSchema() {
  return {
    type: 'object',
    description: 'Optional UV generation and remapping settings for generated vertices.',
    properties: {
      mode: {
        type: 'string',
        enum: UV_MODE_VALUES,
        description: 'UV generation mode.'
      },
      axes: {
        type: 'array',
        minItems: 2,
        maxItems: 2,
        items: { type: 'string', enum: UV_AXIS_VALUES },
        description: 'U/V source axes, for example ["x", "z"].'
      },
      axis: {
        type: 'string',
        enum: POSITIVE_AXIS_VALUES,
        description: 'Primary positive axis for cylindrical or spherical mapping.'
      },
      origin: numberTupleSchema(3, 'Mapping origin as [x, y, z].'),
      size: numberTupleSchema(2, 'Planar or box mapping size as [width, height].'),
      tile_size: numberTupleSchema(2, 'World-space tiling size as [u, v].'),
      scale: numberTupleSchema(2, 'UV scale as [u, v].'),
      offset: numberTupleSchema(2, 'UV offset as [u, v].'),
      flip_u: { type: 'boolean' },
      flip_v: { type: 'boolean' },
      swap_uv: { type: 'boolean' },
      repeat: numberTupleSchema(2, 'Repeat multiplier as [u, v].')
    }
  };
}

function createBaseNodeProperties() {
  return {
    id: {
      type: 'string',
      description: 'Optional caller-defined node identifier for your own bookkeeping.'
    },
    coordinate_system: {
      type: 'string',
      enum: COORDINATE_SYSTEM_SCHEMA_VALUES,
      description: 'Coordinate system used by this node before coordinate_remap is applied.'
    },
    coordinate_remap: { $ref: '#/$defs/coordinate_remap' },
    position: numberTupleSchema(3, 'Optional local translation as [x, y, z].'),
    rotation: numberTupleSchema(4, 'Optional local rotation quaternion as [x, y, z, w].'),
    scale: numberTupleSchema(3, 'Optional local scale as [x, y, z].'),
    preserve_winding: {
      type: 'boolean',
      description: 'When true, keep triangle winding exactly as generated instead of auto-matching normals.'
    },
    uv: { $ref: '#/$defs/uv_spec' }
  };
}

function createBoxNodeSchema() {
  return {
    type: 'object',
    description: 'Axis-aligned box primitive.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['box'] },
      size: numberTupleSchema(3, 'Optional box size as [x, y, z]. Defaults to [1, 1, 1].')
    },
    required: ['type']
  };
}

function createCylinderNodeSchema() {
  return {
    type: 'object',
    description: 'Cylinder primitive with capped top and bottom.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['cylinder'] },
      radius: numberSchema({ exclusiveMinimum: 0, description: 'Cylinder radius. Defaults to 0.5.' }),
      height: numberSchema({ exclusiveMinimum: 0, description: 'Cylinder height. Defaults to 1.' }),
      segments: integerSchema(3, 512, 'Radial segment count. Defaults to 32.')
    },
    required: ['type']
  };
}

function createSphereNodeSchema() {
  return {
    type: 'object',
    description: 'UV sphere primitive.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['sphere'] },
      radius: numberSchema({ exclusiveMinimum: 0, description: 'Sphere radius. Defaults to 0.5.' }),
      width_segments: integerSchema(3, 512, 'Horizontal segment count. Defaults to 32.'),
      height_segments: integerSchema(2, 256, 'Vertical segment count. Defaults to 16.')
    },
    required: ['type']
  };
}

function createRevolveNodeSchema() {
  return {
    type: 'object',
    description: 'Surface of revolution built from a [radius, height] profile.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['revolve'] },
      profile: {
        type: 'array',
        minItems: 2,
        items: numberTupleSchema(2, 'Profile point as [radius, height]. Radius must be non-negative.'),
        description: 'Ordered profile points, each as [radius, height].'
      },
      segments: integerSchema(3, 1024, 'Revolution segment count. Defaults to 64.'),
      cap_top: { type: 'boolean' },
      cap_bottom: { type: 'boolean' }
    },
    required: ['type', 'profile']
  };
}

function createExtrudeNodeSchema() {
  return {
    type: 'object',
    description:
      'Prism: a closed [x, z] outline swept straight up along +Y from y = 0. Good for building plans (L, U, T shapes), slabs with chamfered or rounded corners, kerbs and walls. The outline may be concave but must not cross itself.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['extrude'] },
      profile: {
        type: 'array',
        minItems: 3,
        items: numberTupleSchema(2, 'Outline point as [x, z].'),
        description: 'Outline points in order, either winding; the last point joins the first.'
      },
      height: { type: 'number', exclusiveMinimum: 0, description: 'Extent along +Y. Defaults to 1.' },
      cap_top: { type: 'boolean', description: 'Close the top. Defaults to true.' },
      cap_bottom: { type: 'boolean', description: 'Close the bottom. Defaults to true.' },
      smooth_angle: {
        type: 'number',
        minimum: 0,
        description:
          'Corners turning by less than this many degrees get smoothed wall normals, so sampled arcs shade round. Defaults to 30; 0 keeps all corners sharp.'
      }
    },
    required: ['type', 'profile']
  };
}

function createSurfacePatchSchema() {
  return {
    description: 'Bezier patch definition using 16 indices, 16 inline points, or a patch object.',
    oneOf: [
      {
        type: 'array',
        minItems: 16,
        maxItems: 16,
        items: { type: 'integer', minimum: 0 },
        description: 'Sixteen control point indices into control_points.'
      },
      {
        type: 'array',
        minItems: 16,
        maxItems: 16,
        items: numberTupleSchema(3, 'Inline control point as [x, y, z].'),
        description: 'Sixteen inline control points.'
      },
      {
        type: 'object',
        properties: {
          indices: {
            type: 'array',
            minItems: 16,
            maxItems: 16,
            items: { type: 'integer', minimum: 0 },
            description: 'Sixteen control point indices into control_points.'
          },
          points: {
            type: 'array',
            minItems: 16,
            maxItems: 16,
            items: numberTupleSchema(3, 'Inline control point as [x, y, z].'),
            description: 'Sixteen inline control points.'
          },
          mirror: numberTupleSchema(3, 'Per-axis mirror multiplier, for example [-1, 1, 1].'),
          reverse_u: { type: 'boolean' },
          reverse_v: { type: 'boolean' },
          flip_winding: { type: 'boolean' },
          flip_normals: { type: 'boolean' }
        },
        anyOf: [{ required: ['indices'] }, { required: ['points'] }]
      }
    ]
  };
}

function createSurfaceNodeSchema() {
  return {
    type: 'object',
    description: 'Bezier patch surface assembled from one or more bicubic patches.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['surface'] },
      surface_type: {
        type: 'string',
        enum: SURFACE_TYPE_SCHEMA_VALUES,
        description: 'Surface implementation. Only bezier_patch is currently supported.'
      },
      control_points: {
        type: 'array',
        minItems: 1,
        items: numberTupleSchema(3, 'Control point as [x, y, z].'),
        description: 'Shared control points referenced by patch indices.'
      },
      patches: {
        type: 'array',
        minItems: 1,
        items: createSurfacePatchSchema(),
        description: 'One or more bicubic Bezier patches.'
      },
      segments_u: integerSchema(1, 256, 'Subdivision count in the U direction. Defaults to 16.'),
      segments_v: integerSchema(1, 256, 'Subdivision count in the V direction. Defaults to segments_u.'),
      flip_winding: { type: 'boolean' },
      flip_normals: { type: 'boolean' },
      normal_orientation: {
        type: 'string',
        enum: ['patch', 'outward', 'inward'],
        description: 'Normal orientation strategy after tessellation.'
      },
      smooth_seams: { type: 'boolean' },
      seam_tolerance: numberSchema({
        exclusiveMinimum: 0,
        description: 'Normal welding tolerance for shared vertices. Defaults to 1e-5.'
      }),
      double_sided: { type: 'boolean' },
      backface_offset: numberSchema({
        minimum: 0,
        description: 'Optional inward offset applied when duplicating backfaces.'
      })
    },
    required: ['type', 'patches']
  };
}

function createCurveNodeSchema() {
  return {
    type: 'object',
    description: 'Curve-driven ribbon or tube mesh.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['curve'] },
      curve_type: {
        type: 'string',
        enum: CURVE_TYPE_SCHEMA_VALUES,
        description:
          'Curve interpolation mode. Use catmull_rom for Catmull-Rom splines. Defaults to polyline.'
      },
      shape: {
        type: 'string',
        enum: ['tube', 'ribbon'],
        description: 'Generated geometry style. Defaults to tube.'
      },
      points: {
        type: 'array',
        minItems: 2,
        items: numberTupleSchema(3, 'Curve control point as [x, y, z].'),
        description: 'Curve control points.'
      },
      degree: integerSchema(1, undefined, 'NURBS degree. Defaults to 3 when curve_type is nurbs.'),
      knots: {
        type: 'array',
        minItems: 2,
        items: { type: 'number' },
        description: 'Optional NURBS knot vector.'
      },
      weights: {
        type: 'array',
        minItems: 1,
        items: numberSchema({ exclusiveMinimum: 0 }),
        description: 'Optional positive NURBS weights.'
      },
      radius: numberSchema({ exclusiveMinimum: 0, description: 'Tube radius. Defaults to 0.05.' }),
      radii: {
        type: 'array',
        minItems: 1,
        items: numberSchema({ exclusiveMinimum: 0 }),
        description: 'Optional per-sample tube radii.'
      },
      width: numberSchema({ exclusiveMinimum: 0, description: 'Ribbon width. Defaults to 1.' }),
      widths: {
        type: 'array',
        minItems: 1,
        items: numberSchema({ exclusiveMinimum: 0 }),
        description: 'Optional per-sample ribbon widths.'
      },
      thickness: numberSchema({ minimum: 0, description: 'Ribbon thickness. Defaults to 0.' }),
      thicknesses: {
        type: 'array',
        minItems: 1,
        items: numberSchema({ minimum: 0 }),
        description: 'Optional per-sample ribbon thickness values.'
      },
      up: numberTupleSchema(3, 'Preferred ribbon up direction as [x, y, z].'),
      radial_segments: integerSchema(3, 128, 'Tube radial segment count. Defaults to 12.'),
      tubular_segments: integerSchema(1, 512, 'Sampling density along the curve. Defaults to 16.'),
      closed: { type: 'boolean' },
      cap_start: { type: 'boolean' },
      cap_end: { type: 'boolean' }
    },
    required: ['type', 'points']
  };
}

function createMeshNodeSchema() {
  return {
    type: 'object',
    description: 'Explicit triangle mesh. Use when primitives, curves, or patches are insufficient.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['mesh'] },
      positions: {
        type: 'array',
        minItems: 1,
        items: numberTupleSchema(3, 'Vertex position as [x, y, z].'),
        description: 'Vertex positions.'
      },
      normals: {
        type: 'array',
        minItems: 1,
        items: numberTupleSchema(3, 'Vertex normal as [x, y, z].'),
        description: 'Optional vertex normals. Must match positions length when provided.'
      },
      uvs: {
        type: 'array',
        minItems: 1,
        items: numberTupleSchema(2, 'Vertex UV as [u, v].'),
        description: 'Optional vertex UVs. Must match positions length when provided.'
      },
      indices: {
        type: 'array',
        minItems: 3,
        items: { type: 'integer', minimum: 0 },
        description: 'Triangle indices into positions.'
      }
    },
    required: ['type', 'positions', 'indices']
  };
}

function createScriptNodeSchema() {
  return {
    type: 'object',
    description:
      'Execute a restricted local JavaScript generator that returns triangle mesh data. Use this when built-in primitives, curves, surfaces, CSG, and explicit mesh arrays are not ergonomic enough.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['script'] },
      script: {
        type: 'object',
        description:
          'Restricted JavaScript. The script must define an entry function, defaulting to generate(api, input), and return either { positions, indices, normals?, uvs? } or api.mesh().build(). Available API: api.mesh(); api.math (full standard Math surface except random, plus TAU/clamp/lerp/inverseLerp/remap/fract/mod/step/smoothstep/smootherstep/degToRad/radToDeg/hash; the Math global inside the script is aliased to it); api.rng(seed) -> { next(), range(min,max), int(min,max) } deterministic seeded PRNG; api.noise { value2, value3, fbm2, fbm3 } deterministic value noise for organic displacement (rocks, terrain, surface detail); api.vec3 { add, sub, scale, dot, cross, normalize, length, distance, lerp }; api.curve { catmullRom(p0,p1,p2,p3,t), bezier(points,t) }; api.assert(); api.check(); api.progress(). All randomness is seeded and deterministic - the same spec always regenerates identical geometry. No network, filesystem, DOM, Node.js, eval, or dynamic imports are available.',
        properties: {
          language: {
            type: 'string',
            enum: ['javascript', 'js'],
            description: 'Script language. Omit or use javascript.'
          },
          entry: {
            type: 'string',
            description: 'Entry function name. Defaults to generate.'
          },
          source: {
            type: 'string',
            description: 'JavaScript source code executed inside the editor-side worker.'
          }
        },
        required: ['source']
      },
      input: {
        description: 'Optional JSON input object passed as the second argument to the script entry function.',
        oneOf: [
          { type: 'object', additionalProperties: true },
          { type: 'array', items: {} },
          { type: 'string' },
          { type: 'number' },
          { type: 'boolean' },
          { type: 'null' }
        ]
      }
    },
    required: ['type', 'script']
  };
}

// Nested procedural nodes refer to the shared definition: inlining it would
// copy every node schema three times (children, base, subtract) per CSG level.
const PROCEDURAL_NODE_REF = '#/$defs/procedural_node';

function createCsgNodeSchema() {
  const nestedNodeSchema = { $ref: PROCEDURAL_NODE_REF };
  return {
    type: 'object',
    description:
      'Constructive solid geometry node. Use children for union/intersection, or base + subtract for difference.',
    properties: {
      ...createBaseNodeProperties(),
      type: { type: 'string', enum: ['csg'] },
      op: {
        type: 'string',
        enum: ['union', 'difference', 'intersection', 'intersect'],
        description: 'Boolean operation. Use intersect as an alias of intersection if preferred.'
      },
      children: {
        type: 'array',
        minItems: 2,
        items: nestedNodeSchema,
        description: 'Operands for union or intersection.'
      },
      base: {
        ...nestedNodeSchema,
        description: 'Base operand for difference.'
      },
      subtract: {
        type: 'array',
        minItems: 1,
        items: nestedNodeSchema,
        description: 'Subtract operands for difference.'
      }
    },
    required: ['type', 'op'],
    anyOf: [{ required: ['children'] }, { required: ['base', 'subtract'] }]
  };
}

function createProceduralNodeSchema() {
  return {
    oneOf: [
      createBoxNodeSchema(),
      createCylinderNodeSchema(),
      createSphereNodeSchema(),
      createRevolveNodeSchema(),
      createExtrudeNodeSchema(),
      createSurfaceNodeSchema(),
      createCurveNodeSchema(),
      createMeshNodeSchema(),
      createScriptNodeSchema(),
      createCsgNodeSchema()
    ]
  };
}

// Lives at the root of the model_generate_begin input schema, which is the
// document PROCEDURAL_NODE_REF resolves against.
const GENERATED_MODEL_SPEC_DEFS = {
  procedural_node: createProceduralNodeSchema(),
  coordinate_remap: createCoordinateRemapSchema(),
  uv_spec: createUvSpecSchema()
};

const MODEL_GENERATE_BEGIN_EXAMPLES = [
  {
    spec: {
      version: 1,
      nodes: [
        {
          type: 'box',
          size: [1.6, 0.3, 1.6],
          position: [0, 0.15, 0],
          uv: {
            mode: 'box'
          }
        }
      ]
    },
    dest_path: '/assets/generated/pedestal.zmsh',
    name: 'Pedestal',
    create_node: true
  },
  {
    spec: {
      version: 1,
      generation: {
        max_vertices: 24000,
        generate_tangents: true
      },
      nodes: [
        {
          type: 'revolve',
          profile: [
            [0, 0],
            [0.18, 0],
            [0.42, 0.08],
            [0.34, 0.72],
            [0.2, 1.1],
            [0, 1.1]
          ],
          segments: 48,
          cap_bottom: true,
          uv: {
            mode: 'cylindrical',
            axis: 'y'
          }
        }
      ]
    },
    dest_path: '/assets/generated/vase.zmsh',
    name: 'Vase',
    create_node: true
  },
  {
    spec: {
      version: 1,
      generation: {
        max_vertices: 60000
      },
      nodes: [
        {
          type: 'csg',
          op: 'difference',
          base: {
            type: 'box',
            size: [2.4, 2.4, 0.6],
            position: [0, 1.2, 0]
          },
          subtract: [
            {
              type: 'curve',
              curve_type: 'catmull_rom',
              shape: 'tube',
              points: [
                [-0.95, 0, 0],
                [-0.45, 1.2, 0],
                [0.45, 1.2, 0],
                [0.95, 0, 0]
              ],
              radius: 0.24,
              tubular_segments: 32,
              radial_segments: 12
            }
          ]
        }
      ]
    },
    dest_path: '/assets/generated/arch_cutout.zmsh',
    name: 'ArchCutout',
    create_node: true
  },
  {
    spec: {
      version: 1,
      generation: {
        max_vertices: 40000,
        max_indices: 120000
      },
      nodes: [
        {
          type: 'script',
          input: {
            outer_radius: 0.7,
            inner_radius: 0.28,
            radial_segments: 32,
            tubular_segments: 20
          },
          script: {
            source: `function generate(api, input) {
  const mesh = api.mesh();
  const outer = input?.outer_radius ?? 0.7;
  const inner = input?.inner_radius ?? 0.28;
  const radialSegments = input?.radial_segments ?? 32;
  const tubularSegments = input?.tubular_segments ?? 20;
  for (let j = 0; j <= tubularSegments; j++) {
    const v = (j / tubularSegments) * api.math.TAU;
    const cv = api.math.cos(v);
    const sv = api.math.sin(v);
    for (let i = 0; i <= radialSegments; i++) {
      const u = (i / radialSegments) * api.math.TAU;
      const cu = api.math.cos(u);
      const su = api.math.sin(u);
      const center = [outer * cu, outer * su, 0];
      const normal = [cu * cv, su * cv, sv];
      const position = [
        (outer + inner * cv) * cu,
        (outer + inner * cv) * su,
        inner * sv
      ];
      mesh.addVertex(position, normal, [i / radialSegments, j / tubularSegments]);
    }
    api.progress((j + 1) / (tubularSegments + 1));
  }
  const stride = radialSegments + 1;
  for (let j = 0; j < tubularSegments; j++) {
    for (let i = 0; i < radialSegments; i++) {
      const a = j * stride + i;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      mesh.addTriangle(a, b, d);
      mesh.addTriangle(a, d, c);
    }
  }
  return mesh.build();
}`
          }
        }
      ]
    },
    dest_path: '/assets/generated/script_torus.zmsh',
    name: 'ScriptTorus',
    create_node: true
  }
];

const GENERATED_MODEL_SPEC_SCHEMA = {
  type: 'object',
  description:
    'Procedural model spec. Prefer built-in primitives, revolve, extrude, surface, curve, and csg before falling back to raw mesh buffers. See examples for a pedestal box, a revolve vase, and a CSG arch cutout.',
  properties: {
    version: {
      type: 'integer',
      enum: [1],
      description: 'Optional spec version. Omit or set to 1.'
    },
    generation: {
      type: 'object',
      properties: {
        max_vertices: integerSchema(
          1,
          undefined,
          'Abort generation when the resulting mesh exceeds this vertex count.'
        ),
        max_indices: integerSchema(
          3,
          undefined,
          'Abort generation when the resulting triangle-list index buffer exceeds this index count.'
        ),
        generate_tangents: {
          type: 'boolean',
          description: 'Generate tangent_f32x4 data for normal mapped materials.'
        },
        tangents: {
          type: 'boolean',
          description: 'Alias of generate_tangents.'
        }
      }
    },
    nodes: {
      type: 'array',
      minItems: 1,
      items: { $ref: PROCEDURAL_NODE_REF },
      description: 'Top-level procedural nodes merged into a single generated mesh.'
    }
  },
  required: ['nodes']
};

// Filters shared by the *_get_property_list tools
const PROPERTY_LIST_FILTER_PROPERTIES = {
  names: {
    type: 'array',
    items: { type: 'string' },
    description: 'Only these properties (case-insensitive). Names that do not exist come back in unknown_names.'
  },
  group: {
    type: 'string',
    description:
      'Only the properties of this group and its subgroups, e.g. "PostProcessing" or "PostProcessing/ToneMap". Every result lists the groups there are.'
  },
  query: {
    type: 'string',
    description: 'Keywords that must all appear in the property name, label, group or description, e.g. "shadow bias".'
  },
  compact: {
    type: 'boolean',
    default: false,
    description:
      'Name, type, value, inactive, limits, enum, group and object_types only, without descriptions, the fields of embedded object types and the values of embedded objects. Long lists: read them compact, then the few properties you need in full by names.'
  }
};
const PROPERTY_LIST_RESULT =
  'Each entry has name, type, value (the current value, as the matching *_get_properties reads it) or inactive: true when the property does not apply as things are now (shadow settings of a light that casts no shadow, the sampler of an empty texture slot), plus description, limits, enum and group; node_reference: true marks a string holding a node_id (\'\' for none). Returns { property_list, total, groups, unknown_names?, err }: total counts the properties before filtering.';

const BASE_TOOLS = [
  {
    name: 'editor_connect_info',
    description: 'Return the URL that opens the editor with the MCP bridge enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        base_url: {
          type: 'string',
          description: 'Editor URL, defaulting to EDITOR_URL or local web-dev-server.'
        },
        device: { type: 'string', description: 'Optional renderer query value such as webgl2 or webgpu.' },
        project: { type: 'string', description: 'Optional project id/path query value.' },
        remote: { type: 'boolean', description: 'Set the editor remote project flag.' },
        open: { type: 'boolean', description: 'Set the editor open project flag.' }
      }
    }
  },
  {
    name: 'editor_wait_ready',
    description: 'Wait until the Electron editor window connects to this MCP server.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'editor_status',
    description: 'Get editor, project, scene, canvas, and device status.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'docs_search_types',
    description:
      'Search the bundled Zephyr3D TypeScript declaration index for APIs, classes, functions, methods, types, and runtime scripting helpers.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: 'Search query such as RuntimeScript, SceneNode attach script, or PerspectiveCamera.'
        },
        package: {
          type: 'string',
          enum: ASSISTANT_TYPE_PACKAGES,
          description: 'Optional package filter such as scene or base.'
        },
        limit: {
          type: 'number',
          default: 5,
          description: 'Maximum number of matching declaration entries to return.'
        }
      }
    }
  },
  {
    name: 'docs_get_type_symbol',
    description:
      'Return declaration details for a bundled Zephyr3D type entry by id or symbol, including a source excerpt from the packaged .d.ts file.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Exact entry id returned by docs_search_types.'
        },
        symbol: {
          type: 'string',
          description: 'Exact symbol name such as RuntimeScript, SceneNode, or RuntimeScript.onStart.'
        },
        package: {
          type: 'string',
          enum: ASSISTANT_TYPE_PACKAGES,
          description: 'Optional package filter when resolving symbol names.'
        },
        max_lines: {
          type: 'number',
          default: 160,
          description: 'Optional maximum number of source lines to include in the excerpt.'
        }
      }
    }
  },
  {
    name: 'docs_read_type_file',
    description: 'Read a packaged Zephyr3D declaration file excerpt by package, path, and line range.',
    inputSchema: {
      type: 'object',
      required: ['package', 'path'],
      properties: {
        package: {
          type: 'string',
          enum: ASSISTANT_TYPE_PACKAGES,
          description: 'Package name such as scene or base.'
        },
        path: {
          type: 'string',
          description:
            'Relative declaration path returned by docs_search_types, such as scene/dist/index.d.ts.'
        },
        start_line: {
          type: 'number',
          description: '1-based start line. Defaults to 1.'
        },
        end_line: {
          type: 'number',
          description: `1-based end line. Excerpts are capped to ${MAX_TYPE_FILE_LINES} lines.`
        }
      }
    }
  },
  {
    name: 'docs_list_guides',
    description:
      'List the Zephyr3D guides bundled with the editor (English Markdown): the editor (scene editing, terrain, foliage, roads, materials, scripting, physics, animation, building and deploying) and the engine features scripts use (lighting, shadows, post effects, water, sky, particles, animation, physics). Returns the path and title of each guide as text.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'docs_search_guides',
    description:
      'Search the bundled Zephyr3D guides by keywords, e.g. "terrain foliage brush", "runtime script lifecycle", "exposure night". Returns the best matching sections as text: guide path, section heading, line range and a matching line. Read a section with docs_read_guide.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Keywords to look for.' },
        limit: { type: 'number', default: 8, description: 'Sections to return at most.' }
      }
    }
  },
  {
    name: 'docs_read_guide',
    description: `Read a bundled Zephyr3D guide, whole or one section, as Markdown text with its line range. Long guides come in pieces of max_lines lines (${DEFAULT_GUIDE_LINES} by default); the text ends with the start_line to read on from.`,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Guide path from docs_list_guides or docs_search_guides, e.g. editor/scripting.md.' },
        section: {
          type: 'string',
          description: 'Part of a section heading: reads the first section whose heading path holds it, with its subsections.'
        },
        start_line: { type: 'number', description: '1-based line to start at.' },
        max_lines: { type: 'number', default: DEFAULT_GUIDE_LINES, description: `Lines to return at most, up to ${MAX_GUIDE_LINES}.` }
      }
    }
  },
  {
    name: 'skills_list',
    description:
      'List the skills: working instructions for kinds of tasks (runtime scripts and play testing, user interfaces, assembling scenes, lighting and the look, outdoor worlds, physics, navigation, models and animation, and those editor plugins and the project add). Read the skill for a task with skills_get before starting it. Returns the name, source (builtin, plugin or project) and description of each skill as text.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'skills_get',
    description: 'Read skills in full by name. Returns their Markdown instructions as text.',
    inputSchema: {
      type: 'object',
      required: ['names'],
      properties: {
        names: { type: 'array', items: { type: 'string' }, description: 'Skill names from skills_list.' }
      }
    }
  },
  {
    name: 'skills_save',
    description:
      'Create or replace a skill of the open project (stored in its /skills folder, kept with the project and not shipped with the game): instructions for future agents about this project, such as its conventions, the assets to use, or how its systems fit together. A project skill with the name of a builtin one replaces it for this project. Only save a skill when the user asks for it or agrees. Returns { path, created, err }.',
    inputSchema: {
      type: 'object',
      required: ['name', 'description', 'instructions'],
      properties: {
        name: { type: 'string', description: 'Lowercase letters, digits and hyphens, e.g. level-layout.' },
        description: { type: 'string', description: 'One sentence: what the skill covers and when to read it.' },
        instructions: { type: 'string', description: 'The instructions, in Markdown.' }
      }
    }
  },
  {
    name: 'skills_delete',
    description: 'Delete a skill of the open project. Only when the user asks for it. Returns { deleted, err }.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Name of the project skill.' }
      }
    }
  },
  {
    name: 'project_list',
    description:
      'List editor projects. Returns projects as an array of { name, id } on success, otherwise returns err with the failure reason.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'project_get_current',
    description:
      'Get the currently opened editor project. Returns project_info with name and id when a project is open, otherwise returns err with the reason.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'project_create',
    description:
      'Create a new editor project with the given name and open it, empty or from a template: third_person (a character with a follow camera in a small yard), first_person (walk and look through your own eyes, push crates) or showroom (a model on a turntable with an orbit viewer). A template writes its player scripts under /assets/scripts and a HUD that tells the controls (/assets/ui/hud.zui with hud.ts), saves /assets/scenes/main.zscn as the startup scene and opens it, ready for project_build or play_start. Returns { id, template, startup_scene, scene_path, err }.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Name for the new project.' },
        template: {
          type: 'string',
          enum: ['empty', 'third_person', 'first_person', 'showroom'],
          default: 'empty',
          description: 'What the project starts as.'
        },
        path: {
          type: 'string',
          description:
            'Optional absolute directory path for the new project. In Electron this bypasses the native folder picker.'
        },
        save_scene_changes: {
          type: 'boolean',
          description:
            'Save the current dirty scene before creating the project. Fails if the scene has no path.'
        },
        discard_scene_changes: {
          type: 'boolean',
          description: 'Discard current dirty scene changes before creating the project.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'project_open',
    description:
      'Open an existing editor project by project id. Returns id with the opened project id on success, or null id and err on failure.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: {
          type: 'string',
          description: 'Project id to open. In Electron this may be an absolute directory path.'
        },
        save_scene_changes: {
          type: 'boolean',
          description:
            'Save the current dirty scene before opening the project. Fails if the scene has no path.'
        },
        discard_scene_changes: {
          type: 'boolean',
          description: 'Discard current dirty scene changes before opening the project.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'project_close',
    description:
      'Close the currently opened editor project. Returns err as null on success, otherwise err contains the failure reason.',
    inputSchema: {
      type: 'object',
      properties: {
        save_scene_changes: {
          type: 'boolean',
          description:
            'Save the current dirty scene before closing the project. Fails if the scene has no path.'
        },
        discard_scene_changes: {
          type: 'boolean',
          description: 'Discard current dirty scene changes before closing the project.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'project_export',
    description:
      'Export the currently opened editor project. Requires a current project. Returns err as null on success, otherwise err contains the failure reason.',
    inputSchema: {
      type: 'object',
      properties: {
        save_scene_changes: {
          type: 'boolean',
          description:
            'Save the current dirty scene before exporting the project. Fails if the scene has no path.'
        },
        discard_scene_changes: {
          type: 'boolean',
          description: 'Export without saving current dirty scene changes.'
        },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'project_delete',
    description:
      'Delete the currently opened editor project. Requires a current project. Returns err as null on success, otherwise err contains the failure reason.',
    inputSchema: {
      type: 'object',
      properties: {
        save_scene_changes: {
          type: 'boolean',
          description:
            'Save the current dirty scene before deleting the project. Fails if the scene has no path.'
        },
        discard_scene_changes: {
          type: 'boolean',
          description: 'Discard current dirty scene changes before deleting the project.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'project_get_settings',
    description:
      'Get the settings of the open project that its builds use: page title, favicon, startup scene and script, theme of the user interfaces, splash screen, rendering backends (preferred_rhi), MSAA, render scale, pipeline precompiling, morph target and skin influence limits, build options (minify, debug_overlay_hotkey) and installed packages. Returns { settings, err }.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'project_set_settings',
    description:
      'Change settings of the open project; settings not given stay as they are, and nothing changes when one is invalid. A build starts from startup_scene (a saved .zscn) and/or startup_script, so set one before project_build. Asset paths must exist. Returns { settings, changed, err } with all settings after the change. Not undoable.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: "Page title of the build; '' for the project name." },
        favicon: { type: 'string', description: "Icon of the build page, an image under /assets; '' for none." },
        startup_scene: {
          type: 'string',
          description: "Scene (.zscn under /assets) the build opens; '' for none."
        },
        startup_script: {
          type: 'string',
          description:
            "Script (.ts or .js under /assets) the build runs before loading the startup scene, for game-wide logic; '' for none."
        },
        ui_theme: {
          type: 'string',
          description:
            "Theme (.ztheme under /assets) of the user interfaces that have none of their own, also in play; '' for none."
        },
        touch_controls: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description:
            'When the TouchControls elements of user interfaces are shown, also in play: auto to players who touch the screen, always also with a mouse, to try them out.'
        },
        default_splash: {
          type: 'boolean',
          description: 'Show the engine splash screen with the loading progress while the build starts.'
        },
        splash_background: { type: 'string', description: 'Splash screen color as #rrggbb.' },
        audio_unlock_prompt: {
          type: 'string',
          enum: ['auto', 'always', 'never'],
          description:
            'When the build shows "Click to start" before it starts, as browsers keep a page silent until the player clicks or presses a key: auto when the startup scene plays sound that would not be heard, always whenever the page is still silent, never to leave it to the game.'
        },
        preferred_rhi: {
          type: 'array',
          items: { type: 'string', enum: ['WebGPU', 'WebGL2'] },
          description:
            'Rendering backends the build may use. WebGPU is tried first when listed, then WebGL2 where WebGPU is missing.'
        },
        enable_msaa: { type: 'boolean', description: 'Multisample antialiasing of the canvas.' },
        render_scale: {
          type: 'number',
          enum: [0, 1, 1.25, 1.5, 2],
          description: 'Canvas pixels per CSS pixel; 0 follows the device pixel ratio.'
        },
        precompile_pipelines: {
          type: 'boolean',
          description:
            'Compile the pipelines recorded for the startup scene before it starts (WebGPU), so its first frames do not stall.'
        },
        morph_target_limit: { type: 'integer', minimum: 0 },
        active_morph_target_limit: { type: 'integer', minimum: 0 },
        skin_influence_limit: { type: 'integer', minimum: 0 },
        build: {
          type: 'object',
          description: 'Default options of project_build.',
          properties: {
            minify: { type: 'boolean', description: 'Minify the JavaScript of the build.' },
            debug_overlay_hotkey: {
              type: 'string',
              description:
                "KeyboardEvent.key that shows the frame time overlay in the build, e.g. 'F3'; '' for none."
            }
          }
        }
      }
    }
  },
  {
    name: 'project_build',
    description:
      'Build the open project as a web page into its dist folder (dist_path, <project directory>/dist on the desktop), from the startup scene and script of project_set_settings. The open scene is saved first when it has unsaved changes. Then, in the desktop editor, runs the build in a hidden window until it has started and drawn its first frame, and reports check.ok, check.status (started, failed: threw while starting, crashed, timeout), check.errors and check.warnings it logged, and check.missing_files it asked for and did not find. The engine logs scripts and scenes it cannot load and goes on, so a build can start and still be broken: check.ok is true only when it started without errors or missing files. Publishing is left to the user. Returns { dist_path, files, bytes, build_ms, asset_summary, script_summary, check, check_skipped, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        minify: {
          type: 'boolean',
          description: 'Minify the JavaScript of the build; defaults to the build options of the project settings.'
        },
        check: {
          type: 'boolean',
          default: true,
          description: 'Run the build afterwards to check that it starts.'
        },
        check_timeout_ms: {
          type: 'number',
          default: 60000,
          description: 'How long the check waits for the startup scene to be drawn.'
        },
        timeout_ms: { type: 'number', default: 600000 }
      }
    }
  },
  {
    name: 'asset_get_root',
    description: 'Get the project asset root directory. Returns { root, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'asset_get_builtin_primitives',
    description:
      'List built-in primitive assets. These built-in primitives are read-only references under /assets/@builtins/primitives and cannot be modified in place. Returns { primitive_list, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'asset_get_builtin_materials',
    description:
      'List built-in material assets. These built-in materials are read-only references under /assets/@builtins/materials and cannot be modified in place. If you need to change material properties, first clone the material with material_clone, then edit the cloned asset. Returns { material_list, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'asset_search',
    description:
      "Find project assets. query: words that must all appear in the path (name or folder), case-insensitive, best name matches first. type: one or more of texture, model (source .glb/.gltf/.fbx/.obj/.vrm to import), animation, prefab (placeable .zprefab), mesh (.zmsh), material (.zmtl), blueprint, scene, script, hair, font, ui (user interfaces, .zui), atlas (image atlases, .zatlas), theme (looks of user interfaces, .ztheme), audio (audio files and sound banks, .zsnd), video, data, other. path: directory to search (default /assets; built-in assets only when it is under /assets/@builtins). referencing: an asset path; only assets whose content names it (scenes, prefabs, materials, blueprints): who uses this texture/material/mesh. Returns { total, assets: [{ path, type, bytes, modified }], err }; use asset_info for details.",
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to match, e.g. "rock moss".' },
        type: {
          description: 'Asset type or list of types.',
          anyOf: [
            { type: 'string', enum: ASSET_TYPE_NAMES },
            { type: 'array', items: { type: 'string', enum: ASSET_TYPE_NAMES } }
          ]
        },
        path: { type: 'string', description: 'Directory to search, default /assets.' },
        referencing: { type: 'string', description: 'Only assets that reference this asset path.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'asset_info',
    description:
      'Describe a project asset: type, bytes, modified, and by type: texture width, height, format, mip levels, import settings (.zmeta); mesh vertex and triangle counts, LODs and bounds; prefab node count and classes, mesh, triangle and material counts, bounds (size in meters, before any scaling: use it to scale and place the prefab) and animation names; material class; image, size and region names of an image atlas; style names of a user interface theme; language, number of texts and of missing ones of a language file; script line count. For scenes, prefabs, materials and blueprints, dependencies lists the asset paths it references, each with exists (missing ones are broken references). referencers: true also lists the assets that reference this one (slower: reads every scene, prefab and material). Returns { info, err }.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'VFS path of the asset, e.g. /assets/models/tree.zprefab.' },
        referencers: { type: 'boolean', default: false, description: 'Also list the assets that reference it.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'asset_move',
    description:
      'Move or rename project assets, files or whole directories, all of them or none. References keep working: the old path redirects to where the asset is now, so scenes, prefabs, materials, scripts and later tool calls naming it still find it, and no file is rewritten but the import statements of scripts. The old path stays taken until asset_sync_references: writing to it fails with code EREDIRECT, except for moving the asset back. Import settings, distance fields and impostors go along. Fails when a target exists. Returns { moved, rewritten_scripts, warnings, err }. Not undoable: move it back instead, or restore a scene_checkpoint.',
    inputSchema: {
      type: 'object',
      required: ['moves'],
      properties: {
        moves: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['from', 'to'],
            properties: {
              from: { type: 'string', description: 'Path of the file or directory under /assets.' },
              to: {
                type: 'string',
                description: 'Its new path, name included. Missing directories are created.'
              }
            }
          }
        },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'asset_copy',
    description:
      'Copy a project asset file, or a directory with all its files, with the import settings. What copied assets refer to stays the same: the copy of a prefab uses the same meshes and materials. Fails when a target exists or is the old path of a moved asset. Returns { copied, err }.',
    inputSchema: {
      type: 'object',
      required: ['from', 'to'],
      properties: {
        from: { type: 'string', description: 'Path of the file or directory under /assets.' },
        to: { type: 'string', description: 'Path of the copy, name included.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'asset_delete',
    description:
      'Delete project assets, files or whole directories, with their import settings and baked data. When other files still use them, by their current or an old path, nothing is deleted and referencers lists those files, unless force is true. Goes to the system trash where there is one. Returns { deleted, referencers, err }. Not undoable: take a scene_checkpoint first to be able to get them back.',
    inputSchema: {
      type: 'object',
      required: ['paths'],
      properties: {
        paths: { type: 'array', minItems: 1, items: { type: 'string' }, description: 'Paths under /assets.' },
        force: { type: 'boolean', default: false, description: 'Delete even when still used.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'asset_get_redirects',
    description:
      'List the old paths of moved assets that still redirect to where the assets are now. Returns { redirects: [{ from, to }], err }.',
    inputSchema: { type: 'object', properties: { timeout_ms: { type: 'number', default: 10000 } } }
  },
  {
    name: 'asset_sync_references',
    description:
      'Write the current paths of moved assets into the scenes, prefabs, materials, JSON files and project settings that name their old ones, then remove the redirects nothing needs any more, which frees the old paths. String literals in scripts are not changed: their redirects stay, listed in kept with the scripts to edit. The open scene must be saved; it is loaded again, which clears the undo history. dry_run: true only reports. force: true removes every redirect, breaking what still needs one. Returns { rewritten, released, kept, failed, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        dry_run: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        timeout_ms: { type: 'number', default: 180000 }
      }
    }
  },
  {
    name: 'asset_check_links',
    description:
      'Find broken references in the project: broken lists missing asset paths with the files naming them and assets of the same name that may be meant; dead_redirects old paths whose asset is gone; hidden_files files put at the old path of another asset outside the editor, which the redirect hides; unreadable files that could not be checked. Returns { broken, dead_redirects, hidden_files, unreadable, err }.',
    inputSchema: { type: 'object', properties: { timeout_ms: { type: 'number', default: 120000 } } }
  },
  {
    name: 'texture_generate',
    description:
      'Write a PNG texture computed by a sandboxed JavaScript function once per pixel, for textures no asset provides (detail and noise masks, gradients, patterns, normal maps). The source defines `function pixel(p, api, input)`; p has x, y (pixel, row 0 at the top), u, v (pixel centre, 0..1), width, height; p is reused, do not keep it. Return a number (grey), [r, g, b] or [r, g, b, a], each 0..1, stored as is in 8 bits: color textures are read as sRGB, so return the color as displayed. api is the model_generate script API: math (clamp, lerp, smoothstep, remap...), rng(seed), noise.value2/fbm2/value3/fbm3, vec3, curve. Seamless textures: tileable: true, and give the 2D noise a period, a whole number of noise cells across the texture: api.noise.fbm2(p.u * 8, p.v * 8, seed, octaves, 2, 0.5, 8) repeats across the texture (keep lacunarity 2). output "normal": pixel returns a height 0..1 instead, and the texture is its tangent space normal map (+Y up, glTF convention), normal_depth being how deep the full height range is as a fraction of the texture width. Returns { path, width, height, bytes, replaced, value_range (per channel [min, max] of what pixel returned), err } and a preview image (at most 256 pixels; preview: false leaves it out). Not undoable: a file write.',
    inputSchema: {
      type: 'object',
      required: ['path', 'source'],
      properties: {
        path: { type: 'string', description: 'Where to write the .png, under /assets, e.g. /assets/textures/moss.png.' },
        source: {
          type: 'string',
          description:
            'JavaScript defining function pixel(p, api, input). Example mossy noise: function pixel(p, api) { const n = api.noise.fbm2(p.u * 8, p.v * 8, 1, 5, 2, 0.5, 8); return [0.2 + 0.2 * n, 0.3 + 0.25 * n, 0.12 + 0.1 * n]; }'
        },
        input: { description: 'JSON value passed to pixel as input.' },
        entry: { type: 'string', default: 'pixel' },
        width: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
        height: { type: 'integer', minimum: 1, maximum: 4096, default: 512 },
        output: { type: 'string', enum: ['color', 'normal'], default: 'color' },
        normal_depth: { type: 'number', default: 0.02, description: 'Normal output: depth of the height range per texture width.' },
        tileable: { type: 'boolean', default: false, description: 'Normal output wraps at the edges; use with periodic noise.' },
        overwrite: { type: 'boolean', default: false, description: 'Replace the file when it exists.' },
        preview: { type: 'boolean', default: true },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'ui_create',
    description:
      'Make an in-game user interface: a .zui file with a tree of elements, such as a HUD, a menu or a dialog. The root is a Canvas unless root is given; children go into it. An element is { class, name, properties, bindings, slot, children }: class Canvas, Overlay, HBox, VBox, Grid, ScrollView, Box, Button, Toggle, Slider, TextInput, Text, Image, ProgressBar, Instance (another .zui, its source, shown as a part of this one) or the path of a script of the project; name is what scripts find it by, so give one to everything that is changed or clicked; properties describe it (Text: text, fontSize, color, align; Box and Button: color, cornerRadius, image; ProgressBar and Slider: value, min, max, fillColor; Toggle: value, kind, group; TextInput: value, placeholder), ui_get_classes lists them all; bindings lets properties follow the data a script sets as the data of the document, such as { text: "Gold: {gold}", visible: "{!dead}" }, see the skill user-interface; slot is how its container places it. Slot in a Canvas: anchor (top_left, top, top_right, left, center, right, bottom_left, bottom, bottom_right, stretch_top, stretch_bottom, stretch_left, stretch_right, fill), position [x, y] from there to the right and down, size [width, height]; a stretch anchor covers its side without gaps, or takes offsets [left or x, top or y, right or width, bottom or height] instead of these two. Slot in the other containers: padding, hAlign, vAlign (start, center, end, fill), and fill in an HBox or VBox, the share of the free space; in a Grid also column, row, columnSpan and rowSpan. Colors are "#rrggbb" or "#rrggbbaa". Units are those of the design screen (document.designWidth x designHeight, 1920 x 1080 by default), scaled to the real one. A path ending with .ztheme makes a theme instead: its elements are samples, whose look (colors, images, fonts, borders) is that of all elements of their class, or with the property styleName of those with the same styleName; without children it starts with a sample of each class. Returns { path, element_count, issues, err }: issues are layout problems found on the design screen.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Where to write the .zui, or the .ztheme, under /assets, e.g. /assets/ui/hud.zui.' },
        children: {
          type: 'array',
          items: { type: 'object' },
          description:
            'Elements of the root Canvas. Example: [{ "class": "Text", "name": "score", "properties": { "text": "0", "fontSize": 48 }, "slot": { "anchor": "top_right", "position": [-32, 24], "size": [300, 60] } }]'
        },
        root: { type: 'object', description: 'The root element with its children, instead of a Canvas.' },
        document: {
          type: 'object',
          description:
            'Properties of the document: designWidth, designHeight, scaleMode, modal (true for menus: the game gets no input), zOrder, defaultFocus (name of the element keys choose first), theme (path of a .ztheme; the ui_theme of the project when not given), font, scripts ([{ script, config }]). ui_get_classes with classes ["document"] lists them.'
        },
        overwrite: { type: 'boolean', default: false, description: 'Replace the file when it exists.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'ui_get_tree',
    description:
      'Read a user interface (.zui) or a theme (.ztheme): its document properties and the tree of elements, each with path (its place, such as /0/2), class, name, the properties and slot values that are not at their defaults (what comes from the theme is not among them), its bindings, and rect, where it is on the design screen as [x, y, width, height]. Shows changes the user made in the editor window that are not saved yet, and which elements the user has selected.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The .zui or .ztheme file.' },
        element: { type: 'string', description: 'Name or path of the element to start from; the root by default.' },
        depth: { type: 'integer', minimum: 0, default: 32, description: 'Levels below it to list.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'ui_edit',
    description:
      'Change a user interface (.zui) or a theme (.ztheme) with one or more edits, applied in order as one undo step: if any of them fails nothing is changed. Ops: add { parent, index, spec } puts a new element, described as for ui_create, into a container (the root by default); set { element, name, properties, bindings, slot } changes only what is given, null returns a property to its default and takes a binding away; move { element, parent, index, slot } puts it into another container, where it stays in place if that is a Canvas, or to another index; replace { element, spec } puts another element at its place; remove { element }; document { properties } changes the document. element and parent take a name or a path from ui_get_tree; paths change as elements come and go, so prefer names. The file is saved unless the user has unsaved changes in it (saved: false says so); an open editor window shows the changes at once. Returns where the elements are now and the layout issues on the design screen.',
    inputSchema: {
      type: 'object',
      required: ['path', 'edits'],
      properties: {
        path: { type: 'string', description: 'The .zui or .ztheme file.' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            required: ['op'],
            properties: {
              op: { type: 'string', enum: ['add', 'set', 'move', 'replace', 'remove', 'document'] },
              element: { type: 'string', description: 'Name or path of the element.' },
              parent: { type: 'string', description: 'Name or path of the container.' },
              index: { type: 'integer', minimum: 0, description: 'Place among the children; last by default.' },
              spec: { type: 'object', description: 'add, replace: { class, name, properties, bindings, slot, children }.' },
              name: { type: 'string', description: 'set: the new name.' },
              properties: { type: 'object' },
              bindings: {
                type: 'object',
                description:
                  'set: a source for each property, such as { "text": "{count}", "value": { "source": "{volume}", "twoWay": true } }.'
              },
              slot: { type: 'object' }
            }
          }
        },
        description: { type: 'string', description: 'What the edits do, shown in the undo history.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'ui_undo',
    description:
      'Undo or redo changes of a user interface file, an image atlas or the languages. Each file has a history of its own, apart from that of the scene (editor_undo), with the steps of the user and of agents; the steps undone are returned with who made them. The file is saved afterwards as with ui_edit.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The .zui, .ztheme or .zatlas file, or languages for the texts of language_edit.' },
        steps: { type: 'integer', minimum: 1, default: 1 },
        redo: { type: 'boolean', default: false },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'ui_get_classes',
    description:
      'The element classes of user interfaces. Without classes: all of them with what they are for, those defined by scripts of the project, and the anchor names. With classes: every property of these with type, default, values and description, and for containers the slot properties each child has. "document" describes the document, "theme" a theme.',
    inputSchema: {
      type: 'object',
      properties: {
        classes: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string' },
          description: 'Class names, such as Text or Button, script paths, document or theme.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'ui_screenshot',
    description:
      'A picture of a user interface as it looks on a screen of a size, on a plain dark background instead of the game. Without a size it is that of the design screen. data shows it with values for its bindings, as in the game. outlines draws the bounds and names of the elements, containers in orange. Pictures larger than max_size are scaled down.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The .zui or .ztheme file.' },
        width: { type: 'integer', minimum: 16, maximum: 8192, description: 'Width of the screen in pixels.' },
        height: { type: 'integer', minimum: 16, maximum: 8192, description: 'Height of the screen in pixels.' },
        outlines: { type: 'boolean', default: false },
        safe_insets: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number', minimum: 0 },
          description: 'What the notch, the rounded corners and the bar of a phone take of the screen: [left, top, right, bottom] in pixels, such as [47, 0, 47, 21] for 844x390. A SafeArea keeps clear of it; a dashed line shows it.'
        },
        data: {
          type: 'object',
          description:
            'What a script would set as the data of the document, such as { "gold": 1250, "items": [{ "name": "Sword" }] }. Nothing of it is saved. Without it the texts of the file are shown, and empty entries for lists.'
        },
        language: { type: 'string', description: 'Language of the project to show it in, such as de; the one chosen in the editor by default.' },
        max_size: { type: 'integer', default: 1280, description: 'Longest side of the picture in pixels, up to 2560.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'ui_check',
    description:
      'Look for layout problems of a user interface on several screens: elements that stick out of the screen (outside), text that is cut off (truncated), text that sticks out of its element or elements that stick out of the box, row, column or grid they are in (overflow), text and buttons under the notch of a phone (unsafe, only with safe_insets), buttons on top of one another (overlap), elements without a size (empty), text below 10 or buttons below 24 pixels (small), files that do not exist (missing_asset), regions an image atlas does not have (missing_region), sounds a sound bank does not have (missing_cue), names of elements to focus that do not exist (missing_element), style names the theme does not have (missing_style), samples of a theme that are not used for there is another one (duplicate_style), instances that can not show their source (not_loaded), two virtual sticks or buttons for the same one of the gamepad (duplicate_pad), and bindings that can not work (bad_binding); with data also names these do not have. In a project with languages it looks at the interface in all of them, and for texts that are in none (missing_text), not translated (untranslated), or have other values than in the default one (bad_text). What is wrong in an instance is told of the instance. sizes defaults to the design screen, 1280x720, 2560x1080 and 1024x768; add phones such as [844, 390] or [390, 844] if the game runs there.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The .zui or .ztheme file.' },
        sizes: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2 },
          description: 'Screens as [width, height] in pixels.'
        },
        safe_insets: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number', minimum: 0 },
          description: 'What a notch takes of all these screens, see ui_screenshot: [47, 0, 47, 21] for 844x390, [0, 47, 0, 34] for 390x844.'
        },
        data: {
          type: 'object',
          description:
            'Values for its bindings, see ui_screenshot. Give long names and large numbers to see whether they fit.'
        },
        languages: {
          type: 'array',
          items: { type: 'string' },
          description: 'Languages of the project to look at it in, all by default.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'language_get',
    description:
      'Read the texts of the project in its languages (.zlang files): the languages with how many texts are not translated, the texts by key, and issues: sentences that can not be read, or that have other values than in the default language. Without arguments all texts are listed, up to 200; query finds those with something in the key or in any language, keys gets these, untranslated: true or a language those that are missing there. An interface shows one with textKey instead of text, see language_edit.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Part of a key or of a text.' },
        keys: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Keys of the texts to get.' },
        untranslated: {
          anyOf: [{ type: 'boolean' }, { type: 'string' }],
          description: 'true for texts missing in any language, or a language such as de.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'language_edit',
    description:
      'Change the languages of the project and their texts with one or more edits, applied in order as one undo step (ui_undo with path languages takes it back): if any of them fails nothing is changed. Ops: language { language, name, font, font_family, assets, default } adds a language such as en, pt-BR or zh-CN, or changes it; the first one is the default, which is shown where another has no text. set { texts } adds or changes texts by key, only the languages given: { "menu.start": { "en": "Start", "de": "Starten" } }, null takes one away. rename { key, to } changes a key, also in the interfaces that use it; scripts_with_old_keys lists scripts to change by hand. remove { keys }. remove_language { language } takes it out of the project, its file stays. A text is a sentence with values between braces, {gold}, which come from the data an interface is bound to; numbers and plurals: {n, plural, one {# coin} other {# coins}}, choices: {who, select, girl {her} other {his}}, a brace itself is written as \'{\'. In an interface give a Text textKey: "menu.start" instead of text, a TextInput placeholderKey (ui_edit set). In a script use getEngine().locale.text("shop.bought", { n: 2 }), and locale.setLanguage("de") to change the language. Then ui_check finds texts that do not fit in any of the languages.',
    inputSchema: {
      type: 'object',
      required: ['edits'],
      properties: {
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            required: ['op'],
            properties: {
              op: { type: 'string', enum: ['set', 'rename', 'remove', 'language', 'remove_language'] },
              texts: { type: 'object', description: 'set: by key, a text for each language.' },
              key: { type: 'string', description: 'rename: the key it has now.' },
              to: { type: 'string', description: 'rename: the new key.' },
              keys: { type: 'array', items: { type: 'string' }, description: 'remove: the keys.' },
              language: { type: 'string', description: 'language, remove_language: such as en or zh-CN.' },
              file: {
                type: 'string',
                description: 'language: the .zlang file of a new one, beside the others by default; it is used as it is when it exists.'
              },
              name: { type: 'string', description: 'language: what those who speak it call it, for players to choose.' },
              font: { type: 'string', description: 'language: font file for characters the fonts of the interfaces do not have.' },
              font_family: { type: 'string', description: 'language: fonts of the system for them, such as Yu Gothic.' },
              assets: {
                type: 'object',
                description: 'language: files to use instead of others, such as { "/assets/ui/logo.png": "/assets/ui/logo_de.png" }.'
              },
              default: { type: 'boolean', description: 'language: true makes it the default.' }
            }
          }
        },
        description: { type: 'string', description: 'What the edits do, shown in the undo history.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'atlas_create',
    description:
      'Make an image atlas: a .zatlas file that names the pictures (regions) of one image, for the frames, buttons and icons of user interfaces. from is an image with several pictures in it (then cut it up with edits, such as { "op": "auto" }); or a JSON file of TexturePacker beside its image; or single images and directories of them, which are packed into a new image beside the atlas, each named by its path in the directory without the extension. Images are PNG, JPEG or WebP files under /assets. A user interface shows a region with the properties image (path of the .zatlas) and imageRegion (its name) of an Image, Box or Button; of a Button also hoverImageRegion and the like. Returns the regions and err.',
    inputSchema: {
      type: 'object',
      required: ['path', 'from'],
      properties: {
        path: { type: 'string', description: 'Where to write the .zatlas, under /assets, e.g. /assets/ui/icons.zatlas.' },
        from: {
          anyOf: [{ type: 'string' }, { type: 'array', minItems: 1, items: { type: 'string' } }],
          description: 'An image or TexturePacker file, or a list of images and directories to pack.'
        },
        padding: { type: 'integer', minimum: 0, maximum: 64, description: 'Packing: free pixels between pictures, 4 by default.' },
        trim: { type: 'boolean', description: 'Packing: cut off transparent edges, true by default. They still count for the size of the picture.' },
        max_size: { type: 'integer', minimum: 16, maximum: 8192, description: 'Packing: largest width and height of the image, 2048 by default.' },
        edits: {
          type: 'array',
          maxItems: 1000,
          items: { type: 'object' },
          description:
            'What atlas_edit takes, done before the file is written. Example: [{ "op": "grid", "cell": [32, 32], "prefix": "icon_" }]'
        },
        overwrite: { type: 'boolean', default: false, description: 'Replace the file when it exists.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'atlas_get',
    description:
      'Read an image atlas (.zatlas): its image, how it was packed, and its regions with name, rect [x, y, width, height] in pixels from the top left of the image, size (larger than the rect where transparent edges were cut off), border and pivot. picture: true also returns the image with the regions outlined in blue and their borders in green. Shows changes the user made in the editor window that are not saved yet.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The .zatlas file.' },
        regions: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only the regions with these names; the picture then shows the part of the image they are in.'
        },
        picture: { type: 'boolean', default: false },
        max_size: { type: 'integer', default: 1280, description: 'Longest side of the picture in pixels, up to 2560. Small images are enlarged.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'atlas_edit',
    description:
      'Change an image atlas (.zatlas) with one or more edits, applied in order as one undo step (ui_undo takes it back): if any of them fails nothing is changed. Ops: set { region, name, rect, border, pivot } changes what is given of a region, or adds one if there is none by that name and rect is given; name is its new name; border [left, top, right, bottom] are the sides that keep their size when a user interface stretches the picture (imageMode slice), null removes it; pivot [x, y] is a fraction of the size. remove { regions: [names] }. auto { alpha, min_size, prefix, replace } makes a region of each picture that has transparent space around it. grid { cell: [w, h] or count: [columns, rows], margin, spacing, skip_empty, prefix, replace } cuts the image into equal cells. These two replace the regions there are unless replace is false; those that stay about where they are keep their names and borders, and new ones are named by the prefix and a number, row by row. pack { sources, padding, trim, max_size } packs again after images were changed, or other ones; borders are kept by name. image { image } uses another image file. User interfaces refer to regions by name: after renaming or removing some, ui_check finds those that are missing. The file is saved unless the user has unsaved changes in it (saved: false says so).',
    inputSchema: {
      type: 'object',
      required: ['path', 'edits'],
      properties: {
        path: { type: 'string', description: 'The .zatlas file.' },
        edits: {
          type: 'array',
          minItems: 1,
          maxItems: 1000,
          items: {
            type: 'object',
            required: ['op'],
            properties: {
              op: { type: 'string', enum: ['set', 'remove', 'auto', 'grid', 'pack', 'image'] },
              region: { type: 'string', description: 'set: name of the region.' },
              name: { type: 'string', description: 'set: its new name.' },
              rect: { type: 'array', items: { type: 'integer' }, description: 'set: [x, y, width, height] in pixels.' },
              border: { type: ['array', 'null'], items: { type: 'integer' }, description: 'set: [left, top, right, bottom] in pixels.' },
              pivot: { type: ['array', 'null'], items: { type: 'number' }, description: 'set: [x, y], [0.5, 0.5] is the center.' },
              regions: { type: 'array', items: { type: 'string' }, description: 'remove: names.' },
              cell: { type: 'array', items: { type: 'integer' }, description: 'grid: [width, height] of a cell in pixels.' },
              count: { type: 'array', items: { type: 'integer' }, description: 'grid: [columns, rows].' },
              margin: { type: 'array', items: { type: 'integer' }, description: 'grid: [x, y] of the first cell.' },
              spacing: { type: 'array', items: { type: 'integer' }, description: 'grid: [x, y] between two cells.' },
              skip_empty: { type: 'boolean', default: true, description: 'grid: leave out cells that are transparent.' },
              alpha: { type: 'integer', minimum: 0, maximum: 254, description: 'auto: pixels up to this alpha count as transparent, 0 by default.' },
              min_size: { type: 'integer', minimum: 1, description: 'auto: leave out what is smaller, 2 pixels by default.' },
              prefix: { type: 'string', description: 'auto, grid: what names begin with.' },
              replace: { type: 'boolean', default: true, description: 'auto, grid: false keeps the regions there are.' },
              image: { type: 'string', description: 'image: path of the file.' },
              sources: { type: 'array', items: { type: 'string' }, description: 'pack: images and directories; those of the last time by default.' },
              padding: { type: 'integer', minimum: 0, maximum: 64 },
              trim: { type: 'boolean' },
              max_size: { type: 'integer', minimum: 16, maximum: 8192 }
            }
          }
        },
        description: { type: 'string', description: 'What the edits do, shown in the undo history.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'asset_read_directory',
    description:
      'Read entries from a project asset directory. Supports optional recursive traversal and glob pattern filtering.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'VFS directory path, such as /assets or /assets/materials.' },
        recursive: { type: 'boolean', description: 'Read directories recursively when true.' },
        pattern: { type: 'string', description: 'Optional VFS glob pattern filter.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'script_get_context',
    description:
      'Get the current scripting target context, including current project, current scene, selected nodes, resolved host (scene or node), current script attachments, and Zephyr3D scripting conventions.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: SCRIPT_TARGET_VALUES,
          description:
            'Target host resolution mode. selected resolves the current selection, treating the scene root selection as the scene host.'
        },
        node_id: {
          type: 'string',
          description: 'Required only when target is node. Persistent id of the scene node.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'script_list_attachments',
    description:
      'List script attachments for a scene or scene node host. Use target=selected to inspect the current editor selection.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: SCRIPT_TARGET_VALUES,
          description:
            'Target host resolution mode. selected resolves the current selection, treating the scene root selection as the scene host.'
        },
        node_id: {
          type: 'string',
          description: 'Required only when target is node. Persistent id of the scene node.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'script_read_source',
    description: 'Read a TypeScript or JavaScript script asset under /assets and return its text source.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Script asset VFS path under /assets, ending in .ts or .js.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'script_write_source',
    description:
      'Create or overwrite a TypeScript or JavaScript script asset under /assets. Parent directories are created automatically when needed.',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: {
          type: 'string',
          description: 'Writable script asset VFS path under /assets, ending in .ts or .js.'
        },
        content: { type: 'string', description: 'Full UTF-8 script source code.' },
        overwrite: {
          type: 'boolean',
          description: 'When false, fail if the destination script already exists. Defaults to true.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'script_diagnostics',
    description:
      'Run TypeScript or JavaScript diagnostics for a script asset under /assets and return structured errors and warnings with line and column information.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Script asset VFS path under /assets, ending in .ts or .js.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'asset_read_file',
    description:
      'Read a project asset file as UTF-8 text or base64-encoded binary data. Returns { result, err }.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Asset file VFS path under /assets.' },
        encoding: {
          type: 'string',
          enum: ['utf8', 'binary'],
          description: 'Read mode. Defaults to utf8. binary returns base64 text.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'asset_write_file',
    description: 'Write a project asset file from UTF-8 text or base64-encoded binary data. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', description: 'Asset file VFS path under /assets.' },
        encoding: {
          type: 'string',
          enum: ['utf8', 'binary'],
          description: 'Write mode. Defaults to utf8. binary content must be base64 text.'
        },
        content: { type: 'string', description: 'UTF-8 text or base64 binary content.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_attach_script',
    description:
      'Attach a script asset to a specific scene node by persistent node id. The default mode replace_same_path updates an existing attachment for the same script path instead of creating duplicates.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'script_path'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the scene node host.' },
        script_path: { type: 'string', description: 'Writable script asset VFS path under /assets.' },
        config: SCRIPT_CONFIG_SCHEMA,
        mode: {
          type: 'string',
          enum: SCRIPT_ATTACH_MODE_VALUES,
          description:
            'replace_same_path updates a matching attachment, append always adds a new one, and replace_all replaces all current attachments on the host.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'scene_attach_script',
    description:
      'Attach a script asset to the current scene host. The default mode replace_same_path updates an existing attachment for the same script path instead of creating duplicates.',
    inputSchema: {
      type: 'object',
      required: ['script_path'],
      properties: {
        script_path: { type: 'string', description: 'Writable script asset VFS path under /assets.' },
        config: SCRIPT_CONFIG_SCHEMA,
        mode: {
          type: 'string',
          enum: SCRIPT_ATTACH_MODE_VALUES,
          description:
            'replace_same_path updates a matching attachment, append always adds a new one, and replace_all replaces all current attachments on the host.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'script_detach',
    description:
      'Detach one or more script attachments from a scene or scene node host. Provide index, script_path, or all=true.',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: SCRIPT_TARGET_VALUES,
          description:
            'Target host resolution mode. selected resolves the current selection, treating the scene root selection as the scene host.'
        },
        node_id: {
          type: 'string',
          description: 'Required only when target is node. Persistent id of the scene node.'
        },
        index: {
          type: 'integer',
          minimum: 0,
          description: 'Optional zero-based attachment index to remove.'
        },
        script_path: {
          type: 'string',
          description:
            'Optional script asset path to remove. Combine with all=true to remove all matching attachments.'
        },
        all: {
          type: 'boolean',
          description:
            'When true, remove all attachments on the host, or all matching script_path attachments when script_path is also provided.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'material_create',
    description:
      'Create a material asset in a project asset directory from a built-in material class. PBRMetallicRoughnessMaterial is the recommended default for realistic surfaces (set baseColor/metallic/roughness with material_set_properties afterwards); OpenPBRMaterial adds rough metals that keep their brightness, metals with a colored edge (SpecularColor), clay-like diffuse surfaces (BaseDiffuseRoughness), a clear or colored coat as on cars, lacquered wood and wet stone (CoatWeight), the soft sheen of velvet, cloth and dust (FuzzWeight), the drawn out highlight of brushed metal (SpecularRoughnessAnisotropy), the rainbow colors of soap bubbles, oil and tempered steel (ThinFilmWeight) and clear, frosted or colored glass, liquids and ice that bend what is seen through them (TransmissionWeight with GeometryThickness, or GeometryThinWalled for window panes and hollow things), also cloudy like milk, juice and opal glass (TransmissionScatter) or with the colored fringes of a prism (TransmissionDispersionScale), and is set with AlbedoColor, BaseMetalness and SpecularRoughness; use UnlitMaterial only for effects/markers, and Lambert/Blinn only when a stylized or performance-first look is explicitly wanted. Returns { path, err }.',
    inputSchema: {
      type: 'object',
      required: ['directory', 'class', 'name'],
      properties: {
        directory: {
          type: 'string',
          description: 'Destination VFS directory under /assets, excluding /assets/@builtins.'
        },
        class: {
          type: 'string',
          enum: MATERIAL_CLASSES,
          description:
            'Built-in material class to copy from. PBRMetallicRoughnessMaterial is the recommended default for realistic surfaces.'
        },
        name: {
          type: 'string',
          description: 'Material file name. The .zmtl extension is appended when omitted.'
        },
        overwrite: {
          type: 'boolean',
          description: 'Overwrite an existing material file when true.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'material_clone',
    description:
      'Clone a material asset to a writable project asset path. Use this before changing properties on a built-in material, because built-in materials are read-only and cannot be modified in place. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['src_path', 'dst_path'],
      properties: {
        src_path: {
          type: 'string',
          description: 'Source material asset VFS path, such as /assets/@builtins/materials/unlit.zmtl.'
        },
        dst_path: {
          type: 'string',
          description:
            'Destination writable material asset VFS path under /assets, such as /assets/materials/unlit_copy.zmtl.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'material_get_classes',
    description: 'Get the list of material classes supported by material_create.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'material_get_property_list',
    description:
      `Get the editable property metadata list for a material asset path, optionally filtered by names, group or keywords. ${PROPERTY_LIST_RESULT}`,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Material asset VFS path.' },
        ...PROPERTY_LIST_FILTER_PROPERTIES,
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'material_set_properties',
    description:
      'Set editable properties on a material asset and save it. Property names must match getMaterialPropertyList. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['path', 'properties'],
      properties: {
        path: { type: 'string', description: 'Material asset VFS path.' },
        properties: {
          type: 'array',
          description:
            'Property updates. Values may be boolean, string, number, or number arrays for vec/rgb/rgba properties.',
          items: {
            type: 'object',
            required: ['property_name', 'value'],
            properties: {
              property_name: { type: 'string', description: 'Editable material property name.' },
              value: {
                description: 'Property value.',
                oneOf: [
                  { type: 'boolean' },
                  { type: 'string' },
                  { type: 'number' },
                  { type: 'array', items: { type: 'number' } }
                ]
              }
            }
          }
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'material_get_properties',
    description:
      'Get property values from a material asset. Property names must match getMaterialPropertyList. A property that does not apply to the material as it is (such as the sampler settings of an empty texture slot) reads null. Returns { values, err }.',
    inputSchema: {
      type: 'object',
      required: ['path', 'properties'],
      properties: {
        path: { type: 'string', description: 'Material asset VFS path.' },
        properties: {
          type: 'array',
          description: 'Material property names to read.',
          items: { type: 'string' }
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'primitive_export_glb',
    description:
      'Export a .zmsh primitive asset to a binary .glb asset in the project VFS. Returns { path, bytes, err }.',
    inputSchema: {
      type: 'object',
      required: ['src_path'],
      properties: {
        src_path: { type: 'string', description: 'Source .zmsh primitive VFS path under /assets.' },
        dest_path: {
          type: 'string',
          description: 'Destination .glb VFS path under /assets. Defaults to src_path with .glb extension.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'mesh_load_from_asset',
    description:
      'Instantiate a mesh prefab asset into the current scene. Accepts a .zprefab asset path and returns { node_id, err }.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Prefab asset VFS path under /assets, such as /assets/prefabs/foo.zprefab.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'mesh_create',
    description:
      'Create a mesh node in the current scene from an existing primitive and material asset. Returns { mesh_id, err }.',
    inputSchema: {
      type: 'object',
      required: ['primitive_path', 'material_path'],
      properties: {
        primitive_path: {
          type: 'string',
          description: 'Primitive asset VFS path, such as /assets/foo.zmsh.'
        },
        material_path: { type: 'string', description: 'Material asset VFS path, such as /assets/foo.zmtl.' },
        parent_id: {
          type: 'string',
          description: 'Optional persistent id of the parent scene node. Defaults to the scene root.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'mesh_get_material',
    description: 'Get the material asset path assigned to a mesh node. Returns { material_path, err }.',
    inputSchema: {
      type: 'object',
      required: ['mesh_id'],
      properties: {
        mesh_id: { type: 'string', description: 'Persistent id of the mesh node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'mesh_set_material',
    description: 'Assign a material asset to a mesh node. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['mesh_id', 'material_path'],
      properties: {
        mesh_id: { type: 'string', description: 'Persistent id of the mesh node.' },
        material_path: { type: 'string', description: 'Material asset VFS path.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'mesh_get_primitive',
    description: 'Get the primitive asset path assigned to a mesh node. Returns { primitive_path, err }.',
    inputSchema: {
      type: 'object',
      required: ['mesh_id'],
      properties: {
        mesh_id: { type: 'string', description: 'Persistent id of the mesh node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'mesh_set_primitive',
    description: 'Assign a primitive asset to a mesh node. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['mesh_id', 'primitive_path'],
      properties: {
        mesh_id: { type: 'string', description: 'Persistent id of the mesh node.' },
        primitive_path: { type: 'string', description: 'Primitive asset VFS path.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_classes',
    description: 'Get the list of scene node classes that can be reported by the editor bridge.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'scene_get_property_list',
    description:
      `Get the editable property metadata list for the current scene, optionally filtered by names, group or keywords. Scene properties cover the environment light, sky, clouds, height fog, aerial perspective, wind, grass interaction, GI and SDF settings and physics settings. ${PROPERTY_LIST_RESULT}`,
    inputSchema: {
      type: 'object',
      properties: {
        ...PROPERTY_LIST_FILTER_PROPERTIES,
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'scene_get_properties',
    description:
      'Get property values from the current scene. Property names must match scene_get_property_list. An embedded object property (object_types in the property list) reads as null or { class, properties } with all its fields. Returns { values, err }.',
    inputSchema: {
      type: 'object',
      required: ['properties'],
      properties: {
        properties: {
          type: 'array',
          description: 'Scene property names to read.',
          items: { type: 'string' }
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'scene_set_properties',
    description:
      'Set editable properties on the current scene. Scene properties cover the environment light, sky, clouds, height fog, aerial perspective, wind, grass interaction, GI and SDF settings, physics settings and UIFiles, the user interfaces shown with the scene: [{ "properties": { "File": "/assets/ui/hud.zui" } }]. Property names must match scene_get_property_list. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['properties'],
      properties: {
        properties: {
          type: 'array',
          description:
            'Property updates. Values may be boolean, string, number, number arrays for vec/rgb/rgba properties, for an embedded object property (one with object_types in the property list) { class?, properties? } to create/switch its object and set its fields, or null to remove it, and for an object_array listing object_types an array of { class?, properties? }, which replaces the whole array.',
          items: {
            type: 'object',
            required: ['property_name', 'value'],
            properties: {
              property_name: { type: 'string', description: 'Editable scene property name.' },
              value: {
                description:
                  'Property value. For a property listing object_types (an embedded object such as a Water WaveGenerator): { class?, properties? } or null. For an object_array listing object_types (the Waves of a GerstnerWaveGenerator): an array of { class?, properties? }.',
                oneOf: [
                  { type: 'boolean' },
                  { type: 'string' },
                  { type: 'number' },
                  { type: 'array', items: { type: 'number' } },
                  {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        class: { type: 'string', description: 'One of the property object_types; defaults to the first.' },
                        properties: { type: 'object', description: 'Fields of the element by name, values as for any property.' }
                      }
                    }
                  },
                  {
                    type: 'object',
                    properties: {
                      class: {
                        type: 'string',
                        description: 'One of the property object_types; a different class replaces the object.'
                      },
                      properties: {
                        type: 'object',
                        description:
                          'Fields of the embedded object by name, values as for any property (nested embedded objects and object arrays too).'
                      }
                    }
                  },
                  { type: 'null' }
                ]
              }
            }
          }
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_property_list',
    description:
      `Get the editable property metadata list for a scene node by persistent node id, optionally filtered by names, group or keywords. Properties that embed an object (a Water WaveGenerator or Interaction, for example) list object_types and the fields of each type in object_type_properties. ${PROPERTY_LIST_RESULT}`,
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        ...PROPERTY_LIST_FILTER_PROPERTIES,
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_properties',
    description:
      'Get property values from a scene node by persistent node id. Property names must match node_get_property_list. An embedded object property (object_types in the property list) reads as null or { class, properties } with all its fields. Returns { values, err }.',
    inputSchema: {
      type: 'object',
      required: ['id', 'properties'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        properties: {
          type: 'array',
          description: 'Node property names to read.',
          items: { type: 'string' }
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_set_properties',
    description:
      'Set editable properties on a scene node by persistent node id. Property names must match node_get_property_list. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['id', 'properties'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        properties: {
          type: 'array',
          description:
            'Property updates. Values may be boolean, string, number, number arrays for vec/rgb/rgba properties, for an embedded object property (one with object_types in the property list) { class?, properties? } to create/switch its object and set its fields, or null to remove it, and for an object_array listing object_types an array of { class?, properties? }, which replaces the whole array, or { index?, properties } to set fields of the elements it already holds in place (index: one element or a list of them, all when omitted; the only way for a read-only array such as the JointDynamics of a character).',
          items: {
            type: 'object',
            required: ['property_name', 'value'],
            properties: {
              property_name: { type: 'string', description: 'Editable node property name.' },
              value: {
                description:
                  'Property value. For a property listing object_types (an embedded object such as a Water WaveGenerator): { class?, properties? } or null. For an object_array listing object_types (the Waves of a GerstnerWaveGenerator): an array of { class?, properties? } replacing it, or { index?, properties } updating its elements in place.',
                oneOf: [
                  { type: 'boolean' },
                  { type: 'string' },
                  { type: 'number' },
                  { type: 'array', items: { type: 'number' } },
                  {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        class: { type: 'string', description: 'One of the property object_types; defaults to the first.' },
                        properties: { type: 'object', description: 'Fields of the element by name, values as for any property.' }
                      }
                    }
                  },
                  {
                    type: 'object',
                    properties: {
                      class: {
                        type: 'string',
                        description: 'One of the property object_types; a different class replaces the object.'
                      },
                      index: {
                        description:
                          'object_array only: the element, or list of elements, whose fields `properties` sets in place; all elements when omitted.',
                        oneOf: [{ type: 'integer' }, { type: 'array', items: { type: 'integer' } }]
                      },
                      properties: {
                        type: 'object',
                        description:
                          'Fields of the embedded object (or of the picked object_array elements) by name, values as for any property (nested embedded objects and object arrays too).'
                      }
                    }
                  },
                  { type: 'null' }
                ]
              }
            }
          }
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'mesh_create_shape',
    description:
      'Create a built-in primitive mesh node in the current scene (defaults to a PBR metallic-roughness material). Best for placeholders and genuinely simple geometry; for anything more detailed or organic, prefer model_generate_begin with revolve/surface/curve/csg nodes and higher segment counts. Supports optional parent, name, and local transform.',
    inputSchema: {
      type: 'object',
      required: ['shape'],
      properties: {
        shape: {
          type: 'string',
          enum: ['box', 'sphere', 'plane', 'cylinder', 'torus', 'tetrahedron'],
          description: 'Built-in primitive shape type.'
        },
        parent_id: {
          type: 'string',
          description: 'Optional persistent id of the parent scene node. Defaults to the scene root.'
        },
        name: {
          type: 'string',
          description: 'Optional display name for the created node.'
        },
        position: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description: 'Optional local position as [x, y, z]. Defaults to [0, 0, 0].'
        },
        scale: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description: 'Optional local scale as [x, y, z]. Defaults to [1, 1, 1].'
        },
        rotation: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number' },
          description: 'Optional local rotation quaternion as [x, y, z, w]. Defaults to [0, 0, 0, 1].'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_class',
    description:
      'Get the class of a scene node by persistent node id. Returns { node_class, err } where nodeClass is null on error.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_local_transform',
    description:
      'Get a scene node local transform relative to its parent. Returns position, scale, and rotation quaternion arrays.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_set_local_transform',
    description:
      'Set a scene node local transform relative to its parent. Omit position, scale, or rotation to keep the current value.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        position: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description: 'Optional local position as [x, y, z].'
        },
        scale: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description: 'Optional local scale as [x, y, z].'
        },
        rotation: {
          type: 'array',
          minItems: 4,
          maxItems: 4,
          items: { type: 'number' },
          description: 'Optional local rotation quaternion as [x, y, z, w].'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'scene_get_root_node',
    description: 'Get the current scene root node. Returns { node: { id, name }, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_parent',
    description: 'Get the parent node id of a scene node by persistent node id. Returns { parent_node, err }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_create',
    description:
      'Create a scene node in the current scene, the same way as the editor Add menu (undoable, default name, editor gizmo). Pass `class` to create a light (DirectionalLight, PointLight, SpotLight, RectLight), a camera (PerspectiveCamera, OrthoCamera), a ClipmapTerrain, a FoliageSystem (scattered trees/rocks; create it as a child of the terrain), Water, a LocalFogVolume (a sphere of fog, 5 m radius times the largest node scale; with `Mode` set to `clear`, a box or sphere the fog is taken out of, such as a room), a NavMeshVolume (the box characters find their way in; set `Size` and the agent properties, then run nav_build), a NavAreaVolume (a box of ground that costs more to walk on, or with `Walkable` off is not walked on), a NavLink (a jump, ladder or door between two places of the nav mesh, `Start` and `End`), a SoundEmitter (a sound placed in the scene: set its Sound property to an audio file or a .zsnd sound bank with a Cue; it plays by itself when the game runs, facing the -Z axis of the node), ParticleEmitter (particle effect; ParticleSystem is the legacy one), ParticleSystem, BatchGroup, a sprite/text node (Sprite, TextSprite, MSDFText, MSDFTextSprite) or a plain SceneNode group; configure it afterwards with node_get_property_list / node_set_properties. A new DirectionalLight becomes the sun light when the scene has none. Good lighting is essential for PBR materials to read well. Returns { node_id, name, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        parent_id: {
          type: 'string',
          description: 'Optional persistent id of the parent scene node. Defaults to the scene root.'
        },
        class: {
          type: 'string',
          enum: [
            'SceneNode',
            'DirectionalLight',
            'PointLight',
            'SpotLight',
            'RectLight',
            'PerspectiveCamera',
            'OrthoCamera',
            'ClipmapTerrain',
            'FoliageSystem',
            'RoadSpline',
            'River',
            'RiverSpline',
            'Water',
            'LocalFogVolume',
            'NavMeshVolume',
            'NavAreaVolume',
            'NavLink',
            'SoundEmitter',
            'ParticleSystem',
            'ParticleEmitter',
            'BatchGroup',
            'Sprite',
            'TextSprite',
            'MSDFText',
            'MSDFTextSprite'
          ],
          description: 'Node class to instantiate. Defaults to SceneNode (an empty group node).'
        },
        position: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description: 'Optional local position as [x, y, z]. Defaults to [0, 0, 0].'
        },
        name: {
          type: 'string',
          description: 'Optional display name for the created node.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_remove',
    description: 'Remove (delete) a scene node by persistent node id. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_set_parent',
    description:
      'Set a scene node parent by persistent node id. Use transform_mode to choose whether to preserve the node world transform matrix or local transform. Defaults to preserve_world. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['id', 'parent_id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        parent_id: { type: 'string', description: 'Persistent id of the new parent scene node.' },
        transform_mode: {
          type: 'string',
          enum: NODE_REPARENT_TRANSFORM_MODE_VALUES,
          description:
            'Transform preservation mode. Use preserve_world to keep the node world transform unchanged after reparenting, or preserve_local to keep the local transform unchanged. Defaults to preserve_world.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_children',
    description: 'Get direct child nodes of a scene node. Returns { sub_nodes: [{ id, name }], err }.',
    inputSchema: {
      type: 'object',
      required: ['parent'],
      properties: {
        parent: { type: 'string', description: 'Persistent id of the parent scene node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'scene_get_selected_nodes',
    description: 'Get the currently selected scene node ids. Returns { nodes, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'camera_get_active',
    description:
      'Get the active scene camera in world space. Returns camera metadata, world transform, direction vectors, and controller view center when available.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'camera_set_active',
    description:
      'Set the active scene camera by persistent camera node id. Returns the new active camera state in world space.',
    inputSchema: {
      type: 'object',
      required: ['camera_id'],
      properties: {
        camera_id: { type: 'string', description: 'Persistent id of the camera node to make active.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'camera_look_at',
    description:
      'Aim a camera using world-space position and target. When camera_id is omitted, this operates on the active scene camera.',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        camera_id: {
          type: 'string',
          description: 'Optional persistent id of the camera node. Defaults to the active scene camera.'
        },
        position: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description:
            'Optional world-space camera position as [x, y, z]. Defaults to the camera current world position.'
        },
        target: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description: 'Required world-space look target as [x, y, z].'
        },
        up: {
          type: 'array',
          minItems: 3,
          maxItems: 3,
          items: { type: 'number' },
          description: 'Optional world-space up vector as [x, y, z]. Defaults to [0, 1, 0].'
        },
        timeout_ms: { type: 'number', default: 10000 }
      },
      examples: [
        {
          target: [0, 1, 0]
        },
        {
          position: [8, 6, 8],
          target: [0, 1, 0],
          up: [0, 1, 0]
        }
      ]
    }
  },
  {
    name: 'model_generate_begin',
    description:
      'Start an editor-side worker job that tessellates a compact procedural model spec into a .zmsh mesh asset and optionally creates a mesh node in the current scene. This is the preferred tool for any non-trivial model: combine multiple nodes (revolve/surface/curve/csg/script) into one spec to build compound objects, and raise segment counts well above the low defaults for curved surfaces (e.g. revolve segments 64-128, sphere/cylinder segments 48-64, surface segments_u/v 24-48) - the bundled examples are intentionally minimal and should not be treated as a quality bar. Use this instead of sending large raw vertex buffers through MCP.',
    inputSchema: {
      type: 'object',
      $defs: GENERATED_MODEL_SPEC_DEFS,
      required: ['spec', 'dest_path'],
      properties: {
        spec: {
          ...GENERATED_MODEL_SPEC_SCHEMA
        },
        dest_path: {
          type: 'string',
          description: 'Destination .zmsh VFS path under /assets.',
          examples: ['/assets/generated/pedestal.zmsh', '/assets/generated/vase.zmsh']
        },
        name: {
          type: 'string',
          description: 'Optional mesh node name when create_node is true.',
          examples: ['Pedestal', 'Vase', 'ArchCutout']
        },
        create_node: { type: 'boolean', default: true },
        generation_timeout_ms: { type: 'number', default: 60000 },
        timeout_ms: { type: 'number', default: 10000 }
      },
      examples: MODEL_GENERATE_BEGIN_EXAMPLES
    }
  },
  {
    name: 'model_generate_status',
    description:
      'Get status for an editor-side procedural model generation job. Pass job_id from model_generate_begin.',
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'model_generate_cancel',
    description:
      'Cancel an editor-side procedural model generation job. Pass job_id from model_generate_begin.',
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'scene_create',
    description:
      'Create a new scene in the current project. Optionally provide path, such as /assets/new_scene.zscn. Returns editor status plus err if failed.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional destination scene VFS path ending in .zscn.' },
        reset_view: { type: 'boolean', default: true, description: 'Show the scene from its own camera. When false, the view keeps its current camera pose instead.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'scene_open',
    description:
      'Open an existing scene asset in the current project. Returns editor status plus err if failed.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Scene VFS path, such as /assets/my_scene.zscn.' },
        reset_view: { type: 'boolean', default: true, description: 'Show the scene from its own camera. When false, the view keeps its current camera pose instead.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'scene_save',
    description: 'Save the current scene to its existing path. Returns editor status plus err if failed.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'editor_call',
    description:
      'Advanced escape hatch: call a raw browser bridge method. Prefer the typed tools such as scene_create, scene_open, scene_save, editor_screenshot, and editor_console_logs when available.',
    inputSchema: {
      type: 'object',
      required: ['method'],
      properties: {
        method: { type: 'string' },
        params: { type: 'object' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'editor_eval',
    description:
      'Run JavaScript in the editor page. The script receives editor, controller, scene, getDevice, getEngine, and args bindings.',
    inputSchema: {
      type: 'object',
      required: ['script'],
      properties: {
        script: { type: 'string' },
        expression: { type: 'boolean', default: false },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'editor_screenshot',
    description:
      'Capture the editor canvas, panels and gizmos included, and return image content plus screenshot metadata. To look at the scene alone, from the editor view or other poses, use scene_capture_view.',
    inputSchema: {
      type: 'object',
      properties: {
        mime_type: { type: 'string', default: 'image/png' }
      }
    }
  },
  {
    name: 'scene_capture_view',
    description:
      'Render the current scene into images without the editor panels, gizmos, grid or the helpers drawn for lights and cameras, and without moving the editor camera. Each view renders with the settings of the editor camera (projection, exposure, post effects) from its pose, or from position and target when given (fov in degrees overrides the vertical field of view); pass views for several poses in one call. Each view renders for warmup_frames frames before it is captured, so temporal effects settle; auto exposure starts fully adapted. Caches that follow the camera (GI probes, terrain detail, cloud and sky lighting) stay centred on the editor camera, so a pose far from it can look less refined than the editor view would there. The size defaults to the viewport size, at most 2048 a side. Returns one image per view and { views: [{ position, forward, fov, width, height }], err }.',
    inputSchema: {
      type: 'object',
      properties: {
        position: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description: 'World position of the view; the editor camera position by default.'
        },
        target: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description: 'World point the view looks at; the editor camera facing by default.'
        },
        up: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description: 'Up direction with target; [0, 1, 0] by default.'
        },
        fov: { type: 'number', description: 'Vertical field of view in degrees; the editor camera fov by default.' },
        views: {
          type: 'array',
          maxItems: 8,
          description: 'Several views, each with position, target, up and fov as above; replaces the single view arguments.',
          items: {
            type: 'object',
            properties: {
              position: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              target: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              up: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
              fov: { type: 'number' }
            }
          }
        },
        width: { type: 'number', description: 'Image width in pixels; with only width or height the other follows the viewport aspect.' },
        height: { type: 'number', description: 'Image height in pixels.' },
        warmup_frames: {
          type: 'number',
          default: 8,
          description: 'Frames each view renders before the captured one, so that temporal anti-aliasing and other accumulated effects settle.'
        },
        mime_type: { type: 'string', enum: ['image/png', 'image/jpeg'], default: 'image/png' },
        quality: { type: 'number', description: 'JPEG quality from 0 to 1.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'editor_console_logs',
    description: 'Fetch recent browser console logs captured by the editor bridge.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', default: 100 }
      }
    }
  },
  {
    name: 'audio_get_info',
    description:
      'What an audio file or a sound bank (.zsnd) holds. An audio file: length in seconds, codec, sample rate, channels, bit depth, size and its loudest sample in decibels, its import settings (whether builds ship a compressed copy, see audio_set_compression) and compressed size; find_sounds: true also lists the parts that are not silent, such as the sounds of a file with many one after another, to make them cues of a sound bank. A sound bank: its source (the audio file the cues are parts of) and whether it can be played, and each cue with its fields as in the file, the seconds it plays and its problems: fields the engine ignores or that leave the cue out, and parts that do not fit into the source. Shows the cues the user sees in the editor when they have changes there that are not saved. Returns { path, kind, err } and the fields of its kind.',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'The audio file (.wav, .ogg, .mp3, .flac, .m4a...) or .zsnd file.' },
        find_sounds: { type: 'boolean', default: false, description: 'List the parts of an audio file that are not silent.' },
        threshold_db: {
          type: 'number',
          default: -45,
          description: 'Quietest level counted as sound with find_sounds, in decibels below the loudest possible; raise it, such as to -30, for recordings with noise between the sounds.'
        },
        min_gap: {
          type: 'number',
          default: 0.1,
          description: 'Shortest silence in seconds that splits two sounds with find_sounds; longer for sounds that fade out and come back, such as footsteps with an echo.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'audio_pack_bank',
    description:
      'Pack audio files into a sound bank: they are put one after another into one WAV file, with silence between them, and a .zsnd beside it with a cue for each, named after the file (with a number after names that come again) and exact to the sample. One file loaded at once instead of many, for short sounds such as footsteps, hits and clicks. The files are resampled to the sample rate; mono ones stay mono unless one of them is stereo. Returns { bank, audio, replaced, duration, sample_rate, channels, cues: [{ name, source, start, end }], err }.',
    inputSchema: {
      type: 'object',
      required: ['sources', 'bank'],
      properties: {
        sources: {
          type: 'array',
          items: { type: 'string' },
          description: 'The audio files, in the order they are put in.'
        },
        bank: {
          type: 'string',
          description: 'Path of the sound bank to make, with or without .zsnd, such as /assets/sounds/footsteps; the WAV file gets the same name.'
        },
        sample_rate: { type: 'integer', default: 48000, description: 'Samples per second of the WAV file, from 8000 to 96000.' },
        gap_ms: { type: 'number', default: 50, description: 'Milliseconds of silence between two sounds.' },
        compress: {
          type: 'boolean',
          description: 'Whether builds ship the WAV file compressed as Ogg Opus, at normal quality; see audio_set_compression. Off for new files unless true; a file that is replaced keeps its settings when left out.'
        },
        overwrite: { type: 'boolean', default: false, description: 'Replace the two files when they exist.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'audio_set_compression',
    description:
      'Choose whether builds ship audio files compressed as Ogg Opus, off by default. It takes WAV and FLAC files to about a tenth of their size. The files and their paths stay as they are; only the copy a build ships is compressed, and it is exactly as long, so the cues of sound banks and loops stay in place. For a sound bank give the audio file it names as its source. The copies are made now, to tell their size. Files that are Opus already, or would not get smaller, ship as they are. Returns { files: [{ path, import_settings, bytes, shipped_bytes, ships, error }], bytes, shipped_bytes, err }.',
    inputSchema: {
      type: 'object',
      required: ['paths', 'compression'],
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'The audio files, at most 200.' },
        compression: { type: 'string', enum: ['opus', 'none'] },
        quality: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description:
            'low 64, normal 96, high 128 kbps for stereo; 40, 64 and 80 for mono. Normal for new settings: low suits speech and noises, high music. Stays as it is when left out.'
        },
        channels: {
          type: 'string',
          enum: ['auto', 'mono'],
          description: 'auto keeps mono and stereo; mono mixes stereo into one channel, which 3D sounds lose nothing by. Stays as it is when left out.'
        },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'play_start',
    description:
      'Run a scene in play mode, the way Live Preview runs it (scripts, physics, animation), in a play window that the play tools control. The scene is loaded from its file: when it is the current scene and has unsaved changes it is saved first. mode step (default) renders frames only when play_step asks, on a fixed clock, so a run is reproducible and keys held with play_input stay down across steps; mode realtime runs on its own for a person to watch. A session already running is stopped first. Before the play window opens, the editor waits for its viewport to finish compiling the shaders of a scene just opened or changed (settle in the result). Returns the session status after the first frame, with startup errors, or err.',
    inputSchema: {
      type: 'object',
      properties: {
        scene: {
          type: 'string',
          description: 'Scene VFS path to play. Defaults to the current scene, else the project startup scene.'
        },
        mode: { type: 'string', enum: ['step', 'realtime'], default: 'step' },
        device: {
          type: 'string',
          enum: ['webgpu', 'webgl2'],
          description:
            'Rendering backend of the play window, to check the scene on the other one; the backend of the editor by default.'
        },
        fixed_dt_ms: {
          type: 'number',
          description: 'Frame time of step mode in milliseconds. Defaults to 16.667 (60 fps).'
        },
        width: { type: 'number', default: 960, description: 'Canvas width in pixels.' },
        height: { type: 'number', default: 540, description: 'Canvas height in pixels.' },
        language: {
          type: 'string',
          description: 'Language of the project to play in, such as de. By default as for players: the one that was chosen and saved in an earlier session, or else that of the browser.'
        },
        settle_timeout_ms: {
          type: 'number',
          default: 30000,
          description: 'Longest wait for the editor viewport to finish compiling shaders; the play window opens anyway after it.'
        },
        audible: {
          type: 'boolean',
          default: false,
          description: 'Let the play window be heard. It is muted by default, so a session run by an agent makes no sound; sounds still play inside the game, so audio state and events can be checked either way.'
        },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'play_stop',
    description: 'Stop the play session and close its window. Returns { stopped, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'play_status',
    description:
      'Status of the play session: running, mode, scene, frame, simulated time in seconds, error and warning counts, held keys and pointer buttons.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'play_step',
    description:
      'Advance a step-mode play session by a number of frames on the fixed clock; scripts (onUpdate, onFixedUpdate, onLateUpdate), physics and animation run as they would at that frame rate. Give frames or seconds. dt_ms overrides the frame time for this call, such as 33.33 to check a script at 30 fps. screenshot: true returns the last frame as an image. Returns frame, time, the errors logged during the step with their stacks, and err.',
    inputSchema: {
      type: 'object',
      properties: {
        frames: { type: 'integer', minimum: 1, maximum: 3600 },
        seconds: { type: 'number', description: 'Simulated seconds to advance, instead of frames.' },
        dt_ms: { type: 'number', description: 'Frame time for this step in milliseconds.' },
        screenshot: { type: 'boolean', default: false },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'play_input',
    description:
      'Send keyboard and pointer input to the running game, as events on its canvas that scripts read through getInput(). Events apply in order before the next frame. key_down holds a key across play_step calls until key_up; key_tap presses and releases it so getInput().keyPressed sees it on the next frame (isKeyDown does not). Keys are KeyboardEvent.code values (KeyW, Space, ArrowUp, ShiftLeft); key values (w, Shift) are accepted too. Pointer x and y are canvas pixels from the top left; click is pointer_down plus pointer_up. Pointer events take element instead of x and y: the name of an element of an open user interface, such as a button, its path from play_query, or slots[2]/use for what is in the entry 2 of a list. That fails when the element is hidden or covered; one in a scroll view is scrolled to first. set_value { element, value } fills a text field (text), moves a slider (number) or switches a toggle (true or false) as the player would, with submit: true for Enter in a text field; keys do not type into text fields. On a virtual stick set_value takes [x, y] from -1 to 1 with y up, and holds it there until [0, 0]. With finger, a number from 1, pointer events are touches of that finger instead of the mouse, several at a time if wanted: two that move apart zoom in where the game supports it. To drag an element of the interface that is Draggable: pointer_down on it, pointer_move to the element with DropTarget, a play_step, pointer_up; a finger in a list has to rest first, step 0.6 seconds before it moves. The game then sees getInput().lastDevice touch and shows its touch controls. Returns the held keys and buttons and the fingers on the screen.',
    inputSchema: {
      type: 'object',
      required: ['events'],
      properties: {
        events: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          items: {
            type: 'object',
            required: ['type'],
            properties: {
              type: {
                type: 'string',
                enum: ['key_down', 'key_up', 'key_tap', 'pointer_down', 'pointer_up', 'pointer_move', 'click', 'wheel', 'set_value']
              },
              code: { type: 'string' },
              key: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              element: { type: 'string', description: 'Pointer events and set_value: element of the user interface.' },
              value: { description: 'set_value: a text, a number, true or false, or [x, y] for a stick.' },
              submit: { type: 'boolean', description: 'set_value: press Enter in the text field afterwards.' },
              button: { type: 'integer', description: '0 primary, 1 middle, 2 secondary.' },
              finger: { type: 'integer', minimum: 1, maximum: 10, description: 'Pointer events: the finger that touches the screen.' },
              delta_x: { type: 'number' },
              delta_y: { type: 'number' }
            }
          }
        }
      }
    }
  },
  {
    name: 'play_walk_to',
    description:
      'Walk a character of the running game to a place or after another node, around obstacles on the nav mesh, and return once it is there: gets the player or an enemy to where something is to be tested without steering it with keys. Uses the NavAgent of the node, or gives it one until it has arrived; that needs a CharacterController or a node that scripts do not place every frame, and leaves its rotation alone. In step mode it steps as many frames as that takes, during which everything else goes on as with play_step; in realtime mode it waits. result: reached; unreachable, when no way leads there and it went as near as it can; blocked, when it did not get ahead for some seconds; interrupted, when a script sent it elsewhere or its goal was removed; timeout after max_seconds. Returns { result, note, seconds, stepped_frames, position, distance_left, new_errors, err } and the session status.',
    inputSchema: {
      type: 'object',
      required: ['node', 'to'],
      properties: {
        node: { type: 'string', description: 'Persistent id or name of the node that walks.' },
        to: { description: 'World position [x, y, z], or the persistent id or name of the node to go after.' },
        stop_distance: {
          type: 'number',
          description:
            'How near is near enough, in world units, by default that of its NavAgent, or 0.1. Going after a character, the gap between the two.'
        },
        max_seconds: { type: 'number', default: 30, description: 'Longest walk, in seconds of the game.' },
        screenshot: { type: 'boolean', default: false, description: 'Return a picture of the end, one frame later.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'play_query',
    description:
      'Read nodes of the running scene: id, name, class, local position, rotation (quaternion x, y, z, w) and scale, world position, world rotation and world forward (the -Z axis), whether it is hidden, and its parent_id. nodes takes persistent ids or names (a name matches every node with it); without nodes every named node is listed, up to 200. properties reads node properties by their node_get_property_list names, returned under the properties of each node by those names. ui reads the open user interfaces instead: true lists the elements with a name, text or bindings, an array of names or paths only those (slots[2]/count is the element count in the entry 2 of the list slots), each with its text, value, whether it is shown and enabled, its bindings with what the data have for them, and rect in canvas pixels, and ui_drag: what is being dragged and the element it is over; with ui and without nodes no nodes are returned. Returns { frame, time, nodes, missing, truncated, ui, ui_drag, err }: truncated when the 200 nodes did not cover every match.',
    inputSchema: {
      type: 'object',
      properties: {
        nodes: { type: 'array', items: { type: 'string' } },
        properties: { type: 'array', items: { type: 'string' } },
        ui: { description: 'true, or an array of names or paths of elements of the user interface.' }
      }
    }
  },
  {
    name: 'play_screenshot',
    description:
      'Capture the canvas of the play window. In step mode this renders one more frame; play_step with screenshot: true captures without that.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'play_logs',
    description:
      'Console output and uncaught errors of the running game; errors carry a stack naming the script and line. A message repeated in a row is counted, not repeated. since returns the entries after that seq. Returns { entries: [{ seq, level, message, stack, count, frame }], last_seq, error_count, warning_count, truncated, err }: truncated when entries older than the returned ones were left out.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'integer', default: 0 },
        level: { type: 'string', enum: ['all', 'warning', 'error'], default: 'all' },
        limit: { type: 'integer', default: 100 }
      }
    }
  },
  {
    name: 'play_audio_state',
    description:
      'Sound of the running game: whether the audio output runs (state; held_back when the browser keeps sounds silent until the player clicks), the listener, the sounds that have not ended with source file or sound bank and cue, bus, volume, heard_volume (distance and direction included), position, distance in meters and node of 3D sounds, whether they repeat or are virtual (out of range, unheard), and all buses with their volumes. Sounds play on the audio clock in real time, also between the steps of a step session, so a short sound may have ended by the next call. The play window is muted unless play_start was given audible: true, which changes nothing here. Returns { frame, time, state, held_back, playing_count, max_voices, listener, sounds, sound_count, truncated, buses, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', default: 50, description: 'Most sounds to list, up to 200.' }
      }
    }
  },
  {
    name: 'scene_outline',
    description:
      'The node tree of the current scene in one call, one line per node indented by depth: name, class, id, local position/rotation/scale where not at their defaults (rotation in Euler degrees as the Rotation property), the world bounding box of the node and its subtree, the facing of lights and cameras, material and primitive of meshes, prefab source, attached scripts, hidden. Start here to see what a scene holds instead of walking it node by node. Large scenes are capped by depth, max_nodes and max_children (truncated is true and the children not shown are counted); outline a part of the scene by passing its id as root. Editor gizmo nodes are left out. format json returns a nested tree instead. Returns the outline text, or { scene_path, scene_scripts, nodes, node_count, truncated, err } as json.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Persistent id of the node to start from; the scene root by default.' },
        depth: { type: 'number', default: 32, description: 'Levels below root to list.' },
        detail: {
          type: 'string',
          enum: ['compact', 'standard', 'full'],
          default: 'standard',
          description:
            'compact: name, class and id only; standard: plus transform, bounds, material, primitive, prefab, scripts; full: plus world position and every transform component even at its default.'
        },
        format: { type: 'string', enum: ['text', 'json'], default: 'text' },
        max_nodes: { type: 'number', default: 300, description: 'Nodes to list at most, upper levels first.' },
        max_children: {
          type: 'number',
          default: 50,
          description: 'Children to list per node; the others are counted.'
        },
        timeout_ms: { type: 'number', default: 20000 }
      }
    }
  },
  {
    name: 'node_find',
    description:
      'Find scene nodes that match every given criterion: name (a plain name matches any part of the name, case-insensitive; with * or ? it matches the whole name), class (node classes such as Mesh, PointLight, Water, or Light / Camera for any light or camera; matches any of the list), an attached script path or a mesh material path (any part of the path). Searches the whole scene or the subtree under a node; editor gizmo nodes are left out. Returns { nodes: [{ id, name, class, path, parent_id }], total, truncated, err }, path being the node names from the scene root.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Part of the node name, or a pattern with * and ?.' },
        class: { type: 'array', items: { type: 'string' }, description: 'Node classes to match, e.g. ["Mesh"] or ["Light"].' },
        script: { type: 'string', description: 'Part of the path of a script attached to the node.' },
        material: { type: 'string', description: 'Part of the material asset path of a mesh.' },
        under: { type: 'string', description: 'Persistent id of the node to search below; the whole scene by default.' },
        limit: { type: 'number', default: 50, description: 'Nodes to return at most; total counts all matches.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_get_world_bounds',
    description:
      'Get the world-space axis-aligned bounding box of a scene node, by default aggregated over its whole subtree. Returns { bounds: { min, max, center, size }, err }. Use this to verify part placement numerically when assembling compound objects (e.g. a wing should touch the body: wing.min/max should meet the body bounds) instead of judging alignment from screenshots alone. Pass include_children: false to measure the node alone, e.g. the culling bounds of a light, which the editor gizmo child would otherwise widen.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Persistent id of the scene node.' },
        include_children: {
          type: 'boolean',
          default: true,
          description:
            'Merge the bounds of every descendant, editor helper nodes included. False returns the bounds of this node only.'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'asset_import_from_url',
    description:
      'Download a file over HTTP(S) and store it as a project asset under /assets (textures, glTF models, etc.). Use this to bring in texture maps for PBR materials, then assign them with material_set_properties. Returns { path, bytes, content_type, err }.',
    inputSchema: {
      type: 'object',
      required: ['url', 'path'],
      properties: {
        url: { type: 'string', description: 'HTTP or HTTPS URL to download.' },
        path: {
          type: 'string',
          description: 'Destination asset VFS path under /assets, e.g. /assets/textures/wood_albedo.jpg.'
        },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'scene_checkpoint',
    description:
      'Snapshot the current scene to a session checkpoint so it can be rolled back later with scene_restore. Keeps the 3 most recent checkpoints. Returns { checkpoint, checkpoints, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Optional human-readable label for the checkpoint.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'scene_restore',
    description:
      'Restore the current scene from a checkpoint created by scene_checkpoint. Defaults to the most recent checkpoint when id is omitted. The restored state is loaded in-memory and marked unsaved; call scene_save to persist it. Returns { restored, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Checkpoint id returned by scene_checkpoint. Defaults to the latest checkpoint.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'editor_undo',
    description:
      'Undo the newest steps of the editor undo history, the one Edit > Undo walks. Edits made through editor tools (node, scene, mesh, script attachment, physics, animation, terrain, foliage, road, river edits) are steps of it; file writes (asset_write_file, script_write_source, material_set_properties, imports, saving) are not, roll those back with scene_restore. Stops before a step made by the user in the editor UI unless include_user_edits is true. Returns { done (descriptions of the undone steps), stopped_at, next_undo, next_redo, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'integer', minimum: 1, maximum: 100, default: 1, description: 'How many steps to undo.' },
        include_user_edits: {
          type: 'boolean',
          default: false,
          description: 'Also undo steps the user made in the editor UI.'
        }
      }
    }
  },
  {
    name: 'editor_redo',
    description:
      'Redo steps undone with editor_undo or Edit > Undo, oldest first. A new edit after an undo discards what could be redone. Stops before a step made by the user unless include_user_edits is true. Returns { done, stopped_at, next_undo, next_redo, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'integer', minimum: 1, maximum: 100, default: 1, description: 'How many steps to redo.' },
        include_user_edits: {
          type: 'boolean',
          default: false,
          description: 'Also redo steps the user made in the editor UI.'
        }
      }
    }
  },
  {
    name: 'editor_history',
    description:
      'List the editor undo history, newest first: what each step did, who made it (origin agent or user) and whether it is in effect (done) or undone. Opening, creating or restoring a scene clears it. Returns { total, undoable, redoable, entries: [{ index, desc, origin, done }], batch_running, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 20, description: 'Most entries to list.' }
      }
    }
  },
  {
    name: 'batch',
    description:
      'Run several editor tool calls in order as one step of the undo history. Stops at the first call that fails and undoes the calls before it, so the batch either fully applies or leaves the scene as it was; a later editor_undo undoes a successful batch as a whole. Effects outside the undo history (file writes, imports, saving; listed in not_undone) stay. Undo, redo, scene_restore, opening or creating scenes and projects, screenshots and nested batches are not allowed inside. Returns { ok, results: [{ tool_name, ok, result }], failed_index, rolled_back, not_undone, err }.',
    inputSchema: {
      type: 'object',
      required: ['calls'],
      properties: {
        calls: {
          type: 'array',
          minItems: 1,
          maxItems: 100,
          description: 'The tool calls to run, in order.',
          items: {
            type: 'object',
            required: ['tool_name'],
            properties: {
              tool_name: { type: 'string', description: 'Name of the tool, e.g. node_set_properties.' },
              arguments: { type: 'object', description: 'Arguments of the tool, matching its input schema.' }
            }
          }
        },
        label: { type: 'string', description: 'Description of the step in the undo history.' }
      }
    }
  },
  {
    name: 'editor_run_script',
    description:
      'Run a JavaScript program that calls editor tools, as one step of the undo history: loops, conditions and arguments computed from earlier results, without a round trip per call. The source defines `async function run(tools, api, input)`. `await tools.call(name, args)` runs a tool (the names and arguments call_tool takes) and returns its result object; when the tool fails it throws an Error with the reason (err.result holds the result), which the script may catch to go on. api has math (Math plus clamp, lerp, smoothstep, remap, degToRad...; no random), rng(seed) -> { next(), range(min, max), int(min, max) }, noise { value2, value3, fbm2, fbm3 }, vec3, curve and log(...values) (returned in logs). The script runs in a worker: no DOM, network, timers or engine objects, only tools. When it throws or runs out of time every call it made is undone, except effects outside the undo history (file writes, imports, saving; listed in not_undone); when it succeeds, a later editor_undo undoes all of it. At most 1000 tool calls. Undo, redo, scene_restore, opening or creating scenes and projects, screenshots, batch and nested scripts are not allowed inside. Returns { ok, result (what run returns), logs, tool_calls, calls_by_tool, rolled_back, not_undone, err, error_line }.',
    inputSchema: {
      type: 'object',
      required: ['source'],
      properties: {
        source: {
          type: 'string',
          description:
            "JavaScript defining async function run(tools, api, input). Example: async function run(tools, api, input) { const ids = []; for (let i = 0; i < input.count; i++) { const lamp = await tools.call('node_create', { class: 'PointLight', name: `Lamp${i}` }); await tools.call('node_set_local_transform', { id: lamp.node_id, position: [i * input.spacing, 3, 0] }); ids.push(lamp.node_id); } return ids; }"
        },
        input: { description: 'JSON value passed to run as input.' },
        entry: { type: 'string', default: 'run', description: 'Name of the function to call.' },
        label: { type: 'string', description: 'Description of the step in the undo history.' },
        timeout_ms: {
          type: 'number',
          default: 120000,
          minimum: 1000,
          maximum: 600000,
          description: 'Time limit of the whole script, tool calls included.'
        }
      }
    }
  },
  {
    name: 'node_duplicate',
    description:
      'Duplicate a node with its children, materials, scripts, physics and animations, under the same parent, as Edit > Clone does. count copies are made, copy k moved by k times offset in the parent space. All copies are one undo step. Terrain cannot be duplicated. Returns { nodes: [{ id, name }], err }.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Id of the node to duplicate.' },
        count: { type: 'integer', minimum: 1, maximum: 100, default: 1, description: 'How many copies to make.' },
        offset: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          default: [1, 0, 0],
          description: 'Position offset [x, y, z] from one copy to the next, in the parent space.'
        }
      }
    }
  },
  {
    name: 'editor_select',
    description:
      'Select nodes in the editor hierarchy, as clicking them does, so the user sees which nodes you are working on and the property panel shows the last one. mode set replaces the selection (an empty ids list clears it), add extends it, remove trims it. Not an undo step. Returns { selected, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Ids of the nodes.' },
        mode: { type: 'string', enum: ['set', 'add', 'remove'], default: 'set' }
      }
    }
  },
  {
    name: 'editor_focus',
    description:
      'Fly the editor camera to frame nodes, as the focus button (F) does, and return once it has arrived, so a screenshot right after shows them. Frames the selection when ids is omitted. Keeps the camera direction; use camera_look_at to choose one. Not an undo step. Returns { focused, camera, transform, direction, view_center, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Ids of the nodes to frame.' }
      }
    }
  },
  {
    name: 'asset_import_model',
    description:
      'Import a 3D model (glTF .gltf with its .bin and textures, .glb, .fbx, .obj...) into the project as a .zprefab plus its meshes, materials and textures, like importing it in the content browser. The source is a URL (a .gltf URL pulls the buffers and images it references, relative to it) or a model already in the project (src_path). Generates levels of detail by default, which large meshes such as scanned trees and rocks need to be scattered in numbers. Instantiate the prefab with mesh_load_from_asset, or scatter it with foliage_set_layers. Returns { prefab_path, meshes, num_textures, num_animations, err }.',
    inputSchema: {
      type: 'object',
      required: ['dest_dir'],
      properties: {
        url: { type: 'string', description: 'http(s) URL of the model file.' },
        src_path: { type: 'string', description: 'Model asset path in the project, instead of url.' },
        dependency_urls: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description:
            'For a .gltf url: download URLs of referenced files that are not hosted next to it, keyed by the uri written in the gltf (e.g. Poly Haven: { "textures/x_diff_1k.jpg": "https://dl.polyhaven.org/.../x_diff_1k.jpg" }, as listed by its files API).'
        },
        dest_dir: {
          type: 'string',
          description:
            'Directory under /assets receiving the prefab and its assets, e.g. /assets/models/palm.'
        },
        name: { type: 'string', description: 'Prefab name. Defaults to the model file name.' },
        generate_lods: {
          type: 'boolean',
          description: 'Generate levels of detail for the meshes. Default true.'
        },
        lod_reduction: {
          type: 'number',
          description: 'Fraction of the previous level triangles each level keeps.'
        },
        lod_min_triangles: { type: 'number', description: 'Fewest triangles a generated level may have.' },
        compress_textures: { type: 'boolean', description: 'Mark textures for compression. Default false.' },
        compress_vertices: {
          type: 'boolean',
          description: 'Mark meshes for vertex compression. Default false.'
        },
        import_animations: { type: 'boolean', description: 'Default true.' },
        import_skeletons: { type: 'boolean', description: 'Default true.' },
        skip_unused_joint_dynamics: {
          type: 'boolean',
          description:
            'Leave out spring bone chains (VRM) whose bones no drawn vertex is weighted to; they only cost simulation time. Default true.'
        },
        timeout_ms: { type: 'number', default: 600000 }
      }
    }
  },
  {
    name: 'node_save_prefab',
    description:
      'Save a scene node and its descendants as a .zprefab asset (like Save as Prefab in the editor), e.g. to turn parts assembled from generated meshes into a reusable object for mesh_load_from_asset or foliage layers. The node transform is not stored. Returns { prefab_path, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'path'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the node.' },
        path: {
          type: 'string',
          description: 'Destination path under /assets, e.g. /assets/prefabs/palm.zprefab.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'physics_list_presets',
    description:
      'List the physics presets the editor offers, the same ones as the Add Physics menu: static collider, dynamic body, kinematic body, trigger zone, character, vehicle chassis, wheel, hinge joint. Use a preset key with node_set_physics. Returns { presets, err }.',
    inputSchema: {
      type: 'object',
      properties: { timeout_ms: { type: 'number', default: 10000 } }
    }
  },
  {
    name: 'node_set_physics',
    description:
      'Apply a physics preset to a scene node, like the editor\'s Add Physics menu (undoable). Presets add to what the node has, replacing only the slot they fill, and a collider is fitted to the node\'s bounds when nothing below it has one. preset "vehicle_chassis" makes a heavy dynamic body driven as a vehicle; put the wheels on nodes BELOW it with preset "wheel" (a wheel in front of the chassis steers, one behind drives and holds the handbrake, both worked out from where it sits). preset "character" gives a capsule moved by a script. Optional per-component overrides: body (motionType, mass, linearDamping, angularDamping, gravityScale, ccd, ...), vehicle (maxEngineForce, maxBrakeForce, maxSteerAngle, forward, layer), wheel (radius, suspensionRestLength, suspensionStiffness, frictionSlip, steer, drive, brake, handbrake), character (height, radius), joint (type, axis, limitsEnabled, lowerLimit, upperLimit). Returns { preset, components, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'preset'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the scene node.' },
        preset: {
          type: 'string',
          description:
            'Preset key from physics_list_presets: static_collider, dynamic_body, kinematic_body, trigger_zone, character, vehicle_chassis, wheel, hinge_joint.'
        },
        body: { type: 'object', additionalProperties: true, description: 'RigidBody property overrides.' },
        vehicle: { type: 'object', additionalProperties: true, description: 'Vehicle property overrides.' },
        wheel: { type: 'object', additionalProperties: true, description: 'Wheel property overrides.' },
        character: {
          type: 'object',
          additionalProperties: true,
          description: 'CharacterController property overrides.'
        },
        joint: { type: 'object', additionalProperties: true, description: 'Joint property overrides.' },
        collider: {
          type: 'object',
          additionalProperties: true,
          description:
            'Collider overrides, applied to the collider the preset fitted: shape (box, sphere, capsule, cylinder, mesh, convex, terrain), size [x,y,z] for a box, radius, height, offset [x,y,z], friction, restitution, isTrigger, layer, meshLod, terrainResolution. A shape other than box is fitted to the box the preset fitted; mesh, convex and terrain take the triangles or heights of the node itself where they are, so the offset of that box is cleared unless offset is given. Use shape "terrain" on a ClipmapTerrain to make the ground the vehicle drives on.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'node_get_physics',
    description:
      'Report the physics data of a scene node: which components it has (body, collider, character, vehicle, wheel, joint), the body motion type, any error the simulation reported (e.g. a vehicle without a dynamic body or wheels), and the serialized data. Returns { physics, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the scene node.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'node_remove_physics',
    description: 'Remove all physics data from a scene node. Undoable. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the scene node.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'node_animation_list',
    description:
      'List the keyframe animation clips a scene node holds: name, duration, weight, auto_play, whether it is playing, and its tracks (type, target node or property, interpolation, keyframe count; the keyframes themselves with include_keyframes, Euler rotations in degrees). Clips imported with a model (skeletal, morph) are listed too. Returns { node_id, clips, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Id of the scene node holding the clips.' },
        include_keyframes: { type: 'boolean', default: false, description: 'Also return the keyframes of every track.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'node_animation_set',
    description:
      'Create a keyframe animation clip on a scene node, replacing a clip of the same name (undoable). Track types: translation, scale, euler_rotation (degrees, ZYX like the editor Rotation; use it for spinning, e.g. 0 -> 360 about one axis loops seamlessly), rotation (quaternions) animate the local transform of target_id, which defaults to the clip node and must be below it (inside a prefab instance, any node of the instance); property animates an animatable property (see node_get_property_list) of the clip node, or of the object reached from it along object_path. A rotation track sets the whole local rotation, so to spin a part about an axis that is not its origin, put it under a pivot node at the axis and animate the pivot. auto_play clips start looping whenever the scene is loaded, in the editor too; a clip made here starts with the next load, or watch it now with node_animation_preview. Save the scene to keep it. Returns { clip, replaced, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'clip', 'tracks'],
      properties: {
        node_id: { type: 'string', description: 'Id of the scene node that holds the clip.' },
        clip: { type: 'string', description: 'Clip name, unique on the node.' },
        auto_play: { type: 'boolean', default: false, description: 'Start the clip, looping, whenever the scene is loaded.' },
        duration: { type: 'number', description: 'Clip length in seconds (the loop period). Defaults to the last keyframe time.' },
        weight: { type: 'number', description: 'Blend weight of the clip. Defaults to 1.' },
        tracks: {
          type: 'array',
          items: {
            type: 'object',
            required: ['type', 'keyframes'],
            properties: {
              type: { type: 'string', enum: ['translation', 'rotation', 'euler_rotation', 'scale', 'property'] },
              target_id: { type: 'string', description: 'Node tracks: the node to animate. Defaults to the clip node.' },
              property: { type: 'string', description: 'Property tracks: property name, e.g. Position or a material property.' },
              object_path: { type: 'string', description: 'Property tracks: path of object properties from the clip node to the object owning the property, empty for the node itself.' },
              interpolation: { type: 'string', enum: ['linear', 'step', 'cubicspline-natural'], default: 'linear' },
              name: { type: 'string', description: 'Track name. Defaults to the type.' },
              keyframes: { type: 'array', description: 'Keyframes in increasing time order.', items: { type: 'object', required: ['time', 'value'], properties: { time: { type: 'number', description: 'Seconds from the start of the clip.' }, value: { type: 'array', items: { type: 'number' }, description: 'translation/scale/euler_rotation: [x, y, z]; rotation: quaternion [x, y, z, w]; property: as many numbers as the property has (1 for float, 3 for vec3/rgb, 4 for rgba).' } } } }
            }
          }
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'node_animation_delete',
    description: 'Delete an animation clip from a scene node (undoable). Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'clip'],
      properties: {
        node_id: { type: 'string', description: 'Id of the scene node holding the clip.' },
        clip: { type: 'string', description: 'Clip name.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'node_animation_preview',
    description:
      'Play a clip in the editor to look at it (looping), or stop it; stopping puts what it animated back as it was before the preview, so nothing of the preview is saved. Returns { playing, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'clip'],
      properties: {
        node_id: { type: 'string', description: 'Id of the scene node holding the clip.' },
        clip: { type: 'string', description: 'Clip name.' },
        action: { type: 'string', enum: ['play', 'stop'], default: 'play' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'foliage_get_info',
    description:
      'Describe a FoliageSystem node: the terrain it stands on, its world offset, chunk size, mask cell size, and per layer the asset, instance counts (count; generated_count painted from the density mask; placed_count scattered or placed directly), settings, generation settings, the density mask extent (mask_tiles, mask_bounds) and the bounds of its instances (in foliage space, which is world space minus world_offset). Returns { info, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the FoliageSystem node.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'foliage_set_layers',
    description:
      'Set the layers of a FoliageSystem: each layer scatters one asset (a .zprefab or a model such as .glb/.gltf, ideally with LODs; every mesh in it is drawn instanced). The array replaces the layer list in order: a layer keeping its asset keeps its instances (unless clear is true), a changed asset clears them, extra layers are added and missing ones removed. impostor draws far instances as octahedral impostors (a camera-facing card baked from the asset, lit like it), much cheaper for dense forests; the editor bakes the impostor when needed. collision makes the instances static obstacles in the physics simulation (trees, big rocks; leave it off for bushes and small stones so vehicles drive over them). generation sets how instances grow where the layer is painted (foliage_paint, the foliage brush); changing it does not touch existing instances until foliage_regenerate. Then place instances with foliage_paint (painted, follows the density mask and the generation settings) or foliage_scatter (placed, decided by a script over the whole terrain). Undoable. Returns { num_layers, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'layers'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the FoliageSystem node.' },
        chunk_size: {
          type: 'number',
          description: 'Edge of the square draw/cull chunks in meters. Default 256.'
        },
        mask_cell_size: {
          type: 'number',
          description: 'Edge of a cell of the density masks in meters. Default 1.'
        },
        layers: {
          type: 'array',
          items: {
            type: 'object',
            required: ['asset'],
            properties: {
              asset: { type: 'string', description: 'Asset path, e.g. /assets/prefabs/palm.zprefab.' },
              cast_shadow: { type: 'boolean', description: 'Default true.' },
              cull_distance: {
                type: 'number',
                description: 'Instances farther from the camera are hidden. Default 300.'
              },
              impostor: {
                type: 'boolean',
                description:
                  'Draw instances beyond impostor_distance as impostors, baked from the asset by the editor. Default false.'
              },
              impostor_distance: {
                type: 'number',
                description: 'Distance from the camera beyond which instances are impostors. Default 80.'
              },
              impostor_lod: {
                type: 'integer',
                minimum: 0,
                description:
                  'Level of detail of the asset the impostor is baked from; pick the level the meshes are at around impostor_distance. Default 0.'
              },
              fade_distance: {
                type: 'number',
                description:
                  'Meters over which instances dither between mesh and impostor, and out at cull_distance, instead of popping (WebGPU). 0 switches at once. Default 10.'
              },
              align_to_normal: {
                type: 'number',
                description: '0 keeps instances upright, 1 tilts them with the ground. Default 0.'
              },
              clear: {
                type: 'boolean',
                description: 'Remove the existing instances and the painted density mask of this layer.'
              },
              generation: {
                type: 'object',
                description:
                  'How instances grow where the layer is painted; omitted fields keep their values. Candidates lie on a grid of spacing aligned with the foliage system origin, each with a fixed random threshold: one grows where density x place script probability is above it and the slope and height filters pass, so painting denser only adds instances.',
                properties: {
                  spacing: {
                    type: 'number',
                    description: 'Candidate grid cell in meters, about the closest two instances get. Default 4.'
                  },
                  scale_range: {
                    type: 'array',
                    items: { type: 'number' },
                    minItems: 2,
                    maxItems: 2,
                    description: 'Uniform scale range. Default [0.8, 1.2].'
                  },
                  slope_range: {
                    type: 'array',
                    items: { type: 'number' },
                    minItems: 2,
                    maxItems: 2,
                    description: 'Slope range in degrees instances grow on. Default [0, 45].'
                  },
                  height_range: {
                    type: ['array', 'null'],
                    items: { type: 'number' },
                    minItems: 2,
                    maxItems: 2,
                    description: 'World height range instances grow at; null for no limit. Default null.'
                  },
                  y_offset: { type: 'number', description: 'Height above the surface, negative to sink. Default 0.' },
                  random_yaw: { type: 'boolean', description: 'Turn instances randomly about Y. Default true.' },
                  seed: { type: 'integer', description: 'Seed of the candidate grid.' },
                  surface: {
                    type: 'string',
                    enum: ['terrain', 'any'],
                    description:
                      'terrain: stand on the terrain and follow it when reshaped. any: land on whatever has a collider below (rocks, buildings), keeping that height; always upright. Default terrain.'
                  },
                  place_script: {
                    type: 'string',
                    description:
                      'Optional function place(p, api, input) as for foliage_scatter, also given p.density (mask value) and p.lx, p.lz (local position); empty for none.'
                  }
                }
              },
              collision: {
                type: ['object', 'null'],
                description:
                  'Colliders of the instances; null removes them, omitted keeps the current ones. Sizes and offset are in the asset units and scale with each instance; omitted sizes are fitted to the asset mesh bounds, so give a trunk radius for a tree (its bounds are the canopy). A capsule/cylinder stands on the bottom of the bounds at the asset origin; a box/sphere is centred on the bounds. shape asset uses the box/sphere/capsule/cylinder colliders on the asset nodes.',
                required: ['shape'],
                properties: {
                  shape: { type: 'string', enum: ['box', 'sphere', 'capsule', 'cylinder', 'asset'] },
                  radius: { type: 'number', description: 'Sphere, capsule or cylinder radius.' },
                  height: { type: 'number', description: 'Total capsule or cylinder height.' },
                  size: {
                    type: 'array',
                    items: { type: 'number' },
                    minItems: 3,
                    maxItems: 3,
                    description: 'Full box size.'
                  },
                  offset: {
                    type: 'array',
                    items: { type: 'number' },
                    minItems: 3,
                    maxItems: 3,
                    description: 'Shape centre.'
                  },
                  friction: { type: 'number', description: 'Default 0.5.' },
                  restitution: { type: 'number', description: 'Default 0.' },
                  layer: { type: 'integer', minimum: 0, maximum: 15, description: 'Collision layer. Default 0.' }
                }
              }
            }
          }
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'foliage_scatter',
    description:
      'Scatter instances of one FoliageSystem layer over its terrain. Candidates lie on a jittered grid with cell `spacing` (also roughly the minimum distance between them) inside `region` (default the whole terrain); a sandboxed script `function place(p, api, input)` decides each one. p has x, z (world), u, v (0..1 over the terrain), height (terrain height in world units), normal [x,y,z], slope (degrees) and random (0..1, deterministic per candidate); api is the model_generate script API (api.math, api.noise.fbm2/value2..., api.rng). Return false/0/null to skip, true to keep, a number 0..1 as the keep probability, or { probability?, scale?, rotation? (radians), y_offset? }; unset scale is random in scale_range, unset rotation random. The instances are placed ones: painting leaves them alone, erasing removes them. mode replace (default) replaces the placed instances of the layer inside the region (painted ones stay), add keeps them and avoids them. avoid_layers keeps new instances avoid_radius (default spacing) away from other layers. Undoable. Example: function place(p, api) { if (p.height < 4 || p.slope > 25) return 0; return api.math.smoothstep(0.4, 0.7, api.noise.fbm2(p.x * 0.01, p.z * 0.01, 3, 4)); }. Returns { result: { layer, candidates, placed, layer_count }, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'layer', 'source', 'spacing'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the FoliageSystem node.' },
        layer: { type: 'integer', minimum: 0, description: 'Layer index.' },
        source: { type: 'string', description: 'JavaScript defining function place(p, api, input).' },
        spacing: { type: 'number', description: 'Candidate grid cell in meters.' },
        mode: { type: 'string', enum: ['replace', 'add'] },
        region: {
          type: 'array',
          items: { type: 'number' },
          minItems: 4,
          maxItems: 4,
          description: 'World [minX, minZ, maxX, maxZ]. Defaults to the whole terrain.'
        },
        scale_range: {
          type: 'array',
          items: { type: 'number' },
          minItems: 2,
          maxItems: 2,
          description: 'Default [0.8, 1.2].'
        },
        avoid_layers: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Layers the new instances keep away from.'
        },
        avoid_radius: {
          type: 'number',
          description: 'Distance kept from avoided instances. Defaults to spacing.'
        },
        seed: { type: 'integer', description: 'Random seed. Default 1.' },
        input: { description: 'Optional JSON value passed as the third argument of place.' },
        entry: { type: 'string', description: 'Entry function name. Defaults to place.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'foliage_erase',
    description:
      'Remove the FoliageSystem instances standing within a circle, of one layer or all layers, e.g. to clear a road or a building plot. Painted instances are removed by clearing the density mask there, so regenerating does not bring them back. Undoable. Returns { removed, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'center', 'radius'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the FoliageSystem node.' },
        center: {
          type: 'array',
          items: { type: 'number' },
          minItems: 2,
          maxItems: 2,
          description: 'World [x, z].'
        },
        radius: { type: 'number' },
        layer: { type: 'integer', minimum: 0, description: 'Layer index; all layers when omitted.' },
        group: {
          type: 'string',
          enum: ['all', 'painted', 'placed'],
          description: 'Which instances: painted, placed or both. Default all.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'foliage_paint',
    description:
      'Paint the density mask of one FoliageSystem layer within circles, like the foliage brush, and grow its painted instances there from the layer generation settings (see foliage_set_layers). Only the candidates under the circles are regenerated; everything else stays. mode set (default) makes the density inside each circle `density`, blended into its surroundings over the falloff; add raises it by `density`; erase lowers it by `density`. Painted instances are separate from the placed ones of foliage_scatter, which painting leaves alone. Undoable. Example: paint a forest edge with strokes along a line, density 0.6. Returns { result: { layer, painted, placed, layer_count, mask_tiles }, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'layer'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the FoliageSystem node.' },
        layer: { type: 'integer', minimum: 0, description: 'Layer index.' },
        center: {
          type: 'array',
          items: { type: 'number' },
          minItems: 2,
          maxItems: 2,
          description: 'World [x, z] of a single circle.'
        },
        radius: { type: 'number', description: 'Radius of a single circle in meters.' },
        strokes: {
          type: 'array',
          description: 'Several circles, instead of center and radius.',
          items: {
            type: 'object',
            required: ['center', 'radius'],
            properties: {
              center: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
              radius: { type: 'number' }
            }
          }
        },
        mode: { type: 'string', enum: ['set', 'add', 'erase'] },
        density: { type: 'number', minimum: 0, maximum: 1, description: 'Default 1.' },
        falloff: {
          type: 'number',
          minimum: 0,
          maximum: 1,
          description: 'Fraction of the radius over which the brush fades out. Default 0.5.'
        },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'foliage_regenerate',
    description:
      'Grow the painted instances of FoliageSystem layers again from their density masks, e.g. after changing their generation settings with foliage_set_layers. Placed instances are left alone. Undoable. Returns { result: { layers: [{ layer, painted, placed, layer_count }] }, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the FoliageSystem node.' },
        layer: { type: 'integer', minimum: 0, description: 'Layer index; every layer when omitted.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'road_create',
    description:
      "Create a RoadSpline on a ClipmapTerrain: a road whose center line is a smooth curve through the control points (centripetal Catmull-Rom with the default auto handles), drawn as a ribbon mesh with a shoulder on each side that lies over the ground and fades into it, with static mesh colliders. The road follows the heights of its points, not the ground: with y_mode 'terrain' each point starts at the terrain height, and the curve between points can run above or below the ground until the terrain is shaped to the road. Points are world positions; the road node is placed at the origin of the terrain, so its point positions are world minus the terrain position. Use road_get_info to check bend radii, grades and how far the road leaves the ground. Undoable as one step. Returns { node_id, info (as road_get_info), err }.",
    inputSchema: {
      type: 'object',
      required: ['terrain_id', 'points'],
      properties: {
        terrain_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain to lay the road on.' },
        points: {
          type: 'array',
          description:
            'Control points in order of travel, world space: [x, z], [x, y, z], or { position: [x, z] | [x, y, z], width?: meters (0 = road width), bank?: degrees, positive raises the right edge }.',
          items: {}
        },
        y_mode: {
          type: 'string',
          enum: ['terrain', 'given'],
          default: 'terrain',
          description:
            "'terrain': every point's height is the terrain height there plus y_offset (any y given is ignored). 'given': points must be [x, y, z] and keep their y."
        },
        y_offset: { type: 'number', default: 0, description: "Added to the terrain height with y_mode 'terrain'." },
        name: { type: 'string' },
        closed: { type: 'boolean', default: false, description: 'Connect the last point back to the first (3+ points).' },
        width: { type: 'number', default: 6, description: 'Road width in meters.' },
        shoulder_width: { type: 'number', default: 1, description: 'Shoulder width on each side in meters, 0 for none.' },
        material: { type: 'string', description: 'Path of a .zmtl material for the surface; a plain gray one when omitted.' },
        shoulder_material: {
          type: 'string',
          description:
            'Path of a .zmtl material for the shoulders (vertex color on, alpha dither on, alpha cutoff about 0.01). Best omitted: the shoulders then blend the surface material into the terrain through the terrain runtime virtual texture when it is on (WebGPU), or fade out a dithered copy of it otherwise.'
        },
        uv_tile_length: { type: 'number', default: 8, description: 'Meters along the road per texture repeat.' },
        uv_tile_width: { type: 'number', default: 6, description: 'Meters across the road per texture repeat.' },
        sample_spacing: { type: 'number', default: 1, description: 'Meters between mesh cross sections.' },
        chunk_length: { type: 'number', default: 64, description: 'Meters per drawn and culled stretch.' },
        surface_tag: { type: 'string', default: 'gravel', description: 'Kind of surface, for game code.' },
        collision: { type: 'boolean', default: true },
        friction: { type: 'number', default: 0.8 },
        cast_shadow: { type: 'boolean', default: false },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'road_update',
    description:
      "Change a RoadSpline: replace all control points (points), change some of them (patch, applied after points), and/or change its settings (same names as road_create). Positions are world space, with y_mode/y_offset as in road_create. To insert or remove points, read them with road_get_info and pass the new list as points. Undoable as one step. Returns { info (as road_get_info), err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the RoadSpline node.' },
        points: { type: 'array', description: 'New control points, as in road_create.', items: {} },
        patch: {
          type: 'array',
          description: 'Changes to single points: { index, position?: [x, z] | [x, y, z], width?, bank? }.',
          items: { type: 'object' }
        },
        y_mode: { type: 'string', enum: ['terrain', 'given'], default: 'terrain' },
        y_offset: { type: 'number', default: 0 },
        name: { type: 'string' },
        closed: { type: 'boolean' },
        width: { type: 'number' },
        shoulder_width: { type: 'number' },
        material: { type: 'string', description: "Path of a .zmtl material, '' for the default." },
        shoulder_material: { type: 'string', description: "Path of a .zmtl material, '' for the derived one." },
        uv_tile_length: { type: 'number' },
        uv_tile_width: { type: 'number' },
        sample_spacing: { type: 'number' },
        chunk_length: { type: 'number' },
        surface_tag: { type: 'string' },
        collision: { type: 'boolean' },
        friction: { type: 'number' },
        cast_shadow: { type: 'boolean' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'road_get_info',
    description:
      'Describe a RoadSpline and how drivable it is: length, settings, world bounds, the control points (world position, distance s along the road, width, bank, terrain height and height above it), the tightest bend radius of the center line and where, the steepest grade in percent and where, the largest bank, how far the center line runs above (fill) or below (cut) the current ground and where, and warnings (points off the terrain, bends too tight for the road width, too few points). Returns { info, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the RoadSpline node.' },
        profile_spacing: {
          type: 'number',
          default: 2,
          description: 'Meters between the center line samples compared with the ground.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'road_fit_profile',
    description:
      'Set the heights of the control points of a RoadSpline to a smooth, drivable profile of the ground under its center line: the ground is sampled every meter, averaged over window_m, then limited to max_grade_percent forward and backward. Only the control point heights change; the curve between points follows them smoothly, so check max_grade_percent in the returned info. Use it before road_apply_terrain so the cuts and fills stay small. Undoable. Returns { info (as road_get_info), err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the RoadSpline node.' },
        window_m: {
          type: 'number',
          default: 30,
          description: 'Length of road the ground is averaged over; longer smooths more.'
        },
        max_grade_percent: { type: 'number', default: 12, description: 'Steepest grade allowed.' },
        y_offset: { type: 'number', default: 0, description: 'Added to every point height, e.g. to keep the road a little above the ground.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'road_apply_terrain',
    description:
      "Shape the terrain of a RoadSpline to it, as a road is built. action 'apply': under the road and bench_margin beyond each edge the ground becomes a flat bench depth below the road surface; beyond, the natural ground is limited to cut and fill slopes rising and falling from the bench edge (cut_slope / fill_slope horizontal per vertical; 1 is 45 degrees), reaching at most max_reach. Grass is cleared over the road, the shoulders and grass_clear beyond, growing back over grass_fade and thinned on the slopes; foliage instances along the road are removed; with cut_layer / fill_layer the slopes are painted with those detail layers by how much they changed. The ground as it was is kept with the road, and applying again first puts it back, so a moved road leaves no old cut behind (hand edits made in the corridor since are lost then). action 'restore': put the kept ground back and drop it (removed foliage is not restored). action 'commit': drop the kept ground so the current terrain becomes the ground. Undoable. Returns { result: { texels_changed, max_cut, max_fill, cut_volume_m3, fill_volume_m3, grass_texels_changed, foliage_removed, bounds, kept_tiles }, err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the RoadSpline node.' },
        action: { type: 'string', enum: ['apply', 'restore', 'commit'], default: 'apply' },
        depth: {
          type: 'number',
          default: 0.1,
          description: 'Meters the bench lies below the road surface, at least (raised where the height map precision is coarser).'
        },
        bench_margin: { type: 'number', default: 1, description: 'Flat bench width beyond each road edge, meters.' },
        cut_slope: { type: 'number', default: 1, description: 'Cut slope, horizontal per vertical.' },
        fill_slope: { type: 'number', default: 1.5, description: 'Fill slope, horizontal per vertical.' },
        max_reach: { type: 'number', default: 30, description: 'How far beyond the bench the slopes may reach, meters.' },
        toe_rounding: {
          type: 'number',
          default: 3,
          description:
            'Meters over which a slope eases in from the flat bench (its grade grows from 0), so vehicles leaving the road meet a rounded toe rather than a crease; 0 for a sharp toe.'
        },
        crest_rounding: {
          type: 'number',
          default: 2,
          description: 'Meters over which a slope eases into the natural ground at its top; 0 for a sharp crest.'
        },
        clear_grass: { type: 'boolean', default: true },
        grass_clear: { type: 'number', default: 0.5, description: 'Grass cleared this far beyond the shoulders, meters.' },
        grass_fade: { type: 'number', default: 1.5, description: 'Distance over which grass grows back, meters.' },
        clear_foliage: { type: 'boolean', default: true },
        foliage_margin: { type: 'number', default: 1.5, description: 'Foliage removed this far beyond the shoulders, meters.' },
        cut_layer: { type: 'integer', minimum: 0, description: 'Detail layer painted where the ground was cut; none when omitted.' },
        fill_layer: { type: 'integer', minimum: 0, description: 'Detail layer painted where the ground was filled; none when omitted.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'river_create',
    description:
      "Create a River on a ClipmapTerrain: water whose surface is built along its courses (RiverSpline children), each a smooth curve through control points from the source downstream. A point's height is the water level there; the level between points follows them without overshooting. Width, depth and speed follow from the flow: width = width_coefficient * sqrt(Q), depth and speed from Manning's formula with the water surface slope, so steep stretches run shallow and fast. A course can flow into another course of the same river (outlet): its last point should lie on the outlet's center line, it ends at the outlet's level there, and its flow adds to the outlet's downstream. With y_mode 'terrain' each point starts at the terrain height plus y_offset; then call river_fit_profile (or pass fit_profile) to fit the levels to the ground, and river_apply_terrain to carve the channel. The water look (color, waves, foam) is that of a Water node: change it with node_set_properties. Points are world positions; the river and its courses are placed at the origin of the terrain. Undoable as one step. Returns { node_id, course_ids, info (as river_get_info), err }.",
    inputSchema: {
      type: 'object',
      required: ['terrain_id', 'courses'],
      properties: {
        terrain_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain the river runs on.' },
        courses: {
          type: 'array',
          description:
            "The courses: { name?, points, source_flow?: m³/s at the source (default 0.5), outlet?: index of another course in this list it flows into }. points from the source downstream, world space: [x, z], [x, y, z], or { position, width?, depth?, speed? }; width/depth/speed set at a point scale the flow's values around it (0 = the flow's).",
          items: { type: 'object' }
        },
        y_mode: {
          type: 'string',
          enum: ['terrain', 'given'],
          default: 'terrain',
          description:
            "'terrain': every point's water level is the terrain height there plus y_offset. 'given': points must be [x, y, z] and y is the water level."
        },
        y_offset: { type: 'number', default: -0.3, description: "Added to the terrain height with y_mode 'terrain'." },
        fit_profile: {
          type: 'boolean',
          default: false,
          description: 'Run river_fit_profile after creating (bank_height and margin as there).'
        },
        name: { type: 'string' },
        width_coefficient: {
          type: 'number',
          default: 3,
          description: 'Width in meters of a course carrying 1 m³/s; larger for broad shallow streams.'
        },
        roughness: {
          type: 'number',
          default: 0.04,
          description: "Manning's roughness of the bed: about 0.03 clean channel, 0.05 stony stream."
        },
        max_slope_percent: {
          type: 'number',
          default: 10,
          description: 'Steepest fall of the water surface river_fit_profile keeps to; steeper ground is where a fall belongs.'
        },
        mesh_spacing: { type: 'number', default: 0.5, description: 'Meters between the surface mesh vertices.' },
        bank_overlap: {
          type: 'number',
          default: 1,
          description: 'Meters the surface reaches past the width on each side, under the banks.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'river_update',
    description:
      "Change a River: its settings (same names as river_create), its courses (courses: changes to existing ones by node_id), new courses (add_courses, as in river_create; an outlet there is the node id of an existing course or an index in add_courses) and courses to take away (remove_courses). A course change can replace all points (points), change some (patch, applied after points), set source_flow, outlet (node id of another course, '' for none) and name. Positions are world space, with y_mode/y_offset as in river_create. To insert or remove points, read them with river_get_info and pass the new list as points. node_id may be the River or one of its courses. Undoable as one step. Returns { info (as river_get_info), err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the River node or one of its RiverSpline courses.' },
        courses: {
          type: 'array',
          description:
            "Changes to existing courses: { node_id, name?, points?, patch?: [{ index, position?, width?, depth?, speed? }], source_flow?, outlet?: course node id or '' }.",
          items: { type: 'object' }
        },
        add_courses: { type: 'array', description: 'New courses, as courses in river_create.', items: { type: 'object' } },
        remove_courses: { type: 'array', description: 'Node ids of courses to take away.', items: { type: 'string' } },
        y_mode: { type: 'string', enum: ['terrain', 'given'], default: 'terrain' },
        y_offset: { type: 'number', default: -0.3 },
        name: { type: 'string' },
        width_coefficient: { type: 'number' },
        roughness: { type: 'number' },
        max_slope_percent: { type: 'number' },
        mesh_spacing: { type: 'number' },
        bank_overlap: { type: 'number' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'river_get_info',
    description:
      "Describe a River and the water along its courses: settings, world bounds, the ground kept by river_apply_terrain, and per course its length, fall, flows, junction with its outlet, the control points (world position at the water level, distance s, values set at the point, and the flow's flow/width/depth/speed/Froude number/slope there, terrain height and water above it) and a profile sampled every profile_spacing meters. Warnings: falls steeper than max slope (where a waterfall belongs), the level rising downstream, supercritical flow (Froude > 1, rapids), water above the ground beside the river (fit the terrain), tributaries ending off their outlet, outlets that are missing or loop, points off the terrain, courses with too few points. node_id may be the River or one of its courses. With flow_at, also the current at those world points as floating bodies get it (River.getFlowVelocity, same flow as the flow map: fastest midstream, blended where a tributary joins; 0 off the courses or before the surface is built) in flow: [{ position, velocity: [x, z], speed }]. Returns { info, flow?, err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the River node or one of its RiverSpline courses.' },
        profile_spacing: { type: 'number', default: 10, description: 'Meters between the profile samples of each course.' },
        flow_at: {
          type: 'array',
          items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
          description: 'World [x, z] points to sample the current at.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'river_fit_profile',
    description:
      "Set the water levels of the control points of every course of a River to a profile fitted to the ground: the lowest ground across the course (its width plus margin on each side), less bank_height, sampled every meter and fitted in the least squares sense so the water never rises downstream and falls no faster than the river's max slope. The ground is that before river_apply_terrain changed it. Outlets are fitted first; a tributary's end keeps to the outlet's new level where it joins. Only the point levels change, and the level between points follows them, so where max_deviation is large add points there. Returns per course: max_deviation, max_above_target (where the water stands above the ground less bank_height, held by levees when the terrain is fitted), max_below_target (where the banks are cut deeper), at_max_slope stretches [s0, s1] (falls belong there). Use it before river_apply_terrain. Undoable. Returns { info (as river_get_info), fit, err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the River node or one of its courses.' },
        bank_height: { type: 'number', default: 0.3, description: 'How far the water lies below the lowest ground across the course, meters.' },
        margin: { type: 'number', default: 0.5, description: 'Meters beyond the width on each side where the ground counts.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'river_apply_terrain',
    description:
      "Shape the terrain of a River to it, all its courses at once. action 'apply': within the width of each course the ground becomes the bed below the water, its deepest point bed_scale times the mean depth of the flow (min_depth at least); the deepest course wins where they meet. The ground keeps one slope through the waterline for 1.5 height map texels either side, so the terrain shows a straight waterline: down to the bed and rounding into it, or a V for a course narrower than that, the slope no steeper than bank_slope and, with levees, putting the crest beyond the band. Beyond, the natural ground is cut down to banks steepening from that slope to bank_slope (horizontal per vertical) and, with levees, raised where it lies lower than bank_height above the water: up the bank to a crest levee_crest wide, then down at levee_slope; reaching at most max_reach. Grass is cleared up to grass_clear beyond the waterline, growing back over grass_fade and thinned where the ground changed; foliage instances along the water are removed; with bed_layer / bank_layer the bed and bank_paint meters of bank are painted with those detail layers. The ground as it was is kept with the river, and applying again first puts it back, so a moved river leaves no old channel behind (hand edits made near it since are lost then). action 'restore': put the kept ground back and drop it (removed foliage is not restored). action 'commit': drop the kept ground so the current terrain becomes the ground. Undoable. Returns { result: { courses, texels_changed, max_cut, max_fill, cut_volume_m3, fill_volume_m3, grass_texels_changed, foliage_removed, bounds, kept_tiles }, err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the River node or one of its courses.' },
        action: { type: 'string', enum: ['apply', 'restore', 'commit'], default: 'apply' },
        bank_height: { type: 'number', default: 0.3, description: 'Height of the levee crests above the water, meters.' },
        bed_scale: { type: 'number', default: 1.5, description: 'Deepest point of the bed over the mean depth of the flow.' },
        min_depth: { type: 'number', default: 0.2, description: 'Least depth of the deepest point of the bed, meters.' },
        bank_slope: { type: 'number', default: 1.5, description: 'Bank slope from the waterline, horizontal per vertical.' },
        toe_rounding: { type: 'number', default: 0.3, description: 'Meters over which a bank steepens from the slope at the waterline to bank_slope.' },
        levees: { type: 'boolean', default: true, description: 'Raise levees where the ground beside the water is too low.' },
        levee_crest: { type: 'number', default: 1, description: 'Width of a levee crest, meters.' },
        levee_slope: { type: 'number', default: 2, description: 'Outer slope of a levee, horizontal per vertical.' },
        max_reach: { type: 'number', default: 15, description: 'How far beyond the water the banks and levees may reach, meters.' },
        crest_rounding: { type: 'number', default: 1, description: 'Meters over which banks and levees ease into the natural ground.' },
        clear_grass: { type: 'boolean', default: true },
        grass_clear: { type: 'number', default: 0.3, description: 'Grass cleared this far beyond the waterline, meters.' },
        grass_fade: { type: 'number', default: 1, description: 'Distance over which grass grows back, meters.' },
        clear_foliage: { type: 'boolean', default: true },
        foliage_margin: { type: 'number', default: 1, description: 'Foliage removed this far beyond the waterline, meters.' },
        bed_layer: { type: 'integer', minimum: 0, description: 'Detail layer painted over the bed; none when omitted.' },
        bank_layer: { type: 'integer', minimum: 0, description: 'Detail layer painted along the banks; none when omitted.' },
        bank_paint: { type: 'number', default: 1, description: 'Width of the painted bank beyond the waterline, meters.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'river_trace',
    description:
      "Add a course to a River where water would run on the ground. With source [x, z]: follow the ground down from there, the steepest way, and out of pits and across flats by flooding them lowest first until lower ground is found. With sketch [[x, z], ...] from the source: the cheapest way near the sketch, each step costing its length, more the farther it strays (up to corridor meters), plus 20 m per meter of rise (cut). The ground is that before river_apply_terrain changed it. The path ends where it reaches a course of the river (join, default true: the new course then flows into it, its last point on that course's center line), at the edge of the terrain or standing water (level Water nodes), at the sketch's end, at the bottom of a pit that would have to fill more than max_climb to spill (the water would pool there), or after max_length. The path is smoothed, simplified (simplify meters) and split so points are at most max_point_spacing apart; the points lie at the ground plus y_offset. Then call river_fit_profile and river_apply_terrain. dry_run returns the path without adding it. Undoable. Returns { course_id, ends_at ('course' | 'outlet' | 'depression' | 'sketch_end' | 'max_length'), outlet_id, length, points, info (as river_get_info), err }.",
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the River node or one of its courses.' },
        source: { type: 'array', items: { type: 'number' }, description: 'World [x, z] of the source, to follow the drainage down.' },
        sketch: {
          type: 'array',
          items: { type: 'array', items: { type: 'number' } },
          description: 'World [[x, z], ...] from the source, the rough way the course should take.'
        },
        corridor: { type: 'number', default: 30, description: 'How far in meters the path may stray from the sketch.' },
        join: { type: 'boolean', default: true, description: 'End where the path reaches a course of the river and flow into it.' },
        max_climb: {
          type: 'number',
          default: 1,
          description: 'With source: deepest a pit may have to fill to spill, in meters; the path ends in a deeper one.'
        },
        name: { type: 'string' },
        source_flow: { type: 'number', default: 0.5, description: 'Flow in m³/s at the source.' },
        simplify: { type: 'number', default: 1.5, description: 'Farthest in meters the course may pass from the smoothed path.' },
        max_point_spacing: { type: 'number', default: 20, description: 'Longest stretch in meters between control points.' },
        max_length: { type: 'number', default: 5000, description: 'Longest path in meters.' },
        y_offset: { type: 'number', default: -0.3, description: 'Water level of the points relative to the ground.' },
        dry_run: { type: 'boolean', default: false, description: 'Only return the path.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'terrain_find_depressions',
    description:
      "List the depressions of a ClipmapTerrain: ground where water would pool, found by Priority-Flood from the edges of the terrain and the ground under standing water (level Water nodes, rivers aside). Each with its lowest point, the level it spills over (spill_level) and where (pour_point), its deepest water, area and volume when full, and world bounds [minX, minZ, maxX, maxZ]; largest volume first. Nested depressions count as one, at the level they spill over together. With river_id, the ground before that river was fitted into the terrain. Nothing is changed: lakes are not made. Returns { depressions, total, standing_water_bodies, ms, err }.",
    inputSchema: {
      type: 'object',
      required: ['terrain_id'],
      properties: {
        terrain_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain.' },
        river_id: { type: 'string', description: 'A River on the terrain: use the ground as it was before the river was carved.' },
        min_depth: { type: 'number', default: 0.1, description: 'Least depth in meters of the deepest point.' },
        min_area: { type: 'number', default: 20, description: 'Least area in square meters.' },
        max_results: { type: 'integer', default: 20 },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'terrain_get_info',
    description:
      'Describe a ClipmapTerrain node: resolution, height map size and format, world region and cell size, height scale/base and the current height range in world units, splat map size, detail (texture) layers (including rvt_enabled, hex_tiling and hex_params per layer) and grass layers. Call it before terrain_generate to know the world extent. Returns { info, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain node.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'terrain_sample_height',
    description:
      'Sample a terrain at world [x, z] positions: the height in world units, the unit normal and the slope in degrees. Use it to place cameras, props, vehicles and characters on the ground (put them a little above the returned height) and to check slopes. node_id may be omitted when the scene has a single terrain. Points outside the terrain report inside=false. Returns { terrain_id, samples: [{ x, z, height, normal, slope, inside }], err }.',
    inputSchema: {
      type: 'object',
      required: ['points'],
      properties: {
        node_id: {
          type: 'string',
          description: 'Persistent id of the ClipmapTerrain node; optional with a single terrain.'
        },
        points: {
          type: 'array',
          minItems: 1,
          maxItems: 10000,
          items: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
          description: 'World positions as [x, z].'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'nav_build',
    description:
      'Build nav meshes: where characters can walk, for finding paths in the game with scene.navigation. The scene needs a NavMeshVolume (node_create) whose box (Size) covers the ground and whose AgentRadius, AgentHeight, MaxSlope and StepHeight fit the characters. Ground is taken from colliders that do not move (Source: colliders), or from the visible meshes (Source: meshes); Walkability of a node leaves it out or makes it an obstacle only. Builds the volumes that are out of date, or the one given; run it again after changing the scene. With Dynamic of a volume on, the running game takes in later changes by itself. The nav mesh is kept in a .znav file beside the scene, which has to be saved once before, and set as the NavMesh of the volume (undoable; the file is not). NavAreaVolumes are built in; NavLinks are not, they work at once and wherever they are moved. Save the scene afterwards. Returns { results: [{ node_id, name, path, skipped, polygons, tiles, bytes, area, milliseconds, warnings, err }], unconnected_links: [{ node_id, name }], err }: links that can not be used because an end is not near the nav mesh.',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: { type: 'string', description: 'Build this NavMeshVolume only. Defaults to all of the scene.' },
        path: {
          type: 'string',
          description:
            'Where to keep the nav mesh (.znav under /assets), with node_id. Defaults to its present file, or one beside the scene.'
        },
        force: { type: 'boolean', default: false, description: 'Build it even when it is up to date.' },
        timeout_ms: { type: 'number', default: 300000 }
      }
    }
  },
  {
    name: 'nav_query',
    description:
      'Ask the nav meshes of the edited scene, as scripts do with scene.navigation: to check that a level can be walked through and to place things where characters get to. Give `from`; with `to` returns the shortest way there and whether the straight way is clear; with `radius` returns random places around it that can be reached (patrol points, spawn points); alone, the nearest point one can stand on. Needs nav_build first. Returns { start, end, path: { complete, length, points, links, left_over }, direct: { clear, point }, random_points, outdated_volumes, notes, err }.',
    inputSchema: {
      type: 'object',
      required: ['from'],
      properties: {
        from: {
          anyOf: [
            { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            { type: 'string' }
          ],
          description: 'World position [x, y, z], or the persistent id of a node standing there.'
        },
        to: {
          anyOf: [
            { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            { type: 'string' }
          ],
          description: 'Where to go: a world position [x, y, z] or the persistent id of a node.'
        },
        radius: { type: 'number', description: 'How far random places may be, seen from above.' },
        count: { type: 'integer', minimum: 1, maximum: 100, default: 1, description: 'How many random places.' },
        node_id: { type: 'string', description: 'Ask the nav mesh of this NavMeshVolume only.' },
        agent_radius: {
          type: 'number',
          description: 'Radius of the character, to choose among nav meshes for several sizes.'
        },
        search_extent: {
          type: 'array',
          items: { type: 'number' },
          minItems: 3,
          maxItems: 3,
          description:
            'How far the positions may be off the nav mesh along x, y and z. Defaults to twice the agent radius sideways, one and a half times its height up and down.'
        },
        area_costs: {
          type: 'object',
          additionalProperties: { type: ['number', 'null'] },
          description:
            'What kinds of ground and links cost this character, by the `Area` of NavAreaVolumes and NavLinks, instead of their `Cost`; null for those it keeps off. Same as AreaCosts of a NavAgent.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'sdf_bake',
    description:
      'Bake signed distance fields of mesh assets (.zmsh) into /assets/.sdf, one .zsdf per mesh, in a worker. Pass `paths` for specific meshes, otherwise every mesh used in the current scene (under node_id when given) is baked. The voxel density is 20 per world unit (times sdfResolutionScale, at most 128 per axis): the world units one local unit of each mesh spans are taken from the largest scale of its instances in the open scene and recorded as sdfUnitScale in the mesh .zmeta. Fields whose source mesh and SDF settings (sdfResolutionScale, sdfTwoSided, sdfUnitScale) are unchanged are skipped unless force. Returns { results: [{ path, sdf_path, skipped, resolution, voxel_size, triangles, milliseconds, err }], err }.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Mesh asset paths to bake.' },
        node_id: { type: 'string', description: 'Bake the meshes under this node instead of the whole scene.' },
        force: { type: 'boolean', default: false, description: 'Rebake even when up to date.' },
        timeout_ms: { type: 'number', default: 300000 }
      }
    }
  },
  {
    name: 'sdf_stats',
    description:
      'State of the scene signed distance field: whether it is enabled, the meshes taking part (static or dynamic, field state, atlas slot) and atlas use. Pass enabled to turn it on or off first (not saved with the scene; the scene SDFEnabled property is). Returns { enabled, stats, instances, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'Turn the scene SDF on or off before reporting.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'sdf_sample',
    description:
      'Signed distance at world positions from the scene global SDF (the clipmap built from static meshes with baked fields and the terrain, around the camera), read back from the GPU. Needs WebGPU and the scene SDF enabled (sdf_stats { enabled: true }); the clipmap fills in over the first frames. Distances are clamped to a band of a few voxels per level. Returns { distances, global, err }.',
    inputSchema: {
      type: 'object',
      required: ['points'],
      properties: {
        points: {
          type: 'array',
          minItems: 1,
          maxItems: 4096,
          items: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
          description: 'World positions as [x, y, z].'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'gi_probe_query',
    description:
      'Read back the global illumination light probes of one level whose grid points lie in a world box (WebGPU, GIEnabled, the probe volume built). Per probe: world grid index, position (grid point plus relocation offset), offset, updated, inactive (classified as buried in geometry: skipped by every surface), irradiance (mean over its octahedral tile, at the GI cache exposure), sky (sky visibility 0..1), hit_min/hit_mean (nearest and mean hit distance of its visibility map, near 0 for a probe buried in geometry) and sdf (scene SDF at the position, negative inside geometry). At most limit probes, nearest the box centre first. Returns { level, spacing, origin, grid, probes, err }.',
    inputSchema: {
      type: 'object',
      required: ['min', 'max'],
      properties: {
        min: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World box min [x, y, z].' },
        max: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3, description: 'World box max [x, y, z].' },
        level: { type: 'number', default: 0, description: 'Probe level, 0 the finest.' },
        limit: { type: 'number', default: 256 },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'water_interaction',
    description:
      'Attach, configure or detach the interaction field of a Water node (the simulated height field that carries wakes, impulses and, with shallowDepth, waves slowing and growing in shallow water), and fire impulses into it. enabled true adds one when missing, false removes it. properties sets fields: resolution, windowSize, waveSpeed, damping, maxAmplitude, foamAmount (foam made per second where the water is churned to the full), foamDecay, foamMinSpeed, foamMaxSpeed (m/s, the speeds between which the water traps air), breakingAcceleration (share of g at which crests break), foamDiffusion (m^2/s), spongeWidth, shallowDepth, shoreAbsorbDepth. impulses are [x, z, radius, strength] in world units, strength a height in metres. See the field with the water DebugOutput "interaction", or read a row of it with read_row. Not undoable; the field is saved with the scene. Returns { interaction, row, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the Water node.' },
        enabled: { type: 'boolean' },
        properties: { type: 'object' },
        impulses: {
          type: 'array',
          items: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 }
        },
        read_row: {
          type: 'object',
          description: 'Read the field heights along x at world z: { z, count } returns row { z, x, h } decimated to count samples (peak per span).'
        },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'editor_frame_timing',
    description:
      'Measure GPU time, CPU time and frame time over the next frames frames, after skipping warmup frames so a change made just before has settled. GPU time comes from WebGPU timestamp queries and reads 0 on WebGL. CPU time is the main thread time of a frame from beginFrame to endFrame, which the device averages over each second, so measure at least a few seconds of frames for it. Use it for A/B comparisons: toggle a feature, measure, toggle back. With passes true it also times each render graph pass over the same frames (WebGPU only), the way the scene view profiler does, so the cost of one pass can be read without toggling anything: passes lists them by mean GPU time, with their sub-scopes in children; profiles counts the frames whose timings resolved. Returns { frames, gpu_ms: { mean, median, p90, min, max }, cpu_ms: {...}, frame_ms: {...}, fps, passes?: [{ name, mean_ms, max_ms, children: [{ name, mean_ms }] }], profiles?, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        frames: { type: 'integer', default: 120, minimum: 1, maximum: 1000 },
        warmup: { type: 'integer', default: 30, minimum: 0, maximum: 1000 },
        passes: { type: 'boolean', default: false, description: 'Also time each render graph pass.' },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'scene_visibility_stats',
    description:
      'Measure how much of what the active camera draws is hidden behind other geometry, to judge what occlusion culling would save: in the next frame the drawables that pass culling are drawn into an object id buffer at the render size, read back to tell which show at least one pixel. Counts are of drawables (a batched instance is one), triangles at the level of detail each was culled at; only gpuPickable nodes take part, and instances GPU culling drops later still count as drawn. hidden lists the hidden drawables with the most triangles by node. Returns { width, height, drawn_drawables, drawn_triangles, visible_drawables, visible_triangles, hidden: [{ node, triangles, drawables }], err }.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'camera_exposure_meter',
    description:
      'Measure the active camera view to judge its exposure, as View > Exposure Assistant does. The luminance reaching the tone mapping is sampled at 256 columns across the view, in the scene units (cd/m2 in physical lighting). scene_average is the mean log luminance as auto exposure meters it: centre-weighted (the middle counts about twice as much as the sides), between the percentiles AutoExposureLowPercent and AutoExposureHighPercent of the camera (default 10 and 90); grey_ball reads an 18% grey diffuse ball facing the camera at its middle, like an incident light meter turned to the camera. For each, ev100 (physical lighting) and exposure are what bring it to middle grey (0.18 at the tone mapping input, exposure = 1 / (1.2 * 2^EV100)), over_stops how much brighter the view shows than that (negative: darker). grey_ball [x, y, z] places the ball resting on that world point (sized to about 6% of the view height there; not saved, not pickable, casts no shadow, not in the SDF), remove removes it. clipped / crushed are the shares of samples at display white (any channel) and black; white_stops / black_stops where those start, and histogram [stops, share] bins of a quarter stop, all in stops from middle grey at the exposure in use. camera has exposure_mode (physicalCamera or ev100), ev100 (before compensation), compensation, aperture, shutter_speed, iso in physical lighting, tone_map_exposure in legacy. Returns { lighting, auto_exposure, local_exposure, operator, camera, ev100_in_use, exposure_in_use, grey_ball, scene_average, clipped, crushed, white_stops, black_stops, histogram, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        grey_ball: {
          description: 'World point [x, y, z] to rest the grey ball on, or remove. Omit to keep it as it is.',
          oneOf: [
            { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            { type: 'string', enum: ['remove'] }
          ]
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'shadow_cache_stats',
    description:
      'How the cascades of each directional light are drawn for the active camera over the next frames frames while its shadow map is cached (ShadowCaching). Per cascade, frames counts the frames by mode: kept (only the shadows of moving objects drawn), scrolled (the cascade followed the view, drawing only where it moved to), updated (drawn only around cached objects that changed), rebuilt (drawn whole); rebuilds counts the rebuilt frames by reason: new (nothing cached yet), projection (the light turned or the cascade changed size, e.g. the camera field of view changed), depth (the view moved far toward or away from the light), move (the view jumped or turned too far at once), changes (cached objects changed over most of the cascade), history (the cascade went undrawn too long). A light without a cache for the camera has cascades null and why_uncached saying why. Use it to tell why caching does not save time, e.g. rebuilds every frame. Returns { frames, lights: [{ node_id, name, shadow_type, cascades: [{ last_mode, last_rebuild_reason, frames, rebuilds }] | null, why_uncached }], err }.',
    inputSchema: {
      type: 'object',
      properties: {
        frames: { type: 'integer', default: 60, minimum: 1, maximum: 1000 },
        timeout_ms: { type: 'number', default: 60000 }
      }
    }
  },
  {
    name: 'sdf_debug_slice',
    description:
      'Show a horizontal slice of the scene signed distance field: a plane named __SDFDebugSlice with the SDF debug material (warm outside, cool inside, isolines every iso_spacing, white on the surface; magenta when the field is unavailable) at height, size metres across, centred on center [x, z] (default the camera). Calling again moves it; enabled false removes it. The plane is a normal scene node: remove it before saving the scene. Turns the scene SDF on. Returns { node_id, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', default: true },
        height: { type: 'number', description: 'World Y of the slice.' },
        size: { type: 'number', default: 64 },
        center: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        iso_spacing: { type: 'number', default: 0.25 },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'gi_stats',
    description:
      'State of the scene global illumination (WebGPU, GIEnabled): counters of the voxel scene (material entries ready/pending/failed, material atlas use, voxelizations, lighting passes) and the probe volume (levels, probes, never updated, updated last frame), and per static mesh of the scene SDF how the voxel scene holds its material: voxel_state unsupported (material cannot be voxelized or not a triangle list), unknown (not wanted yet, e.g. its field not loaded), pending, ready or failed, with voxel_slot the material atlas resolution it was rasterized at (null while it has none). A mesh without a voxelized material reads black where GI rays hit it. missing_only lists only the meshes whose material is not in the voxel scene. Returns { enabled, stats, instances, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        missing_only: { type: 'boolean', default: false },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'pipeline_recorder',
    description:
      'Records the pipelines the editor page uses, for the pipeline cache (WebGPU pipelines, or WebGL 2 programs). Recording only watches the pipelines draws and dispatches ask for, rendering is unchanged; a render bundle replays its draws without asking again, so begin before opening the scene to see them all. Pipelines are grouped by tag, null for those used with no tag. action status reports the recorder; begin and end nest; clear forgets everything recorded; export also returns the pipeline cache JSON of one tag (data). Returns { available, recording, count, tags, data?, err }.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'begin', 'end', 'clear', 'export'] },
        tag: { type: ['string', 'null'], default: null, description: 'Tag to export, null for the untagged pipelines.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'pipeline_cache',
    description:
      'Pipelines of the editor page device (WebGPU, or WebGL 2 programs). action stats returns how its pipelines were made: { precompiled, precompiled_used, on_demand, on_demand_programs } where on_demand counts pipelines a draw or dispatch compiled when issued (a stall) and on_demand_programs names the programs of the latest of them. action precompile compiles recorded pipelines (data: the data of pipeline_recorder export, or an array of them) ahead of time (asynchronous pipeline creation on WebGPU, KHR_parallel_shader_compile on WebGL 2) and waits for the job: { result: { total, completed, failed, skipped, cancelled, elapsed_ms }, stats }. action compile goes through the engine API getEngine().pipelineCache, reading pipeline cache files from the project VFS: files, defaulting to /pipeline-cache.json; returns { state, result: { ...counts, missing }, stats }.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['stats', 'precompile', 'compile'] },
        data: { type: ['object', 'array'], description: 'Recorded pipelines, for precompile.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Pipeline cache file paths, for compile; defaults to /pipeline-cache.json.' },
        priority: { type: 'string', enum: ['foreground', 'background'], default: 'foreground' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'gi_voxel_query',
    description:
      'Read back what the global illumination voxel scene holds at world positions, as a probe ray reads it where it hits (WebGPU, GIEnabled): per point the clipmap level of the material voxel holding it (-1 where no level holds it with a current brick), albedo rgba (a = 1 where a surface material was composited into the voxel, 0 for an empty voxel, which a ray hitting there reads as black), emissive and radiance (lit outgoing radiance summed over the voxel faces, at the GI cache exposure). Material voxels are twice the global SDF voxel size of their level. At most 1024 points. Returns { samples, err }.',
    inputSchema: {
      type: 'object',
      required: ['points'],
      properties: {
        points: {
          type: 'array',
          items: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
          maxItems: 1024,
          description: 'World positions as [x, y, z].'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'sdf_debug_view',
    description:
      'Draw a distance field debug view over the scene view, as the View menu entries Distance Field, Voxel Albedo/Emissive/Radiance and GI Sky Occlusion/Irradiance do: every pixel sphere traces the scene SDF and shows, at the hit, the step count (distance), the voxel scene material (albedo, emissive), its lit radiance (radiance), the probe sky visibility (skyVisibility: white sees all the sky, black none, magenta no probe) or the probe irradiance a white surface there shades with (irradiance). mode none draws the scene alone. exposure scales radiance and irradiance (shown as x/(1+x)). Not saved with the scene. Returns { mode, exposure, err }.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['none', 'distance', 'albedo', 'emissive', 'radiance', 'skyVisibility', 'irradiance']
        },
        exposure: { type: 'number', description: 'Scale on radiance and irradiance before display.' },
        timeout_ms: { type: 'number', default: 10000 }
      }
    }
  },
  {
    name: 'sdf_query',
    description:
      'Signed distance from world positions to a mesh node surface, read from its baked field (negative inside). Run sdf_bake first. Returns { sdf_path, resolution, voxel_size (world), distances, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'points'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of a Mesh node.' },
        points: {
          type: 'array',
          minItems: 1,
          maxItems: 10000,
          items: { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
          description: 'World positions as [x, y, z].'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'terrain_generate',
    description:
      'Generate a terrain height map, splat (texture blend) map or grass density map by running a sandboxed JavaScript function once per texel inside the editor. Undoable. The source must define `function sample(p, api, input)`. `p` has x, z (world position of the texel centre), u, v (0..1 over the terrain), i, j (texel), width, depth (grid size), height (current terrain height in world units), normal ([x,y,z]) and slope (degrees from horizontal); p is reused between calls, do not keep it. `api` is the same API as model_generate script nodes (api.math with clamp/lerp/smoothstep/remap..., api.noise.value2/fbm2/value3/fbm3, api.rng(seed), api.vec3, api.curve). Return per target: height -> the new world height in world units (the height map has one texel per terrain Resolution unit); splat -> an array of weights, one per detail layer (normalized automatically), or a single layer index; grass -> density 0..1 for grass_layer. Typical flow: terrain_generate height, then terrain_set_detail_layers + terrain_generate splat using p.height/p.slope, then terrain_set_grass_layers + terrain_generate grass. Returns { result: { target, grid_size, value_range }, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'target', 'source'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain node.' },
        target: { type: 'string', enum: ['height', 'splat', 'grass'], description: 'Which map to generate.' },
        source: {
          type: 'string',
          description:
            'JavaScript defining function sample(p, api, input). Example island: function sample(p, api, input) { const d = Math.hypot(p.u - 0.5, p.v - 0.5) * 2; const n = api.noise.fbm2(p.x * 0.01, p.z * 0.01, 7, 5); return (1 - api.math.smoothstep(0.5, 1, d + n * 0.3)) * 30 - 2; }'
        },
        input: { description: 'Optional JSON value passed as the third argument of sample.' },
        grass_layer: {
          type: 'integer',
          minimum: 0,
          description: 'Grass layer index, for target grass. Defaults to 0.'
        },
        entry: { type: 'string', description: 'Entry function name. Defaults to sample.' },
        timeout_ms: { type: 'number', default: 120000 }
      }
    }
  },
  {
    name: 'terrain_set_detail_layers',
    description:
      'Replace the detail (texture) layers of a ClipmapTerrain, which the splat map blends: up to 8 layers, each with an albedo texture, an optional normal map, the UV scale (texture repeats over the whole terrain, default 100) and roughness. Optionally enable hex tiling per layer (hex_tiling: true, hex_params: [rotation, scale, contrast]) to break UV repetition, and toggle the Runtime Virtual Texture (rvt: true to enable on WebGPU, false to disable, or an options object { virtual_size?, page_size?, atlas_size?, alloc_budget? }) — RVT bakes the blended detail into a virtual texture for much cheaper per-pixel shading and is required for hex tiling. Paint where each layer shows with terrain_generate target splat afterwards. Import textures first with asset_import_from_url. Undoable. Returns { err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'layers'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain node.' },
        layers: {
          type: 'array',
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              albedo: { type: 'string', description: 'Albedo texture asset path.' },
              normal: { type: 'string', description: 'Optional normal map asset path.' },
              uv_scale: { type: 'number', description: 'Texture repeats across the terrain. Default 100.' },
              roughness: { type: 'number', description: 'Roughness 0..1. Default 1.' },
              hex_tiling: {
                type: 'boolean',
                description:
                  'Enable hex tiling for this layer to break texture repetition. Requires rvt: true. Default false.'
              },
              hex_params: {
                type: 'array',
                items: { type: 'number' },
                minItems: 3,
                maxItems: 3,
                description:
                  'Hex tiling params: [rotation_strength 0..1, scale 0.5..2, contrast 0..1]. Default [1, 1, 0.5].'
              }
            }
          }
        },
        rvt: {
          description:
            'Enable (true or options object { virtual_size?, page_size?, atlas_size?, alloc_budget? }), disable (false/null), or leave unchanged (omit) the Runtime Virtual Texture. RVT is WebGPU-only and required for hex tiling.'
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'terrain_set_grass_layers',
    description:
      'Add or update the grass layers of a ClipmapTerrain. Existing layers are updated in order (their painted density is kept, their kind cannot change; remove layers with terrain_remove_grass_layer); extra entries add new layers. kind "card" draws textured crossed cards (needs a texture with alpha, works everywhere); kind "blade" draws procedural blades (WebGPU only). Paint density with terrain_generate target grass afterwards. settings accepts layer fields such as windLean, swayAmplitude, swaySpeed, groundOcclusion (0..1, how much the ground darkens under full-density grass), and for blades heightRandomness, widthRandomness, tilt, bend, taper, clumpSize, rootOcclusion, selfShadow (0..8, how much the blades keep direct light off their lower parts), castShadow (boolean, cast sun shadows), lodDistance, rootColor/tipColor/transmissionColor ([r,g,b]). Undoable. Returns { num_layers, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'layers'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain node.' },
        layers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['card', 'blade'] },
              texture: { type: 'string', description: 'Card albedo texture asset path (with alpha).' },
              blade_width: { type: 'number' },
              blade_height: { type: 'number' },
              draw_distance: { type: 'number', description: 'Default 150.' },
              far_density: { type: 'number', description: 'Density kept at the draw distance, 0..1.' },
              cells_per_texel: {
                type: 'integer',
                minimum: 1,
                maximum: 32,
                description:
                  'Placement cells per density texel along each axis: at most one blade per cell. Up to 32 with GPU placement (WebGPU), 8 otherwise. For dense blade grass lower lod_distance too: each blade detail level spans as many cells as the first.'
              },
              settings: { type: 'object', additionalProperties: true }
            }
          }
        },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  },
  {
    name: 'terrain_remove_grass_layer',
    description:
      'Remove a grass layer of a ClipmapTerrain with its blades and painted density. The layers after it move down one index; the others keep their blades where they are. Undoable: undo puts the layer back with its density. Returns { num_layers, err }.',
    inputSchema: {
      type: 'object',
      required: ['node_id', 'layer'],
      properties: {
        node_id: { type: 'string', description: 'Persistent id of the ClipmapTerrain node.' },
        layer: { type: 'integer', minimum: 0, description: 'Index of the grass layer, as in terrain_get_info.' },
        timeout_ms: { type: 'number', default: 30000 }
      }
    }
  }
];

const HIDDEN_TOOL_NAMES = new Set(['editor_connect_info', 'editor_call', 'editor_eval']);

// editor_call (raw bridge access) and editor_eval (arbitrary JS in the editor
// page) are rejected by tools/call unless explicitly opted in, since any
// local process able to reach the MCP endpoint could otherwise execute code
// in the renderer.
const UNSAFE_TOOL_NAMES = new Set(['editor_call', 'editor_eval']);
const UNSAFE_TOOLS_ENABLED =
  process.env.EDITOR_MCP_ENABLE_UNSAFE_TOOLS === '1' || workerData?.enableUnsafeTools === true;

// Single source of truth for which tools have no side effects. Published to
// clients through the MCP-standard annotations.readOnlyHint on tools/list;
// the embedded assistant derives its auto-approval whitelist from it.
const READONLY_TOOL_NAMES = new Set([
  // A play session is a throwaway copy of the saved scene: driving it changes no project data
  'play_status',
  'play_step',
  'play_input',
  'play_walk_to',
  'play_query',
  'play_screenshot',
  'play_logs',
  'play_audio_state',
  'audio_get_info',
  'terrain_get_info',
  'physics_list_presets',
  'node_get_physics',
  'node_animation_list',
  'foliage_get_info',
  'terrain_find_depressions',
  'river_get_info',
  'road_get_info',
  'terrain_sample_height',
  'nav_query',
  'sdf_query',
  'sdf_sample',
  'gi_probe_query',
  'gi_stats',
  'gi_voxel_query',
  'editor_frame_timing',
  'shadow_cache_stats',
  'scene_visibility_stats',
  'editor_connect_info',
  'editor_wait_ready',
  'editor_status',
  'editor_screenshot',
  'editor_console_logs',
  'project_list',
  'project_get_current',
  'project_get_settings',
  'asset_get_root',
  'asset_get_builtin_primitives',
  'asset_get_builtin_materials',
  'asset_read_directory',
  'asset_read_file',
  'asset_search',
  'asset_info',
  'asset_get_redirects',
  'asset_check_links',
  'ui_get_tree',
  'ui_get_classes',
  'ui_screenshot',
  'ui_check',
  'atlas_get',
  'language_get',
  'material_get_classes',
  'material_get_property_list',
  'material_get_properties',
  'mesh_get_material',
  'mesh_get_primitive',
  'node_get_classes',
  'node_get_class',
  'node_get_property_list',
  'node_get_properties',
  'node_get_local_transform',
  'node_get_world_bounds',
  'node_get_parent',
  'node_get_children',
  'scene_outline',
  'node_find',
  'scene_capture_view',
  'scene_get_property_list',
  'scene_get_properties',
  'scene_get_root_node',
  'scene_get_selected_nodes',
  'scene_checkpoint',
  'editor_history',
  'camera_get_active',
  'docs_search_types',
  'docs_get_type_symbol',
  'docs_read_type_file',
  'docs_list_guides',
  'docs_search_guides',
  'docs_read_guide',
  'skills_list',
  'skills_get',
  'script_get_context',
  'script_list_attachments',
  'script_read_source',
  'script_diagnostics',
  'model_generate_status'
]);

function cloneSchema(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function toCamelCase(value) {
  return String(value).replace(/[_-]([a-z])/g, (_match, ch) => ch.toUpperCase());
}

function normalizeGeneratedModelSpec(value, key = '') {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeGeneratedModelSpec(item));
  }
  if (value && typeof value === 'object') {
    const normalized = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      const normalizedKey = toCamelCase(childKey);
      normalized[normalizedKey] = normalizeGeneratedModelSpec(childValue, normalizedKey);
    }
    return normalized;
  }
  if (typeof value === 'string') {
    switch (key) {
      case 'coordinateSystem':
      case 'coordinate_system':
        return (
          {
            editor: 'editor',
            y_up: 'yUp',
            yup: 'yUp',
            yUp: 'yUp',
            z_up: 'zUp',
            zup: 'zUp',
            zUp: 'zUp'
          }[value] ?? value
        );
      case 'coordinateRemap':
      case 'coordinate_remap':
        return (
          {
            none: 'none',
            z_up_to_y_up: 'zUpToYUp',
            zUpToYUp: 'zUpToYUp',
            y_up_to_z_up: 'yUpToZUp',
            yUpToZUp: 'yUpToZUp'
          }[value] ?? value
        );
      case 'surfaceType':
      case 'surface_type':
        return (
          {
            bezier_patch: 'bezierPatch',
            bezierPatch: 'bezierPatch'
          }[value] ?? value
        );
      case 'curveType':
      case 'curve_type':
        return (
          {
            polyline: 'polyline',
            bezier: 'bezier',
            catmull_rom: 'catmullRom',
            catmullRom: 'catmullRom',
            nurbs: 'nurbs'
          }[value] ?? value
        );
      case 'language':
        return (
          {
            javascript: 'javascript',
            js: 'js'
          }[value] ?? value
        );
      default:
        return value;
    }
  }
  return value;
}

function readFirstStringArg(args, keys) {
  if (!args || typeof args !== 'object') {
    return '';
  }
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

// Tool search: tools/list publishes only the meta tools below and a few core
// tools. Every other tool is found with list_toolsets or search_tools, read
// with describe_toolset and run with call_tool, so the tool list a client
// caches at connect time stays valid when tools are added or changed.
// EDITOR_MCP_TOOL_SEARCH=0 publishes every tool directly instead.
const TOOL_SEARCH_ENABLED = !(
  ['0', 'false', 'off', 'no'].includes(
    String(process.env.EDITOR_MCP_TOOL_SEARCH ?? '')
      .trim()
      .toLowerCase()
  ) || workerData?.toolSearch === false
);

// Published directly next to the meta tools: nearly every session needs them.
const CORE_TOOL_NAMES = new Set(['editor_wait_ready', 'editor_status', 'editor_screenshot']);

// Every public tool belongs to exactly one toolset (checked at startup).
const TOOLSETS = [
  {
    name: 'editor',
    description:
      'Editor connection and observation: wait for the editor window, editor status, screenshot of the editor, renders of the scene alone from the editor view or any pose, browser console logs.',
    tools: ['editor_wait_ready', 'editor_status', 'editor_screenshot', 'scene_capture_view', 'editor_console_logs']
  },
  {
    name: 'project',
    description:
      'Editor projects: list, get the current one, create, open, close, export, delete; project settings (startup scene, title, rendering backends); build the project as a web page and check that the build starts.',
    tools: [
      'project_list',
      'project_get_current',
      'project_create',
      'project_open',
      'project_close',
      'project_export',
      'project_delete',
      'project_get_settings',
      'project_set_settings',
      'project_build'
    ]
  },
  {
    name: 'asset',
    description:
      'Project asset files under /assets: search assets by name, type and what references them, asset details (texture size, triangle counts, prefab bounds, dependencies), move, rename, copy and delete assets without breaking references, find broken references, browse directories, read and write files, generate textures with a script, built-in primitives and materials, import models or files from URLs, export primitives to .glb.',
    tools: [
      'asset_search',
      'asset_info',
      'asset_move',
      'asset_copy',
      'asset_delete',
      'asset_get_redirects',
      'asset_sync_references',
      'asset_check_links',
      'texture_generate',
      'asset_get_root',
      'asset_get_builtin_primitives',
      'asset_get_builtin_materials',
      'asset_read_directory',
      'asset_read_file',
      'asset_write_file',
      'asset_import_from_url',
      'asset_import_model',
      'primitive_export_glb'
    ]
  },
  {
    name: 'ui',
    description:
      'In-game user interfaces (.zui files): HUDs, menus, dialogs, buttons, text, images and progress bars. Make one from a description, read and change its elements, undo, picture of it on any screen size, layout checks. Image atlases (.zatlas files) for its pictures, frames and icons: pack single images, cut up a sheet, set nine-slice borders. Translations (.zlang files): the texts of the project in several languages, and which are missing. Test it running with the play toolset.',
    tools: [
      'ui_create',
      'ui_get_tree',
      'ui_edit',
      'ui_undo',
      'ui_get_classes',
      'ui_screenshot',
      'ui_check',
      'atlas_create',
      'atlas_get',
      'atlas_edit',
      'language_get',
      'language_edit'
    ]
  },
  {
    name: 'material',
    description: 'Material assets: material classes, create or clone a material, read and edit its properties.',
    tools: [
      'material_get_classes',
      'material_create',
      'material_clone',
      'material_get_property_list',
      'material_get_properties',
      'material_set_properties'
    ]
  },
  {
    name: 'script',
    description:
      'Runtime scripts: scripting context and template, read, write and type-check script sources, attach scripts to nodes or the scene, detach them.',
    tools: [
      'script_get_context',
      'script_list_attachments',
      'script_read_source',
      'script_write_source',
      'script_diagnostics',
      'node_attach_script',
      'scene_attach_script',
      'script_detach'
    ]
  },
  {
    name: 'scene',
    description:
      'The current scene: create, open and save scene files, an outline of the whole node tree, scene-level properties (environment light, sky, clouds, fog, atmosphere, wind, GI and SDF settings, physics settings), root node and selection, checkpoints to roll edits back.',
    tools: [
      'scene_create',
      'scene_open',
      'scene_save',
      'scene_get_property_list',
      'scene_get_properties',
      'scene_set_properties',
      'scene_get_root_node',
      'scene_outline',
      'scene_get_selected_nodes',
      'scene_checkpoint',
      'scene_restore'
    ]
  },
  {
    name: 'edit',
    description:
      'Editing the scene as a whole: undo and redo, the undo history, run several tool calls as one undo step (batch) or a script calling tools with loops and conditions (editor_run_script), duplicate nodes, select nodes and focus the view on them.',
    tools: [
      'editor_undo',
      'editor_redo',
      'editor_history',
      'batch',
      'editor_run_script',
      'node_duplicate',
      'editor_select',
      'editor_focus'
    ]
  },
  {
    name: 'node',
    description:
      'Scene nodes: node classes, create (lights, groups and other classes) and remove nodes, find nodes by name or class, properties, local transform, world bounds, parent and children, save as prefab.',
    tools: [
      'node_get_classes',
      'node_get_class',
      'node_create',
      'node_remove',
      'node_get_property_list',
      'node_get_properties',
      'node_set_properties',
      'node_get_local_transform',
      'node_set_local_transform',
      'node_get_world_bounds',
      'node_get_parent',
      'node_set_parent',
      'node_get_children',
      'node_find',
      'node_save_prefab'
    ]
  },
  {
    name: 'mesh',
    description:
      'Mesh nodes: built-in shapes, instantiate prefabs, create a mesh from a primitive and a material, get or set the material and primitive of a mesh.',
    tools: [
      'mesh_create_shape',
      'mesh_load_from_asset',
      'mesh_create',
      'mesh_get_material',
      'mesh_set_material',
      'mesh_get_primitive',
      'mesh_set_primitive'
    ]
  },
  {
    name: 'camera',
    description:
      'Cameras: the active camera, aim a camera at a target, meter the exposure of the view. Post effects (tone mapping, bloom, SSR, TAA, exposure) are camera node properties, edited with node_set_properties.',
    tools: ['camera_get_active', 'camera_set_active', 'camera_look_at', 'camera_exposure_meter']
  },
  {
    name: 'modeling',
    description:
      'Procedural modeling: generate a .zmsh mesh from a procedural spec (primitives, revolve, extrude, surfaces, curves, CSG, script nodes) as a background job.',
    tools: ['model_generate_begin', 'model_generate_status', 'model_generate_cancel']
  },
  {
    name: 'physics',
    description: 'Physics: physics presets, add, inspect and remove the physics of a node.',
    tools: ['physics_list_presets', 'node_set_physics', 'node_get_physics', 'node_remove_physics']
  },
  {
    name: 'navigation',
    description:
      'Navigation: build nav meshes of where characters can walk (NavMeshVolume, with NavAreaVolume and NavLink for costly ground, jumps, ladders and doors), find paths, nearest points and random reachable places on them.',
    tools: ['nav_build', 'nav_query']
  },
  {
    name: 'animation',
    description: 'Keyframe animation clips of a node: list, create or replace, delete, preview.',
    tools: ['node_animation_list', 'node_animation_set', 'node_animation_delete', 'node_animation_preview']
  },
  {
    name: 'terrain',
    description:
      'ClipmapTerrain: terrain info, height sampling, depressions, generate height, splat or grass density maps, detail texture layers, grass layers (add, update, remove).',
    tools: [
      'terrain_get_info',
      'terrain_sample_height',
      'terrain_find_depressions',
      'terrain_generate',
      'terrain_set_detail_layers',
      'terrain_set_grass_layers',
      'terrain_remove_grass_layer'
    ]
  },
  {
    name: 'foliage',
    description:
      'FoliageSystem: layers, scatter, erase, paint density masks, regenerate painted instances.',
    tools: [
      'foliage_get_info',
      'foliage_set_layers',
      'foliage_scatter',
      'foliage_erase',
      'foliage_paint',
      'foliage_regenerate'
    ]
  },
  {
    name: 'road',
    description:
      'Roads (RoadSpline) on a terrain: create, update, inspect how drivable a road is, fit its height profile, shape the terrain to it.',
    tools: ['road_create', 'road_update', 'road_get_info', 'road_fit_profile', 'road_apply_terrain']
  },
  {
    name: 'water',
    description:
      'Rivers and water: create and update rivers, trace river courses over the terrain, fit water levels, shape the terrain to a river, the interaction field of a Water node.',
    tools: [
      'river_create',
      'river_update',
      'river_get_info',
      'river_trace',
      'river_fit_profile',
      'river_apply_terrain',
      'water_interaction'
    ]
  },
  {
    name: 'gi',
    description:
      'Global illumination and signed distance fields: bake mesh SDFs, query and sample the scene SDF, SDF debug views, GI state, probe and voxel readback.',
    tools: [
      'sdf_bake',
      'sdf_stats',
      'sdf_sample',
      'sdf_query',
      'sdf_debug_slice',
      'sdf_debug_view',
      'gi_stats',
      'gi_probe_query',
      'gi_voxel_query'
    ]
  },
  {
    name: 'play',
    description:
      'Play mode: run the saved scene with its scripts, physics and animation in a play window, step frames on a fixed clock, send keyboard and pointer input, walk a character somewhere, read the running nodes, take screenshots and read the game log to verify game logic.',
    tools: [
      'play_start',
      'play_stop',
      'play_status',
      'play_step',
      'play_input',
      'play_walk_to',
      'play_query',
      'play_screenshot',
      'play_logs',
      'play_audio_state'
    ]
  },
  {
    name: 'audio',
    description:
      'Sounds of the game: what an audio file or a sound bank (.zsnd) holds and what is wrong with its cues, find the sounds in a recording, pack audio files into a sound bank, compress audio files in builds. Sound banks are written with asset_write_file and played by SoundEmitter nodes or scripts; play_audio_state in the play toolset tells what plays.',
    tools: ['audio_get_info', 'audio_pack_bank', 'audio_set_compression']
  },
  {
    name: 'performance',
    description:
      'Performance diagnostics: GPU and CPU frame timing, occlusion and visibility stats, shadow cascade cache stats, pipeline recorder and pipeline cache.',
    tools: [
      'editor_frame_timing',
      'scene_visibility_stats',
      'shadow_cache_stats',
      'pipeline_recorder',
      'pipeline_cache'
    ]
  },
  {
    name: 'docs',
    description:
      'Zephyr3D documentation bundled with the editor: guides to the editor and the engine features (list, keyword search, read), and the API declarations (search types, get symbol details, read declaration files).',
    tools: [
      'docs_list_guides',
      'docs_search_guides',
      'docs_read_guide',
      'docs_search_types',
      'docs_get_type_symbol',
      'docs_read_type_file'
    ]
  },
  {
    name: 'skills',
    description:
      'Skills: working instructions for kinds of tasks, shipped with the editor or added by the project. List them, read them before a task, save or delete project skills.',
    tools: ['skills_list', 'skills_get', 'skills_save', 'skills_delete']
  }
];

function buildToolCatalog() {
  const publicTools = [];
  for (const tool of BASE_TOOLS) {
    if (!HIDDEN_TOOL_NAMES.has(tool.name)) {
      const outputSchema = TOOL_OUTPUT_SCHEMAS[tool.name];
      publicTools.push({
        ...tool,
        inputSchema: cloneSchema(tool.inputSchema ?? { type: 'object', properties: {} }),
        ...(outputSchema ? { outputSchema: cloneSchema(outputSchema) } : {}),
        annotations: {
          ...(tool.annotations ?? {}),
          readOnlyHint: READONLY_TOOL_NAMES.has(tool.name)
        }
      });
    }
  }
  return publicTools;
}

const TOOLS = buildToolCatalog();
const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
for (const name of Object.keys(TOOL_OUTPUT_SCHEMAS)) {
  if (!TOOL_BY_NAME.has(name)) {
    throw new Error(`Output schema given for unknown tool ${name}`);
  }
}

// Former names of renamed tools, now named after the toolset they are in. They are still accepted
// wherever a tool is named (tools/call, call_tool, describe_toolset, batch, editor_run_script) but
// are not listed.
const TOOL_ALIASES = new Map([
  ['asset_create_material', 'material_create'],
  ['asset_clone_material', 'material_clone'],
  ['editor_create_scene', 'scene_create'],
  ['editor_open_scene', 'scene_open'],
  ['editor_save_scene', 'scene_save'],
  ['shape_create_node', 'mesh_create_shape']
]);
for (const [alias, name] of TOOL_ALIASES) {
  if (!TOOL_BY_NAME.has(name) || TOOL_BY_NAME.has(alias)) {
    throw new Error(`Tool alias ${alias} must name an existing tool and not be one`);
  }
}

/** The current name of a tool given by its name or by a former one */
function canonicalToolName(name) {
  return typeof name === 'string' ? (TOOL_ALIASES.get(name) ?? name) : name;
}

function buildToolsetIndex() {
  const toolsetByTool = new Map();
  for (const toolset of TOOLSETS) {
    for (const name of toolset.tools) {
      if (!TOOL_BY_NAME.has(name)) {
        throw new Error(`Toolset ${toolset.name} lists unknown tool ${name}`);
      }
      if (toolsetByTool.has(name)) {
        throw new Error(`Tool ${name} is in both toolsets ${toolsetByTool.get(name)} and ${toolset.name}`);
      }
      toolsetByTool.set(name, toolset.name);
    }
  }
  for (const tool of TOOLS) {
    if (!toolsetByTool.has(tool.name)) {
      throw new Error(`Tool ${tool.name} belongs to no toolset; add it to TOOLSETS`);
    }
  }
  return toolsetByTool;
}

const TOOLSET_BY_TOOL = buildToolsetIndex();
const TOOLSET_BY_NAME = new Map(TOOLSETS.map((toolset) => [toolset.name, toolset]));

// Toolsets kept out of the agent's reach (EDITOR_MCP_HIDDEN_TOOLSETS=play,gi): absent from the
// tool-search tools and call_tool. tools/call still runs them by name, so a benchmark harness can
// compare agents with and without a toolset and still use it to check their work.
const HIDDEN_TOOLSETS = new Set(
  String(process.env.EDITOR_MCP_HIDDEN_TOOLSETS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
);
const AGENT_TOOLSETS = TOOLSETS.filter((toolset) => !HIDDEN_TOOLSETS.has(toolset.name));
const AGENT_TOOLS = TOOLS.filter((tool) => !HIDDEN_TOOLSETS.has(TOOLSET_BY_TOOL.get(tool.name)));
const AGENT_TOOL_NAMES = new Set(AGENT_TOOLS.map((tool) => tool.name));

// Toolsets and skills that editor plugins register in the editor page. The page sends them when it
// connects and whenever they change, and runs their tools when called. A plugin toolset whose name
// or tool names are taken by the editor is left out, and the page is told why.
const PLUGIN_TOOLSET_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const PLUGIN_TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const PLUGIN_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PLUGIN_TOOL_TIMEOUT_MS = 60000;
let pluginToolsets = [];
// Tool name -> { tool (as the editor's own tools are listed), toolset, pluginId, image, timeoutMs }
let pluginToolByName = new Map();
let pluginSkills = [];

function pluginToolsetError(toolset, taken) {
  const name = toolset?.name;
  if (typeof name !== 'string' || !PLUGIN_TOOLSET_NAME.test(name) || name.length > 32) {
    return 'its name is not 1-32 lowercase letters, digits and underscores starting with a letter';
  }
  if (TOOLSET_BY_NAME.has(name)) {
    return `the editor has a toolset named ${name}`;
  }
  if (taken.toolsets.has(name)) {
    return `plugin ${taken.toolsets.get(name)} registered a toolset named ${name} first`;
  }
  if (!Array.isArray(toolset.tools) || toolset.tools.length === 0) {
    return 'it has no tools';
  }
  const names = new Set();
  for (const tool of toolset.tools) {
    const toolName = tool?.name;
    if (typeof toolName !== 'string' || !PLUGIN_TOOL_NAME.test(toolName) || toolName.length > 64) {
      return `tool name ${JSON.stringify(toolName)} is not 1-64 lowercase letters, digits and underscores starting with a letter`;
    }
    if (!toolName.startsWith(`${name}_`) || toolName.length === name.length + 1) {
      return `tool ${toolName} does not start with the toolset name and an underscore (${name}_)`;
    }
    if (
      TOOL_BY_NAME.has(toolName) ||
      TOOL_ALIASES.has(toolName) ||
      META_TOOL_NAMES.has(toolName) ||
      Object.hasOwn(handlers, toolName)
    ) {
      return `the editor has a tool named ${toolName}`;
    }
    if (names.has(toolName) || taken.tools.has(toolName)) {
      return `tool ${toolName} is registered twice`;
    }
    const input = tool.inputSchema;
    if (!input || typeof input !== 'object' || Array.isArray(input) || input.type !== 'object') {
      return `the input schema of ${toolName} is not an object schema ({ type: 'object', ... })`;
    }
    const output = tool.outputSchema;
    if (output != null && (typeof output !== 'object' || Array.isArray(output) || output.type !== 'object')) {
      return `the output schema of ${toolName} is not an object schema ({ type: 'object', ... })`;
    }
    names.add(toolName);
  }
  return null;
}

/** Replaces the plugin toolsets and skills with those the page sent, or clears them given null */
function updatePluginCatalog(catalog) {
  const toolsets = [];
  const toolByName = new Map();
  const taken = { toolsets: new Map(), tools: toolByName };
  const rejected = [];
  for (const raw of Array.isArray(catalog?.toolsets) ? catalog.toolsets : []) {
    const pluginId = typeof raw?.pluginId === 'string' ? raw.pluginId : '';
    const reason = pluginToolsetError(raw, taken);
    if (reason) {
      rejected.push({ plugin_id: pluginId, toolset: typeof raw?.name === 'string' ? raw.name : null, reason });
      continue;
    }
    const toolset = {
      name: raw.name,
      description: String(raw.description ?? '').trim() || `Tools of the editor plugin ${pluginId}`,
      tools: raw.tools.map((tool) => tool.name),
      pluginId
    };
    for (const tool of raw.tools) {
      const timeoutMs = Number(tool.timeoutMs);
      toolByName.set(tool.name, {
        tool: {
          name: tool.name,
          description: String(tool.description ?? ''),
          inputSchema: cloneSchema(tool.inputSchema),
          ...(tool.outputSchema ? { outputSchema: cloneSchema(tool.outputSchema) } : {}),
          annotations: { readOnlyHint: tool.readOnly === true }
        },
        toolset,
        pluginId,
        image: tool.image === true,
        timeoutMs: Number.isFinite(timeoutMs) ? Math.max(1000, Math.min(600000, timeoutMs)) : PLUGIN_TOOL_TIMEOUT_MS
      });
    }
    taken.toolsets.set(toolset.name, pluginId);
    toolsets.push(toolset);
  }
  const skills = [];
  for (const raw of Array.isArray(catalog?.skills) ? catalog.skills : []) {
    const name = typeof raw?.name === 'string' ? raw.name : '';
    if (!PLUGIN_SKILL_NAME.test(name) || skills.some((skill) => skill.name === name)) {
      rejected.push({ plugin_id: raw?.pluginId ?? '', skill: name || null, reason: 'its name is invalid or taken' });
      continue;
    }
    skills.push({
      name,
      description: String(raw.description ?? '').replace(/\s+/g, ' ').trim(),
      body: String(raw.instructions ?? '').trim(),
      source: 'plugin',
      pluginId: typeof raw.pluginId === 'string' ? raw.pluginId : ''
    });
  }
  pluginToolsets = toolsets;
  pluginToolByName = toolByName;
  pluginSkills = skills;
  toolSearchIndex = null;
  if (rejected.length) {
    log(`Editor plugin contributions left out: ${JSON.stringify(rejected)}`);
    void bridge.send('plugin_catalog_rejected', { rejected }, 10000).catch(() => {});
  }
}

function isAgentToolset(toolset) {
  return !HIDDEN_TOOLSETS.has(toolset.name);
}

/** The toolsets an agent reaches: the editor's and those of enabled plugins */
function agentToolsets() {
  return [...AGENT_TOOLSETS, ...pluginToolsets.filter(isAgentToolset)];
}

/** The tools an agent reaches, the editor's then those of plugins */
function agentTools() {
  return [
    ...AGENT_TOOLS,
    ...[...pluginToolByName.values()].filter((entry) => isAgentToolset(entry.toolset)).map((entry) => entry.tool)
  ];
}

/** Whether an agent may run a tool: a tool of the editor or of a plugin, outside hidden toolsets */
function isAgentTool(name) {
  const entry = pluginToolByName.get(name);
  return AGENT_TOOL_NAMES.has(name) || (!!entry && isAgentToolset(entry.toolset));
}

/** A listed tool, of the editor or of a plugin, by its current name */
function lookupTool(name) {
  return TOOL_BY_NAME.get(name) ?? pluginToolByName.get(name)?.tool ?? null;
}

/** The name of the toolset a tool is in */
function toolsetOfTool(name) {
  return TOOLSET_BY_TOOL.get(name) ?? pluginToolByName.get(name)?.toolset.name ?? null;
}

function lookupToolset(name) {
  return TOOLSET_BY_NAME.get(name) ?? pluginToolsets.find((toolset) => toolset.name === name) ?? null;
}

/**
 * Runs a plugin tool in the editor page after checking its arguments against its input schema. The
 * edits it makes through editor commands are one undo step, undone when it fails.
 */
async function invokePluginTool(name, args) {
  const entry = pluginToolByName.get(name);
  if (!entry) {
    return new ToolTextResult(`Tool ${name} is gone: the plugin that registered it was disabled or removed`, true);
  }
  const problems = validateInput(entry.tool.inputSchema, args);
  if (problems.length) {
    return new ToolTextResult(
      `Invalid arguments for ${name}: ${problems.slice(0, 8).join('; ')}. Read its input schema with describe_toolset.`,
      true
    );
  }
  const reply = await bridge.send('plugin_tool_call', { name, arguments_json: JSON.stringify(args) }, entry.timeoutMs);
  if (!reply?.ok) {
    const text = [
      `${name} failed: ${reply?.error || 'no reply'}`,
      reply?.rolled_back ? 'The edits it made were undone.' : null,
      typeof reply?.result_json === 'string' ? `Result: ${reply.result_json}` : null
    ];
    return new ToolTextResult(text.filter(Boolean).join('\n'), true);
  }
  let result = null;
  try {
    result = JSON.parse(reply.result_json ?? 'null');
  } catch {
    result = null;
  }
  return result ?? {};
}

const META_TOOLS = [
  {
    name: 'list_toolsets',
    description:
      'List the editor toolsets: the name of each, what it covers and the names of its tools. Find a tool here or with search_tools, read its input schema with describe_toolset, then run it with call_tool.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'search_tools',
    description:
      'Search all editor tools by English keywords, matched against tool names, toolsets, descriptions and parameter names, e.g. "terrain height", "screenshot", "material roughness", "shadow". Returns the best matching tools with their toolset and a one-line summary. Read the input schema of a tool with describe_toolset before running it with call_tool.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'English keywords describing the task or the tool.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'Most matches to return.' }
      }
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'describe_toolset',
    description:
      'Get the tools of a toolset with their full descriptions, input schemas and output schemas (the fields of the structured result, which is also the JSON text result), and whether each only reads state. Pass tool_names to describe only those tools; toolset_name may then be omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        toolset_name: {
          type: 'string',
          description: 'Name of the toolset, from list_toolsets or search_tools.'
        },
        tool_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Describe only these tools.'
        }
      }
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'call_tool',
    description:
      'Run an editor tool by name, with arguments matching its input schema (see describe_toolset). Returns the result of that tool.',
    inputSchema: {
      type: 'object',
      required: ['tool_name'],
      properties: {
        tool_name: { type: 'string', description: 'Name of the tool to run, e.g. node_create.' },
        arguments: {
          type: 'object',
          description: 'Arguments of the tool, matching its input schema. Defaults to an empty object.'
        }
      }
    },
    annotations: { readOnlyHint: false }
  }
];
const META_TOOL_NAMES = new Set(META_TOOLS.map((tool) => tool.name));

const PUBLISHED_TOOLS = TOOL_SEARCH_ENABLED
  ? [...META_TOOLS, ...AGENT_TOOLS.filter((tool) => CORE_TOOL_NAMES.has(tool.name))]
  : null;

/** The tools of tools/list; without tool search, every tool including those of plugins */
function publishedTools() {
  return PUBLISHED_TOOLS ?? agentTools();
}

const SERVER_INSTRUCTIONS = TOOL_SEARCH_ENABLED
  ? [
      `Zephyr3D editor. tools/list publishes only ${[...CORE_TOOL_NAMES].join(', ')} and four tool-search tools; the other ${AGENT_TOOLS.length - CORE_TOOL_NAMES.size} editor tools are grouped into ${AGENT_TOOLSETS.length} toolsets.`,
      'Find a tool with search_tools (keywords) or list_toolsets, read its input schema with describe_toolset, then run it with call_tool(tool_name, arguments). Tools already known by name can be run with call_tool directly.',
      'Tools change between editor versions without a reconnect: search again rather than assuming a tool exists.',
      'Editor plugins can add toolsets of their own, listed and searched with the others while the plugin is enabled.',
      'Call editor_wait_ready before the first editor call.',
      'Before a task, read the skill that covers it (skills_list, skills_get); the guides to the editor and engine are searchable with docs_search_guides.'
    ].join('\n')
  : 'Zephyr3D editor. Call editor_wait_ready before the first editor call.';

class ToolTextResult {
  constructor(text, isError = false) {
    this.text = text;
    this.isError = isError;
  }
}

// A complete tools/call result produced by another tool (call_tool), passed
// through unchanged so images and structured content survive.
class ToolEnvelopeResult {
  constructor(envelope) {
    this.envelope = envelope;
  }
}

function summarizeToolDescription(description, maxLength = 200) {
  const text = String(description || '')
    .replace(/\s+/g, ' ')
    .trim();
  // First sentence, not counting the periods of e.g., i.e., etc. and vs.
  let sentence = text;
  const sentenceEnd = /[.!?](\s|$)/g;
  let match;
  while ((match = sentenceEnd.exec(text))) {
    if (match.index >= 20 && !/\b(e\.g|i\.e|etc|vs)$/i.test(text.slice(0, match.index))) {
      sentence = text.slice(0, match.index + 1);
      break;
    }
  }
  return sentence.length > maxLength ? `${sentence.slice(0, maxLength - 1)}…` : sentence;
}

const SEARCH_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'of',
  'to',
  'and',
  'or',
  'in',
  'on',
  'at',
  'for',
  'from',
  'with',
  'by',
  'is',
  'are',
  'how',
  'what',
  'which',
  'do',
  'does',
  'i',
  'me',
  'my',
  'tool',
  'tools'
]);

// 1 for the same word, 0.5 for words that share a stem-like prefix
// (shadow/shadows, property/properties, light/lighting), 0 otherwise.
function compareSearchWords(a, b) {
  if (a === b) {
    return 1;
  }
  const shorter = Math.min(a.length, b.length);
  let common = 0;
  while (common < shorter && a[common] === b[common]) {
    common++;
  }
  return common >= Math.max(4, shorter - 2) ? 0.5 : 0;
}

// Ranks tools by TF-IDF style keyword matching: a keyword counts by how well
// it matches a word of each field, weighted by the field and by the inverse
// document frequency of that word, so a word most tools share (node, scene,
// undoable) counts less than a rare one.
const TOOL_SEARCH_FIELDS = [
  { key: 'name', weight: 3 },
  { key: 'toolset', weight: 1.5 },
  { key: 'description', weight: 1 },
  { key: 'properties', weight: 0.7 },
  { key: 'toolsetDescription', weight: 0.5 }
];

const TOOL_SEARCH_TIE_BREAKER = 0.3;

let toolSearchIndex = null;

function getToolSearchIndex() {
  if (!toolSearchIndex) {
    const entries = agentTools().map((tool) => {
      const toolset = lookupToolset(toolsetOfTool(tool.name));
      return {
        tool,
        toolset: toolset.name,
        fields: {
          name: new Set(tool.name.split('_').filter(Boolean)),
          toolset: new Set([toolset.name]),
          description: new Set(tokenizeSearchText(tool.description)),
          properties: new Set(
            Object.keys(tool.inputSchema?.properties ?? {}).flatMap((key) =>
              tokenizeSearchText(key.replace(/_/g, ' '))
            )
          ),
          toolsetDescription: new Set(tokenizeSearchText(toolset.description))
        }
      };
    });
    const idf = {};
    for (const { key } of TOOL_SEARCH_FIELDS) {
      const documentFrequency = new Map();
      for (const entry of entries) {
        for (const word of entry.fields[key]) {
          documentFrequency.set(word, (documentFrequency.get(word) ?? 0) + 1);
        }
      }
      idf[key] = new Map(
        [...documentFrequency].map(([word, count]) => [word, Math.log(1 + entries.length / count)])
      );
    }
    toolSearchIndex = { entries, idf };
  }
  return toolSearchIndex;
}

function scoreSearchField(token, words, idf) {
  let best = 0;
  for (const word of words) {
    const match = compareSearchWords(token, word);
    if (match > 0) {
      best = Math.max(best, match * idf.get(word));
    }
  }
  return best;
}

function searchTools(query, limit) {
  const tokens = tokenizeSearchText(query).filter((token) => !SEARCH_STOP_WORDS.has(token));
  if (!tokens.length) {
    return [];
  }
  const joinedQuery = tokens.join('_');
  const { entries, idf } = getToolSearchIndex();
  const matches = [];
  for (const entry of entries) {
    let score = 0;
    let matchedTokens = 0;
    for (const token of tokens) {
      // Disjunction max over the fields: the best field counts fully, the
      // others by TOOL_SEARCH_TIE_BREAKER, so one word repeated across fields
      // (mesh in mesh_create of toolset mesh) is not counted several times.
      let bestField = 0;
      let fieldSum = 0;
      for (const { key, weight } of TOOL_SEARCH_FIELDS) {
        const fieldScore = weight * scoreSearchField(token, entry.fields[key], idf[key]);
        bestField = Math.max(bestField, fieldScore);
        fieldSum += fieldScore;
      }
      const tokenScore = bestField + TOOL_SEARCH_TIE_BREAKER * (fieldSum - bestField);
      if (tokenScore > 0) {
        matchedTokens++;
        score += tokenScore;
      }
    }
    if (!matchedTokens) {
      continue;
    }
    if (entry.tool.name === joinedQuery) {
      score += 100;
    } else if (tokens.length > 1 && entry.tool.name.includes(joinedQuery)) {
      score += 30;
    }
    // Coordination factor: tools that match every keyword rank above tools
    // that match one keyword well.
    score *= matchedTokens / tokens.length;
    matches.push({ entry, score });
  }
  matches.sort((a, b) => b.score - a.score || a.entry.tool.name.localeCompare(b.entry.tool.name));
  return matches.slice(0, limit).map(({ entry }) => entry);
}

function formatToolSearchLine(entry) {
  const readOnly = entry.tool.annotations?.readOnlyHint ? ' [read-only]' : '';
  return `- ${entry.tool.name} (${entry.toolset})${readOnly}: ${summarizeToolDescription(entry.tool.description)}`;
}

function levenshteinDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_value, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    previous = current;
  }
  return previous[b.length];
}

// Did-you-mean for a tool name that does not exist: names within a few edits
// first (typos), then keyword matches of its words.
function suggestToolNames(name, count = 5) {
  const normalized = String(name).trim().toLowerCase();
  const maxDistance = Math.max(2, Math.floor(normalized.length / 4));
  const close = agentTools().map((tool) => ({ name: tool.name, distance: levenshteinDistance(normalized, tool.name) }))
    .filter((item) => item.distance <= maxDistance)
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    .map((item) => item.name);
  const suggestions = new Set(close.slice(0, count));
  for (const entry of searchTools(normalized.replace(/_/g, ' '), count)) {
    if (suggestions.size >= count) {
      break;
    }
    suggestions.add(entry.tool.name);
  }
  return [...suggestions];
}

function describeToolEntry(tool) {
  return {
    name: tool.name,
    toolset: toolsetOfTool(tool.name),
    ...(pluginToolByName.has(tool.name) ? { plugin: pluginToolByName.get(tool.name).pluginId } : {}),
    read_only: !!tool.annotations?.readOnlyHint,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema,
    ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {})
  };
}

const metaHandlers = {
  async list_toolsets() {
    const toolsets = agentToolsets();
    const lines = [
      `${toolsets.length} toolsets, ${agentTools().length} tools. Find a tool here or with search_tools, read its input schema with describe_toolset, then run it with call_tool.`
    ];
    for (const toolset of toolsets) {
      const owner = toolset.pluginId ? ` (from editor plugin ${toolset.pluginId})` : '';
      lines.push(`- ${toolset.name}${owner}: ${toolset.description}`, `  tools: ${toolset.tools.join(', ')}`);
    }
    return new ToolTextResult(lines.join('\n'));
  },
  async search_tools(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return new ToolTextResult('search_tools requires query', true);
    }
    const limit = Math.max(1, Math.min(50, Math.floor(Number(args.limit ?? 10)) || 10));
    const matches = searchTools(query, limit);
    if (!matches.length) {
      return new ToolTextResult(
        `No tools match "${query}". Use English keywords, or browse with list_toolsets. Toolsets: ${agentToolsets().map((toolset) => toolset.name).join(', ')}.`
      );
    }
    return new ToolTextResult(
      [
        `Tools matching "${query}", best first:`,
        ...matches.map(formatToolSearchLine),
        'Read input schemas with describe_toolset (tool_names: [...]), then run a tool with call_tool.'
      ].join('\n')
    );
  },
  async describe_toolset(args) {
    const toolsetName = typeof args.toolset_name === 'string' ? args.toolset_name.trim() : '';
    const toolNames = Array.isArray(args.tool_names)
      ? args.tool_names
          .filter((name) => typeof name === 'string' && name.trim())
          .map((name) => canonicalToolName(name.trim()))
      : [];
    let toolset = null;
    if (toolsetName) {
      toolset = HIDDEN_TOOLSETS.has(toolsetName) ? null : lookupToolset(toolsetName);
      if (!toolset) {
        return new ToolTextResult(
          `Toolset '${toolsetName}' not found. Available toolsets: ${agentToolsets().map((item) => item.name).join(', ')}`,
          true
        );
      }
    } else if (!toolNames.length) {
      return new ToolTextResult('describe_toolset requires toolset_name or tool_names', true);
    }
    let tools;
    if (toolNames.length) {
      const unknown = toolNames.filter((name) => !isAgentTool(name) || (toolset && !toolset.tools.includes(name)));
      if (unknown.length) {
        const hints = unknown.map((name) => {
          const owner = isAgentTool(name) ? toolsetOfTool(name) : null;
          if (owner) {
            return `${name} is in toolset ${owner}`;
          }
          const suggestions = suggestToolNames(name);
          return `${name} does not exist${suggestions.length ? ` (closest: ${suggestions.join(', ')})` : ''}`;
        });
        return new ToolTextResult(`Unknown tool names: ${hints.join('; ')}`, true);
      }
      tools = toolNames.map((name) => lookupTool(name));
    } else {
      tools = toolset.tools.map((name) => lookupTool(name));
    }
    const result = toolset
      ? {
          toolset: toolset.name,
          ...(toolset.pluginId ? { plugin: toolset.pluginId } : {}),
          description: toolset.description,
          tools: tools.map(describeToolEntry)
        }
      : { tools: tools.map(describeToolEntry) };
    return new ToolTextResult(JSON.stringify(result));
  },
  async call_tool(args) {
    const toolName = typeof args.tool_name === 'string' ? canonicalToolName(args.tool_name.trim()) : '';
    if (!toolName) {
      return new ToolTextResult('call_tool requires tool_name', true);
    }
    if (toolName === 'call_tool') {
      return new ToolTextResult('call_tool cannot dispatch to itself', true);
    }
    let toolArgs = args.arguments ?? {};
    if (typeof toolArgs === 'string') {
      try {
        toolArgs = toolArgs.trim() ? JSON.parse(toolArgs) : {};
      } catch (err) {
        return new ToolTextResult(
          `call_tool arguments for ${toolName} are not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          true
        );
      }
    }
    if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
      return new ToolTextResult(`call_tool arguments for ${toolName} must be an object`, true);
    }
    if (!findToolHandler(toolName) || (lookupTool(toolName) && !isAgentTool(toolName))) {
      const suggestions = suggestToolNames(toolName);
      return new ToolTextResult(
        `Unknown tool: ${toolName}.${suggestions.length ? ` Closest matches: ${suggestions.join(', ')}.` : ''} Find tools with search_tools or list_toolsets.`,
        true
      );
    }
    try {
      return new ToolEnvelopeResult(await invokeTool(toolName, toolArgs));
    } catch (err) {
      return new ToolTextResult(err instanceof Error ? err.message : String(err), true);
    }
  }
};

function findToolHandler(name) {
  if (typeof name !== 'string') {
    return null;
  }
  if (Object.hasOwn(handlers, name)) {
    return handlers[name];
  }
  if (Object.hasOwn(metaHandlers, name)) {
    return metaHandlers[name];
  }
  return pluginToolByName.has(name) ? (args) => invokePluginTool(name, args) : null;
}

// Tools a batch or a script may not run: they walk or clear the undo history the batch is writing
// to, switch what is being edited, return images, or would nest
const BATCH_FORBIDDEN_TOOLS = new Set([
  'batch',
  'editor_run_script',
  'call_tool',
  'list_toolsets',
  'search_tools',
  'describe_toolset',
  'editor_undo',
  'editor_redo',
  'scene_restore',
  'scene_open',
  'scene_create',
  'project_create',
  'project_open',
  'project_close',
  'project_delete',
  'project_build',
  'asset_sync_references',
  'editor_wait_ready',
  'editor_call',
  'editor_eval'
]);

// Tools whose effects are not steps of the undo history: undoing a batch leaves them in place
const NOT_UNDOABLE_TOOLS = new Set([
  'asset_write_file',
  'asset_move',
  'asset_copy',
  'asset_delete',
  'project_set_settings',
  'texture_generate',
  'ui_create',
  'ui_edit',
  'ui_undo',
  'atlas_create',
  'atlas_edit',
  'language_edit',
  'asset_import_from_url',
  'asset_import_model',
  'material_create',
  'material_clone',
  'material_set_properties',
  'script_write_source',
  'node_save_prefab',
  'primitive_export_glb',
  'model_generate_begin',
  'sdf_bake',
  'nav_build',
  'scene_save',
  'scene_checkpoint',
  'skills_save',
  'skills_delete',
  'camera_look_at',
  'node_animation_preview',
  'sdf_debug_slice',
  'play_start'
]);

/** The result of a tool inside a batch: its structured result, or its text */
function batchEntryResult(envelope) {
  if (envelope?.structuredContent !== undefined) {
    return envelope.structuredContent;
  }
  const text = (envelope?.content ?? [])
    .filter((item) => item?.type === 'text')
    .map((item) => item.text)
    .join('\n');
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function runBatch(args) {
  const calls = args.calls;
  if (!Array.isArray(calls) || calls.length === 0) {
    return { ok: false, results: [], err: 'batch requires `calls`, an array of { tool_name, arguments }' };
  }
  if (calls.length > 100) {
    return { ok: false, results: [], err: 'A batch runs at most 100 calls' };
  }
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    const name = typeof call?.tool_name === 'string' ? canonicalToolName(call.tool_name.trim()) : '';
    if (!name) {
      return { ok: false, results: [], err: `calls[${i}] has no tool_name` };
    }
    const refused = nestedToolError(name, 'a batch');
    if (refused) {
      return { ok: false, results: [], err: `calls[${i}]: ${refused}` };
    }
    const callArgs = call.arguments ?? {};
    if (!callArgs || typeof callArgs !== 'object' || Array.isArray(callArgs)) {
      return { ok: false, results: [], err: `calls[${i}]: arguments of ${name} must be an object` };
    }
  }
  const label =
    typeof args.label === 'string' && args.label.trim()
      ? args.label.trim()
      : `Batch of ${calls.length} call${calls.length === 1 ? '' : 's'}`;
  const begin = await bridge.send('history_begin_group', { label }, 10000);
  if (begin?.err) {
    return { ok: false, results: [], err: begin.err };
  }
  const results = [];
  const notUndone = [];
  let failedIndex = null;
  for (let i = 0; i < calls.length; i++) {
    const name = canonicalToolName(calls[i].tool_name.trim());
    let envelope;
    try {
      envelope = await invokeTool(name, calls[i].arguments ?? {});
    } catch (err) {
      envelope = { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
    const ok = !envelope?.isError;
    results.push({ tool_name: name, ok, result: batchEntryResult(envelope) });
    if (NOT_UNDOABLE_TOOLS.has(name) && !notUndone.includes(name)) {
      notUndone.push(name);
    }
    if (!ok) {
      failedIndex = i;
      break;
    }
  }
  const commit = failedIndex === null;
  let end;
  try {
    end = await bridge.send('history_end_group', { group: begin.group, commit }, 300000);
  } catch (err) {
    end = { err: err instanceof Error ? err.message : String(err) };
  }
  const failure =
    failedIndex === null
      ? null
      : `calls[${failedIndex}] (${results[failedIndex].tool_name}) failed; the calls before it were undone${
          notUndone.length ? ` except the effects of ${notUndone.join(', ')}` : ''
        }`;
  return {
    ok: commit && !end?.err,
    results,
    failed_index: failedIndex,
    rolled_back: !commit && !end?.err,
    not_undone: notUndone,
    err: [failure, end?.err].filter(Boolean).join('; ') || null
  };
}

const SCRIPT_MAX_TOOL_CALLS = 1000;

/** Why a tool cannot run inside a batch or a script, or null when it can */
function nestedToolError(name, where) {
  if (BATCH_FORBIDDEN_TOOLS.has(name) || IMAGE_RESULT_TOOLS.has(name)) {
    return `${name} cannot run inside ${where}`;
  }
  if (!findToolHandler(name) || !isAgentTool(name)) {
    const suggestions = suggestToolNames(name);
    return `Unknown tool ${name}.${suggestions.length ? ` Closest matches: ${suggestions.join(', ')}.` : ''}`;
  }
  return null;
}

/** The text of a failed tool result: its err, or all of its text */
function toolFailureText(result) {
  if (result && typeof result === 'object' && typeof result.err === 'string' && result.err) {
    return result.err;
  }
  return typeof result === 'string' ? result : JSON.stringify(result);
}

async function runScript(args) {
  const source = typeof args.source === 'string' ? args.source : '';
  if (!source.trim()) {
    return { ok: false, err: 'editor_run_script requires `source` defining async function run(tools, api, input)' };
  }
  const entry = typeof args.entry === 'string' && args.entry.trim() ? args.entry.trim() : 'run';
  if (!/^[A-Za-z_$][0-9A-Za-z_$]*$/.test(entry)) {
    return { ok: false, err: `entry must be a JavaScript identifier, got "${entry}"` };
  }
  const timeoutMs = Math.max(1000, Math.min(600000, Number(args.timeout_ms) || 120000));
  const deadline = Date.now() + timeoutMs;
  const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : 'Run script';
  const begin = await bridge.send('history_begin_group', { label }, 10000);
  if (begin?.err) {
    return { ok: false, err: begin.err };
  }
  const callsByTool = {};
  const notUndone = [];
  let toolCalls = 0;
  let step = null;
  let failure = null;
  // Time left for the page to hand back the next step: the script's own limit ends it there first
  const stepTimeout = () => Math.max(0, deadline - Date.now()) + 15000;
  try {
    step = await bridge.send('script_start', { source, entry, input: args.input ?? null, timeout_ms: timeoutMs }, stepTimeout());
    while (step && !step.err && step.call) {
      const name = canonicalToolName(String(step.call.tool_name ?? ''));
      let reply;
      const refused = nestedToolError(name, 'a script');
      if (refused) {
        reply = { error: refused };
      } else if (toolCalls >= SCRIPT_MAX_TOOL_CALLS) {
        reply = { error: `A script makes at most ${SCRIPT_MAX_TOOL_CALLS} tool calls` };
      } else {
        toolCalls++;
        callsByTool[name] = (callsByTool[name] ?? 0) + 1;
        if (NOT_UNDOABLE_TOOLS.has(name) && !notUndone.includes(name)) {
          notUndone.push(name);
        }
        let envelope;
        try {
          const callArgs = JSON.parse(step.call.arguments_json || '{}');
          if (!callArgs || typeof callArgs !== 'object' || Array.isArray(callArgs)) {
            throw new Error(`Arguments of ${name} must be an object`);
          }
          envelope = await invokeTool(name, callArgs);
        } catch (err) {
          envelope = { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
        }
        const result = batchEntryResult(envelope);
        const resultJson = JSON.stringify(result ?? null);
        reply = envelope?.isError ? { error: toolFailureText(result), result_json: resultJson } : { result_json: resultJson };
      }
      step = await bridge.send('script_resume', { id: step.id, call_id: step.call_id, reply }, stepTimeout());
    }
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
    await bridge.send('script_abort', {}, 10000).catch(() => {});
  }
  if (!failure && step?.err) {
    failure = step.err;
  }
  if (!failure && step?.error) {
    failure = `The script failed${typeof step.line === 'number' ? ` at line ${step.line}` : ''}: ${step.error}`;
  }
  const commit = !failure && step?.done === true;
  if (!commit && !failure) {
    failure = 'The script ended without a result';
  }
  let end;
  try {
    end = await bridge.send('history_end_group', { group: begin.group, commit }, 300000);
  } catch (err) {
    end = { err: err instanceof Error ? err.message : String(err) };
  }
  let result = null;
  if (commit) {
    try {
      result = JSON.parse(step.result_json ?? 'null');
    } catch {
      result = null;
    }
  }
  const rolledBack = !commit && !end?.err;
  return {
    ok: commit && !end?.err,
    result,
    logs: Array.isArray(step?.logs) ? step.logs : [],
    tool_calls: toolCalls,
    calls_by_tool: callsByTool,
    rolled_back: rolledBack,
    not_undone: notUndone,
    ...(typeof step?.line === 'number' ? { error_line: step.line } : {}),
    err:
      [
        failure && rolledBack && toolCalls > 0
          ? `${failure}; its tool calls were undone${notUndone.length ? ` except the effects of ${notUndone.join(', ')}` : ''}`
          : failure,
        end?.err
      ]
        .filter(Boolean)
        .join('; ') || null
  };
}

async function invokeTool(toolName, args) {
  const name = canonicalToolName(toolName);
  if (UNSAFE_TOOL_NAMES.has(name) && !UNSAFE_TOOLS_ENABLED) {
    throw new Error(
      `Tool ${name} is disabled. Set EDITOR_MCP_ENABLE_UNSAFE_TOOLS=1 to allow raw bridge access and script evaluation.`
    );
  }
  const handler = findToolHandler(name);
  if (!handler) {
    throw new Error(`Unknown tool: ${name}`);
  }
  const result = await handler(args ?? {});
  return buildToolResultEnvelope(name, result);
}

const handlers = {
  async docs_search_types(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return { query: '', matches: [], err: 'docs_search_types requires query' };
    }
    const packageName = typeof args.package === 'string' && args.package.trim() ? args.package.trim() : '';
    if (packageName && !ASSISTANT_TYPE_PACKAGES.includes(packageName)) {
      return { query, matches: [], err: `Unsupported type package: ${packageName}` };
    }
    const limit = Math.max(1, Math.min(Number(args.limit) || 5, 20));
    const tokens = tokenizeSearchText(query);
    const normalizedQuery = normalizeSearchValue(query);
    const index = await loadAssistantTypeIndex();
    const matches = index.entries
      .filter((entry) => !packageName || entry.package === packageName)
      .map((entry) => ({
        entry,
        score: scoreTypeEntry(entry, normalizedQuery, tokens)
      }))
      .filter((item) => item.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.entry.symbol.localeCompare(b.entry.symbol) ||
          a.entry.startLine - b.entry.startLine
      )
      .slice(0, limit)
      .map((item) => summarizeTypeEntry(item.entry, item.score));
    return {
      query,
      package: packageName || null,
      total_entries: index.entries.length,
      matches
    };
  },
  async docs_get_type_symbol(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : '';
    const packageName = typeof args.package === 'string' && args.package.trim() ? args.package.trim() : '';
    if (!id && !symbol) {
      return { symbol: null, entry: null, err: 'docs_get_type_symbol requires id or symbol' };
    }
    if (packageName && !ASSISTANT_TYPE_PACKAGES.includes(packageName)) {
      return { symbol: symbol || id, entry: null, err: `Unsupported type package: ${packageName}` };
    }
    const maxLines = Math.max(20, Math.min(Number(args.max_lines) || 160, MAX_TYPE_FILE_LINES));
    const index = await loadAssistantTypeIndex();
    const entry = findTypeEntryByReference(index, id || symbol, packageName);
    if (!entry) {
      return { symbol: symbol || id, entry: null, err: 'Type entry not found' };
    }
    const excerpt = await readBundledTypeFileExcerpt(
      entry.package,
      entry.path,
      entry.startLine,
      Math.min(entry.endLine, entry.startLine + maxLines - 1)
    );
    const relatedSymbols = index.entries
      .filter((candidate) => candidate.containerSymbol === entry.symbol)
      .slice(0, 64)
      .map((candidate) => ({
        id: candidate.id,
        symbol: candidate.symbol,
        kind: candidate.kind,
        start_line: candidate.startLine,
        end_line: candidate.endLine,
        signature: candidate.signature
      }));
    return {
      symbol: entry.symbol,
      entry: summarizeTypeEntry(entry),
      excerpt,
      related_symbols: relatedSymbols,
      excerpt_truncated: excerpt.truncated || entry.endLine > excerpt.end_line
    };
  },
  async docs_read_type_file(args) {
    const packageName = typeof args.package === 'string' ? args.package.trim() : '';
    const relativePath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!packageName || !relativePath) {
      return {
        package: packageName || null,
        path: relativePath || null,
        err: 'docs_read_type_file requires package and path'
      };
    }
    if (!ASSISTANT_TYPE_PACKAGES.includes(packageName)) {
      return { package: packageName, path: relativePath, err: `Unsupported type package: ${packageName}` };
    }
    try {
      return await readBundledTypeFileExcerpt(packageName, relativePath, args.start_line, args.end_line);
    } catch (err) {
      return {
        package: packageName,
        path: relativePath,
        err: err instanceof Error ? err.message : String(err)
      };
    }
  },
  async docs_list_guides() {
    try {
      const index = await loadGuideIndex();
      const lines = [
        `${index.guides.length} guides. Search them with docs_search_guides, read one with docs_read_guide.`
      ];
      // The editor guides first, then the engine ones, which scripts work with
      const groups = [
        ['Editor:', index.guides.filter((guide) => guide.path.startsWith('editor/'))],
        ['Engine (the API runtime scripts use):', index.guides.filter((guide) => !guide.path.startsWith('editor/'))]
      ];
      for (const [label, guides] of groups) {
        if (guides.length) {
          lines.push('', label, ...guides.map((guide) => `- ${guide.path}: ${guide.title}`));
        }
      }
      return new ToolTextResult(lines.join('\n'));
    } catch (err) {
      return new ToolTextResult(err instanceof Error ? err.message : String(err), true);
    }
  },
  async docs_search_guides(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    if (!query) {
      return new ToolTextResult('docs_search_guides requires query', true);
    }
    const limit = Math.max(1, Math.min(30, Math.floor(Number(args.limit ?? 8)) || 8));
    try {
      const index = await loadGuideIndex();
      const hits = searchGuides(index, query, limit);
      if (!hits.length) {
        return new ToolTextResult(`No guide sections match "${query}". Try other keywords, or list the guides with docs_list_guides.`);
      }
      const lines = [`Guide sections for "${query}" (read one with docs_read_guide path and section):`];
      for (const { section, terms } of hits) {
        lines.push(
          `- ${section.guide.path} lines ${section.startLine}-${section.endLine}: ${section.heading || section.guide.title}`,
          `  ${guideSnippet(section, terms)}`
        );
      }
      return new ToolTextResult(lines.join('\n'));
    } catch (err) {
      return new ToolTextResult(err instanceof Error ? err.message : String(err), true);
    }
  },
  async docs_read_guide(args) {
    try {
      const index = await loadGuideIndex();
      const guide = findGuide(index, args.path);
      if (!guide) {
        const wanted = String(args.path ?? '').toLowerCase();
        const close = index.guides
          .filter((item) => wanted && item.path.toLowerCase().includes(path.basename(wanted, '.md')))
          .slice(0, 5)
          .map((item) => item.path);
        return new ToolTextResult(
          `Guide not found: ${args.path}.${close.length ? ` Did you mean: ${close.join(', ')}?` : ''} List the guides with docs_list_guides.`,
          true
        );
      }
      let start = 1;
      let end = guide.lines.length;
      const sectionQuery = typeof args.section === 'string' ? args.section.trim().toLowerCase() : '';
      if (sectionQuery) {
        const section = guide.sections.find((item) => item.heading.toLowerCase().includes(sectionQuery));
        if (!section) {
          const headings = guide.sections.filter((item) => item.heading).map((item) => `  ${item.heading}`);
          return new ToolTextResult(
            `No section of ${guide.path} has "${args.section}" in its heading. Its sections:\n${headings.join('\n')}`,
            true
          );
        }
        start = section.startLine;
        // With its subsections: up to the next heading of the same or a higher level
        const next = guide.sections.find((item) => item.startLine > section.startLine && item.level > 0 && item.level <= section.level);
        end = next ? next.startLine - 1 : guide.lines.length;
      }
      if (args.start_line !== undefined && args.start_line !== null) {
        start = Math.max(start, Math.floor(Number(args.start_line)) || 1);
      }
      const maxLines = Math.max(1, Math.min(MAX_GUIDE_LINES, Math.floor(Number(args.max_lines ?? DEFAULT_GUIDE_LINES)) || DEFAULT_GUIDE_LINES));
      const last = Math.min(end, start + maxLines - 1);
      if (start > end) {
        return new ToolTextResult(`${guide.path} has ${guide.lines.length} lines; start_line ${start} is past the end of what was asked`, true);
      }
      const header = `${guide.path} (${guide.title}), lines ${start}-${last} of ${guide.lines.length}`;
      const body = guide.lines.slice(start - 1, last).join('\n');
      const more = last < end ? `\n\n[${end - last} more lines: call docs_read_guide with start_line ${last + 1}]` : '';
      return new ToolTextResult(`${header}\n\n${body}${more}`);
    } catch (err) {
      return new ToolTextResult(err instanceof Error ? err.message : String(err), true);
    }
  },
  async skills_list() {
    try {
      const { skills, projectNote } = await loadSkills();
      const lines = [
        skills.length
          ? 'Skills (read one with skills_get before a task it covers):'
          : 'No skills are available.',
        ...skills.map(
          (skill) =>
            `- ${skill.name} [${skill.source === 'plugin' ? `plugin ${skill.pluginId}` : skill.source}]: ${skill.description || '(no description)'}`
        )
      ];
      if (projectNote) {
        lines.push('', `Project skills not listed: ${projectNote}`);
      }
      return new ToolTextResult(lines.join('\n'));
    } catch (err) {
      return new ToolTextResult(err instanceof Error ? err.message : String(err), true);
    }
  },
  async skills_get(args) {
    const names = Array.isArray(args.names)
      ? args.names.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
      : typeof args.names === 'string' && args.names.trim()
        ? [args.names.trim()]
        : [];
    if (!names.length) {
      return new ToolTextResult('skills_get requires names, a list of skill names from skills_list', true);
    }
    try {
      const { skills } = await loadSkills();
      const parts = [];
      const missing = [];
      for (const name of names) {
        const skill = skills.find((item) => item.name === name.toLowerCase());
        if (skill) {
          parts.push(`# Skill: ${skill.name} [${skill.source}]\n${skill.description}\n\n${skill.body}`);
        } else {
          missing.push(name);
        }
      }
      if (missing.length) {
        parts.push(`Unknown skills: ${missing.join(', ')}. Available: ${skills.map((skill) => skill.name).join(', ')}`);
      }
      return new ToolTextResult(parts.join('\n\n---\n\n'), parts.length === 1 && missing.length > 0);
    } catch (err) {
      return new ToolTextResult(err instanceof Error ? err.message : String(err), true);
    }
  },
  async skills_save(args) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    const description = typeof args.description === 'string' ? args.description.trim().replace(/\s+/g, ' ') : '';
    const instructions = typeof args.instructions === 'string' ? args.instructions.trim() : '';
    if (!name || !description || !instructions) {
      return { path: null, created: false, err: 'skills_save requires name, description and instructions' };
    }
    const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}\n`;
    return bridge.send('skills_project_write', { name, content }, 10000);
  },
  async skills_delete(args) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return { deleted: false, err: 'skills_delete requires name' };
    }
    return bridge.send('skills_project_delete', { name }, 10000);
  },
  async editor_connect_info(args) {
    const base = args.base_url || DEFAULT_EDITOR_URL;
    const url = new URL(base);
    url.searchParams.set('mcp', String(bridge.port));
    url.searchParams.set('mcpToken', BRIDGE_TOKEN);
    if (args.device) {
      url.searchParams.set('device', String(args.device));
    }
    if (args.project) {
      url.searchParams.set('project', String(args.project));
    }
    if (args.remote) {
      url.searchParams.set('remote', '');
    }
    if (args.open) {
      url.searchParams.set('open', '');
    }
    return {
      ...bridge.getInfo(),
      editor_url: url.toString()
    };
  },
  async editor_wait_ready(args) {
    const client = await bridge.waitForClient(Number(args.timeout_ms ?? 30000));
    return { ...bridge.getInfo(), client };
  },
  async editor_status() {
    return bridge.send('status', {}, 10000);
  },
  async project_list() {
    return bridge.send('getProjectList', {}, 10000);
  },
  async project_get_current() {
    return bridge.send('getCurrentProject', {}, 10000);
  },
  async project_create(args) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return { id: null, err: 'Project name is required to create' };
    }
    const params = {
      name,
      save_scene_changes: !!args.save_scene_changes,
      discard_scene_changes: !!args.discard_scene_changes
    };
    if (typeof args.path === 'string' && args.path.trim()) {
      params.path = args.path.trim();
    }
    if (typeof args.template === 'string' && args.template.trim()) {
      params.template = args.template.trim();
    }
    // A template builds and saves its scene before the call returns
    const timeout = Number(args.timeout_ms ?? (params.template ? 60000 : 30000));
    return bridge.send('createProject', params, timeout);
  },
  async project_open(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { id: null, err: 'Project id is required to open' };
    }
    return bridge.send(
      'openProject',
      {
        id,
        save_scene_changes: !!args.save_scene_changes,
        discard_scene_changes: !!args.discard_scene_changes
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async project_close(args) {
    return bridge.send(
      'closeProject',
      {
        save_scene_changes: !!args.save_scene_changes,
        discard_scene_changes: !!args.discard_scene_changes
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async project_export(args) {
    return bridge.send(
      'exportProject',
      {
        save_scene_changes: !!args.save_scene_changes,
        discard_scene_changes: !!args.discard_scene_changes
      },
      Number(args.timeout_ms ?? 60000)
    );
  },
  async project_delete(args) {
    return bridge.send(
      'deleteProject',
      {
        save_scene_changes: !!args.save_scene_changes,
        discard_scene_changes: !!args.discard_scene_changes
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async project_get_settings() {
    return bridge.send('project_get_settings', {}, 10000);
  },
  async project_set_settings(args) {
    const params = {};
    for (const key of [
      'title',
      'favicon',
      'startup_scene',
      'startup_script',
      'ui_theme',
      'touch_controls',
      'default_splash',
      'splash_background',
      'audio_unlock_prompt',
      'preferred_rhi',
      'enable_msaa',
      'render_scale',
      'precompile_pipelines',
      'morph_target_limit',
      'active_morph_target_limit',
      'skin_influence_limit',
      'build'
    ]) {
      if (args[key] !== undefined) {
        params[key] = args[key];
      }
    }
    return bridge.send('project_set_settings', params, 10000);
  },
  async project_build(args) {
    const checkTimeout = Number(args.check_timeout_ms) > 0 ? Number(args.check_timeout_ms) : 60000;
    const params = { check: args.check !== false, check_timeout_ms: checkTimeout };
    if (typeof args.minify === 'boolean') {
      params.minify = args.minify;
    }
    // The check runs within the call: leave it its time on top of the build
    const timeout = Math.max(Number(args.timeout_ms ?? 600000), checkTimeout + 60000);
    return bridge.send('project_build', params, timeout);
  },
  async asset_get_root(args) {
    return bridge.send('asset_get_root_directory', {}, Number(args.timeout_ms ?? 10000));
  },
  async asset_get_builtin_primitives(args) {
    return bridge.send('asset_get_builtin_primitives', {}, Number(args.timeout_ms ?? 10000));
  },
  async asset_get_builtin_materials(args) {
    return bridge.send('asset_get_builtin_materials', {}, Number(args.timeout_ms ?? 10000));
  },
  async asset_search(args) {
    const params = {};
    for (const key of ['query', 'type', 'path', 'referencing', 'limit']) {
      if (args[key] !== undefined) {
        params[key] = args[key];
      }
    }
    return bridge.send('asset_search', params, Number(args.timeout_ms ?? 30000));
  },
  async asset_info(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { info: null, err: 'asset_info requires path' };
    }
    return bridge.send('asset_info', { path, referencers: args.referencers === true }, Number(args.timeout_ms ?? 60000));
  },
  async asset_move(args) {
    return bridge.send('asset_move', { moves: args.moves }, Number(args.timeout_ms ?? 120000));
  },
  async asset_copy(args) {
    return bridge.send('asset_copy', { from: args.from, to: args.to }, Number(args.timeout_ms ?? 120000));
  },
  async asset_delete(args) {
    return bridge.send(
      'asset_delete',
      { paths: args.paths, force: args.force === true },
      Number(args.timeout_ms ?? 120000)
    );
  },
  async asset_get_redirects(args) {
    return bridge.send('asset_get_redirects', {}, Number(args.timeout_ms ?? 10000));
  },
  async asset_sync_references(args) {
    return bridge.send(
      'asset_sync_references',
      { dry_run: args.dry_run === true, force: args.force === true },
      Number(args.timeout_ms ?? 180000)
    );
  },
  async asset_check_links(args) {
    return bridge.send('asset_check_links', {}, Number(args.timeout_ms ?? 120000));
  },
  async texture_generate(args) {
    const params = {};
    for (const key of ['path', 'source', 'input', 'entry', 'width', 'height', 'output', 'normal_depth', 'tileable', 'overwrite', 'preview']) {
      if (args[key] !== undefined) {
        params[key] = args[key];
      }
    }
    const timeoutMs = Math.max(1000, Math.min(600000, Number(args.timeout_ms) || 120000));
    params.timeout_ms = timeoutMs;
    return bridge.send('texture_generate', params, timeoutMs + 15000);
  },
  async ui_create(args) {
    return sendUITool('ui_create', args, ['path', 'children', 'root', 'document', 'overwrite']);
  },
  async ui_get_tree(args) {
    return sendUITool('ui_get_tree', args, ['path', 'element', 'depth']);
  },
  async ui_edit(args) {
    return sendUITool('ui_edit', args, ['path', 'edits', 'description']);
  },
  async ui_undo(args) {
    return sendUITool('ui_undo', args, ['path', 'steps', 'redo']);
  },
  async ui_get_classes(args) {
    return sendUITool('ui_get_classes', args, ['classes']);
  },
  async ui_screenshot(args) {
    return sendUITool('ui_screenshot', args, ['path', 'width', 'height', 'outlines', 'safe_insets', 'data', 'language', 'max_size']);
  },
  async ui_check(args) {
    return sendUITool('ui_check', args, ['path', 'sizes', 'safe_insets', 'data', 'languages']);
  },
  async atlas_create(args) {
    return sendUITool('atlas_create', args, [
      'path',
      'from',
      'padding',
      'trim',
      'max_size',
      'edits',
      'overwrite'
    ]);
  },
  async atlas_get(args) {
    return sendUITool('atlas_get', args, ['path', 'regions', 'picture', 'max_size']);
  },
  async atlas_edit(args) {
    return sendUITool('atlas_edit', args, ['path', 'edits', 'description']);
  },
  async language_get(args) {
    return sendUITool('language_get', args, ['query', 'keys', 'untranslated']);
  },
  async language_edit(args) {
    return sendUITool('language_edit', args, ['edits', 'description']);
  },
  async asset_read_directory(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { result: null, err: 'asset_read_directory requires the path' };
    }
    const params = { path };
    if (Object.prototype.hasOwnProperty.call(args, 'recursive')) {
      params.recursive = args.recursive;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'pattern')) {
      params.pattern = args.pattern;
    }
    return bridge.send('asset_read_directory', params, Number(args.timeout_ms ?? 10000));
  },
  async script_get_context(args) {
    const params = {
      target: typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'selected'
    };
    if (typeof args.node_id === 'string' && args.node_id.trim()) {
      params.node_id = args.node_id.trim();
    }
    return bridge.send('getScriptContext', params, Number(args.timeout_ms ?? 10000));
  },
  async script_list_attachments(args) {
    const params = {
      target: typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'selected'
    };
    if (typeof args.node_id === 'string' && args.node_id.trim()) {
      params.node_id = args.node_id.trim();
    }
    return bridge.send('listScriptAttachments', params, Number(args.timeout_ms ?? 10000));
  },
  async script_read_source(args) {
    const path = readFirstStringArg(args, ['path', 'script_path', 'scriptPath', 'file_path', 'filePath']);
    if (!path) {
      return { path: null, language: null, content: null, err: 'script_read_source requires path' };
    }
    return bridge.send('readScriptSource', { path }, Number(args.timeout_ms ?? 10000));
  },
  async script_write_source(args) {
    const path = readFirstStringArg(args, ['path', 'script_path', 'scriptPath', 'file_path', 'filePath']);
    if (!path) {
      return {
        path: null,
        language: null,
        created: null,
        bytes: null,
        err: 'script_write_source requires path'
      };
    }
    if (typeof args.content !== 'string') {
      return {
        path,
        language: null,
        created: null,
        bytes: null,
        err: 'script_write_source requires content as a string'
      };
    }
    const params = {
      path,
      content: args.content
    };
    if (Object.prototype.hasOwnProperty.call(args, 'overwrite')) {
      params.overwrite = !!args.overwrite;
    }
    return bridge.send('writeScriptSource', params, Number(args.timeout_ms ?? 10000));
  },
  async script_diagnostics(args) {
    const path = readFirstStringArg(args, ['path', 'script_path', 'scriptPath', 'file_path', 'filePath']);
    if (!path) {
      return {
        path: null,
        language: null,
        diagnostics: null,
        summary: null,
        err: 'script_diagnostics requires path'
      };
    }
    return bridge.send('diagnoseScriptSource', { path }, Number(args.timeout_ms ?? 10000));
  },
  async asset_read_file(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { result: null, err: 'asset_read_file requires the path' };
    }
    const encoding = typeof args.encoding === 'string' ? args.encoding.trim() : 'utf8';
    if (encoding !== 'utf8' && encoding !== 'binary') {
      return { result: null, err: 'asset_read_file encoding must be `utf8` or `binary`' };
    }
    return bridge.send('asset_read_file', { path, encoding }, Number(args.timeout_ms ?? 10000));
  },
  async asset_write_file(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { err: 'asset_write_file requires the path' };
    }
    const encoding = typeof args.encoding === 'string' ? args.encoding.trim() : 'utf8';
    if (encoding !== 'utf8' && encoding !== 'binary') {
      return { err: 'asset_write_file encoding must be `utf8` or `binary`' };
    }
    if (typeof args.content !== 'string') {
      return { err: 'asset_write_file requires string content' };
    }
    return bridge.send(
      'asset_write_file',
      { path, encoding, content: args.content },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async material_create(args) {
    const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
    if (!directory) {
      return { path: null, err: 'material_create requires the directory' };
    }
    const materialClass = typeof args.class === 'string' ? args.class.trim() : '';
    if (!materialClass) {
      return { path: null, err: 'material_create requires the class' };
    }
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    if (!name) {
      return { path: null, err: 'material_create requires the name' };
    }
    const params = { directory, class: materialClass, name };
    if (Object.prototype.hasOwnProperty.call(args, 'overwrite')) {
      params.overwrite = args.overwrite;
    }
    return bridge.send('material_create', params, Number(args.timeout_ms ?? 10000));
  },
  async material_clone(args) {
    const srcPath = typeof args.src_path === 'string' ? args.src_path.trim() : '';
    if (!srcPath) {
      return { err: 'material_clone requires src_path' };
    }
    const dstPath = typeof args.dst_path === 'string' ? args.dst_path.trim() : '';
    if (!dstPath) {
      return { err: 'material_clone requires dst_path' };
    }
    return bridge.send(
      'material_clone',
      { src_path: srcPath, dst_path: dstPath },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async node_attach_script(args) {
    const nodeId = typeof args.node_id === 'string' ? args.node_id.trim() : '';
    if (!nodeId) {
      return { host: null, attachments: null, err: 'node_attach_script requires node_id' };
    }
    const scriptPath = readFirstStringArg(args, [
      'script_path',
      'scriptPath',
      'path',
      'file_path',
      'filePath'
    ]);
    if (!scriptPath) {
      return { host: null, attachments: null, err: 'node_attach_script requires script_path' };
    }
    const params = {
      node_id: nodeId,
      script_path: scriptPath
    };
    if (Object.prototype.hasOwnProperty.call(args, 'config')) {
      params.config = args.config;
    }
    if (typeof args.mode === 'string' && args.mode.trim()) {
      params.mode = args.mode.trim();
    }
    return bridge.send('attachScriptToNode', params, Number(args.timeout_ms ?? 10000));
  },
  async scene_attach_script(args) {
    const scriptPath = readFirstStringArg(args, [
      'script_path',
      'scriptPath',
      'path',
      'file_path',
      'filePath'
    ]);
    if (!scriptPath) {
      return { host: null, attachments: null, err: 'scene_attach_script requires script_path' };
    }
    const params = {
      script_path: scriptPath
    };
    if (Object.prototype.hasOwnProperty.call(args, 'config')) {
      params.config = args.config;
    }
    if (typeof args.mode === 'string' && args.mode.trim()) {
      params.mode = args.mode.trim();
    }
    return bridge.send('attachScriptToScene', params, Number(args.timeout_ms ?? 10000));
  },
  async script_detach(args) {
    const params = {
      target: typeof args.target === 'string' && args.target.trim() ? args.target.trim() : 'selected'
    };
    if (typeof args.node_id === 'string' && args.node_id.trim()) {
      params.node_id = args.node_id.trim();
    }
    if (Number.isInteger(args.index)) {
      params.index = args.index;
    } else if (Object.prototype.hasOwnProperty.call(args, 'index')) {
      return {
        host: null,
        attachments: null,
        removed_count: 0,
        err: 'script_detach index must be an integer'
      };
    }
    const scriptPath = readFirstStringArg(args, [
      'script_path',
      'scriptPath',
      'path',
      'file_path',
      'filePath'
    ]);
    if (scriptPath) {
      params.script_path = scriptPath;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'all')) {
      params.all = !!args.all;
    }
    return bridge.send('detachScriptAttachment', params, Number(args.timeout_ms ?? 10000));
  },
  async material_get_classes(args) {
    return bridge.send('getMaterialClasses', {}, Number(args.timeout_ms ?? 10000));
  },
  async material_get_property_list(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { property_list: null, err: 'material_get_property_list requires the material file path' };
    }
    const filters = propertyListFilters(args, 'material_get_property_list');
    if (filters.err) {
      return { property_list: null, err: filters.err };
    }
    return bridge.send('getMaterialPropertyList', { path, ...filters.params }, Number(args.timeout_ms ?? 10000));
  },
  async material_set_properties(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { err: 'material_set_properties requires the material file path' };
    }
    if (!Array.isArray(args.properties)) {
      return { err: 'material_set_properties requires the property list' };
    }
    const properties = [];
    for (const prop of args.properties) {
      if (!prop || typeof prop !== 'object') {
        return { err: 'material_set_properties property entries must be objects' };
      }
      const propertyName = typeof prop.property_name === 'string' ? prop.property_name.trim() : '';
      if (!propertyName) {
        return { err: 'material_set_properties requires the material property name' };
      }
      if (!Object.prototype.hasOwnProperty.call(prop, 'value')) {
        return { err: `material_set_properties requires value for property ${propertyName}` };
      }
      properties.push({ property_name: propertyName, value: prop.value });
    }
    return bridge.send('material_set_properties', { path, properties }, Number(args.timeout_ms ?? 10000));
  },
  async material_get_properties(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { values: null, err: 'material_get_properties requires the material file path' };
    }
    if (!Array.isArray(args.properties) || args.properties.some((value) => typeof value !== 'string')) {
      return { values: null, err: 'material_get_properties requires the property list as string array' };
    }
    const properties = args.properties.map((value) => value.trim()).filter((value) => value);
    if (properties.length !== args.properties.length) {
      return { values: null, err: 'material_get_properties property names must be non-empty strings' };
    }
    return bridge.send('material_get_properties', { path, properties }, Number(args.timeout_ms ?? 10000));
  },
  async primitive_export_glb(args) {
    const srcPath = typeof args.src_path === 'string' ? args.src_path.trim() : '';
    if (!srcPath) {
      return { path: null, bytes: 0, err: 'primitive_export_glb requires src_path' };
    }
    const params = { src_path: srcPath };
    if (typeof args.dest_path === 'string' && args.dest_path.trim()) {
      params.dest_path = args.dest_path.trim();
    }
    return bridge.send('primitive_export_glb', params, Number(args.timeout_ms ?? 30000));
  },
  async mesh_load_from_asset(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { node_id: null, err: 'mesh_load_from_asset requires the path' };
    }
    return bridge.send('mesh_load_from_asset', { path }, Number(args.timeout_ms ?? 10000));
  },
  async mesh_create(args) {
    const primitivePath = typeof args.primitive_path === 'string' ? args.primitive_path.trim() : '';
    if (!primitivePath) {
      return { mesh_id: null, err: 'mesh_create requires the primitive_path' };
    }
    const materialPath = typeof args.material_path === 'string' ? args.material_path.trim() : '';
    if (!materialPath) {
      return { mesh_id: null, err: 'mesh_create requires the material_path' };
    }
    const params = {
      primitive_path: primitivePath,
      material_path: materialPath
    };
    if (typeof args.parent_id === 'string' && args.parent_id.trim()) {
      params.parent_id = args.parent_id.trim();
    }
    return bridge.send('mesh_create', params, Number(args.timeout_ms ?? 10000));
  },
  async mesh_get_material(args) {
    const meshId = typeof args.mesh_id === 'string' ? args.mesh_id.trim() : '';
    if (!meshId) {
      return { material_path: null, err: 'mesh_get_material requires the mesh_id' };
    }
    return bridge.send('mesh_get_material', { mesh_id: meshId }, Number(args.timeout_ms ?? 10000));
  },
  async mesh_set_material(args) {
    const meshId = typeof args.mesh_id === 'string' ? args.mesh_id.trim() : '';
    if (!meshId) {
      return { err: 'mesh_set_material requires the mesh_id' };
    }
    const materialPath = typeof args.material_path === 'string' ? args.material_path.trim() : '';
    if (!materialPath) {
      return { err: 'mesh_set_material requires the material_path' };
    }
    return bridge.send(
      'mesh_set_material',
      { mesh_id: meshId, material_path: materialPath },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async mesh_get_primitive(args) {
    const meshId = typeof args.mesh_id === 'string' ? args.mesh_id.trim() : '';
    if (!meshId) {
      return { primitive_path: null, err: 'mesh_get_primitive requires the mesh_id' };
    }
    return bridge.send('mesh_get_primitive', { mesh_id: meshId }, Number(args.timeout_ms ?? 10000));
  },
  async mesh_set_primitive(args) {
    const meshId = typeof args.mesh_id === 'string' ? args.mesh_id.trim() : '';
    if (!meshId) {
      return { err: 'mesh_set_primitive requires the mesh_id' };
    }
    const primitivePath = typeof args.primitive_path === 'string' ? args.primitive_path.trim() : '';
    if (!primitivePath) {
      return { err: 'mesh_set_primitive requires the primitive_path' };
    }
    return bridge.send(
      'mesh_set_primitive',
      { mesh_id: meshId, primitive_path: primitivePath },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async node_get_classes(args) {
    return bridge.send('getNodeClasses', {}, Number(args.timeout_ms ?? 10000));
  },
  async scene_get_property_list(args) {
    const filters = propertyListFilters(args, 'scene_get_property_list');
    if (filters.err) {
      return { property_list: null, err: filters.err };
    }
    return bridge.send('getScenePropertyList', filters.params, Number(args.timeout_ms ?? 10000));
  },
  async scene_get_properties(args) {
    if (!Array.isArray(args.properties) || args.properties.some((value) => typeof value !== 'string')) {
      return { values: null, err: 'scene_get_properties requires the property list as string array' };
    }
    const properties = args.properties.map((value) => value.trim()).filter((value) => value);
    if (properties.length !== args.properties.length) {
      return { values: null, err: 'scene_get_properties property names must be non-empty strings' };
    }
    return bridge.send('scene_get_properties', { properties }, Number(args.timeout_ms ?? 10000));
  },
  async scene_set_properties(args) {
    if (!Array.isArray(args.properties)) {
      return { err: 'scene_set_properties requires the property list' };
    }
    const properties = [];
    for (const prop of args.properties) {
      if (!prop || typeof prop !== 'object') {
        return { err: 'scene_set_properties property entries must be objects' };
      }
      const propertyName = typeof prop.property_name === 'string' ? prop.property_name.trim() : '';
      if (!propertyName) {
        return { err: 'scene_set_properties requires the scene property name' };
      }
      if (!Object.prototype.hasOwnProperty.call(prop, 'value')) {
        return { err: `scene_set_properties requires value for property ${propertyName}` };
      }
      properties.push({ property_name: propertyName, value: prop.value });
    }
    return bridge.send('scene_set_properties', { properties }, Number(args.timeout_ms ?? 10000));
  },
  async node_get_property_list(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { property_list: null, err: 'node_get_property_list requires the node id' };
    }
    const filters = propertyListFilters(args, 'node_get_property_list');
    if (filters.err) {
      return { property_list: null, err: filters.err };
    }
    return bridge.send('getNodePropertyList', { id, ...filters.params }, Number(args.timeout_ms ?? 10000));
  },
  async node_get_properties(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { values: null, err: 'node_get_properties requires the node id' };
    }
    if (!Array.isArray(args.properties) || args.properties.some((value) => typeof value !== 'string')) {
      return { values: null, err: 'node_get_properties requires the property list as string array' };
    }
    const properties = args.properties.map((value) => value.trim()).filter((value) => value);
    if (properties.length !== args.properties.length) {
      return { values: null, err: 'node_get_properties property names must be non-empty strings' };
    }
    return bridge.send('node_get_properties', { id, properties }, Number(args.timeout_ms ?? 10000));
  },
  async node_set_properties(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { err: 'node_set_properties requires the node id' };
    }
    if (!Array.isArray(args.properties)) {
      return { err: 'node_set_properties requires the property list' };
    }
    const properties = [];
    for (const prop of args.properties) {
      if (!prop || typeof prop !== 'object') {
        return { err: 'node_set_properties property entries must be objects' };
      }
      const propertyName = typeof prop.property_name === 'string' ? prop.property_name.trim() : '';
      if (!propertyName) {
        return { err: 'node_set_properties requires the node property name' };
      }
      if (!Object.prototype.hasOwnProperty.call(prop, 'value')) {
        return { err: `node_set_properties requires value for property ${propertyName}` };
      }
      properties.push({ property_name: propertyName, value: prop.value });
    }
    return bridge.send('node_set_properties', { id, properties }, Number(args.timeout_ms ?? 10000));
  },
  async mesh_create_shape(args) {
    const shape = typeof args.shape === 'string' ? args.shape.trim() : '';
    if (!shape) {
      return { node: null, transform: null, err: 'mesh_create_shape requires the shape type' };
    }
    const params = { shape };
    if (typeof args.parent_id === 'string' && args.parent_id.trim()) {
      params.parent_id = args.parent_id.trim();
    }
    if (typeof args.name === 'string' && args.name.trim()) {
      params.name = args.name.trim();
    }
    if (Object.prototype.hasOwnProperty.call(args, 'position')) {
      params.position = args.position;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'scale')) {
      params.scale = args.scale;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'rotation')) {
      params.rotation = args.rotation;
    }
    return bridge.send('createShapeNode', params, Number(args.timeout_ms ?? 10000));
  },
  async node_get_class(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { node_class: null, err: 'node_get_class requires the node id' };
    }
    return bridge.send('getNodeClass', { id }, Number(args.timeout_ms ?? 10000));
  },
  async node_get_local_transform(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { transform: null, err: 'node_get_local_transform requires the node id' };
    }
    return bridge.send('getNodeLocalTransform', { id }, Number(args.timeout_ms ?? 10000));
  },
  async node_set_local_transform(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { transform: null, err: 'node_set_local_transform requires the node id' };
    }
    const params = { id };
    if (Object.prototype.hasOwnProperty.call(args, 'position')) {
      params.position = args.position;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'scale')) {
      params.scale = args.scale;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'rotation')) {
      params.rotation = args.rotation;
    }
    return bridge.send('setNodeLocalTransform', params, Number(args.timeout_ms ?? 10000));
  },
  async scene_get_root_node(args) {
    return bridge.send('getSceneRootNode', {}, Number(args.timeout_ms ?? 10000));
  },
  async scene_checkpoint(args) {
    return bridge.send('sceneCheckpoint', { label: args.label }, Number(args.timeout_ms ?? 30000));
  },
  async scene_outline(args) {
    const params = {};
    for (const key of ['root', 'detail', 'format']) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        params[key] = args[key].trim();
      }
    }
    for (const key of ['depth', 'max_nodes', 'max_children']) {
      if (args[key] !== undefined && args[key] !== null) {
        params[key] = Number(args[key]);
      }
    }
    const result = await bridge.send('scene_outline', params, Number(args.timeout_ms ?? 20000));
    // The text outline reads best as it is, not as an escaped JSON string
    if (typeof result?.outline === 'string' && !result.err) {
      return new ToolTextResult(result.outline);
    }
    return result;
  },
  async node_find(args) {
    const params = {};
    for (const key of ['name', 'script', 'material', 'under']) {
      if (typeof args[key] === 'string' && args[key].trim()) {
        params[key] = args[key].trim();
      }
    }
    if (typeof args.class === 'string' && args.class.trim()) {
      params.class = [args.class.trim()];
    } else if (Array.isArray(args.class)) {
      params.class = args.class.filter((value) => typeof value === 'string' && value.trim());
    }
    if (args.limit !== undefined && args.limit !== null) {
      params.limit = Number(args.limit);
    }
    return bridge.send('node_find', params, Number(args.timeout_ms ?? 10000));
  },
  async node_get_world_bounds(args) {
    return bridge.send(
      'nodeGetWorldBounds',
      { id: args.id, include_children: args.include_children ?? true },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async asset_import_from_url(args) {
    // Download happens here in the Node worker (no renderer CORS limits);
    // the bytes are then written into the project VFS through the existing
    // asset_write_file bridge method.
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!/^https?:\/\//i.test(url)) {
      return {
        path: null,
        bytes: 0,
        content_type: null,
        err: 'asset_import_from_url requires an http(s) `url`'
      };
    }
    const destPath = typeof args.path === 'string' ? args.path.trim() : '';
    if (!destPath.startsWith('/assets/') || destPath.startsWith('/assets/@builtins')) {
      return {
        path: null,
        bytes: 0,
        content_type: null,
        err: 'asset_import_from_url `path` must be under /assets and outside /assets/@builtins'
      };
    }
    const timeoutMs = Number(args.timeout_ms ?? 60000);
    const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        return {
          path: null,
          bytes: 0,
          content_type: null,
          err: `Download failed with status ${response.status}`
        };
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) {
        return { path: null, bytes: 0, content_type: null, err: 'Downloaded file is empty' };
      }
      if (buffer.length > MAX_IMPORT_BYTES) {
        return {
          path: null,
          bytes: buffer.length,
          content_type: null,
          err: `Downloaded file exceeds the ${MAX_IMPORT_BYTES} byte import limit`
        };
      }
      const contentType = response.headers.get('content-type');
      const writeResult = await bridge.send(
        'asset_write_file',
        { path: destPath, encoding: 'binary', content: buffer.toString('base64') },
        Math.max(timeoutMs, 30000)
      );
      if (writeResult?.err) {
        return { path: null, bytes: buffer.length, content_type: contentType, err: writeResult.err };
      }
      return { path: destPath, bytes: buffer.length, content_type: contentType, err: null };
    } catch (err) {
      return { path: null, bytes: 0, content_type: null, err: String(err?.message ?? err) };
    }
  },
  async scene_restore(args) {
    return bridge.send('sceneRestore', { id: args.id }, Number(args.timeout_ms ?? 30000));
  },
  async editor_undo(args) {
    return bridge.send(
      'history_undo',
      { steps: args.steps === undefined ? 1 : Number(args.steps), include_user_edits: args.include_user_edits === true },
      120000
    );
  },
  async editor_redo(args) {
    return bridge.send(
      'history_redo',
      { steps: args.steps === undefined ? 1 : Number(args.steps), include_user_edits: args.include_user_edits === true },
      120000
    );
  },
  async editor_history(args) {
    return bridge.send('history_list', { limit: args.limit === undefined ? 20 : Number(args.limit) }, 10000);
  },
  async batch(args) {
    return runBatch(args);
  },
  async editor_run_script(args) {
    return runScript(args);
  },
  async node_duplicate(args) {
    const params = { id: typeof args.id === 'string' ? args.id.trim() : '' };
    if (args.count !== undefined) {
      params.count = Number(args.count);
    }
    if (args.offset !== undefined) {
      params.offset = args.offset;
    }
    return bridge.send('node_duplicate', params, 120000);
  },
  async editor_select(args) {
    return bridge.send(
      'editor_select',
      { ids: Array.isArray(args.ids) ? args.ids : [], mode: typeof args.mode === 'string' ? args.mode : 'set' },
      10000
    );
  },
  async editor_focus(args) {
    return bridge.send('editor_focus', { ids: Array.isArray(args.ids) ? args.ids : [] }, 15000);
  },
  async node_get_parent(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { parent_node: null, err: 'node_get_parent requires the node id' };
    }
    return bridge.send('getParentNode', { id }, Number(args.timeout_ms ?? 10000));
  },
  async node_create(args) {
    const params = {};
    if (typeof args.class === 'string' && args.class.trim()) {
      params.class = args.class.trim();
    }
    if (typeof args.name === 'string' && args.name.trim()) {
      params.name = args.name.trim();
    }
    if (typeof args.parent_id === 'string' && args.parent_id.trim()) {
      params.parent_id = args.parent_id.trim();
    }
    if (args.position !== undefined) {
      params.position = args.position;
    }
    return bridge.send('node_create', params, Number(args.timeout_ms ?? 10000));
  },
  async node_remove(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { err: 'node_remove requires the node id' };
    }
    return bridge.send('removeNode', { id }, Number(args.timeout_ms ?? 10000));
  },
  async node_set_parent(args) {
    const id = typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) {
      return { err: 'node_set_parent requires the node id' };
    }
    const parentId = typeof args.parent_id === 'string' ? args.parent_id.trim() : '';
    if (!parentId) {
      return { err: 'node_set_parent requires the parent_id' };
    }
    const transformMode =
      typeof args.transform_mode === 'string' && args.transform_mode.trim()
        ? args.transform_mode.trim()
        : 'preserve_world';
    if (!NODE_REPARENT_TRANSFORM_MODE_VALUES.includes(transformMode)) {
      return {
        err: `node_set_parent transform_mode must be one of: ${NODE_REPARENT_TRANSFORM_MODE_VALUES.join(', ')}`
      };
    }
    return bridge.send(
      'setParentNode',
      { id, parent_id: parentId, transform_mode: transformMode },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async node_get_children(args) {
    const parent = typeof args.parent === 'string' ? args.parent.trim() : '';
    if (!parent) {
      return { sub_nodes: null, err: 'node_get_children requires the parent node id' };
    }
    return bridge.send('getSubNodes', { parent }, Number(args.timeout_ms ?? 10000));
  },
  async scene_get_selected_nodes(args) {
    return bridge.send('getSelectedNodes', {}, Number(args.timeout_ms ?? 10000));
  },
  async camera_get_active(args) {
    return bridge.send('camera_get_active', {}, Number(args.timeout_ms ?? 10000));
  },
  async camera_set_active(args) {
    const cameraId = typeof args.camera_id === 'string' ? args.camera_id.trim() : '';
    if (!cameraId) {
      return {
        camera: null,
        transform: null,
        direction: null,
        view_center: null,
        err: 'camera_set_active requires camera_id'
      };
    }
    return bridge.send('camera_set_active', { camera_id: cameraId }, Number(args.timeout_ms ?? 10000));
  },
  async camera_look_at(args) {
    if (!Array.isArray(args.target) || args.target.length !== 3) {
      return {
        camera: null,
        transform: null,
        direction: null,
        view_center: null,
        err: 'camera_look_at requires target as a 3-number world-space array'
      };
    }
    const params = {
      target: args.target
    };
    if (typeof args.camera_id === 'string' && args.camera_id.trim()) {
      params.camera_id = args.camera_id.trim();
    }
    if (Array.isArray(args.position)) {
      params.position = args.position;
    }
    if (Array.isArray(args.up)) {
      params.up = args.up;
    }
    return bridge.send('camera_look_at', params, Number(args.timeout_ms ?? 10000));
  },
  async asset_import_model(args) {
    const timeoutMs = Number(args.timeout_ms ?? 600000);
    const params = {
      dest_dir: args.dest_dir,
      name: args.name,
      generate_lods: args.generate_lods,
      lod_reduction: args.lod_reduction,
      lod_min_triangles: args.lod_min_triangles,
      compress_textures: args.compress_textures,
      compress_vertices: args.compress_vertices,
      import_animations: args.import_animations,
      import_skeletons: args.import_skeletons,
      skip_unused_joint_dynamics: args.skip_unused_joint_dynamics
    };
    const url = typeof args.url === 'string' ? args.url.trim() : '';
    if (!url) {
      return bridge.send('asset_import_model', { ...params, src_path: args.src_path }, timeoutMs);
    }
    if (!/^https?:\/\//i.test(url)) {
      return { prefab_path: null, err: 'asset_import_model `url` must be http(s)' };
    }
    // Downloaded here in the Node worker (no renderer CORS limits), then handed to the renderer
    const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
    let total = 0;
    const download = async (fileUrl) => {
      const response = await fetch(fileUrl, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        throw new Error(`Download of ${fileUrl} failed with status ${response.status}`);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      total += buffer.length;
      if (total > MAX_TOTAL_BYTES) {
        throw new Error(`The model exceeds the ${MAX_TOTAL_BYTES} byte import limit`);
      }
      return buffer;
    };
    try {
      const mainName = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'model');
      const mainBuffer = await download(url);
      const files = [{ path: mainName, content: mainBuffer.toString('base64') }];
      if (/\.gltf$/i.test(mainName)) {
        const gltf = JSON.parse(mainBuffer.toString('utf8'));
        const uris = new Set();
        for (const item of [...(gltf.buffers ?? []), ...(gltf.images ?? [])]) {
          if (typeof item?.uri === 'string' && !item.uri.startsWith('data:')) {
            uris.add(item.uri);
          }
        }
        for (const uri of uris) {
          const override = args.dependency_urls?.[uri] ?? args.dependency_urls?.[decodeURIComponent(uri)];
          const buffer = await download(typeof override === 'string' ? override : new URL(uri, url).href);
          files.push({ path: decodeURIComponent(uri), content: buffer.toString('base64') });
        }
      }
      return bridge.send('asset_import_model', { ...params, files, main: mainName }, timeoutMs);
    } catch (err) {
      return { prefab_path: null, err: String(err?.message ?? err) };
    }
  },
  async node_save_prefab(args) {
    return bridge.send(
      'node_save_prefab',
      { node_id: args.node_id, path: args.path },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async physics_list_presets(args) {
    return bridge.send('physics_list_presets', {}, Number(args.timeout_ms ?? 10000));
  },
  async node_set_physics(args) {
    return bridge.send(
      'node_set_physics',
      {
        node_id: args.node_id,
        preset: args.preset,
        body: args.body,
        vehicle: args.vehicle,
        wheel: args.wheel,
        character: args.character,
        joint: args.joint,
        collider: args.collider
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async node_get_physics(args) {
    return bridge.send('node_get_physics', { node_id: args.node_id }, Number(args.timeout_ms ?? 30000));
  },
  async node_remove_physics(args) {
    return bridge.send('node_remove_physics', { node_id: args.node_id }, Number(args.timeout_ms ?? 30000));
  },
  async node_animation_list(args) {
    return bridge.send(
      'node_animation_list',
      { node_id: args.node_id, include_keyframes: !!args.include_keyframes },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async node_animation_set(args) {
    return bridge.send(
      'node_animation_set',
      {
        node_id: args.node_id,
        clip: args.clip,
        auto_play: args.auto_play,
        duration: args.duration,
        weight: args.weight,
        tracks: args.tracks
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async node_animation_delete(args) {
    return bridge.send(
      'node_animation_delete',
      { node_id: args.node_id, clip: args.clip },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async node_animation_preview(args) {
    return bridge.send(
      'node_animation_preview',
      { node_id: args.node_id, clip: args.clip, action: args.action ?? 'play' },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async foliage_get_info(args) {
    return bridge.send('foliage_get_info', { node_id: args.node_id }, Number(args.timeout_ms ?? 10000));
  },
  async foliage_set_layers(args) {
    return bridge.send(
      'foliage_set_layers',
      {
        node_id: args.node_id,
        layers: args.layers,
        chunk_size: args.chunk_size,
        mask_cell_size: args.mask_cell_size
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async foliage_scatter(args) {
    const timeout = Number(args.timeout_ms ?? 120000);
    return bridge.send('foliage_scatter', { ...args, timeout_ms: timeout }, timeout + 5000);
  },
  async foliage_erase(args) {
    return bridge.send('foliage_erase', args, Number(args.timeout_ms ?? 30000));
  },
  async foliage_paint(args) {
    const timeout = Number(args.timeout_ms ?? 120000);
    return bridge.send('foliage_paint', args, timeout);
  },
  async foliage_regenerate(args) {
    const timeout = Number(args.timeout_ms ?? 120000);
    return bridge.send('foliage_regenerate', args, timeout);
  },
  async road_create(args) {
    return bridge.send('road_create', args, Number(args.timeout_ms ?? 30000));
  },
  async road_update(args) {
    return bridge.send('road_update', args, Number(args.timeout_ms ?? 30000));
  },
  async road_get_info(args) {
    return bridge.send('road_get_info', args, Number(args.timeout_ms ?? 30000));
  },
  async road_fit_profile(args) {
    return bridge.send('road_fit_profile', args, Number(args.timeout_ms ?? 30000));
  },
  async road_apply_terrain(args) {
    const timeout = Number(args.timeout_ms ?? 120000);
    return bridge.send('road_apply_terrain', args, timeout + 5000);
  },
  async river_create(args) {
    return bridge.send('river_create', args, Number(args.timeout_ms ?? 30000));
  },
  async river_update(args) {
    return bridge.send('river_update', args, Number(args.timeout_ms ?? 30000));
  },
  async river_get_info(args) {
    return bridge.send('river_get_info', args, Number(args.timeout_ms ?? 30000));
  },
  async river_fit_profile(args) {
    return bridge.send('river_fit_profile', args, Number(args.timeout_ms ?? 60000));
  },
  async river_apply_terrain(args) {
    const timeout = Number(args.timeout_ms ?? 120000);
    return bridge.send('river_apply_terrain', args, timeout + 5000);
  },
  async river_trace(args) {
    return bridge.send('river_trace', args, Number(args.timeout_ms ?? 60000));
  },
  async terrain_find_depressions(args) {
    return bridge.send('terrain_find_depressions', args, Number(args.timeout_ms ?? 60000));
  },
  async terrain_get_info(args) {
    return bridge.send('terrain_get_info', { node_id: args.node_id }, Number(args.timeout_ms ?? 30000));
  },
  async terrain_sample_height(args) {
    return bridge.send(
      'terrain_sample_height',
      { node_id: args.node_id, points: args.points },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async nav_build(args) {
    return bridge.send(
      'nav_build',
      { node_id: args.node_id, path: args.path, force: !!args.force },
      Number(args.timeout_ms ?? 300000)
    );
  },
  async nav_query(args) {
    return bridge.send(
      'nav_query',
      {
        from: args.from,
        to: args.to,
        radius: args.radius,
        count: args.count,
        node_id: args.node_id,
        agent_radius: args.agent_radius,
        search_extent: args.search_extent,
        area_costs: args.area_costs
      },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async sdf_bake(args) {
    const timeout = Number(args.timeout_ms ?? 300000);
    return bridge.send(
      'sdf_bake',
      { paths: args.paths, node_id: args.node_id, force: !!args.force },
      timeout
    );
  },
  async gi_probe_query(args) {
    return bridge.send(
      'gi_probe_query',
      { min: args.min, max: args.max, level: args.level, limit: args.limit },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async sdf_sample(args) {
    return bridge.send('sdf_sample', { points: args.points }, Number(args.timeout_ms ?? 30000));
  },
  async water_interaction(args) {
    return bridge.send(
      'water_interaction',
      {
        node_id: args.node_id,
        enabled: args.enabled,
        properties: args.properties,
        impulses: args.impulses,
        read_row: args.read_row
      },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async editor_frame_timing(args) {
    return bridge.send(
      'editor_frame_timing',
      { frames: args.frames, warmup: args.warmup, passes: args.passes },
      Number(args.timeout_ms ?? 60000)
    );
  },
  async scene_visibility_stats(args) {
    return bridge.send('scene_visibility_stats', {}, Number(args.timeout_ms ?? 30000));
  },
  async camera_exposure_meter(args) {
    return bridge.send('camera_exposure_meter', { grey_ball: args.grey_ball }, Number(args.timeout_ms ?? 30000));
  },
  async shadow_cache_stats(args) {
    return bridge.send('shadow_cache_stats', { frames: args.frames }, Number(args.timeout_ms ?? 60000));
  },
  async sdf_debug_slice(args) {
    return bridge.send(
      'sdf_debug_slice',
      { enabled: args.enabled, height: args.height, size: args.size, center: args.center, iso_spacing: args.iso_spacing },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async sdf_stats(args) {
    return bridge.send('sdf_stats', { enabled: args.enabled }, Number(args.timeout_ms ?? 10000));
  },
  async gi_voxel_query(args) {
    return bridge.send('gi_voxel_query', { points: args.points }, Number(args.timeout_ms ?? 30000));
  },
  async gi_stats(args) {
    return bridge.send('gi_stats', { missing_only: args.missing_only }, Number(args.timeout_ms ?? 10000));
  },
  async pipeline_recorder(args) {
    return bridge.send(
      'pipeline_recorder',
      { action: args.action, tag: args.tag ?? null },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async pipeline_cache(args) {
    return bridge.send(
      'pipeline_cache',
      {
        action: args.action,
        data: args.data,
        priority: args.priority,
        manifest: args.manifest,
        scenes: args.scenes,
        files: args.files
      },
      Number(args.timeout_ms ?? 120000)
    );
  },
  async sdf_debug_view(args) {
    return bridge.send(
      'sdf_debug_view',
      { mode: args.mode, exposure: args.exposure },
      Number(args.timeout_ms ?? 10000)
    );
  },
  async sdf_query(args) {
    return bridge.send(
      'sdf_query',
      { node_id: args.node_id, points: args.points },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async terrain_generate(args) {
    const timeout = Number(args.timeout_ms ?? 120000);
    return bridge.send(
      'terrain_generate',
      {
        node_id: args.node_id,
        target: args.target,
        source: args.source,
        input: args.input ?? null,
        grass_layer: args.grass_layer,
        entry: args.entry,
        timeout_ms: timeout
      },
      timeout + 5000
    );
  },
  async terrain_set_detail_layers(args) {
    return bridge.send(
      'terrain_set_detail_layers',
      { node_id: args.node_id, layers: args.layers },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async terrain_set_grass_layers(args) {
    return bridge.send(
      'terrain_set_grass_layers',
      { node_id: args.node_id, layers: args.layers },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async terrain_remove_grass_layer(args) {
    return bridge.send(
      'terrain_remove_grass_layer',
      { node_id: args.node_id, layer: args.layer },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async model_generate_begin(args) {
    if (!args.spec || typeof args.spec !== 'object') {
      return { job_id: null, status: null, err: 'model_generate_begin requires spec' };
    }
    const destPath = typeof args.dest_path === 'string' ? args.dest_path.trim() : '';
    if (!destPath) {
      return { job_id: null, status: null, err: 'model_generate_begin requires dest_path' };
    }
    const params = {
      spec: normalizeGeneratedModelSpec(args.spec),
      dest_path: destPath
    };
    if (typeof args.name === 'string') {
      params.name = args.name;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'create_node')) {
      params.create_node = !!args.create_node;
    }
    if (Object.prototype.hasOwnProperty.call(args, 'generation_timeout_ms')) {
      params.generation_timeout_ms = Number(args.generation_timeout_ms);
    }
    return bridge.send('model_generate_begin', params, Number(args.timeout_ms ?? 10000));
  },
  async model_generate_status(args) {
    const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
    if (!jobId) {
      return { job: null, err: 'model_generate_status requires job_id' };
    }
    return bridge.send('model_generate_status', { job_id: jobId }, Number(args.timeout_ms ?? 10000));
  },
  async model_generate_cancel(args) {
    const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : '';
    if (!jobId) {
      return { job_id: null, status: null, err: 'model_generate_cancel requires job_id' };
    }
    return bridge.send('model_generate_cancel', { job_id: jobId }, Number(args.timeout_ms ?? 10000));
  },
  async scene_create(args) {
    const params = {};
    if (typeof args.path === 'string' && args.path.trim()) {
      params.path = args.path.trim();
    }
    if (Object.prototype.hasOwnProperty.call(args, 'reset_view')) {
      params.reset_view = !!args.reset_view;
    }
    return bridge.send('createScene', params, Number(args.timeout_ms ?? 30000));
  },
  async scene_open(args) {
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    if (!path) {
      return { err: 'scene_open requires path' };
    }
    const params = { path };
    if (Object.prototype.hasOwnProperty.call(args, 'reset_view')) {
      params.reset_view = !!args.reset_view;
    }
    return bridge.send('openScene', params, Number(args.timeout_ms ?? 30000));
  },
  async scene_save(args) {
    return bridge.send('saveScene', {}, Number(args.timeout_ms ?? 30000));
  },
  async editor_call(args) {
    return bridge.send(String(args.method), args.params ?? {}, Number(args.timeout_ms ?? 30000));
  },
  async editor_eval(args) {
    return bridge.send(
      'eval',
      { script: String(args.script), expression: !!args.expression },
      Number(args.timeout_ms ?? 30000)
    );
  },
  async editor_screenshot(args) {
    return bridge.send('screenshot', { mime_type: args.mime_type ?? 'image/png' }, 30000);
  },
  async scene_capture_view(args) {
    const timeoutMs = Number(args.timeout_ms ?? 60000);
    const params = { timeout_ms: timeoutMs };
    for (const key of ['position', 'target', 'up', 'fov', 'views', 'width', 'height', 'warmup_frames', 'mime_type', 'quality']) {
      if (args[key] !== undefined && args[key] !== null) {
        params[key] = args[key];
      }
    }
    if (params.views !== undefined && !Array.isArray(params.views)) {
      return { views: null, err: 'scene_capture_view views must be an array of { position, target, up, fov }' };
    }
    // The editor gives up at the timeout; the bridge waits a little longer for its answer
    return bridge.send('scene_capture_view', params, timeoutMs + 5000);
  },
  async play_start(args) {
    const timeoutMs = Number(args.timeout_ms ?? 60000);
    const settleTimeoutMs = Number(args.settle_timeout_ms ?? 30000);
    const token = crypto.randomBytes(16).toString('hex');
    bridge.beginPlaySession(token);
    const opened = await bridge.send(
      'play_open',
      {
        scene: args.scene,
        mode: args.mode,
        device: args.device,
        fixed_dt_ms: args.fixed_dt_ms,
        width: args.width,
        height: args.height,
        language: args.language,
        audible: args.audible === true,
        settle_timeout_ms: settleTimeoutMs,
        play_token: token,
        play_port: bridge.port
      },
      settleTimeoutMs + 30000
    );
    if (opened?.err) {
      bridge.endPlaySession();
      return opened;
    }
    try {
      await bridge.waitForPlayClient(timeoutMs);
    } catch (err) {
      bridge.endPlaySession();
      await bridge.send('play_close', {}, 10000).catch(() => {});
      return { settle: opened.settle ?? null, err: `${err instanceof Error ? err.message : String(err)}` };
    }
    const status = await bridge.send('play_wait_started', {}, timeoutMs, 'play');
    return {
      running: true,
      ...status,
      saved_scene: !!opened.saved_scene,
      settle: opened.settle ?? null,
      err: status?.err ?? (status?.startup_error ? `The scene failed to start: ${status.startup_error}` : null)
    };
  },
  async play_stop(args) {
    const running = !!bridge.playClient;
    bridge.endPlaySession();
    const closed = await bridge.send('play_close', {}, Number(args.timeout_ms ?? 10000));
    return { stopped: running || !!closed?.closed, err: closed?.err ?? null };
  },
  async play_status() {
    if (!bridge.playClient) {
      return { running: false, ended: bridge.playEndReason, err: null };
    }
    return { running: true, ...(await bridge.send('play_status', {}, 10000, 'play')), err: null };
  },
  async play_step(args) {
    return bridge.send(
      'play_step',
      { frames: args.frames, seconds: args.seconds, dt_ms: args.dt_ms, screenshot: !!args.screenshot },
      Number(args.timeout_ms ?? 120000),
      'play'
    );
  },
  async play_input(args) {
    return bridge.send('play_input', { events: args.events }, 10000, 'play');
  },
  async play_walk_to(args) {
    return bridge.send(
      'play_walk_to',
      {
        node: args.node,
        to: args.to,
        stop_distance: args.stop_distance,
        max_seconds: args.max_seconds,
        screenshot: !!args.screenshot
      },
      Number(args.timeout_ms ?? 120000),
      'play'
    );
  },
  async play_query(args) {
    return bridge.send('play_query', { nodes: args.nodes, properties: args.properties, ui: args.ui }, 10000, 'play');
  },
  async play_screenshot() {
    return bridge.send('play_screenshot', {}, 30000, 'play');
  },
  async play_audio_state(args) {
    return bridge.send('play_audio_state', { limit: args.limit }, 10000, 'play');
  },
  async audio_get_info(args) {
    return sendUITool('audio_get_info', args, ['path', 'find_sounds', 'threshold_db', 'min_gap']);
  },
  async audio_pack_bank(args) {
    return sendUITool('audio_pack_bank', { timeout_ms: 120000, ...args }, [
      'sources',
      'bank',
      'sample_rate',
      'gap_ms',
      'compress',
      'overwrite'
    ]);
  },
  async audio_set_compression(args) {
    return sendUITool('audio_set_compression', { timeout_ms: 120000, ...args }, [
      'paths',
      'compression',
      'quality',
      'channels'
    ]);
  },
  async play_logs(args) {
    return bridge.send('play_logs', { since: args.since, level: args.level, limit: args.limit }, 10000, 'play');
  },
  async editor_console_logs(args) {
    return bridge.send('consoleLogs', { limit: Number(args.limit ?? 100) }, 10000);
  }
};

function isToolErrorResult(result) {
  return !!(
    result &&
    typeof result === 'object' &&
    Object.prototype.hasOwnProperty.call(result, 'err') &&
    result.err
  );
}

function formatToolResultText(result) {
  if (result === undefined) {
    return '';
  }
  if (isToolErrorResult(result)) {
    return String(result.err);
  }
  return JSON.stringify(result, null, 2);
}

// Tools whose result can carry a canvas capture as data_url, returned as an image
const IMAGE_RESULT_TOOLS = new Set([
  'editor_screenshot',
  'play_step',
  'play_walk_to',
  'play_screenshot',
  'scene_capture_view',
  'ui_screenshot'
]);
// Tools that may return an image besides their result: allowed in batches and scripts, which keep
// the result and drop the image
const PREVIEW_IMAGE_TOOLS = new Set(['texture_generate', 'atlas_get']);

/** Runs a ui_* or atlas_* tool in the editor page with the arguments that were given */
function sendUITool(method, args, keys) {
  const params = {};
  for (const key of keys) {
    if (args[key] !== undefined) {
      params[key] = args[key];
    }
  }
  return bridge.send(method, params, Math.max(1000, Math.min(600000, Number(args.timeout_ms) || 30000)));
}

/** The filters of a *_get_property_list call, checked: { params } or { err } */
function propertyListFilters(args, toolName) {
  const params = {};
  if (args.names !== undefined && args.names !== null) {
    if (!Array.isArray(args.names) || args.names.some((value) => typeof value !== 'string')) {
      return { err: `${toolName} names must be an array of property names` };
    }
    params.names = args.names;
  }
  for (const key of ['group', 'query']) {
    if (args[key] !== undefined && args[key] !== null) {
      if (typeof args[key] !== 'string') {
        return { err: `${toolName} ${key} must be a string` };
      }
      if (args[key].trim()) {
        params[key] = args[key].trim();
      }
    }
  }
  if (args.compact === true) {
    params.compact = true;
  }
  return { params };
}

function buildToolResultEnvelope(name, result) {
  if (result instanceof ToolEnvelopeResult) {
    return result.envelope;
  }
  const envelope = buildToolResultEnvelopeContent(name, result);
  const schema = lookupTool(name)?.outputSchema;
  if (schema) {
    // A tool with an output schema has to return structured content unless it failed
    if (envelope.structuredContent === undefined && !envelope.isError) {
      envelope.structuredContent = {};
    }
    if (envelope.structuredContent !== undefined) {
      const mismatches = validateOutput(schema, envelope.structuredContent);
      if (mismatches.length) {
        // Clients reject a result that does not match: leave out the fields that do not, which the
        // text content still holds, and say so
        log(`Result of ${name} does not match its output schema: ${mismatches.slice(0, 5).join('; ')}`);
        const fields = new Set(mismatches.map((line) => /^\$\.([^.[:]+)/.exec(line)?.[1]).filter(Boolean));
        const kept = Object.fromEntries(Object.entries(envelope.structuredContent).filter(([key]) => !fields.has(key)));
        envelope.structuredContent = {
          ...kept,
          output_schema_mismatch: `Fields left out of the structured result, see the text result: ${[...fields].join(', ')}`
        };
      }
    }
  }
  return envelope;
}

function buildToolResultEnvelopeContent(name, result) {
  if (result instanceof ToolTextResult) {
    return {
      content: [{ type: 'text', text: result.text }],
      ...(result.isError ? { isError: true } : {})
    };
  }
  // Several images, one per entry of views
  if (IMAGE_RESULT_TOOLS.has(name) && Array.isArray(result?.views) && result.views.some((view) => typeof view?.data_url === 'string')) {
    const images = [];
    const views = result.views.map((view) => {
      const { data_url: dataUrl, ...fields } = view ?? {};
      if (typeof dataUrl === 'string') {
        const comma = dataUrl.indexOf(',');
        const mime = /^data:([^;]+);base64,/.exec(dataUrl)?.[1] || 'image/png';
        images.push({ type: 'image', data: comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl, mimeType: mime });
        return { ...fields, mime_type: mime };
      }
      return fields;
    });
    const structured = { ...result, views };
    return {
      structuredContent: structured,
      content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }, ...images],
      ...(isToolErrorResult(result) ? { isError: true } : {})
    };
  }
  // The renderer bridge snake-cases result keys, so the wire key is data_url.
  const screenshotDataUrl = result?.data_url ?? result?.dataUrl;
  if (
    (IMAGE_RESULT_TOOLS.has(name) || PREVIEW_IMAGE_TOOLS.has(name) || pluginToolByName.get(name)?.image) &&
    typeof screenshotDataUrl === 'string'
  ) {
    const comma = screenshotDataUrl.indexOf(',');
    const mime = /^data:([^;]+);base64,/.exec(screenshotDataUrl)?.[1] || 'image/png';
    const data = comma >= 0 ? screenshotDataUrl.slice(comma + 1) : screenshotDataUrl;
    const { data_url: _dataUrl, dataUrl: _legacyDataUrl, ...fields } = result;
    const structured = { ...fields, mime_type: mime };
    return {
      structuredContent: structured,
      content: [
        { type: 'text', text: JSON.stringify(structured, null, 2) },
        { type: 'image', data, mimeType: mime }
      ],
      ...(isToolErrorResult(result) ? { isError: true } : {})
    };
  }
  const envelope = {
    content: [{ type: 'text', text: formatToolResultText(result) }]
  };
  // MCP requires structured content to be an object: wrap arrays and plain values
  if (result !== undefined && result !== null) {
    envelope.structuredContent =
      typeof result === 'object' && !Array.isArray(result) ? result : { result };
  }
  if (isToolErrorResult(result)) {
    envelope.isError = true;
  }
  return envelope;
}

let stdinBuffer = Buffer.alloc(0);
let stdioResponseMode = 'jsonl';

function parseMessages() {
  while (true) {
    while (
      stdinBuffer.length > 0 &&
      (stdinBuffer[0] === 0x0d ||
        stdinBuffer[0] === 0x0a ||
        stdinBuffer[0] === 0x20 ||
        stdinBuffer[0] === 0x09)
    ) {
      stdinBuffer = stdinBuffer.slice(1);
    }
    if (stdinBuffer.length === 0) {
      return;
    }
    if (stdinBuffer[0] === 0x7b) {
      const newline = stdinBuffer.indexOf('\n');
      if (newline < 0) {
        return;
      }
      const line = stdinBuffer.slice(0, newline).toString('utf8').trim();
      stdinBuffer = stdinBuffer.slice(newline + 1);
      if (line.length > 0) {
        stdioResponseMode = 'jsonl';
        void handleIncomingRpc(JSON.parse(line), writeRpc);
      }
      continue;
    }

    const crlfMarker = stdinBuffer.indexOf('\r\n\r\n');
    const lfMarker = stdinBuffer.indexOf('\n\n');
    let marker = -1;
    let separatorLength = 0;
    if (crlfMarker >= 0 && (lfMarker < 0 || crlfMarker <= lfMarker)) {
      marker = crlfMarker;
      separatorLength = 4;
    } else if (lfMarker >= 0) {
      marker = lfMarker;
      separatorLength = 2;
    }
    if (marker < 0) {
      return;
    }
    const header = stdinBuffer.slice(0, marker).toString('utf8');
    const match = /^Content-Length:\s*(\d+)/im.exec(header);
    if (!match) {
      throw new Error('Missing Content-Length header');
    }
    const length = Number(match[1]);
    const bodyStart = marker + separatorLength;
    const bodyEnd = bodyStart + length;
    if (stdinBuffer.length < bodyEnd) {
      return;
    }
    const body = stdinBuffer.slice(bodyStart, bodyEnd).toString('utf8');
    stdinBuffer = stdinBuffer.slice(bodyEnd);
    stdioResponseMode = 'content-length';
    void handleIncomingRpc(JSON.parse(body), writeRpc);
  }
}

async function handleIncomingRpc(message, responder) {
  if (!message || typeof message !== 'object') {
    return;
  }
  if (!Object.prototype.hasOwnProperty.call(message, 'id')) {
    log(`MCP <- ${message.method ?? '<notification>'}`);
    return;
  }
  log(`MCP <- ${message.method ?? '<notification>'} #${message.id}`);
  try {
    const result = await dispatchRpc(message.method, message.params ?? {});
    responder({ jsonrpc: '2.0', id: message.id, result });
  } catch (err) {
    responder({
      jsonrpc: '2.0',
      id: message.id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err)
      }
    });
  }
}

function installStdioTransport() {
  process.stdin.on('data', (chunk) => {
    stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
    parseMessages();
  });
}

function installIpcTransport() {
  parentPort?.on('message', (message) => {
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'rpc') {
      void handleIncomingRpc(message.message, (response) => {
        parentPort?.postMessage({
          type: 'rpcResult',
          requestId: message.requestId,
          response
        });
      });
      return;
    }
    if (message.type === 'rpcNotification') {
      void handleIncomingRpc(message.message, () => {});
      return;
    }
    if (message.type === 'shutdown') {
      void bridge.close().finally(() => {
        parentPort?.postMessage({ type: 'shutdown-complete' });
      });
    }
  });
}

// Each skill is also a prompt, which clients offer as a slash command: it hands the agent the
// skill's instructions, and the task when one is given
async function listSkillPrompts() {
  const { skills } = await loadSkills();
  return {
    prompts: skills.map((skill) => ({
      name: skill.name,
      title: skill.name
        .split('-')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' '),
      description: skill.description || `The ${skill.name} skill of the Zephyr3D editor`,
      arguments: [{ name: 'task', description: 'What to do, following the skill', required: false }]
    }))
  };
}

async function getSkillPrompt(name, args) {
  const { skills } = await loadSkills();
  const skill = typeof name === 'string' ? skills.find((item) => item.name === name.trim().toLowerCase()) : null;
  if (!skill) {
    throw new Error(`Unknown prompt: ${name}. Available: ${skills.map((item) => item.name).join(', ')}`);
  }
  const task = typeof args?.task === 'string' ? args.task.trim() : '';
  const lead = task
    ? `In the Zephyr3D editor, through its MCP tools: ${task}\n\nFollow the ${skill.name} skill below.`
    : `Work in the Zephyr3D editor through its MCP tools, following the ${skill.name} skill below.`;
  return {
    description: skill.description,
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: `${lead}\n\n# Skill: ${skill.name}\n${skill.description}\n\n${skill.body}` }
      }
    ]
  };
}

async function dispatchRpc(method, params) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: {
          tools: {},
          resources: {},
          prompts: {}
        },
        serverInfo: {
          name: 'zephyr3d-editor-mcp',
          version: '0.1.0'
        },
        instructions: SERVER_INSTRUCTIONS
      };
    case 'tools/list':
      return { tools: publishedTools() };
    // Not part of MCP: the embedded assistant reads which tools only read
    // state from here, since tools/list publishes only a few tools.
    case 'zephyr/toolCatalog':
      return {
        tools: [...META_TOOLS, ...TOOLS, ...[...pluginToolByName.values()].map((entry) => entry.tool)].map((tool) => ({
          name: tool.name,
          toolset: toolsetOfTool(tool.name),
          readOnly: !!tool.annotations?.readOnlyHint,
          ...(HIDDEN_TOOLSETS.has(toolsetOfTool(tool.name)) ? { hidden: true } : {})
        }))
      };
    case 'resources/list':
      return { resources: [] };
    case 'prompts/list':
      return await listSkillPrompts();
    case 'prompts/get':
      return await getSkillPrompt(params?.name, params?.arguments ?? {});
    case 'roots/list':
      return { roots: [] };
    case 'ping':
      return {};
    case 'tools/call': {
      // Every tool stays callable by name here, published in tools/list or not.
      return await invokeTool(params.name, params.arguments ?? {});
    }
    default:
      throw new Error(`Unsupported MCP method: ${method}`);
  }
}

function writeRpc(message) {
  const json = JSON.stringify(message);
  if (message && Object.prototype.hasOwnProperty.call(message, 'id')) {
    log(`MCP -> #${message.id}${message.error ? ' error' : ' ok'}`);
  }
  if (stdioResponseMode === 'content-length') {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function log(message) {
  process.stderr.write(`${message}\n`);
}

if (IPC_TRANSPORT) {
  installIpcTransport();
} else {
  installStdioTransport();
}
