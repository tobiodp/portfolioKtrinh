const express = require('express');
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const multer = require('multer');
const uploadImage = multer({
  storage: multer.memoryStorage(),
  limits: { files:1, fileSize:10 * 1024 * 1024, fields:1, fieldSize:8192 }
}).single('image');

const schema = `CREATE TABLE IF NOT EXISTS direct_messages (
  id SERIAL PRIMARY KEY,
  sender_id INT NOT NULL,
  recipient_id INT NOT NULL,
  body VARCHAR(2000) NOT NULL,
  image_data BYTEA NULL,
  sent_at BIGINT NOT NULL,
  seen SMALLINT NOT NULL DEFAULT 0
)`;

// Resolve both roles from active accounts and current class membership.
const contacts = `SELECT DISTINCT peer.id, peer.full_name, peer.username
  FROM classes c JOIN class_members cm ON cm.class_id=c.id
  JOIN users me ON me.id=? AND me.is_active=1
  JOIN users peer ON peer.is_active=1 AND (
    (me.role='teacher' AND c.teacher_id=me.id AND peer.role='student' AND peer.id=cm.student_id)
    OR (me.role='student' AND cm.student_id=me.id AND peer.role='teacher' AND peer.id=c.teacher_id)
  )`;

module.exports = function messages(pool, server, secret) {
  const router = express.Router();
  const io = new Server(server, { transports: ['websocket'], maxHttpBufferSize: 32768 });
  const room = id => 'inbox:' + id;
  let ready;
  async function initialize() {
    await pool.execute(schema);
    try {
      await pool.execute('CREATE INDEX IF NOT EXISTS idx_dm_conversation ON direct_messages (sender_id, recipient_id, id)');
      await pool.execute('CREATE INDEX IF NOT EXISTS idx_dm_inbox ON direct_messages (recipient_id, seen, sender_id)');
    } catch (_) {}
    try {
      await pool.execute('SELECT image_data FROM direct_messages LIMIT 0');
    } catch (error) {
      if (error.code !== 'ER_BAD_FIELD_ERROR' && error.code !== '42703') throw error;
      try {
        await pool.execute('ALTER TABLE direct_messages ADD COLUMN image_data BYTEA NULL');
      } catch (migrationError) {
        if (migrationError.code !== 'ER_DUP_FIELDNAME' && migrationError.code !== '42701') throw migrationError;
      }
    }
  }
  function ensureSchema() {
    ready ??= initialize().catch(error => { ready = null; throw error; });
    return ready;
  }

  async function send(sender, peer, text, image = null) {
    const body = typeof text === 'string' ? text.trim() : '';
    if (!Number.isSafeInteger(peer) || peer <= 0 || (!body && !image) || body.length > 2000) return { error: 400 };
    await ensureSchema();
    const [result] = await pool.execute(`
      INSERT INTO direct_messages (sender_id, recipient_id, body, sent_at, image_data)
      SELECT ?, p.id, ?, ?, ? FROM (${contacts}) p WHERE p.id=?`,
      [sender, body, Date.now(), image, sender, peer]);
    if (!result.affectedRows) return { error: 403 };
    // Only signal a change. Reading content still requires current membership.
    io.to(room(sender)).emit('inbox:changed');
    io.to(room(peer)).emit('inbox:changed', { incoming:true });
    return { id: result.insertId };
  }

  io.use(async (socket, next) => {
    try {
      const {id, exp} = jwt.verify(socket.handshake.auth.token, secret, { algorithms:['HS256'] });
      if (!Number.isSafeInteger(id) || !Number.isFinite(exp)) throw new Error();
      const [rows] = await pool.execute('SELECT id FROM users WHERE id=? AND is_active=1', [id]);
      if (!rows.length) throw new Error();
      socket.data = { id, expires:exp * 1000 };
      next();
    } catch {
      next(new Error('Không thể xác thực hộp thư.'));
    }
  });
  io.on('connection', socket => {
    const {id, expires} = socket.data;
    socket.join(room(id));
    const expiry = setTimeout(() => socket.disconnect(true), expires - Date.now());
    socket.once('disconnect', () => clearTimeout(expiry));
    socket.on('message:send', async (data, ack) => {
      if (typeof ack !== 'function') return;
      if (Date.now() >= expires) return ack({error:401});
      try {
        ack(await send(id, data?.peer, data?.body));
      } catch (err) {
        console.error('Message write:', err.code || err.name);
        ack({error:503});
      }
    });
  });

  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!Number.isSafeInteger(req.user.id)) return res.sendStatus(403);
    // Initialize once on first use. Allow recovery after a temporary database outage.
    await ensureSchema();
    next();
  });

  router.get('/', async (req, res) => {
    const id = req.user.id;
    const [people] = await pool.execute(`
      SELECT p.*,
        (SELECT COUNT(*) FROM direct_messages WHERE recipient_id=? AND seen=0 AND sender_id=p.id) AS unread,
        (SELECT MAX(id) FROM direct_messages WHERE
          (sender_id=? AND recipient_id=p.id) OR (sender_id=p.id AND recipient_id=?)) AS latest
      FROM (${contacts}) p ORDER BY latest DESC, p.full_name`, [id,id,id,id]);
    res.json({ people });
  });

  router.use('/:peer', async (req, res, next) => {
    req.peer = Number(req.params.peer);
    if (!Number.isSafeInteger(req.peer) || req.peer <= 0) return res.sendStatus(400);
    const [allowed] = await pool.execute(`${contacts} WHERE peer.id=?`, [req.user.id,req.peer]);
    if (!allowed.length) return res.sendStatus(403);
    next();
  });

  router.get('/:peer', async (req,res) => {
    const { before, after } = req.query;
    const cursor = Number(before ?? after ?? 0);
    if ((before != null && after != null) || !Number.isSafeInteger(cursor) || cursor < 0) {
      return res.sendStatus(400);
    }
    const id = req.user.id;
    const [rows] = await pool.execute(`
      SELECT id, sender_id, body, sent_at, image_data IS NOT NULL AS has_image FROM direct_messages
      WHERE ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?))
        AND id ${before ? '<' : '>'} ?
      ORDER BY id ${after ? 'ASC' : 'DESC'} LIMIT 51`,
      [id, req.peer, req.peer, id, cursor]);
    const items = rows.slice(0,50);
    res.json({ items: after ? items : items.reverse(), more: rows.length > 50 });
  });

  router.post('/:peer', async (req,res) => {
    const result = await send(req.user.id, req.peer, req.body?.body);
    if (result.error) return res.sendStatus(result.error);
    res.status(201).json(result);
  });

  router.post('/:peer/image', uploadImage, async (req,res) => {
    if (!req.file) return res.sendStatus(400);
    let image;
    try {
      const source = sharp(req.file.buffer, { limitInputPixels: 50_000_000 });
      const meta = await source.metadata();
      if (!['jpeg','png','webp'].includes(meta.format)) return res.sendStatus(415);
      image = await source.rotate().resize(2048,2048,{fit:'inside',withoutEnlargement:true})
        .flatten({background:'#fff'}).jpeg({quality:85}).toBuffer();
    } catch {
      return res.sendStatus(415);
    }
    const result = await send(req.user.id, req.peer, req.body.body, image);
    if (result.error) return res.sendStatus(result.error);
    res.status(201).json(result);
  });

  router.get('/:peer/image/:id', async (req,res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.sendStatus(400);
    const [rows] = await pool.execute(`SELECT image_data FROM direct_messages
      WHERE id=? AND ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?))`,
      [id, req.user.id, req.peer, req.peer, req.user.id]);
    if (!rows[0]?.image_data) return res.sendStatus(404);
    res.set('X-Content-Type-Options','nosniff').type('image/jpeg').send(Buffer.from(rows[0].image_data));
  });

  router.post('/:peer/read', async (req,res) => {
    const through = req.body?.through;
    if (!Number.isSafeInteger(through) || through <= 0) return res.sendStatus(400);
    const [result] = await pool.execute(`UPDATE direct_messages SET seen=1
      WHERE recipient_id=? AND sender_id=? AND seen=0 AND id<=?`, [req.user.id,req.peer,through]);
    if (result.affectedRows) io.to(room(req.user.id)).emit('inbox:changed');
    res.sendStatus(204);
  });

  router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) return res.sendStatus(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400);
    console.error('Message service:', error.code || error.name);
    res.status(503).json({ error: 'Chưa kết nối được hộp thư.' });
  });
  return router;
};
