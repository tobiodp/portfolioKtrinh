const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

test('Express deployment: pages, files, API boundaries and persisted attachments', async t => {
  const root = path.join(__dirname, '..', 'public');
  const saved = new Map();
  const secret = require('node:crypto').randomBytes(32).toString('hex');
  t.mock.method(require('dotenv'), 'config', () => ({}));
  t.mock.method(require('mysql2/promise'), 'createPool', () => ({
    async execute(sql, args) {
      if (sql.includes('INSERT INTO file_storage')) {
        saved.set(args[0], {mime_type: args[1], file_data: args[2]});
        return [{}];
      }
      if (sql.includes('FROM file_storage')) return [[saved.get(args[0])].filter(Boolean)];
      throw new Error('Unexpected database query');
    }
  }));
  process.env.VERCEL = '1';
  process.env.JWT_SECRET = secret;
  const server = require('../server');
  assert.equal(server.listening, false);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = url => fetch(base + url, {redirect:'manual'});
  assert.deepEqual(require('../vercel.json').rewrites, [{source:'/', destination:'/index.html'}]);
  for (const url of ['/', '/index.html', '/classroom.html', '/pay.html?code=test']) {
    const res = await get(url);
    assert.equal(res.status, 200, url);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const file = new URL(url, base).pathname.slice(1) || 'index.html';
    assert.ok(await res.text() === fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, ''), url);
  }
  for (const file of fs.readdirSync(path.join(root, 'assets'), {recursive:true})) {
    const diskPath = path.join(root, 'assets', file);
    if (!fs.statSync(diskPath).isFile()) continue;
    const res = await get('/assets/' + file.split(path.sep).join('/'));
    assert.equal(res.status, 200, file);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(fs.readFileSync(diskPath)), file);
  }
  for (const url of ['/server.js','/seed.js','/package.json','/.env','/.git/config','/api/unknown','/uploads/missing']) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.equal((await get('/api/auth/me')).status, 401);
  assert.equal((await get('/socket.io/socket.io.js')).status, 200);
  const form = new FormData();
  form.append('file', new Blob(['test file'], {type:'text/plain'}), 'sample.txt');
  const response = await fetch(base + '/api/upload', {
    method:'POST', body:form, headers:{Authorization:'Bearer ' + jwt.sign({id:1}, secret)}
  });
  assert.equal(response.status, 200);
  const {fileUrl} = await response.json();
  assert.match(fileUrl, /^\/uploads\//);
  assert.equal(saved.size, 1);
  assert.equal(await (await get(fileUrl)).text(), 'test file');
});
