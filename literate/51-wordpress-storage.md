A storage over WordPress
========================

An archive can also be kept on a researcher's own WordPress site, by the
plugin of [opensheaf/wordpress](https://github.com/opensheaf/wordpress),
designed in the working paper `drafts/wordpress.md` of the specification's
repository. The plugin keeps the archive in a folder outside the site's
web root, serves it at the archive's base URL, and takes changes through
routes of WordPress's REST API. It signs nothing and computes nothing of
the format: the Manager carries each command out in the page, as it does
for an archive on GitHub, signs with the owner's keys, which never reach
the site, and sends the result. This chapter is the storage it does that
through (chapter [20](20-storage.md)). The module is `core/wordpress.js`;
like everything in `core/`, it needs only `fetch`, WebCrypto and
`Uint8Array`.

    // in core/wordpress.js:
    import { base64 } from './keys.js';
    import { hex, sha256, utf8 } from './crypto.js';
    import { checkPath, compareText, parentOf, StorageError } from './storage.js';
    import { inTurn } from './github.js';

    <<the routes of the plugin>>

    <<the order of writing>>

    <<the storage of a WordPress site>>

    <<one command, one operation>>

The design
----------

The storage is an **overlay**, as the storage over GitHub is (chapter
[47](47-github-storage.md)), and for the same reasons: a command reads many
small files and writes a few dozen, and must change the archive whole or
not at all.

- **At opening**, it asks the plugin for the archive: every file with its
  size and SHA-256 digest, and the archive's **revision**, a counter the
  plugin raises with every change. That answers `kind` and `list` for the
  whole archive.
- **Reads** take a file by its digest, once, from a cache that storages may
  share; else from the archive's own address, where the plugin serves it
  (the **mirror**), taken only if its digest is the one listed, since a
  cache or a CDN may hold an older copy; else through the plugin's route.
- **Writes, renames and removals** change only the overlay.
- **The commit** sends what changed as one **operation**. The files
  written are uploaded first, in pieces small enough for the site's
  limits, into a staging folder of the operation; then the operation
  itself: each file with its size and digest, the **order** in which they
  are to appear, the files to remove, and the revision it was computed on.
  The plugin checks it whole, refuses it if the revision has moved
  (another page wrote meanwhile; the command is then run again on the new
  state, as on GitHub), and moves the files into place in that order,
  the removals last.

What the plugin cannot do that GitHub does is make all the changes appear
at one instant: on a disk, each file appears with its own rename. The
order makes that safe (below).

The routes of the plugin
------------------------

The plugin's routes are under `/wp-json/opensheaf/v1/`, or, on a site
with plain permalinks, under `/?rest_route=/opensheaf/v1/`; `api` is either.
The Manager writes as a user of its own, with an application password
(WordPress's own way for programs; the plugin accepts the Manager's on
its routes only), sent as HTTP Basic authentication; `password` may be a
function, so that a page can keep it elsewhere. A refusal carries
WordPress's code and message, and what else the plugin said (`data`: the
revision at which an operation was applied, when it is sent again). An
answer that never came has status 0.

    // in the routes of the plugin:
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

The order of writing
--------------------

A reader may come at any moment, between two renames. The files of an
operation are therefore moved in an order that never shows a reader an
archive referring to files that are not there yet, nor a version without
its signatures (`drafts/wordpress.md`, section 3, after the deployment
paper, section 3):

0. the files at the top of the storage root, which declare it
   (`0=ocfl_1.1`, its layout), for a new archive;
1. object by object: its own marker (`0=ocfl_object_1.1`), the content of
   each new version, then the version's inventory and its checksum file,
   then the witness folder (signatures, section 7.2), and last the
   object's root inventory and its checksum file, which make the new
   version the head;
2. every other file: the indexes of the storage root, the owner
   catalogues' pages, the website;
3. last, the discovery document, `opensheaf.json`.

Within each, paths are in Python's order. An object's root is a folder
holding `0=ocfl_object_1.1` (`isObject` says which); the files of one
object come together, so that the plugin moves a new object, or a new
version, in one rename of its folder.

    // in the order of writing:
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

The storage of a WordPress site
-------------------------------

A storage opened on a site's archive. `cache` is a map of file contents by
their SHA-256 digests in hexadecimal, which the caller may share;
`mirror` is the archive's own address (by default the one the plugin
gives, `true`), or `null` to read through the routes only.

    // in the storage of a WordPress site:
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

The index of folders, as in the storage over GitHub: a folder exists
while it holds something.

    // in the storage of a WordPress site:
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

### The six methods

As the storage in memory does them (chapter [20](20-storage.md)); the
plugin lists no symbolic link, so there is no `'link'` here. And a
seventh, `size`, as the storage over GitHub has.

    // in the storage of a WordPress site:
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

### Reading

From the cache, else the mirror (taken only with the digest listed), else
the plugin's route; every file read is checked against its digest. A file
moved in the overlay is read from where the site holds it: a path of the
archive as listed with that digest (`held`).

    // in the storage of a WordPress site:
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

Prefetch, as the storage over GitHub has it (chapter
[47](47-github-storage.md)): every file of the archive up to `maxSize`
bytes that the cache lacks, a few at a time, before the command, which
reads one file after the other; `skip(path, size)` leaves some out. A file
that cannot be read now is left to the command.

    // in the storage of a WordPress site:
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

### What a command changed

The files whose digest differs from the one listed, or that are new, and
the files removed. A file written with the bytes it had is no change. A
file moved is a change of its path, whose bytes must be sent again: the
plugin has no store of contents by digest.

    // in the storage of a WordPress site:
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

### Caching

The plugin sends long caching headers only for the files a writer marks
`immutable`: the files of the version folders of sealed objects, which
never change (section 4.1), and not those of drafts, which may be
rewritten (section 10.1). An object is a draft when its root inventory's
`id` is `sheaf:draft:...`; one whose inventory cannot be read is not
marked. The discovery document writes the storage root with a final
slash (`ocfl/`, as the schema requires); it is taken here without it, as
`writeOrder` and the prefixes below expect.

    // in the storage of a WordPress site:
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

### The commit

The files changed are uploaded, a few pieces per request, each request at
most `maxPiece` bytes of files and `maxPieces` pieces (the plugin says how
much the site takes), a large file in several pieces; then the operation.
A refusal because the revision has moved is an `OperationConflict`: the
files staged for it are dropped, and the command must be run again. Any
other failure, of an upload or of the operation, drops them too, so that
they do not stay staged on the site for a day. Nothing changed, nothing is
sent: the result is then `null`.

A request whose answer never came, or that a proxy cut (502, 503 busy,
504), is sent again, twice at most: the plugin takes a piece sent again as
done, and an operation sent again either is applied then or answers that
it was applied already, with the revision it made, which is its result.
The person never deposits twice for an answer lost on the way. The `message` is that of a
commit on GitHub, which a WordPress archive does not keep; it is taken so
that the same command runs on either storage. `headers` gives the plugin
further headers for some files (`link`, for Signposting).

    // in the storage of a WordPress site:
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

A file starts a new request when it does not fit in what is left of the
current one, unless the request is empty: so a small file is never split,
and a large one is split only into pieces of `maxPiece` bytes. A request
also ends at `maxPieces` pieces, which many small files (the markers and
sidecars of OCFL, some of them empty) reach before any size.

One command, one operation
--------------------------

A command run on a fresh storage of the site and committed; if the
archive changed meanwhile, run again from the start on the new state, up
to `attempts` times, as `oneCommit` does for GitHub. `run(storage)` gives
the message (or `null` for nothing to write) and anything else it wants
returned.

    // in one command, one operation:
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
