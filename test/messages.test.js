const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const messages = require('../messages');
const jwt = require('jsonwebtoken');
const { io } = require('socket.io-client');
const { once } = require('node:events');
const sign = id => jwt.sign({ id }, 'test-only', {expiresIn:'1h'});

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY,role TEXT,full_name TEXT,username TEXT,is_active INTEGER);
    CREATE TABLE classes(id INTEGER PRIMARY KEY,teacher_id INTEGER);
    CREATE TABLE class_members(class_id INTEGER,student_id INTEGER);
    CREATE TABLE direct_messages(id INTEGER PRIMARY KEY,sender_id INTEGER,recipient_id INTEGER,
      body TEXT,sent_at INTEGER,seen INTEGER DEFAULT 0,image_data BLOB);
    INSERT INTO users VALUES (1,'teacher','Cô Trinh','trinh',1),(2,'student','Minh Anh','anh',1),
      (3,'student','Nam','nam',1),(4,'teacher','Thầy An','an',1),(5,'student','Mai','mai',0);
    INSERT INTO classes VALUES(1,1),(2,1),(3,4);
    INSERT INTO class_members VALUES(1,2),(2,2),(1,3),(1,5);
  `);
  const pool = {
    async execute(sql, args = []) {
      if (sql.startsWith('CREATE TABLE')) return [];
      const statement = db.prepare(sql);
      if (sql.trim().startsWith('SELECT')) return [statement.all(...args)];
      const result = statement.run(...args);
      return [{affectedRows:result.changes,insertId:result.lastInsertRowid}];
    }
  };
  const app = express();
  const server = require('node:http').createServer(app);
  app.use(express.json());
  app.use('/api/messages', (req,res,next) => {
    req.user = jwt.verify(req.headers.authorization?.split(' ')[1], 'test-only');
    next();
  }, messages(pool, server, 'test-only'));
  return {app,db,server};
}

module.exports = fixture;

if (require.main === module) test('Tin nhắn theo lớp, phân trang và quyền riêng tư', async t => {
  const {server,db} = fixture();
  server.listen(0,'127.0.0.1');
  await require('node:events').once(server,'listening');
  t.after(() => { server.close(); db.close(); });
  const call = (id, path='', data) => fetch('http://127.0.0.1:' + server.address().port + '/api/messages' + path, {
    headers:{authorization:'Bearer ' + sign(id),'content-type':'application/json'},
    method:data ? 'POST' : 'GET', body:JSON.stringify(data)
  });
  const get = async (...args) => (await call(...args)).json();
  assert.equal((await get(1)).people.length,2);
  assert.equal((await get(2)).people.length,1);
  for (const [sender,recipient] of [[2,3],[4,2],[1,1],[5,1],[1,5]]) {
    assert.equal((await call(sender,'/'+recipient)).status,403);
    assert.equal((await call(sender,'/'+recipient,{body:'test'})).status,403);
  }
  for (const body of [' ',null,'x'.repeat(2001)]) assert.equal((await call(1,'/2',{body})).status,400);
  for (let i=1;i<=52;i++) assert.equal((await call(2,'/1',{body:'Tin '+i})).status,201);
  assert.equal((await get(1)).people[0].unread,52);
  const recent = await get(1,'/2');
  assert.equal(recent.items.length,50);
  assert.equal(recent.more,true);
  assert.equal(recent.items[0].body,'Tin 3');
  assert.equal((await get(1,'/2?before=3')).items.length,2);
  assert.equal((await get(1,'/2?after=51')).items[0].body,'Tin 52');
  assert.equal((await call(1,'/2/read',{through:51})).status,204);
  assert.equal((await get(1)).people[0].unread,1);
  assert.equal((await get(3,'/1')).items.length,0);
  const photo = await require('sharp')({create:{width:32,height:24,channels:3,background:'#30594e'}}).png().toBuffer();
  function sendImage(data) {
    const form = new FormData();
    form.append('image',new Blob([data],{type:'image/png'}),'test.png');
    form.append('body','Bài tập 📚');
    return fetch('http://127.0.0.1:' + server.address().port + '/api/messages/2/image',{
      method:'POST',body:form,headers:{authorization:'Bearer '+sign(1)}
    });
  }
  assert.equal((await sendImage('not an image')).status,415);
  const image = await sendImage(photo);
  assert.equal(image.status,201);
  const {id} = await image.json();
  const recentImage = (await get(2,'/1?after=52')).items[0];
  assert.equal(recentImage.body,'Bài tập 📚');
  assert.equal(recentImage.has_image,1);
  assert.equal(recentImage.image_data,undefined);
  const received = await call(2,'/1/image/'+id);
  assert.equal(received.headers.get('content-type'),'image/jpeg');
  assert.equal((await call(3,'/1/image/'+id)).status,404);
  db.exec('DELETE FROM class_members WHERE student_id=2');
  assert.equal((await call(2,'/1/image/'+id)).status,403);
  assert.equal((await call(2,'/1')).status,403);
  assert.equal((await call(1,'/2',{body:'test'})).status,403);
});

if (require.main === module) test('Socket.IO xác thực, gửi riêng, đồng bộ sau mất mạng và kiểm tra lại lớp', {timeout:10000}, async t => {
  const {server,db} = fixture();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const clients = [];
  t.after(() => {
    clients.forEach(c => c.disconnect());
    server.close();
    db.close();
  });
  async function connect(token, event='connect') {
    const client = io(url, {auth:{token}, transports:['websocket'], forceNew:true, reconnection:false});
    clients.push(client);
    await once(client,event);
    return client;
  }
  await connect('invalid','connect_error');
  await connect(sign(5),'connect_error');
  const [teacher, student, other] = await Promise.all([1,2,3].map(id=>connect(sign(id))));
  let unrelated = 0;
  other.on('inbox:changed', () => unrelated++);
  const send = (c,peer,body) => c.timeout(1500).emitWithAck('message:send',{peer,body});
  const notified = once(student,'inbox:changed');
  assert.equal((await send(teacher,2,'Xin chào')).id,1);
  await notified;
  assert.equal((await send(student,3,'test')).error,403);
  assert.equal((await send(student,1,'  ')).error,400);
  student.disconnect();
  await send(teacher,2,'Tin thứ hai');
  student.connect();
  await once(student,'connect');
  const res = await fetch(url+'/api/messages/1?after=1',{headers:{authorization:'Bearer '+sign(2)}});
  assert.equal((await res.json()).items[0].body,'Tin thứ hai');
  assert.equal((await send(student,1,'Em nhận được rồi')).id,3);
  db.exec('DELETE FROM class_members WHERE student_id=2');
  assert.equal((await send(student,1,'test')).error,403);
  assert.equal(unrelated,0);
});
