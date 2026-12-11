Tests: WordPress
================

The tests of chapter [51](51-wordpress-storage.md), in
`tests/wordpress.test.js`, against a **double of the plugin**
(`tests/fake-wordpress.js`): the routes of
[opensheaf/wordpress](https://github.com/opensheaf/wordpress) in the
process, with the checks the plugin makes of an operation (each file
staged whole with its digest, the order giving each file once, the
revision it was computed on) and a record of the order in which files
appeared. The plugin's own tests run this storage against the plugin in
WordPress Playground; the same requests on a disk, on GitHub and on
WordPress are compared in chapter [76](76-tests-github.md).

    // in tests/wordpress.test.js:
    import { test } from 'node:test';
    import assert from 'node:assert/strict';
    import { fakeWordPress } from './fake-wordpress.js';
    import { WordPress, WordPressStorage, WordPressError, OperationConflict, oneOperation, writeOrder, routeUrl } from '../core/wordpress.js';
    import { MemoryStorage, StorageError } from '../core/storage.js';
    import { utf8 } from '../core/crypto.js';

    const text = (bytes) => new TextDecoder().decode(bytes);

    function client(w, password = w.password) {
      return new WordPress({ api: w.api, login: 'manager', password, fetch: w.fetch });
    }

    <<tests of the storage over WordPress>>

The double
----------

A site at `https://site.example/`, its plugin's routes under
`/wp-json/opensheaf/v1/`, and the archive served at `/archive/`. The
files are a map; `moves` records each file as it appears, and each file
removed, in order; `headers` the headers given. `serve` may be replaced to
make the mirror serve something else. `bump()` changes the archive as
another page would.

    // in tests/fake-wordpress.js:
    import { createHash } from 'node:crypto';

    const SITE = 'https://site.example';

    export function fakeWordPress(files = {}, { maxPiece = 1 << 20, maxPieces = 1000 } = {}) {
      const w = {
        api: `${SITE}/wp-json/opensheaf/v1/`,
        address: `${SITE}/archive/`,
        password: 'abcd efgh ijkl mnop qrst uvwx',
        files: new Map(),
        revision: 0,
        staged: new Map(),
        moves: [],
        headers: {},
        calls: [],
        maxPiece,
        maxPieces,
        serve: null,
        applied: new Map(),
        // Troubles to come, in order: { route, lose } loses the answer of a
        // request carried out; { route, status } answers it with a proxy's
        // error, not carried out.
        trouble: [],
      };
      for (const [p, t] of Object.entries(files)) w.files.set(p, typeof t === 'string' ? new TextEncoder().encode(t) : t);
      const sha = (b) => createHash('sha256').update(b).digest('hex');
      const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      const fail = (status, code, message) => json(status, { code, message, data: { status } });

      w.bump = (changes = {}) => {
        for (const [p, t] of Object.entries(changes)) w.files.set(p, new TextEncoder().encode(t));
        w.revision++;
      };

      function apply(op) {
        if (w.applied.has(op.id)) {
          return json(409, { code: 'opensheaf_applied', message: 'applied already', data: { status: 409, revision: w.applied.get(op.id) } });
        }
        if (op.base !== w.revision) return fail(409, 'opensheaf_conflict', 'the archive has changed');
        const staged = w.staged.get(op.id) || new Map();
        const paths = op.write.map((f) => f.path);
        if (new Set(op.order).size !== op.order.length || op.order.length !== paths.length || op.order.some((p) => !paths.includes(p))) {
          return fail(400, 'opensheaf_bad_operation', 'order must give each file written once');
        }
        for (const f of op.write) {
          const b = staged.get(f.path);
          if (!b || b.length !== f.size || sha(b) !== f.sha256) return fail(409, 'opensheaf_not_staged', `not staged whole: ${f.path}`);
        }
        for (const p of op.order) {
          w.files.set(p, staged.get(p));
          w.moves.push(['write', p]);
        }
        for (const p of op.remove) {
          w.files.delete(p);
          w.moves.push(['remove', p]);
        }
        for (const p of paths) delete w.headers[p];
        Object.assign(w.headers, op.headers || {});
        w.staged.delete(op.id);
        w.revision++;
        w.applied.set(op.id, w.revision);
        return json(200, { revision: w.revision, written: paths.length, removed: op.remove.length });
      }

      w.fetch = async (url, init = {}) => {
        const u = new URL(url), method = init.method || 'GET';
        w.calls.push({ method, url });
        if (u.origin !== SITE) throw new TypeError(`no network in the tests: ${url}`);
        if (u.pathname.startsWith('/archive/')) {
          if (w.serve) return w.serve(u);
          const p = u.pathname.slice('/archive/'.length).split('/').map(decodeURIComponent).join('/');
          return w.files.has(p) ? new Response(w.files.get(p)) : new Response('not found', { status: 404 });
        }
        const route = u.pathname.startsWith('/wp-json/opensheaf/v1/') ? u.pathname.slice('/wp-json/opensheaf/v1/'.length)
          : (u.searchParams.get('rest_route') || '').replace(/^\/opensheaf\/v1\//, '');
        const auth = init.headers?.Authorization;
        if (auth !== 'Basic ' + Buffer.from(`manager:${w.password}`).toString('base64')) return fail(401, 'rest_not_logged_in', 'not logged in');
        const body = init.body ? JSON.parse(init.body) : null;
        const t = w.trouble[0];
        if (t && t.route === route) {
          w.trouble.shift();
          if (t.status) return fail(t.status, 'proxy', 'a proxy cut the request');
          await answer(method, route, u, body);
          throw new TypeError('the answer was lost on the way');
        }
        return answer(method, route, u, body);
      };

      async function answer(method, route, u, body) {
        if (method === 'GET' && route === 'archive') {
          const list = [...w.files.keys()].sort().map((path) => ({ path, size: w.files.get(path).length, sha256: sha(w.files.get(path)) }));
          return json(200, { revision: w.revision, base: w.address, storageRoot: 'ocfl', maxPiece: w.maxPiece, maxPieces: w.maxPieces, files: list });
        }
        if (method === 'GET' && route === 'file') {
          const p = u.searchParams.get('path');
          return w.files.has(p) ? new Response(w.files.get(p)) : fail(404, 'opensheaf_not_found', 'no such file');
        }
        if (method === 'POST' && route === 'upload') {
          const staged = w.staged.get(body.op) || new Map();
          w.staged.set(body.op, staged);
          let size = 0;
          for (const piece of body.pieces) {
            const b = Buffer.from(piece.data, 'base64');
            size += b.length;
            const have = staged.get(piece.path) || new Uint8Array();
            if (piece.offset !== 0 && piece.offset !== have.length) return fail(409, 'opensheaf_offset', 'a piece out of place');
            const all = new Uint8Array((piece.offset === 0 ? 0 : have.length) + b.length);
            if (piece.offset) all.set(have);
            all.set(b, piece.offset);
            staged.set(piece.path, all);
          }
          if (size > w.maxPiece) return fail(413, 'too_large', 'a request larger than the site takes');
          if (body.pieces.length > w.maxPieces) return fail(413, 'opensheaf_too_large', 'too many pieces in one request');
          return json(200, { sizes: {} });
        }
        if (method === 'DELETE' && route.startsWith('upload/')) {
          w.staged.delete(route.slice('upload/'.length));
          return json(200, { discarded: true });
        }
        if (method === 'POST' && route === 'apply') return apply(body);
        return fail(404, 'rest_no_route', `no route ${method} ${route}`);
      }
      return w;
    }

The storage over WordPress
--------------------------

The six methods, as the storage in memory does them.

    // in tests of the storage over WordPress:
    test('a storage over WordPress reads the archive and behaves as the storage in memory', async () => {
      const files = { 'README.md': 'An archive.\n', 'ocfl/0=ocfl_1.1': 'ocfl_1.1\n', 'ocfl/jane/a/inventory.json': '{}\n' };
      const w = fakeWordPress(files);
      const s = await WordPressStorage.open(client(w));
      const m = new MemoryStorage();
      for (const [p, t] of Object.entries(files)) await m.write(p, utf8(t));
      for (const st of [s, m]) {
        assert.equal(text(await st.read('README.md')), 'An archive.\n');
        assert.equal(await st.read('nothing'), null);
        assert.equal(await st.kind(''), 'dir');
        assert.equal(await st.kind('ocfl/jane'), 'dir');
        assert.deepEqual(await st.list('ocfl'), [{ name: '0=ocfl_1.1', kind: 'file' }, { name: 'jane', kind: 'dir' }]);
        await st.write('stage/v1/content/a.txt', utf8('a'));
        await st.write('stage/v1/content/b.txt', utf8('b'));
        await assert.rejects(st.write('stage/v1/content/a.txt', utf8('again'), { exclusive: true }), StorageError);
        await assert.rejects(st.write('stage/v1', utf8('x')), StorageError);
        await assert.rejects(st.write('README.md/x', utf8('x')), StorageError);
        await st.rename('stage/v1', 'ocfl/jane/a/v1');
        assert.equal(await st.kind('stage'), null);
        await assert.rejects(st.rename('README.md', 'ocfl/jane'), StorageError);
        await assert.rejects(st.remove('ocfl/jane/a/v1'), StorageError);
        await st.remove('ocfl/jane/a/v1/content/b.txt');
        await st.rename('ocfl/jane/a/v1/content/a.txt', 'README.md');
        assert.equal(text(await st.read('README.md')), 'a');
        assert.equal(await st.kind('ocfl/jane/a/v1'), null);
      }
      assert.deepEqual(await s.list(''), await m.list(''));
    });

Reads: from the mirror when it serves the file listed, through the
route when it serves something else (an older copy in a cache), and
from the cache the second time. A wrong password is WordPress's refusal.

    // in tests of the storage over WordPress:
    test('reads are checked against their digests, whichever way they come', async () => {
      const w = fakeWordPress({ 'opensheaf.json': '{"storageRoot":"ocfl/"}\n', 'a.txt': 'a' });
      const cache = new Map();
      let s = await WordPressStorage.open(client(w), { cache });
      assert.equal(text(await s.read('a.txt')), 'a');
      assert.deepEqual(s.reads, { cache: 0, mirror: 1, api: 0 });
      w.serve = () => new Response('an older a');
      s = await WordPressStorage.open(client(w), { cache: new Map() });
      assert.equal(text(await s.read('a.txt')), 'a');
      assert.deepEqual(s.reads, { cache: 0, mirror: 0, api: 1 });
      s = await WordPressStorage.open(client(w), { cache });
      assert.equal(text(await s.read('a.txt')), 'a');
      assert.deepEqual(s.reads, { cache: 1, mirror: 0, api: 0 });
      s = await WordPressStorage.open(client(w), { cache: new Map() });
      w.serve = null;
      assert.equal(await s.prefetch({ skip: (p) => p === 'opensheaf.json' }), 1);
      assert.equal(text(await s.read('a.txt')), 'a');
      assert.deepEqual(s.reads, { cache: 1, mirror: 1, api: 0 });
      await assert.rejects(WordPressStorage.open(client(w, 'wrong')), (e) => e instanceof WordPressError && e.status === 401);
      assert.equal(routeUrl('https://s.example/?rest_route=/opensheaf/v1/', 'file?path=a'), 'https://s.example/?rest_route=/opensheaf/v1/file&path=a');
      assert.equal(routeUrl('https://s.example/wp-json/opensheaf/v1/', 'file?path=a'), 'https://s.example/wp-json/opensheaf/v1/file?path=a');
    });

The order of writing: the top of the storage root, then object by object
its marker, the content of the new version, its inventory, the
signatures, the root inventory; then the other files; the discovery
document last. Python's order within each.

    // in tests of the storage over WordPress:
    test('the order of writing', () => {
      const objects = new Set(['ocfl/jane/paper', 'ocfl/jane/jane']);
      const paths = [
        'opensheaf.json', 'index.html', 'papers/paper/index.html', 'ocfl/0=ocfl_1.1', 'ocfl/sha512/ab.json',
        'ocfl/jane/paper/inventory.json.sha512', 'ocfl/jane/paper/inventory.json',
        'ocfl/jane/paper/extensions/opensheaf-witnesses/v2/signature-x.json',
        'ocfl/jane/paper/v2/inventory.json', 'ocfl/jane/paper/v2/inventory.json.sha512',
        'ocfl/jane/paper/v2/content/paper.pdf', 'ocfl/jane/paper/v2/content/object.json',
        'ocfl/jane/paper/0=ocfl_object_1.1', 'ocfl/jane/jane/v1/content/keys.json',
        'ocfl/jane/paper/v2/content/v1/inventory.json',
      ];
      assert.deepEqual(writeOrder(paths, { storageRoot: 'ocfl', isObject: (d) => objects.has(d) }), [
        'ocfl/0=ocfl_1.1',
        'ocfl/jane/jane/v1/content/keys.json',
        'ocfl/jane/paper/0=ocfl_object_1.1',
        'ocfl/jane/paper/v2/content/object.json', 'ocfl/jane/paper/v2/content/paper.pdf',
        'ocfl/jane/paper/v2/content/v1/inventory.json',
        'ocfl/jane/paper/v2/inventory.json', 'ocfl/jane/paper/v2/inventory.json.sha512',
        'ocfl/jane/paper/extensions/opensheaf-witnesses/v2/signature-x.json',
        'ocfl/jane/paper/inventory.json', 'ocfl/jane/paper/inventory.json.sha512',
        'index.html', 'ocfl/sha512/ab.json', 'papers/paper/index.html',
        'opensheaf.json',
      ]);
    });

One command, one operation: the files appear in that order, removals
last; a large file goes in pieces, small ones several to a request; the
files of a sealed object's versions are marked immutable, a draft's not;
a file moved is sent again; nothing changed, nothing sent.

    // in tests of the storage over WordPress:
    test('the changes of a command are one operation, in the order of writing', async () => {
      const w = fakeWordPress({
        'opensheaf.json': '{"storageRoot":"ocfl/"}\n', 'old.txt': 'old', 'moved.txt': 'moved',
        'ocfl/0=ocfl_1.1': 'ocfl_1.1\n',
        'ocfl/jane/paper/0=ocfl_object_1.1': 'ocfl_object_1.1\n',
        'ocfl/jane/paper/inventory.json': '{"id":"sheaf:paper:jane","head":"v1"}',
        'ocfl/draft/d/0=ocfl_object_1.1': 'ocfl_object_1.1\n',
        'ocfl/draft/d/inventory.json': '{"id":"sheaf:draft:d","head":"v1"}',
      }, { maxPiece: 1000 });
      const s = await WordPressStorage.open(client(w));
      const big = new Uint8Array(2500).map((_, k) => k % 251);
      await s.write('.stage/v2/content/paper.pdf', big);
      await s.write('.stage/v2/content/object.json', utf8('{}'));
      await s.write('.stage/v2/inventory.json', utf8('{"id":"sheaf:paper:jane","head":"v2"}'));
      await s.rename('.stage/v2', 'ocfl/jane/paper/v2');
      await s.write('ocfl/jane/paper/inventory.json', utf8('{"id":"sheaf:paper:jane","head":"v2"}'));
      await s.write('ocfl/jane/paper/extensions/opensheaf-witnesses/v2/signature-k.json', utf8('{}'));
      await s.write('ocfl/draft/d/v2/content/notes.txt', utf8('notes'));
      await s.write('opensheaf.json', utf8('{"storageRoot":"ocfl/","v":2}\n'));
      await s.write('papers/paper/index.html', utf8('<p>paper</p>'));
      await s.rename('moved.txt', 'here.txt');
      await s.remove('old.txt');
      const done = await s.commit('A version', { headers: { 'papers/paper/index.html': { link: '<https://e.org/x>; rel="cite-as"' } } });
      assert.deepEqual(done, { revision: 1, changed: 9, removed: 2 });
      assert.deepEqual(w.moves, [
        ['write', 'ocfl/draft/d/v2/content/notes.txt'],
        ['write', 'ocfl/jane/paper/v2/content/object.json'],
        ['write', 'ocfl/jane/paper/v2/content/paper.pdf'],
        ['write', 'ocfl/jane/paper/v2/inventory.json'],
        ['write', 'ocfl/jane/paper/extensions/opensheaf-witnesses/v2/signature-k.json'],
        ['write', 'ocfl/jane/paper/inventory.json'],
        ['write', 'here.txt'],
        ['write', 'papers/paper/index.html'],
        ['write', 'opensheaf.json'],
        ['remove', 'moved.txt'],
        ['remove', 'old.txt'],
      ]);
      assert.deepEqual(w.files.get('ocfl/jane/paper/v2/content/paper.pdf'), big);
      assert.equal(text(w.files.get('here.txt')), 'moved');
      assert.equal(s.uploads, 4);
      assert.deepEqual(w.headers, {
        'ocfl/jane/paper/v2/content/object.json': { immutable: true },
        'ocfl/jane/paper/v2/content/paper.pdf': { immutable: true },
        'ocfl/jane/paper/v2/inventory.json': { immutable: true },
        'papers/paper/index.html': { link: '<https://e.org/x>; rel="cite-as"' },
      });
      assert.equal(await s.commit('nothing'), null);
      assert.equal(await s.size('ocfl/jane/paper/v2/content/paper.pdf'), 2500);
      await s.write('here.txt', utf8('moved'));
      assert.equal(await s.commit('the same bytes'), null);
    });

Two pages, one archive: the second to send its operation finds the
revision moved and is refused, its staged files dropped; `oneOperation`
runs its command again on the new state.

    // in tests of the storage over WordPress:
    test('an archive changed meanwhile: the operation is refused, and the command run again', async () => {
      const w = fakeWordPress({ 'opensheaf.json': '{}\n' });
      const s = await WordPressStorage.open(client(w));
      await s.write('a.txt', utf8('a'));
      w.bump({ 'b.txt': 'b' });
      await assert.rejects(s.commit('a'), OperationConflict);
      assert.equal(w.staged.size, 0);
      let runs = 0;
      const done = await oneOperation(client(w), async (st) => {
        runs++;
        if (runs === 1) w.bump({ 'c.txt': 'c' });
        await st.write('a.txt', utf8(`a after ${(await st.list('')).length} entries`));
        return { message: 'a', seen: await st.kind('c.txt') };
      });
      assert.equal(runs, 2);
      assert.equal(done.attempts, 2);
      assert.equal(done.seen, 'file');
      assert.equal(text(w.files.get('a.txt')), 'a after 3 entries');
      const nothing = await oneOperation(client(w), async () => ({ message: null }));
      assert.equal(nothing.commit, null);
    });

Many small files: a request ends at the pieces the site takes, not only at
its bytes (empty files take none).

    // in tests of the storage over WordPress:
    test('many small files: requests of maxPieces pieces at most', async () => {
      const w = fakeWordPress({ 'opensheaf.json': '{}\n' }, { maxPieces: 10 });
      const s = await WordPressStorage.open(client(w));
      for (let k = 0; k < 25; k++) await s.write(`m/${k}`, new Uint8Array(k % 2 ? 1 : 0));
      const done = await s.commit('many');
      assert.equal(done.changed, 25);
      assert.equal(s.uploads, 3);
      assert.equal(w.files.get('m/24').length, 0);
    });

A failure on the way drops what was staged, an upload's as well as the
operation's; an answer lost, or cut by a proxy, is asked again, and an
operation applied whose answer was lost is taken as done, at the revision
it made: never applied twice, never reported as failed.

    // in tests of the storage over WordPress:
    test('failures on the way: staged files dropped, lost answers asked again', async () => {
      const w = fakeWordPress({ 'opensheaf.json': '{}\n' });
      const s = await WordPressStorage.open(client(w));
      s.waits = [0, 0];
      await s.write('a.txt', utf8('a'));
      w.trouble = [{ route: 'upload', status: 500 }];
      await assert.rejects(s.commit('a'), (e) => e.status === 500);
      assert.equal(w.staged.size, 0, 'dropped after a failed upload');

      w.trouble = [{ route: 'upload', status: 504 }, { route: 'apply', lose: true }];
      const done = await s.commit('a');
      assert.equal(done.revision, 1);
      assert.equal(w.revision, 1, 'applied once');
      assert.equal(text(w.files.get('a.txt')), 'a');

      await s.write('b.txt', utf8('b'));
      w.trouble = [{ route: 'apply', status: 503 }, { route: 'apply', status: 503 }, { route: 'apply', status: 503 }];
      await assert.rejects(s.commit('b'), (e) => e.status === 503);
      assert.equal(w.revision, 1);
      assert.equal(w.staged.size, 0);
    });
