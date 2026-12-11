// Generated from literate/51-wordpress-storage.md by opensheaf-literate: edit the document, not this file.
import { base64 } from './keys.js';
import { hex, sha256, utf8 } from './crypto.js';
import { checkPath, compareText, parentOf, StorageError } from './storage.js';
import { inTurn } from './github.js';

export class WordPressError extends Error {
  constructor(message, status = 0, code = null, data = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export class OperationConflict extends WordPressError {}

export function routeUrl(api, route) {
  const q = route.indexOf('?');
  const path = q < 0 ? route : route.slice(0, q), query = q < 0 ? '' : route.slice(q + 1);
  if (api.includes('rest_route=')) return api + path + (query ? '&' + query : '');
  return api + path + (query ? '?' + query : '');
}

export class WordPress {
  constructor({ api, login = null, password = null, fetch = globalThis.fetch?.bind(globalThis) }) {
    if (!/^https?:\/\//.test(api || '')) throw new WordPressError(`not the address of the plugin's routes: ${api}`);
    this.api = api.includes('rest_route=') || api.endsWith('/') ? api : api + '/';
    Object.assign(this, { login, password, fetch });
  }

  async request(method, route, body = null, { raw = false } = {}) {
    const headers = {};
    const password = typeof this.password === 'function' ? await this.password() : this.password;
    if (this.login !== null && password) headers.Authorization = 'Basic ' + base64(utf8(`${this.login}:${password}`));
    if (body !== null) headers['Content-Type'] = 'application/json';
    let r;
    try {
      r = await this.fetch(routeUrl(this.api, route), { method, headers, cache: 'no-store',
                                                       body: body === null ? undefined : JSON.stringify(body) });
    } catch (error) {
      throw new WordPressError(`WordPress ${route}: ${error.message}`);
    }
    if (r.ok && raw) return new Uint8Array(await r.arrayBuffer());
    const text = await r.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!r.ok) {
      const message = `WordPress ${route}: ${data?.message || text.slice(0, 200) || r.status}`;
      throw new (data?.code === 'opensheaf_conflict' ? OperationConflict : WordPressError)(message, r.status, data?.code ?? null, data?.data ?? null);
    }
    return data;
  }
}

const INVENTORY = /^inventory\.json(\.[a-z0-9]+)?$/;
const VERSION = /^v[1-9][0-9]*$/;

export function writeOrder(paths, { storageRoot = 'ocfl', isObject = () => false } = {}) {
  const prefix = storageRoot ? storageRoot + '/' : '';
  const keyOf = (p) => {
    if (p === 'opensheaf.json') return [3, '', 0, p];
    if (!p.startsWith(prefix)) return [2, '', 0, p];
    const segments = p.slice(prefix.length).split('/');
    for (let k = 1; k < segments.length; k++) {
      const root = segments.slice(0, k).join('/');
      if (!isObject(prefix + root)) continue;
      const rest = segments.slice(k);
      let rank = 0;
      if (VERSION.test(rest[0]) && rest.length > 1) rank = rest.length === 2 && INVENTORY.test(rest[1]) ? 2 : 1;
      else if (rest[0] === 'extensions') rank = 3;
      else if (INVENTORY.test(rest[0])) rank = 4;
      return [1, root, rank, p];
    }
    return segments.length === 1 ? [0, '', 0, p] : [2, '', 0, p];
  };
  const keyed = paths.map((p) => [keyOf(p), p]);
  keyed.sort(([a], [b]) => a[0] - b[0] || compareText(a[1], b[1]) || a[2] - b[2] || compareText(a[3], b[3]));
  return keyed.map(([, p]) => p);
}

async function digestHex(bytes) {
  return hex(await sha256(bytes));
}

export function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

export class WordPressStorage {
  static async open(wordpress, { cache = new Map(), mirror = true } = {}) {
    const s = new WordPressStorage(wordpress, { cache });
    await s.readArchive(mirror);
    return s;
  }

  constructor(wordpress, { cache = new Map() } = {}) {
    Object.assign(this, { wordpress, cache });
    this.base = new Map();
    this.files = new Map();
    this.dirs = new Map([['', new Map()]]);
    this.reads = { cache: 0, mirror: 0, api: 0 };
    this.uploads = 0;
  }

  async readArchive(mirror) {
    const a = await this.wordpress.request('GET', 'archive');
    if (!a || !Number.isInteger(a.revision) || !Array.isArray(a.files)) {
      throw new WordPressError('WordPress archive: not the answer of the OpenSheaf plugin');
    }
    this.revision = a.revision;
    this.address = a.base ?? null;
    this.maxPiece = Number.isInteger(a.maxPiece) && a.maxPiece > 0 ? a.maxPiece : 1 << 20;
    this.maxPieces = Number.isInteger(a.maxPieces) && a.maxPieces > 0 ? a.maxPieces : 1000;
    const m = mirror === true ? this.address : mirror;
    this.mirror = m ? (m.endsWith('/') ? m : m + '/') : null;
    this.base = new Map();
    for (const f of a.files) this.base.set(checkPath(f.path), { sha256: f.sha256, size: f.size });
    this.where();
    this.files = new Map();
    this.dirs = new Map([['', new Map()]]);
    for (const [path, e] of this.base) this.put(path, { ...e });
  }

  put(path, entry) {
    this.files.set(path, entry);
    let p = path, kind = 'file';
    for (;;) {
      const parent = parentOf(p), name = p.slice(parent ? parent.length + 1 : 0);
      const fresh = !this.dirs.has(parent);
      if (fresh) this.dirs.set(parent, new Map());
      this.dirs.get(parent).set(name, kind);
      if (!fresh || parent === '') return;
      p = parent;
      kind = 'dir';
    }
  }

  drop(path) {
    this.files.delete(path);
    let p = path;
    while (p) {
      const parent = parentOf(p), entries = this.dirs.get(parent);
      entries.delete(p.slice(parent ? parent.length + 1 : 0));
      if (entries.size || parent === '') return;
      this.dirs.delete(parent);
      p = parent;
    }
  }

  async read(path) {
    checkPath(path);
    const e = this.files.get(path);
    if (!e) return null;
    if (e.bytes) return e.bytes.slice();
    return (await this.blob(e.sha256, path)).slice();
  }

  async write(path, bytes, { exclusive = false } = {}) {
    checkPath(path);
    if (exclusive && this.files.has(path)) throw new StorageError(`${path} exists already`);
    if (this.dirs.has(path)) throw new StorageError(`${path} is a folder`);
    for (let p = parentOf(path); p; p = parentOf(p)) {
      if (this.files.has(p)) throw new StorageError(`${p} is a file`);
    }
    this.put(path, { bytes: Uint8Array.from(bytes), sha256: null, size: bytes.length });
  }

  async kind(path) {
    checkPath(path, { folder: true });
    if (this.dirs.has(path)) return 'dir';
    return this.files.has(path) ? 'file' : null;
  }

  async list(path) {
    checkPath(path, { folder: true });
    const entries = this.dirs.get(path);
    if (!entries) return null;
    return [...entries].map(([name, kind]) => ({ name, kind })).sort((a, b) => compareText(a.name, b.name));
  }

  async rename(from, to) {
    checkPath(from);
    checkPath(to);
    const what = await this.kind(from);
    if (!what) throw new StorageError(`no ${from} to move`);
    if (this.dirs.has(to)) throw new StorageError(`${to} exists already`);
    if (what === 'file') {
      const e = this.files.get(from);
      this.drop(from);
      if (this.files.has(to)) this.drop(to);
      this.put(to, e);
      return;
    }
    for (const k of [...this.files.keys()]) {
      if (k.startsWith(from + '/')) {
        const e = this.files.get(k);
        this.drop(k);
        this.put(to + k.slice(from.length), e);
      }
    }
  }

  async remove(path) {
    checkPath(path);
    if (this.dirs.has(path)) throw new StorageError(`${path} is a folder that is not empty`);
    if (this.files.has(path)) this.drop(path);
  }

  async size(path) {
    const e = this.files.get(checkPath(path));
    return e ? e.size : null;
  }

  where() {
    this.held = new Map();
    for (const [path, e] of this.base) if (!this.held.has(e.sha256)) this.held.set(e.sha256, path);
  }

  async blob(digest, wanted) {
    const path = this.base.get(wanted)?.sha256 === digest ? wanted : this.held.get(digest);
    if (path === undefined) throw new WordPressError(`WordPress: no file of the archive holds ${wanted}`);
    const known = this.cache.get(digest);
    if (known) {
      this.reads.cache++;
      return known;
    }
    let bytes = null;
    if (this.mirror) {
      try {
        const r = await this.wordpress.fetch(this.mirror + encodePath(path), { cache: 'no-store', credentials: 'omit' });
        if (r.ok) {
          const got = new Uint8Array(await r.arrayBuffer());
          if ((await digestHex(got)) === digest) bytes = got;
        }
      } catch {
        bytes = null;
      }
      if (bytes) this.reads.mirror++;
    }
    if (!bytes) {
      bytes = await this.wordpress.request('GET', `file?path=${encodeURIComponent(path)}`, null, { raw: true });
      if ((await digestHex(bytes)) !== digest) throw new WordPressError(`WordPress: ${path} read is not the file listed`);
      this.reads.api++;
    }
    this.cache.set(digest, bytes);
    return bytes;
  }

  async prefetch({ maxSize = 1 << 20, skip = () => false, concurrency = 6 } = {}) {
    const todo = new Map();
    for (const [path, e] of this.base) {
      if (this.cache.has(e.sha256) || todo.has(e.sha256) || e.size > maxSize || skip(path, e.size)) continue;
      todo.set(e.sha256, path);
    }
    await inTurn([...todo], async ([digest, path]) => {
      try {
        await this.blob(digest, path);
      } catch {
        // read again, or reported, when the command needs it
      }
    }, concurrency);
    return todo.size;
  }

  async changes() {
    const changed = [], removed = [];
    for (const [path, e] of this.files) {
      if (e.bytes && e.sha256 === null) e.sha256 = await digestHex(e.bytes);
      const b = this.base.get(path);
      if (!b || b.sha256 !== e.sha256) changed.push({ path, ...e });
    }
    for (const [path, b] of this.base) if (!this.files.has(path)) removed.push({ path, ...b });
    const order = (a, b) => compareText(a.path, b.path);
    return { changed: changed.sort(order), removed: removed.sort(order) };
  }

  async storageRoot() {
    try {
      const doc = JSON.parse(new TextDecoder().decode(await this.read('opensheaf.json')));
      return typeof doc?.storageRoot === 'string' ? doc.storageRoot.replace(/\/+$/, '') : 'ocfl';
    } catch {
      return 'ocfl';
    }
  }

  async cacheHeaders(paths, storageRoot) {
    const headers = {}, ids = new Map();
    const prefix = storageRoot ? storageRoot + '/' : '';
    for (const p of paths) {
      if (!p.startsWith(prefix)) continue;
      // An object's root is at least one folder below the storage root.
      const segments = p.split('/'), first = storageRoot ? storageRoot.split('/').length + 1 : 1;
      for (let k = first; k < segments.length - 1; k++) {
        const root = segments.slice(0, k).join('/');
        if (!this.files.has(`${root}/0=ocfl_object_1.1`)) continue;
        if (!VERSION.test(segments[k])) break;
        if (!ids.has(root)) {
          let id = null;
          try {
            id = JSON.parse(new TextDecoder().decode(await this.read(`${root}/inventory.json`))).id;
          } catch {
            id = null;
          }
          ids.set(root, id);
        }
        const id = ids.get(root);
        if (typeof id === 'string' && !id.startsWith('sheaf:draft:')) headers[p] = { immutable: true };
        break;
      }
    }
    return headers;
  }

  async commit(message = null, { headers = {} } = {}) {
    const { changed, removed } = await this.changes();
    if (!changed.length && !removed.length) return null;
    const op = 'op' + hex(crypto.getRandomValues(new Uint8Array(12)));
    const storageRoot = await this.storageRoot();
    const isObject = (dir) => this.files.has(`${dir}/0=ocfl_object_1.1`);
    const order = writeOrder(changed.map((e) => e.path), { storageRoot, isObject });
    const byPath = new Map(changed.map((e) => [e.path, e]));
    for (const e of changed) if (!e.bytes) e.bytes = await this.read(e.path);
    const given = { ...(await this.cacheHeaders(order, storageRoot)) };
    for (const [p, h] of Object.entries(headers)) if (byPath.has(p)) given[p] = { ...(given[p] || {}), ...h };
    let done;
    try {
      await this.upload(op, order.map((p) => byPath.get(p)));
      done = await this.again(() => this.wordpress.request('POST', 'apply', {
        id: op, base: this.revision,
        write: changed.map((e) => ({ path: e.path, size: e.bytes.length, sha256: e.sha256 })),
        order, remove: removed.map((e) => e.path), headers: given,
      })).catch((error) => {
        if (error.code === 'opensheaf_applied' && Number.isInteger(error.data?.revision)) return { revision: error.data.revision };
        throw error;
      });
    } catch (error) {
      await this.wordpress.request('DELETE', `upload/${op}`).catch(() => null);
      throw error;
    }
    for (const e of changed) this.cache.set(e.sha256, e.bytes);
    this.revision = done.revision;
    this.base = new Map([...this.files].map(([path, e]) => [path, { sha256: e.sha256, size: e.size }]));
    this.where();
    for (const e of this.files.values()) delete e.bytes;
    return { revision: done.revision, changed: changed.length, removed: removed.length };
  }

  // A request sent again, twice at most, when its answer never came or a
  // proxy cut it.
  async again(send, waits = this.waits ?? [1000, 3000]) {
    for (let k = 0; ; k++) {
      try {
        return await send();
      } catch (error) {
        const lost = error instanceof WordPressError && [0, 502, 503, 504].includes(error.status);
        if (!lost || k >= waits.length) throw error;
        await new Promise((resolve) => setTimeout(resolve, waits[k]));
      }
    }
  }

  async upload(op, entries) {
    let pieces = [], room = this.maxPiece;
    const send = async () => {
      if (!pieces.length) return;
      const body = { op, pieces };
      await this.again(() => this.wordpress.request('POST', 'upload', body));
      this.uploads++;
      pieces = [];
      room = this.maxPiece;
    };
    for (const e of entries) {
      let offset = 0;
      do {
        if (room <= 0 || pieces.length >= this.maxPieces || (room < this.maxPiece && e.bytes.length - offset > room)) await send();
        const end = Math.min(e.bytes.length, offset + room);
        pieces.push({ path: e.path, offset, data: base64(e.bytes.subarray(offset, end)) });
        room -= end - offset;
        offset = end;
      } while (offset < e.bytes.length);
    }
    await send();
  }
}

export async function oneOperation(wordpress, run, { cache = new Map(), mirror = true, attempts = 3, prepare = null } = {}) {
  for (let k = 1; ; k++) {
    const storage = await WordPressStorage.open(wordpress, { cache, mirror });
    if (prepare) await prepare(storage);
    const { message, ...rest } = await run(storage);
    if (message === null || message === undefined) return { ...rest, commit: null, storage };
    try {
      return { ...rest, commit: await storage.commit(message), storage, attempts: k };
    } catch (error) {
      if (!(error instanceof OperationConflict) || k >= attempts) throw error;
    }
  }
}
