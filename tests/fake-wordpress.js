// Generated from literate/78-tests-wordpress.md by opensheaf-literate: edit the document, not this file.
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
