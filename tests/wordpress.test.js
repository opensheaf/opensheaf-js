// Generated from literate/78-tests-wordpress.md by opensheaf-literate: edit the document, not this file.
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

test('many small files: requests of maxPieces pieces at most', async () => {
  const w = fakeWordPress({ 'opensheaf.json': '{}\n' }, { maxPieces: 10 });
  const s = await WordPressStorage.open(client(w));
  for (let k = 0; k < 25; k++) await s.write(`m/${k}`, new Uint8Array(k % 2 ? 1 : 0));
  const done = await s.commit('many');
  assert.equal(done.changed, 25);
  assert.equal(s.uploads, 3);
  assert.equal(w.files.get('m/24').length, 0);
});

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
