const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { pool } = require('./db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const multer = require('multer');
const { buildSingleStudentWorkbook, buildClassSummaryWorkbook, buildYearlySalaryWorkbook, formatVnd } = require('./tuition-excel');
require('dotenv').config({ quiet: true });
const onVercel = process.env.VERCEL === '1';

const app = express();
const server = require('node:http').createServer(app);
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'cotrinh_secret_key_2026';

// Vercel has no persistent local disk. Keep the existing MySQL storage as the source of truth.
const uploadsDir = path.join(__dirname, 'uploads');
if (!onVercel) fs.mkdirSync(uploadsDir, { recursive: true });

function uploadName(file) {
  const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
  return uniqueSuffix + '-' + file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
}

const upload = multer({
  storage: onVercel ? multer.memoryStorage() : multer.diskStorage({
    destination: uploadsDir,
    filename: (req, file, cb) => cb(null, uploadName(file))
  }),
  limits: { fileSize: 25 * 1024 * 1024 } // 25MB max
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Vercel's CDN serves public/ directly. Express serves the same URLs locally.
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.get('/', (req, res) => res.redirect('/index.html'));

// PostgreSQL Connection Pool (configured in ./db.js)

// Ensure all PostgreSQL tables exist on startup
async function initializeDatabase() {
  try {
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        role VARCHAR(20) NOT NULL CHECK (role IN ('teacher', 'student')),
        full_name VARCHAR(150) NOT NULL,
        username VARCHAR(100) NOT NULL UNIQUE,
        email VARCHAR(150) DEFAULT '',
        phone VARCHAR(30) DEFAULT '',
        password_hash VARCHAR(255) NOT NULL,
        is_active SMALLINT NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS classes (
        id SERIAL PRIMARY KEY,
        teacher_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(150) NOT NULL,
        subject VARCHAR(100) NOT NULL,
        grade VARCHAR(50) NOT NULL,
        color VARCHAR(20) DEFAULT '#E7786B',
        description TEXT,
        tuition_per_session INT NOT NULL DEFAULT 60000,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS class_members (
        id SERIAL PRIMARY KEY,
        class_id INT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        student_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (class_id, student_id)
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS schedules (
        id SERIAL PRIMARY KEY,
        class_id INT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        day_of_week VARCHAR(30) NOT NULL,
        start_time TIME NOT NULL,
        end_time TIME NOT NULL,
        room_location VARCHAR(255) DEFAULT 'Tại nhà cô',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (class_id, day_of_week, start_time)
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS assignments (
        id SERIAL PRIMARY KEY,
        class_id INT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
        teacher_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title VARCHAR(255) NOT NULL,
        description TEXT,
        due_date TIMESTAMP NULL,
        attachment_url TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS submissions (
        id SERIAL PRIMARY KEY,
        assignment_id INT NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
        student_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        content TEXT,
        attachment_url TEXT,
        score VARCHAR(50) DEFAULT NULL,
        feedback TEXT,
        submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (assignment_id, student_id)
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS leads (
        id SERIAL PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        phone VARCHAR(30) NOT NULL,
        grade VARCHAR(50) DEFAULT '',
        format VARCHAR(100) DEFAULT '',
        note TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'new',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS email_logs (
        id SERIAL PRIMARY KEY,
        recipient_email VARCHAR(150) NOT NULL,
        subject VARCHAR(255) NOT NULL,
        body TEXT,
        status VARCHAR(30) NOT NULL DEFAULT 'sent',
        sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS file_storage (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL UNIQUE,
        mime_type VARCHAR(100) DEFAULT 'application/octet-stream',
        file_data BYTEA NOT NULL,
        file_size INT DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS system_settings (
        setting_key VARCHAR(100) PRIMARY KEY,
        setting_value TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`ALTER TABLE classes ADD COLUMN IF NOT EXISTS tuition_per_session INT NOT NULL DEFAULT 60000`);
    await pool.execute(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active SMALLINT NOT NULL DEFAULT 1`);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS attendance_records (
        id SERIAL PRIMARY KEY,
        class_id INT NOT NULL,
        student_id INT NOT NULL,
        attend_date DATE NOT NULL,
        status VARCHAR(30) NOT NULL DEFAULT 'present' CHECK (status IN ('present', 'absent_excused', 'absent_unexcused', 'makeup')),
        note VARCHAR(255) DEFAULT '',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (class_id, student_id, attend_date)
      )
    `);
    await pool.execute(`CREATE INDEX IF NOT EXISTS idx_attendance_class_date ON attendance_records (class_id, attend_date)`);
    await pool.execute(`CREATE INDEX IF NOT EXISTS idx_attendance_student_date ON attendance_records (student_id, attend_date)`);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS tuition_invoices (
        id SERIAL PRIMARY KEY,
        invoice_code VARCHAR(64) NOT NULL UNIQUE,
        class_id INT NOT NULL,
        student_id INT NOT NULL,
        month SMALLINT NOT NULL,
        year SMALLINT NOT NULL,
        session_count INT NOT NULL DEFAULT 0,
        unit_price INT NOT NULL DEFAULT 60000,
        extra_fee INT NOT NULL DEFAULT 0,
        discount INT NOT NULL DEFAULT 0,
        total_amount INT NOT NULL DEFAULT 0,
        paid_amount INT NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'unpaid' CHECK (status IN ('unpaid', 'partial', 'paid')),
        payment_method VARCHAR(32) DEFAULT NULL,
        sepay_tx_id VARCHAR(100) DEFAULT NULL,
        sepay_reference VARCHAR(120) DEFAULT NULL,
        note VARCHAR(255) DEFAULT '',
        notified_at TIMESTAMP DEFAULT NULL,
        notify_count INT NOT NULL DEFAULT 0,
        paid_at TIMESTAMP DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (class_id, student_id, month, year)
      )
    `);
    await pool.execute(`CREATE INDEX IF NOT EXISTS idx_invoice_month_year ON tuition_invoices (year, month)`);
    await pool.execute(`ALTER TABLE tuition_invoices ADD COLUMN IF NOT EXISTS notified_at TIMESTAMP DEFAULT NULL`);
    await pool.execute(`ALTER TABLE tuition_invoices ADD COLUMN IF NOT EXISTS notify_count INT NOT NULL DEFAULT 0`);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS sepay_transactions (
        id SERIAL PRIMARY KEY,
        sepay_id VARCHAR(100) NOT NULL UNIQUE,
        gateway VARCHAR(60) DEFAULT '',
        transaction_date VARCHAR(60) DEFAULT '',
        account_number VARCHAR(60) DEFAULT '',
        transfer_type VARCHAR(20) DEFAULT 'in',
        transfer_amount INT NOT NULL DEFAULT 0,
        content TEXT,
        reference_code VARCHAR(120) DEFAULT '',
        matched_invoice_id INT DEFAULT NULL,
        status VARCHAR(40) NOT NULL DEFAULT 'unmatched',
        raw_payload TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`
      CREATE TABLE IF NOT EXISTS tuition_payments (
        id SERIAL PRIMARY KEY,
        invoice_id INT NOT NULL,
        class_id INT NOT NULL,
        student_id INT NOT NULL,
        month SMALLINT NOT NULL,
        year SMALLINT NOT NULL,
        amount INT NOT NULL DEFAULT 0,
        payment_method VARCHAR(32) NOT NULL DEFAULT 'sepay',
        reference_code VARCHAR(120) DEFAULT '',
        note VARCHAR(255) DEFAULT '',
        status VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'reverted')),
        paid_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.execute(`CREATE INDEX IF NOT EXISTS idx_tp_year_month ON tuition_payments (year, month)`);
    await pool.execute(`CREATE INDEX IF NOT EXISTS idx_tp_invoice ON tuition_payments (invoice_id)`);
    await pool.execute(`CREATE INDEX IF NOT EXISTS idx_tp_paid_at ON tuition_payments (paid_at)`);

    // Backfill existing paid invoices into tuition_payments ledger once
    await pool.execute(`
      INSERT INTO tuition_payments (invoice_id, class_id, student_id, month, year, amount, payment_method, reference_code, note, status, paid_at)
      SELECT ti.id, ti.class_id, ti.student_id, ti.month, ti.year, ti.paid_amount,
             COALESCE(ti.payment_method, 'cash'),
             COALESCE(NULLIF(ti.sepay_reference, ''), ti.invoice_code),
             COALESCE(NULLIF(ti.note, ''), 'Đồng bộ lịch sử thanh toán'),
             'completed',
             COALESCE(ti.paid_at, ti.updated_at, NOW())
      FROM tuition_invoices ti
      WHERE ti.paid_amount > 0
        AND NOT EXISTS (
          SELECT 1 FROM tuition_payments tp WHERE tp.invoice_id = ti.id AND tp.status = 'completed'
        )
    `);
  } catch (err) {
    console.error('Error verifying database tables:', err.message);
  }
}

// Never replay startup migrations or payment backfills on function cold starts.
if (!onVercel && require.main === module) initializeDatabase();

// Serve uploaded files (fallback to MySQL file_storage if not on local disk)
app.get('/uploads/:filename', async (req, res) => {
  const filename = path.basename(req.params.filename);
  const localFilePath = path.join(uploadsDir, filename);

  if (!onVercel && fs.existsSync(localFilePath)) {
    return res.sendFile(localFilePath);
  }

  try {
    const [rows] = await pool.execute('SELECT mime_type, file_data FROM file_storage WHERE filename = ?', [filename]);
    if (rows.length > 0 && rows[0].file_data) {
      const file = rows[0];
      try {
        if (!onVercel) fs.writeFileSync(localFilePath, file.file_data);
      } catch (writeErr) {
        // ignore disk write error if disk is read-only
      }
      if (file.mime_type) {
        res.set('Content-Type', file.mime_type);
      }
      return res.send(file.file_data);
    }
  } catch (dbErr) {
    console.error('Lỗi lấy file từ file_storage:', dbErr.message);
  }

  res.status(404).send('Không tìm thấy tệp đính kèm');
});

// Mail & Webhook Transporter Helpers
async function getSmtpConfig() {
  let user = (process.env.SMTP_USER || '').trim();
  let pass = (process.env.SMTP_PASS || '').trim();
  let webhookUrl = (process.env.EMAIL_WEBHOOK_URL || '').trim();

  try {
    const [rows] = await pool.execute(
      "SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ('smtp_user', 'smtp_pass', 'email_webhook_url')"
    );
    for (const r of rows) {
      if (r.setting_key === 'smtp_user' && r.setting_value) user = r.setting_value.trim();
      if (r.setting_key === 'smtp_pass' && r.setting_value) pass = r.setting_value.trim();
      if (r.setting_key === 'email_webhook_url' && r.setting_value != null) webhookUrl = r.setting_value.trim();
    }
  } catch (e) {
    // ignore
  }
  return { user, pass, webhookUrl };
}

function createGmailTransport(user, pass, port = 465) {
  const isSsl = Number(port) === 465;
  return nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: Number(port),
    secure: isSsl,
    requireTLS: !isSsl,
    family: 4,
    auth: { user, pass },
    connectionTimeout: 12000,
    greetingTimeout: 12000,
    socketTimeout: 15000
  });
}

async function getMailer() {
  const { user, pass } = await getSmtpConfig();
  if (!user || !pass) return null;
  return createGmailTransport(user, pass, 465);
}

function mapEmailErrorMessage(err) {
  const msg = String((err && (err.message || err.response)) || 'Lỗi gửi email không xác định');
  const code = String((err && err.code) || '');
  if (/timeout|ETIMEDOUT|ECONNREFUSED|ESOCKET|EHOSTUNREACH|ENETUNREACH/i.test(`${code} ${msg}`)) {
    return 'Không thể kết nối máy chủ Gmail (Connection timeout). Nếu web đang chạy trên Render miễn phí (chặn cổng SMTP 465/587), hãy cấu hình link Google Apps Script Webhook (HTTPS) ở mục Cấu hình Email bên dưới.';
  }
  if (/EAUTH|535|Username and Password not accepted|Invalid login/i.test(`${code} ${msg}`)) {
    return 'Sai địa chỉ Gmail hoặc Mật khẩu ứng dụng 16 ký tự (Google App Password). Vui lòng kiểm tra và lưu lại.';
  }
  return msg;
}

async function sendViaGmailWithFallback(user, pass, mailOptions) {
  let lastErr = null;
  for (const port of [465, 587]) {
    const transporter = createGmailTransport(user, pass, port);
    try {
      await transporter.sendMail(mailOptions);
      try { transporter.close(); } catch (_) {}
      return { ok: true, port };
    } catch (err) {
      lastErr = err;
      try { transporter.close(); } catch (_) {}
      const codeAndMsg = `${err && err.code ? err.code : ''} ${err && err.message ? err.message : ''}`;
      const isNetworkIssue = /timeout|ETIMEDOUT|ECONNREFUSED|ESOCKET|ECONNRESET|EHOSTUNREACH/i.test(codeAndMsg);
      if (!isNetworkIssue || port === 587) {
        throw err;
      }
    }
  }
  throw lastErr;
}

async function sendAppEmail({ to, subject, html, logBody }) {
  const cleanTo = String(to || '').trim();
  if (!cleanTo || !cleanTo.includes('@') || cleanTo.endsWith('@student.local')) {
    return {
      success: false,
      skipped: true,
      error: 'Email người nhận chưa hợp lệ hoặc đang dùng email mặc định (@student.local)'
    };
  }

  const { user, pass, webhookUrl } = await getSmtpConfig();

  // Priority 1: HTTPS Webhook (Google Apps Script Web App - bypasses Render Free SMTP port blocks)
  if (webhookUrl) {
    try {
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: cleanTo,
          subject,
          html,
          fromName: 'Lớp Học Cô Trinh'
        }),
        redirect: 'follow',
        signal: AbortSignal.timeout(15000)
      });
      const text = await resp.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch (_) {}
      const isHtmlError = /<!DOCTYPE html|<html/i.test(text) && !(parsed && parsed.ok);
      if (!resp.ok || isHtmlError || (parsed && parsed.ok === false)) {
        const errDetail = (parsed && (parsed.error || parsed.message)) || `HTTP ${resp.status}: Lỗi phản hồi Webhook Email`;
        throw new Error(errDetail);
      }
      await pool.execute(
        `INSERT INTO email_logs (recipient_email, subject, body, status) VALUES (?, ?, ?, 'sent')`,
        [cleanTo, subject, logBody || 'Đã gửi qua Email Webhook']
      );
      return { success: true, simulated: false, method: 'webhook' };
    } catch (err) {
      const friendly = `Lỗi gửi qua Google Apps Script Webhook: ${err.message}`;
      console.error('Webhook email error:', err.message);
      await pool.execute(
        `INSERT INTO email_logs (recipient_email, subject, body, status) VALUES (?, ?, ?, 'failed')`,
        [cleanTo, subject, friendly.slice(0, 500)]
      );
      return { success: false, simulated: false, method: 'webhook', error: friendly };
    }
  }

  // Priority 2: Direct Gmail SMTP (ALWAYS use matching authenticated user as From address)
  if (user && pass) {
    try {
      await sendViaGmailWithFallback(user, pass, {
        from: `"Lớp Học Cô Trinh" <${user}>`,
        to: cleanTo,
        subject,
        html
      });
      await pool.execute(
        `INSERT INTO email_logs (recipient_email, subject, body, status) VALUES (?, ?, ?, 'sent')`,
        [cleanTo, subject, logBody || subject]
      );
      return { success: true, simulated: false, method: 'smtp' };
    } catch (err) {
      const friendly = mapEmailErrorMessage(err);
      console.error('SMTP email send error:', err.code || '', err.message);
      await pool.execute(
        `INSERT INTO email_logs (recipient_email, subject, body, status) VALUES (?, ?, ?, 'failed')`,
        [cleanTo, subject, friendly.slice(0, 500)]
      );
      return { success: false, simulated: false, method: 'smtp', error: friendly, rawError: err.message };
    }
  }

  // Priority 3: Simulation mode when neither Webhook nor SMTP is configured
  console.log(`[EMAIL SIMULATED]: Gửi tới ${cleanTo}: ${subject}`);
  await pool.execute(
    `INSERT INTO email_logs (recipient_email, subject, body, status) VALUES (?, ?, ?, 'simulated')`,
    [cleanTo, subject, logBody || subject]
  );
  return { success: true, simulated: true, method: 'simulated' };
}

async function runInBatches(items, batchSize, worker) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const chunkRes = await Promise.all(slice.map(worker));
    results.push(...chunkRes);
  }
  return results;
}

// Authentication Middleware
function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Chưa đăng nhập. Vui lòng đăng nhập lại.' });

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    req.user = user;
    next();
  });
}

app.use('/api/messages', authenticateToken, require('./messages')(pool, server, JWT_SECRET));

// File Upload Endpoint
app.post('/api/upload', authenticateToken, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Không tìm thấy file tải lên' });
    }

    const filename = req.file.filename || uploadName(req.file);
    try {
      const fileBuffer = req.file.buffer || fs.readFileSync(req.file.path);
      await pool.execute(`
        INSERT INTO file_storage (filename, mime_type, file_data, file_size)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (filename) DO UPDATE SET file_data = EXCLUDED.file_data, mime_type = EXCLUDED.mime_type, file_size = EXCLUDED.file_size
      `, [filename, req.file.mimetype, fileBuffer, req.file.size]);
    } catch (saveErr) {
      if (onVercel) return res.status(503).json({ error: 'Không lưu được tệp. Vui lòng thử lại.' });
      console.error('Lỗi lưu file vào DB:', saveErr.code);
    }

    const fileUrl = `/uploads/${filename}`;
    res.json({
      success: true,
      fileUrl: fileUrl,
      originalName: req.file.originalname,
      size: req.file.size
    });
  } catch (err) {
    res.status(500).json({ error: 'Lỗi khi upload file: ' + err.message });
  }
});


// ==================== AUTH APIS ====================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Vui lòng nhập tên đăng nhập và mật khẩu' });
    }

    const [rows] = await pool.execute('SELECT * FROM users WHERE username = ?', [username.trim()]);
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Tên đăng nhập không tồn tại' });
    }

    const user = rows[0];
    if (user.is_active === 0) {
      return res.status(403).json({ error: 'Tài khoản này đang tạm khóa. Vui lòng liên hệ Cô Trinh.' });
    }
    const match = await bcrypt.compare(password, user.password_hash);
    if (!match) {
      return res.status(401).json({ error: 'Mật khẩu không chính xác' });
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role, full_name: user.full_name, email: user.email },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    res.json({
      token,
      user: {
        id: user.id,
        role: user.role,
        full_name: user.full_name,
        username: user.username,
        email: user.email,
        phone: user.phone
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Lỗi máy chủ khi đăng nhập: ' + err.message });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const [rows] = await pool.execute('SELECT id, role, full_name, username, email, phone FROM users WHERE id = ?', [req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Người dùng không tồn tại' });
    res.json({ user: rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ==================== DASHBOARD STATS (TEACHER) ====================
app.get('/api/teacher/stats', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });

    const [classes] = await pool.execute('SELECT COUNT(*) as count FROM classes WHERE teacher_id = ?', [req.user.id]);
    const [students] = await pool.execute(`
      SELECT COUNT(DISTINCT cm.student_id) as count 
      FROM class_members cm
      JOIN classes c ON cm.class_id = c.id
      WHERE c.teacher_id = ?
    `, [req.user.id]);
    const [assignments] = await pool.execute('SELECT COUNT(*) as count FROM assignments WHERE teacher_id = ?', [req.user.id]);
    const [ungraded] = await pool.execute(`
      SELECT COUNT(*) as count
      FROM submissions s
      JOIN assignments a ON s.assignment_id = a.id
      WHERE a.teacher_id = ? AND s.score IS NULL
    `, [req.user.id]);
    const [leads] = await pool.execute("SELECT COUNT(*) as count FROM leads WHERE status = 'new'");

    res.json({
      totalClasses: classes[0].count,
      totalStudents: students[0].count,
      totalAssignments: assignments[0].count,
      ungradedSubmissions: ungraded[0].count,
      newLeads: leads[0].count
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ==================== CLASSES (LỚP HỌC) ====================
app.get('/api/classes', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'teacher') {
      const [classes] = await pool.execute(`
        SELECT c.*, 
               COUNT(DISTINCT cm.student_id) AS student_count,
               COUNT(DISTINCT a.id) AS assignment_count,
               (
                 SELECT STRING_AGG(s.day_of_week || ' (' || TO_CHAR(s.start_time, 'HH24:MI') || '-' || TO_CHAR(s.end_time, 'HH24:MI') || ')', ', ')
                 FROM schedules s
                 WHERE s.class_id = c.id
               ) AS schedule_text
        FROM classes c
        LEFT JOIN class_members cm ON c.id = cm.class_id
        LEFT JOIN assignments a ON c.id = a.class_id
        WHERE c.teacher_id = ?
        GROUP BY c.id
        ORDER BY c.created_at DESC
      `, [req.user.id]);
      res.json({ classes });
    } else {
      const [classes] = await pool.execute(`
        SELECT c.*, u.full_name as teacher_name, u.phone as teacher_phone,
               (
                 SELECT STRING_AGG(s.day_of_week || ' (' || TO_CHAR(s.start_time, 'HH24:MI') || '-' || TO_CHAR(s.end_time, 'HH24:MI') || ')', ', ')
                 FROM schedules s
                 WHERE s.class_id = c.id
               ) AS schedule_text
        FROM classes c
        JOIN class_members cm ON c.id = cm.class_id
        JOIN users u ON c.teacher_id = u.id
        WHERE cm.student_id = ?
        ORDER BY c.created_at DESC
      `, [req.user.id]);
      res.json({ classes });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/classes', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên mới có quyền tạo lớp' });
    const { name, subject, grade, color, description, tuition_per_session, day_of_week, start_time, end_time, room_location } = req.body;
    if (!name || !subject || !grade) {
      return res.status(400).json({ error: 'Vui lòng nhập tên lớp, môn học và khối lớp' });
    }
    const parsedRate = tuition_per_session == null || tuition_per_session === '' ? 60000 : Number(tuition_per_session);
    if (!Number.isInteger(parsedRate) || parsedRate < 0 || parsedRate > 2147483647)
      return res.status(400).json({error:'Học phí mỗi buổi không hợp lệ.'});
    if ((day_of_week || start_time || end_time) && !validSchedule(day_of_week, start_time, end_time))
      return res.status(400).json({error:'Kiểm tra lại thứ và giờ học.'});

    const [result] = await pool.execute(`
      INSERT INTO classes (teacher_id, name, subject, grade, color, description, tuition_per_session)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      RETURNING id
    `, [req.user.id, name.trim(), subject, grade, color || '#E7786B', description ? description.trim() : '', parsedRate]);

    const classId = result.insertId;

    // Tự động tạo buổi học nếu có xếp lịch
    if (day_of_week && start_time && end_time) {
      await pool.execute(`
        INSERT INTO schedules (class_id, day_of_week, start_time, end_time, room_location)
        VALUES (?, ?, ?, ?, ?)
      `, [classId, day_of_week, start_time, end_time, room_location ? room_location.trim() : 'Tại nhà cô (Hòa Tiến)']);
    }

    res.json({ success: true, classId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/classes/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    await pool.execute('DELETE FROM classes WHERE id = ? AND teacher_id = ?', [req.params.id, req.user.id]);
    res.json({ success: true, message: 'Đã xóa lớp học thành công' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function requireClassTeacher(req, res, next) {
  if (req.user.role !== 'teacher') return res.status(403).json({error:'Chỉ giáo viên có quyền'});
  const [classes] = await pool.execute('SELECT id FROM classes WHERE id = ? AND teacher_id = ?',
    [req.params.classId, req.user.id]);
  if (!classes.length) return res.status(404).json({error:'Không tìm thấy lớp học.'});
  next();
}

app.get('/api/classes/:classId/students', authenticateToken, requireClassTeacher, async (req, res) => {
  try {
    const classId = req.params.classId;
    const [students] = await pool.execute(`
      SELECT u.id, u.full_name, u.username, u.email, u.phone, cm.joined_at
      FROM users u
      JOIN class_members cm ON u.id = cm.student_id
      WHERE cm.class_id = ?
      ORDER BY u.full_name ASC
    `, [classId]);
    res.json({ students });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/classes/:classId/students', authenticateToken, requireClassTeacher, async (req, res) => {
  try {
    const classId = req.params.classId;
    const { username, full_name, email, phone, password } = req.body;

    if (!username) return res.status(400).json({ error: 'Vui lòng nhập tên đăng nhập học sinh' });

    let studentId;
    const [existing] = await pool.execute('SELECT id, role FROM users WHERE username = ?', [username.trim()]);
    if (existing.length > 0) {
      if (existing[0].role !== 'student') return res.status(409).json({error:'Tên đăng nhập đã thuộc tài khoản giáo viên.'});
      studentId = existing[0].id;
    } else {
      if (!full_name || !password) {
        return res.status(400).json({ error: 'Học sinh mới cần nhập Họ tên và Mật khẩu khởi tạo' });
      }
      const hashed = await bcrypt.hash(password, 10);
      const [newUser] = await pool.execute(`
        INSERT INTO users (role, full_name, username, email, phone, password_hash)
        VALUES ('student', ?, ?, ?, ?, ?)
        RETURNING id
      `, [full_name.trim(), username.trim(), email ? email.trim() : `${username.trim()}@student.local`, phone ? phone.trim() : '', hashed]);
      studentId = newUser.insertId;
    }

    await pool.execute('INSERT INTO class_members (class_id, student_id) VALUES (?, ?) ON CONFLICT (class_id, student_id) DO NOTHING', [classId, studentId]);

    res.json({ success: true, message: 'Đã thêm học sinh vào lớp thành công' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/classes/:classId/students/:studentId', authenticateToken, requireClassTeacher, async (req, res) => {
  try {
    await pool.execute('DELETE FROM class_members WHERE class_id = ? AND student_id = ?', [req.params.classId, req.params.studentId]);
    res.json({ success: true, message: 'Đã xóa học sinh khỏi lớp' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==================== TEACHER STUDENT ACCOUNT MANAGEMENT ====================
async function sendStudentAccountEmail({ to, fullName, username, password, baseUrl, isReset = false }) {
  try {
    const loginUrl = `${baseUrl}/classroom.html`;
    const subject = isReset
      ? `[Lớp Học Cô Trinh] 🔑 Mật khẩu mới tài khoản Classroom của em ${fullName}`
      : `[Lớp Học Cô Trinh] 🎓 Thông tin đăng nhập Classroom của em ${fullName}`;
    const html = `
      <div style="font-family: 'Segoe UI', Tahoma, sans-serif; line-height: 1.6; color: #3d312a; max-width: 580px; margin: 0 auto; padding: 24px; border: 2px solid #f7c5cc; border-radius: 18px; background: #faf6f0;">
        <div style="text-align: center; border-bottom: 2px solid #f7c5cc; padding-bottom: 12px; margin-bottom: 16px;">
          <h2 style="color: #e7786b; margin: 0; font-size: 22px;">🌸 LỚP HỌC CÔ TRINH</h2>
          <p style="margin: 4px 0 0 0; font-size: 13px; color: #7e6857;">${isReset ? 'Cấp Lại Mật Khẩu Đăng Nhập' : 'Thông Tin Tài Khoản Học Tập'}</p>
        </div>
        <p>Chào em <strong>${fullName}</strong> và Quý Phụ huynh,</p>
        <p>${isReset ? 'Cô Trinh vừa đặt lại mật khẩu đăng nhập Classroom cho em:' : 'Cô Trinh đã tạo tài khoản đăng nhập hệ thống Lớp Học Cô Trinh cho em:'}</p>
        <div style="background: #ffffff; padding: 16px; border-radius: 14px; border: 1px solid #cde4dc; margin: 14px 0;">
          <p style="margin: 4px 0;">👤 <strong>Tên đăng nhập:</strong> <code style="background:#faf6f0; padding:2px 6px; border-radius:6px; font-weight:bold;">${username}</code></p>
          <p style="margin: 4px 0;">🔐 <strong>Mật khẩu:</strong> <code style="background:#faf6f0; padding:2px 6px; border-radius:6px; font-weight:bold; color:#e7786b;">${password}</code></p>
          <p style="margin: 4px 0;">🔗 <strong>Link đăng nhập:</strong> <a href="${loginUrl}" style="color:#e7786b;">${loginUrl}</a></p>
        </div>
        <div style="text-align: center; margin: 18px 0;">
          <a href="${loginUrl}" target="_blank" style="display: inline-block; background: #e7786b; color: #ffffff; font-weight: bold; padding: 11px 22px; border-radius: 12px; text-decoration: none; font-size: 14px;">
            🚀 Đăng Nhập Classroom Ngay
          </a>
        </div>
      </div>
    `;
    return await sendAppEmail({
      to,
      subject,
      html,
      logBody: `${isReset ? 'Đặt lại MK' : 'Cấp TK'} @${username}`
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
}

function normalizeStudentUsername(raw, fallbackName = 'hocsinh') {
  let clean = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9._]/g, '');
  if (!clean) {
    const ascii = String(fallbackName || 'hocsinh')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'd')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 12) || 'hs';
    clean = `${ascii}${Math.floor(10 + Math.random() * 89)}`;
  }
  return clean;
}

app.get('/api/teacher/students', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const [[users], [memberships]] = await Promise.all([
      pool.execute(`
        SELECT id, full_name, username, email, phone, is_active, created_at
        FROM users
        WHERE role = 'student'
        ORDER BY created_at DESC, full_name ASC
      `),
      pool.execute(`
        SELECT cm.student_id, c.id AS class_id, c.name AS class_name, c.color, c.grade
        FROM class_members cm
        JOIN classes c ON cm.class_id = c.id
        WHERE c.teacher_id = ?
        ORDER BY c.name ASC
      `, [req.user.id])
    ]);

    const byStudent = {};
    for (const m of memberships) {
      if (!byStudent[m.student_id]) byStudent[m.student_id] = [];
      byStudent[m.student_id].push({
        id: m.class_id,
        name: m.class_name,
        color: m.color || '#E7786B',
        grade: m.grade || ''
      });
    }

    const students = users.map((u) => ({
      ...u,
      is_active: u.is_active === undefined || u.is_active === null ? 1 : Number(u.is_active),
      classes: byStudent[u.id] || []
    }));
    res.json({ students });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/teacher/students', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { full_name, username, password, email, phone, class_ids, send_email, origin } = req.body || {};
    const cleanName = String(full_name || '').trim();
    if (!cleanName) return res.status(400).json({ error: 'Vui lòng nhập họ tên học sinh' });

    const cleanUsername = normalizeStudentUsername(username, cleanName);
    const rawPassword = password !== undefined && String(password).trim() !== '' ? String(password).trim() : '123456';
    if (rawPassword.length < 4) return res.status(400).json({ error: 'Mật khẩu tối thiểu 4 ký tự' });

    const [dup] = await pool.execute('SELECT id FROM users WHERE username = ?', [cleanUsername]);
    if (dup.length > 0) {
      return res.status(409).json({ error: `Tên đăng nhập "@${cleanUsername}" đã tồn tại. Hãy chọn tên khác.` });
    }

    const cleanEmail = email && String(email).trim() ? String(email).trim() : `${cleanUsername}@student.local`;
    const cleanPhone = phone ? String(phone).trim() : '';
    const hashed = await bcrypt.hash(rawPassword, 10);

    const [ins] = await pool.execute(`
      INSERT INTO users (role, full_name, username, email, phone, password_hash, is_active)
      VALUES ('student', ?, ?, ?, ?, ?, 1)
      RETURNING id
    `, [cleanName, cleanUsername, cleanEmail, cleanPhone, hashed]);
    const studentId = ins.insertId;

    const reqClassIds = Array.isArray(class_ids) ? class_ids.map((v) => parseInt(v, 10)).filter((v) => v > 0) : [];
    if (reqClassIds.length > 0) {
      const [teacherClasses] = await pool.query(
        'SELECT id FROM classes WHERE teacher_id = ? AND id IN (?)',
        [req.user.id, reqClassIds]
      );
      if (teacherClasses.length > 0) {
        const vals = teacherClasses.map((c) => [c.id, studentId]);
        await pool.query('INSERT INTO class_members (class_id, student_id) VALUES ? ON CONFLICT (class_id, student_id) DO NOTHING', [vals]);
      }
    }

    let emailSent = false;
    if (send_email && !cleanEmail.endsWith('@student.local')) {
      const baseUrl = String(origin || process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
      const mailRes = await sendStudentAccountEmail({
        to: cleanEmail,
        fullName: cleanName,
        username: cleanUsername,
        password: rawPassword,
        baseUrl,
        isReset: false
      });
      emailSent = !!(mailRes && mailRes.success && !mailRes.simulated);
    }

    res.json({
      success: true,
      student: { id: studentId, full_name: cleanName, username: cleanUsername, email: cleanEmail, phone: cleanPhone, is_active: 1 },
      initialPassword: rawPassword,
      emailSent,
      message: `Đã cấp tài khoản @${cleanUsername} cho em ${cleanName}!`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/teacher/students/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const studentId = parseInt(req.params.id, 10);
    const { full_name, username, email, phone, is_active, class_ids } = req.body || {};

    const [rows] = await pool.execute("SELECT id, full_name, username, email, phone, is_active FROM users WHERE id = ? AND role = 'student'", [studentId]);
    if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy tài khoản học sinh' });
    const cur = rows[0];

    const nextName = full_name !== undefined ? String(full_name).trim() : cur.full_name;
    if (!nextName) return res.status(400).json({ error: 'Họ tên không được để trống' });

    const nextUsername = username !== undefined ? String(username).trim().toLowerCase().replace(/[^a-z0-9._]/g, '') : cur.username;
    if (!nextUsername) return res.status(400).json({ error: 'Tên đăng nhập không hợp lệ' });

    if (nextUsername !== cur.username) {
      const [dup] = await pool.execute('SELECT id FROM users WHERE username = ? AND id != ?', [nextUsername, studentId]);
      if (dup.length > 0) return res.status(409).json({ error: `Tên đăng nhập "@${nextUsername}" đã được sử dụng` });
    }

    const nextEmail = email !== undefined ? (String(email).trim() || `${nextUsername}@student.local`) : cur.email;
    const nextPhone = phone !== undefined ? String(phone).trim() : (cur.phone || '');
    const nextActive = is_active !== undefined ? (is_active === false || is_active === 0 || is_active === '0' ? 0 : 1) : Number(cur.is_active ?? 1);

    await pool.execute(
      'UPDATE users SET full_name = ?, username = ?, email = ?, phone = ?, is_active = ? WHERE id = ?',
      [nextName, nextUsername, nextEmail, nextPhone, nextActive, studentId]
    );

    if (Array.isArray(class_ids)) {
      const [ownedClasses] = await pool.execute('SELECT id FROM classes WHERE teacher_id = ?', [req.user.id]);
      const ownedIds = ownedClasses.map((c) => c.id);
      if (ownedIds.length > 0) {
        const ownedSet = new Set(ownedIds);
        const targetIds = class_ids.map((v) => parseInt(v, 10)).filter((v) => ownedSet.has(v));
        await pool.query('DELETE FROM class_members WHERE student_id = ? AND class_id IN (?)', [studentId, ownedIds]);
        if (targetIds.length > 0) {
          await pool.query('INSERT INTO class_members (class_id, student_id) VALUES ? ON CONFLICT (class_id, student_id) DO NOTHING', [targetIds.map((cid) => [cid, studentId])]);
        }
      }
    }

    res.json({ success: true, message: 'Đã cập nhật thông tin tài khoản học sinh!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/teacher/students/:id/reset-password', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const studentId = parseInt(req.params.id, 10);
    const { new_password, send_email, origin } = req.body || {};
    const rawPwd = new_password && String(new_password).trim() ? String(new_password).trim() : '123456';
    if (rawPwd.length < 4) return res.status(400).json({ error: 'Mật khẩu mới tối thiểu 4 ký tự' });

    const [rows] = await pool.execute("SELECT id, full_name, username, email FROM users WHERE id = ? AND role = 'student'", [studentId]);
    if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy tài khoản học sinh' });
    const st = rows[0];

    const hashed = await bcrypt.hash(rawPwd, 10);
    await pool.execute('UPDATE users SET password_hash = ? WHERE id = ?', [hashed, studentId]);

    let emailSent = false;
    if (send_email && st.email && !st.email.endsWith('@student.local')) {
      const baseUrl = String(origin || process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
      const mailRes = await sendStudentAccountEmail({
        to: st.email,
        fullName: st.full_name,
        username: st.username,
        password: rawPwd,
        baseUrl,
        isReset: true
      });
      emailSent = !!(mailRes && mailRes.success && !mailRes.simulated);
    }

    res.json({
      success: true,
      username: st.username,
      new_password: rawPwd,
      emailSent,
      message: `Đã đặt lại mật khẩu mới cho @${st.username}!`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/teacher/students/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const studentId = parseInt(req.params.id, 10);
    const [rows] = await pool.execute("SELECT id, full_name, username FROM users WHERE id = ? AND role = 'student'", [studentId]);
    if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy tài khoản học sinh' });

    await Promise.all([
      pool.execute('DELETE FROM class_members WHERE student_id = ?', [studentId]),
      pool.execute('DELETE FROM submissions WHERE student_id = ?', [studentId])
    ]);
    await pool.execute("DELETE FROM users WHERE id = ? AND role = 'student'", [studentId]);

    res.json({ success: true, message: `Đã xóa tài khoản học sinh @${rows[0].username}!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ==================== SCHEDULES (THỜI KHÓA BIỂU) ====================
app.get('/api/schedules', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'teacher') {
      const [schedules] = await pool.execute(`
        SELECT s.*, c.name as class_name, c.subject, c.grade, c.color,
               COUNT(DISTINCT cm.student_id) as student_count
        FROM schedules s
        JOIN classes c ON s.class_id = c.id
        LEFT JOIN class_members cm ON c.id = cm.class_id
        WHERE c.teacher_id = ?
        GROUP BY s.id, c.name, c.subject, c.grade, c.color
        ORDER BY CASE s.day_of_week
          WHEN 'Thứ 2' THEN 1
          WHEN 'Thứ 3' THEN 2
          WHEN 'Thứ 4' THEN 3
          WHEN 'Thứ 5' THEN 4
          WHEN 'Thứ 6' THEN 5
          WHEN 'Thứ 7' THEN 6
          WHEN 'Chủ Nhật' THEN 7
          ELSE 8
        END, s.start_time ASC
      `, [req.user.id]);
      res.json({ schedules });
    } else {
      const [schedules] = await pool.execute(`
        SELECT s.*, c.name as class_name, c.subject, c.grade, c.color, u.full_name as teacher_name
        FROM schedules s
        JOIN classes c ON s.class_id = c.id
        JOIN class_members cm ON c.id = cm.class_id
        JOIN users u ON c.teacher_id = u.id
        WHERE cm.student_id = ?
        ORDER BY CASE s.day_of_week
          WHEN 'Thứ 2' THEN 1
          WHEN 'Thứ 3' THEN 2
          WHEN 'Thứ 4' THEN 3
          WHEN 'Thứ 5' THEN 4
          WHEN 'Thứ 6' THEN 5
          WHEN 'Thứ 7' THEN 6
          WHEN 'Chủ Nhật' THEN 7
          ELSE 8
        END, s.start_time ASC
      `, [req.user.id]);
      res.json({ schedules });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function validSchedule(day, start, end) {
  const time = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
  return /^(Thứ [2-7]|Chủ Nhật)$/.test(day) && time.test(start) && time.test(end)
    && start.padEnd(8, ':00') < end.padEnd(8, ':00');
}

app.post('/api/schedules', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { class_id, day_of_week, start_time, end_time, room_location } = req.body;
    if (!class_id || !validSchedule(day_of_week, start_time, end_time)) {
      return res.status(400).json({ error: 'Chọn lớp, thứ và giờ kết thúc sau giờ bắt đầu.' });
    }

    const [resInsert] = await pool.execute(`
      INSERT INTO schedules (class_id, day_of_week, start_time, end_time, room_location)
      SELECT id, ?, ?, ?, ? FROM classes WHERE id = ? AND teacher_id = ?
      RETURNING id
    `, [day_of_week, start_time, end_time, room_location?.trim() || 'Tại nhà cô', class_id, req.user.id]);
    if (!resInsert.length) return res.status(404).json({ error: 'Không tìm thấy lớp học' });

    res.json({ success: true, scheduleId: resInsert.insertId });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({error:'Lớp đã có buổi học vào giờ này.'});
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/schedules/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { class_id, day_of_week, start_time, end_time, room_location } = req.body;
    if (!validSchedule(day_of_week, start_time, end_time)) {
      return res.status(400).json({ error: 'Chọn thứ và giờ kết thúc sau giờ bắt đầu.' });
    }

    const [updated] = await pool.execute(`
      UPDATE schedules SET class_id = COALESCE(?, class_id), day_of_week = ?, start_time = ?, end_time = ?, room_location = ?
      WHERE id = ? AND class_id IN (SELECT id FROM classes WHERE teacher_id = ?)
        AND COALESCE(?, class_id) IN (SELECT id FROM classes WHERE teacher_id = ?)
    `, [class_id || null, day_of_week, start_time, end_time, room_location?.trim() || 'Tại nhà cô',
        req.params.id, req.user.id, class_id || null, req.user.id]);
    if (!updated.affectedRows) return res.status(404).json({error:'Không tìm thấy lịch hoặc lớp học.'});

    res.json({ success: true, message: 'Đã cập nhật buổi dạy thành công' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({error:'Lớp đã có buổi học vào giờ này.'});
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/schedules/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const [deleted] = await pool.execute('DELETE FROM schedules WHERE id = ? AND class_id IN (SELECT id FROM classes WHERE teacher_id = ?)', [req.params.id, req.user.id]);
    if (!deleted.affectedRows) return res.status(404).json({error:'Không tìm thấy buổi học.'});
    res.json({ success: true, message: 'Đã xóa buổi dạy thành công' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ==================== ASSIGNMENTS (BÀI TẬP & CHẤM ĐIỂM) ====================
app.get('/api/assignments', authenticateToken, async (req, res) => {
  try {
    if (req.user.role === 'teacher') {
      const [assignments] = await pool.execute(`
        SELECT a.*, c.name as class_name, c.color as class_color,
               COUNT(DISTINCT sub.id) as submission_count,
               COUNT(DISTINCT cm.student_id) as total_students
        FROM assignments a
        JOIN classes c ON a.class_id = c.id
        LEFT JOIN class_members cm ON c.id = cm.class_id
        LEFT JOIN submissions sub ON a.id = sub.assignment_id
        WHERE a.teacher_id = ?
        GROUP BY a.id, c.name, c.color
        ORDER BY a.created_at DESC
      `, [req.user.id]);
      res.json({ assignments });
    } else {
      const [assignments] = await pool.execute(`
        SELECT a.*, c.name as class_name, c.color as class_color,
               sub.id as submission_id, sub.content as submission_content, 
               sub.attachment_url as submission_attachment, sub.submitted_at, 
               sub.score, sub.feedback
        FROM assignments a
        JOIN classes c ON a.class_id = c.id
        JOIN class_members cm ON c.id = cm.class_id
        LEFT JOIN submissions sub ON a.id = sub.assignment_id AND sub.student_id = ?
        WHERE cm.student_id = ?
        ORDER BY a.created_at DESC
      `, [req.user.id, req.user.id]);
      res.json({ assignments });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assignments', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên mới có quyền giao bài tập' });
    const { class_id, title, description, due_date, attachment_url } = req.body;
    if (!class_id || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: 'Vui lòng chọn lớp học và nhập tiêu đề bài tập' });
    }

    const [resInsert] = await pool.execute(`
      INSERT INTO assignments (class_id, teacher_id, title, description, due_date, attachment_url)
      SELECT id, teacher_id, ?, ?, ?, ? FROM classes WHERE id = ? AND teacher_id = ?
      RETURNING id
    `, [title.trim(), description?.trim() || '', due_date || null, attachment_url?.trim() || null, class_id, req.user.id]);
    if (!resInsert.length) return res.status(404).json({error:'Không tìm thấy lớp học.'});

    res.json({ success: true, assignmentId: resInsert.insertId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/assignments/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const [deleted] = await pool.execute('DELETE FROM assignments WHERE id = ? AND teacher_id = ?', [req.params.id, req.user.id]);
    if (!deleted.affectedRows) return res.status(404).json({error:'Không tìm thấy bài tập.'});
    res.json({ success: true, message: 'Đã xóa bài tập thành công' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/assignments/:id/submit', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'student') return res.status(403).json({ error: 'Chỉ học sinh mới nộp bài tập' });
    const assignmentId = req.params.id;
    const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    const attachment = typeof req.body.attachment_url === 'string' ? req.body.attachment_url.trim() : '';
    if (!content && !attachment) return res.status(400).json({error:'Em hãy nhập bài làm hoặc đính kèm tệp.'});
    const [saved] = await pool.execute(`
      INSERT INTO submissions (assignment_id, student_id, content, attachment_url, submitted_at)
      SELECT a.id, cm.student_id, ?, ?, NOW() FROM assignments a
      JOIN class_members cm ON cm.class_id = a.class_id
      WHERE a.id = ? AND cm.student_id = ?
      ON CONFLICT (assignment_id, student_id) DO UPDATE SET content = EXCLUDED.content,
        attachment_url = EXCLUDED.attachment_url, submitted_at = NOW(), score = NULL, feedback = NULL
    `, [content, attachment, assignmentId, req.user.id]);
    if (!saved.affectedRows) return res.status(404).json({error:'Không tìm thấy bài tập trong lớp của em.'});

    res.json({ success: true, message: 'Đã nộp bài tập thành công!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/assignments/:id/submissions', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const assignmentId = req.params.id;

    const [submissions] = await pool.execute(`
      SELECT sub.*, u.full_name as student_name, u.email as student_email, u.phone as student_phone
      FROM submissions sub
      JOIN users u ON sub.student_id = u.id
      JOIN assignments a ON a.id = sub.assignment_id
      WHERE sub.assignment_id = ? AND a.teacher_id = ?
      ORDER BY sub.submitted_at DESC
    `, [assignmentId, req.user.id]);

    res.json({ submissions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/submissions/:id/grade', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { score, feedback } = req.body;
    if (!['number','string'].includes(typeof score) || !String(score).trim() ||
        !Number.isFinite(Number(score)) || Number(score) < 0 || Number(score) > 10) {
      return res.status(400).json({error:'Điểm phải từ 0 đến 10.'});
    }
    const [graded] = await pool.execute(`
      UPDATE submissions
      SET score = ?, feedback = ?
      WHERE id = ? AND assignment_id IN (SELECT id FROM assignments WHERE teacher_id = ?)
    `, [String(Number(score)), feedback?.trim() || '', req.params.id, req.user.id]);
    if (!graded.affectedRows) return res.status(404).json({error:'Không tìm thấy bài nộp.'});

    res.json({ success: true, message: 'Đã lưu điểm và nhận xét thành công' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ==================== PARENT LEADS / ĐĂNG KÝ HỌC THỬ ====================
// Public: Parent registers on Landing Page
app.post('/api/leads', async (req, res) => {
  try {
    const { name, phone, grade, format, note } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'Vui lòng nhập họ tên và số điện thoại liên hệ' });
    }

    const [resInsert] = await pool.execute(`
      INSERT INTO leads (name, phone, grade, format, note)
      VALUES (?, ?, ?, ?, ?)
      RETURNING id
    `, [name.trim(), phone.trim(), grade || '', format || '', note ? note.trim() : '']);

    // Tự động gửi thông báo tức thì tới email của Cô Trinh
    sendLeadNotificationToTeacher({
      name: name.trim(),
      phone: phone.trim(),
      grade: grade || '',
      format: format || '',
      note: note ? note.trim() : ''
    }).catch(err => console.error('Lỗi gửi mail thông báo lead mới tới cô:', err));

    res.json({ success: true, leadId: resInsert.insertId, message: 'Đăng ký thành công! Cô Trinh sẽ sớm liên hệ lại.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: View Leads
app.get('/api/teacher/leads', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const [leads] = await pool.execute('SELECT * FROM leads ORDER BY created_at DESC');
    res.json({ leads });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Update Lead Status
app.patch('/api/teacher/leads/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { status } = req.body;
    await pool.execute('UPDATE leads SET status = ? WHERE id = ?', [status, req.params.id]);
    res.json({ success: true, message: 'Đã cập nhật trạng thái phụ huynh đăng ký' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Delete Lead
app.delete('/api/teacher/leads/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    await pool.execute('DELETE FROM leads WHERE id = ?', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ==================== EMAIL NOTIFICATIONS ====================
// Helper: Current Date/Time in Vietnam (Asia/Ho_Chi_Minh, UTC+7)
function getVietnamDateParts() {
  const vnNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const daysMap = ['Chủ Nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
  const day = vnNow.getUTCDate();
  const month = vnNow.getUTCMonth() + 1;
  const year = vnNow.getUTCFullYear();
  const hours = String(vnNow.getUTCHours()).padStart(2, '0');
  const minutes = String(vnNow.getUTCMinutes()).padStart(2, '0');
  return {
    dayName: daysMap[vnNow.getUTCDay()],
    formattedDate: `${day}/${month}/${year}`,
    timeStr: `${hours}:${minutes} ngày ${day}/${month}/${year}`
  };
}

function getTodayVietnameseDay() {
  return getVietnamDateParts().dayName;
}

// Send Class Reminder Email (On the day of the class)
async function sendClassReminderEmail(recipientEmail, studentName, className, timeText, location) {
  const { formattedDate } = getVietnamDateParts();
  const subject = `[Lớp Học Cô Trinh] Nhắc Lịch Học Hôm Nay: ${className}`;

  const htmlBody = `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.6; color: #3d312a; max-width: 600px; margin: 0 auto; padding: 24px; border: 2px solid #f7c5cc; border-radius: 18px; background: #faf6f0;">
      <div style="text-align: center; border-bottom: 2px solid #f7c5cc; padding-bottom: 12px; margin-bottom: 16px;">
        <h2 style="color: #e7786b; margin: 0; font-size: 22px;">🌸 LỚP HỌC CÔ TRINH</h2>
        <p style="margin: 4px 0 0 0; font-size: 13px; color: #7e6857;">Thông Báo Nhắc Lịch Học Trong Ngày</p>
      </div>

      <p style="font-size: 15px;">Chào em <strong>${studentName}</strong> và Quý Phụ huynh thân mến,</p>
      
      <p style="font-size: 14px;">Cô Trinh gửi thông báo nhắc lịch học <strong>hôm nay (${formattedDate})</strong> của em như sau:</p>
      
      <div style="background: #ffffff; padding: 18px; border-radius: 14px; border: 1px solid #cde4dc; margin: 16px 0; box-shadow: 0 4px 12px rgba(83, 62, 45, 0.05);">
        <p style="margin: 6px 0; font-size: 14px;">📚 <strong>Môn học / Lớp:</strong> <span style="color: #e7786b; font-weight: bold;">${className}</span></p>
        <p style="margin: 6px 0; font-size: 14px;">⏰ <strong>Thời gian:</strong> <span style="color: #2b7a66; font-weight: bold;">${timeText}</span></p>
        <p style="margin: 6px 0; font-size: 14px;">📍 <strong>Địa điểm:</strong> <strong>${location || 'Tại nhà cô Trinh (Hòa Tiến)'}</strong></p>
      </div>

      <div style="background: #fdf0f2; padding: 12px 16px; border-radius: 10px; border-left: 4px solid #e7786b; font-size: 13px; color: #533e2d; margin-bottom: 20px;">
        💡 <strong>Lời dặn của cô:</strong> Em nhớ hoàn thành bài tập về nhà cô đã giao trên Classroom và chuẩn bị đầy đủ sách vở, dụng cụ học tập trước giờ vào lớp nhé!
      </div>

      <p style="margin-top: 24px; font-size: 13px; color: #7e6857; border-top: 1px dashed #f7c5cc; padding-top: 14px;">
        Thân ái gửi đến em và gia đình,<br>
        <strong>Cô Trinh - Sư phạm Khoa học tự nhiên & Toán THCS</strong><br>
        📞 Hotline / Zalo: <strong>0702.498.036</strong><br>
        🏡 Địa chỉ: Thôn Phú Sơn 2, xã Hòa Tiến, TP. Đà Nẵng
      </p>
    </div>
  `;

  return sendAppEmail({
    to: recipientEmail,
    subject,
    html: htmlBody,
    logBody: `Lớp: ${className} | Giờ: ${timeText}`
  });
}

// Helper: Get Teacher Email
async function getTeacherEmail(teacherId) {
  if (teacherId) {
    const [teachers] = await pool.execute("SELECT email FROM users WHERE role = 'teacher' AND id = ?", [teacherId]);
    if (!teachers[0]?.email) throw new Error('Giáo viên chưa có email.');
    return teachers[0].email;
  }
  try {
    const [rows] = await pool.execute("SELECT email FROM users WHERE role = 'teacher' LIMIT 1");
    if (rows.length > 0 && rows[0].email) return rows[0].email;
  } catch (e) {
    console.error('Error fetching teacher email:', e);
  }
  const cfg = await getSmtpConfig();
  return cfg.user || 'cotrinh.dayhoc@gmail.com';
}

// Send Lead Notification Email to Teacher (when parent registers on Landing Page)
async function sendLeadNotificationToTeacher(lead) {
  const teacherEmail = await getTeacherEmail();
  const { timeStr } = getVietnamDateParts();
  const subject = `[Lớp Học Cô Trinh] 🔔 Phụ Huynh Mới Đăng Ký: ${lead.name} (${lead.phone})`;

  const htmlBody = `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.6; color: #3d312a; max-width: 600px; margin: 0 auto; padding: 24px; border: 2px solid #f7c5cc; border-radius: 18px; background: #faf6f0;">
      <div style="text-align: center; border-bottom: 2px solid #f7c5cc; padding-bottom: 12px; margin-bottom: 16px;">
        <h2 style="color: #e7786b; margin: 0; font-size: 22px;">🌸 LỚP HỌC CÔ TRINH</h2>
        <p style="margin: 4px 0 0 0; font-size: 13px; color: #7e6857;">Thông Báo Phụ Huynh Mới Đăng Ký Tư Vấn</p>
      </div>

      <p style="font-size: 15px;">Cô Trinh ơi, có phụ huynh vừa để lại thông tin đăng ký trên trang chủ lúc <strong>${timeStr}</strong>:</p>
      
      <div style="background: #ffffff; padding: 18px; border-radius: 14px; border: 1px solid #cde4dc; margin: 16px 0; box-shadow: 0 4px 12px rgba(83, 62, 45, 0.05);">
        <p style="margin: 6px 0; font-size: 14px;">👤 <strong>Họ tên phụ huynh:</strong> <span style="font-weight: bold; color: #3d312a;">${lead.name}</span></p>
        <p style="margin: 6px 0; font-size: 14px;">📞 <strong>Số điện thoại:</strong> <a href="tel:${lead.phone}" style="color: #e7786b; font-weight: bold; text-decoration: underline;">${lead.phone}</a></p>
        <p style="margin: 6px 0; font-size: 14px;">🎒 <strong>Khối lớp cần học:</strong> <strong>${lead.grade || 'Chưa rõ'}</strong></p>
        <p style="margin: 6px 0; font-size: 14px;">👥 <strong>Hình thức mong muốn:</strong> <strong>${lead.format || '1:1 hoặc nhóm 3-5'}</strong></p>
        <p style="margin: 6px 0; font-size: 14px;">📝 <strong>Lời nhắn:</strong> <span style="font-style: italic;">${lead.note || '(Không có lời nhắn)'}</span></p>
      </div>

      <div style="text-align: center; margin: 20px 0;">
        <a href="https://zalo.me/${(lead.phone || '').replace(/[^0-9]/g, '')}" target="_blank" style="display: inline-block; background: #0068FF; color: #ffffff; font-weight: bold; padding: 10px 18px; border-radius: 12px; text-decoration: none; font-size: 13px; margin-right: 8px;">
          💬 Chat Zalo Với Phụ Huynh
        </a>
        <a href="tel:${lead.phone}" style="display: inline-block; background: #e7786b; color: #ffffff; font-weight: bold; padding: 10px 18px; border-radius: 12px; text-decoration: none; font-size: 13px;">
          📞 Gọi Điện Cho Phụ Huynh
        </a>
      </div>

      <p style="margin-top: 20px; font-size: 12px; color: #7e6857; text-align: center;">
        Cô có thể quản lý và xếp lớp cho phụ huynh tại: <a href="https://cotrinh.tobio.id.vn/classroom.html" style="color: #e7786b;">Cổng Lớp Học Cô Trinh</a>
      </p>
    </div>
  `;

  return sendAppEmail({
    to: teacherEmail,
    subject,
    html: htmlBody,
    logBody: `Phụ huynh: ${lead.name} | SĐT: ${lead.phone}`
  });
}

// Send Teacher Daily Schedule Briefing Email
async function sendTeacherDailyScheduleEmail(teacherEmail, todayName, schedules) {
  const { formattedDate } = getVietnamDateParts();
  const subject = `[Lớp Học Cô Trinh] 📅 Lịch Dạy Hôm Nay Của Cô (${todayName})`;

  const scheduleItemsHtml = schedules.map(sch => `
    <div style="background: #ffffff; padding: 14px 18px; border-radius: 12px; border: 1px solid #cde4dc; margin-bottom: 12px;">
      <h3 style="margin: 0 0 6px 0; color: #e7786b; font-size: 16px;">📖 ${sch.class_name}</h3>
      <p style="margin: 4px 0; font-size: 14px;">⏰ <strong>Thời gian:</strong> <span style="color: #2b7a66; font-weight: bold;">${sch.start_time.substring(0, 5)} - ${sch.end_time.substring(0, 5)}</span></p>
      <p style="margin: 4px 0; font-size: 14px;">📍 <strong>Địa điểm:</strong> ${sch.room_location || 'Tại nhà cô (Hòa Tiến)'}</p>
    </div>
  `).join('');

  const htmlBody = `
    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; line-height: 1.6; color: #3d312a; max-width: 600px; margin: 0 auto; padding: 24px; border: 2px solid #f7c5cc; border-radius: 18px; background: #faf6f0;">
      <div style="text-align: center; border-bottom: 2px solid #f7c5cc; padding-bottom: 12px; margin-bottom: 16px;">
        <h2 style="color: #e7786b; margin: 0; font-size: 22px;">🌸 LỚP HỌC CÔ TRINH</h2>
        <p style="margin: 4px 0 0 0; font-size: 13px; color: #7e6857;">Thông Báo Lịch Dạy Hôm Nay Của Cô</p>
      </div>

      <p style="font-size: 15px;">Chào Cô Trinh thân mến,</p>
      <p style="font-size: 14px;">Hôm nay là <strong>${todayName} (ngày ${formattedDate})</strong>. Cô có <strong>${schedules.length} ca dạy</strong> được xếp lịch như sau:</p>

      <div style="margin: 16px 0;">
        ${scheduleItemsHtml}
      </div>

      <p style="font-size: 13px; color: #2b7a66; background: #eaf5f1; padding: 10px 14px; border-radius: 10px; margin-bottom: 16px;">
        ✅ Hệ thống đã tự động gửi email thông báo nhắc giờ học tới tất cả học sinh trong các lớp này!
      </p>

      <p style="font-size: 13px; color: #7e6857; text-align: center; border-top: 1px dashed #f7c5cc; padding-top: 12px;">
        Chúc cô Trinh có một ngày giảng dạy thật nhiều niềm vui và truyền cảm hứng! 🌸
      </p>
    </div>
  `;

  return sendAppEmail({
    to: teacherEmail,
    subject,
    html: htmlBody,
    logBody: `Lịch dạy hôm nay: ${schedules.length} lớp`
  });
}

function summarizeEmailBatchResults(results) {
  let sentCount = 0;
  let simulatedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const errors = [];

  for (const r of results) {
    if (!r) continue;
    if (r.skipped) {
      skippedCount += 1;
    } else if (r.success) {
      if (r.simulated) simulatedCount += 1;
      else sentCount += 1;
    } else {
      failedCount += 1;
      if (r.error && !errors.includes(r.error)) errors.push(r.error);
    }
  }
  return { sentCount, simulatedCount, failedCount, skippedCount, errors };
}

// Teacher: Get classes scheduled for TODAY
app.get('/api/teacher/today-classes', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { dayName: todayName, formattedDate } = getVietnamDateParts();

    const [schedules] = await pool.execute(`
      SELECT s.*, c.name as class_name, c.color, c.grade, c.subject
      FROM schedules s
      JOIN classes c ON s.class_id = c.id
      WHERE s.day_of_week = ? AND c.teacher_id = ?
      ORDER BY s.start_time ASC
    `, [todayName, req.user.id]);

    const result = await Promise.all(
      schedules.map(async (sch) => {
        const [students] = await pool.execute(`
          SELECT u.id, u.full_name, u.email, u.phone
          FROM users u
          JOIN class_members cm ON u.id = cm.student_id
          WHERE cm.class_id = ?
        `, [sch.class_id]);
        return { ...sch, students };
      })
    );

    res.json({
      todayName,
      formattedDate,
      autoReminders: Boolean(reminderJob),
      schedules: result
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

let reminderJob;
async function sendDailyReminders(teacherId) {
  const todayName = getTodayVietnameseDay();

  const [schedules] = await pool.execute(`
    SELECT s.*, c.name as class_name, c.id as class_id
    FROM schedules s
    JOIN classes c ON s.class_id = c.id
    WHERE s.day_of_week = ? AND c.teacher_id = ?
  `, [todayName, teacherId]);

  if (schedules.length === 0) {
    return null;
  }

  const tasks = [];
  for (const sch of schedules) {
    const [students] = await pool.execute(`
      SELECT u.id, u.full_name, u.email
      FROM users u
      JOIN class_members cm ON u.id = cm.student_id
      WHERE cm.class_id = ? AND u.is_active = 1
    `, [sch.class_id]);
    const timeText = `${todayName} (${sch.start_time.substring(0, 5)} - ${sch.end_time.substring(0, 5)})`;
    for (const st of students) {
      tasks.push({ st, sch, timeText });
    }
  }

  const studentResults = await runInBatches(tasks, 3, ({ st, sch, timeText }) =>
    sendClassReminderEmail(st.email, st.full_name, sch.class_name, timeText, sch.room_location)
  );
  const summary = summarizeEmailBatchResults(studentResults);

  // Gửi tóm tắt lịch dạy hôm nay tới Cô Trinh (không làm hỏng luồng nếu lỗi phụ)
  try {
    const teacherEmail = await getTeacherEmail(teacherId);
    await sendTeacherDailyScheduleEmail(teacherEmail, todayName, schedules);
  } catch (e) {
    console.error('Lỗi gửi mail lịch dạy tới cô Trinh:', e.message);
  }
  return {summary, todayName};
}

if (require.main === module && !onVercel && process.env.AUTO_REMINDERS === 'true') {
  reminderJob = cron.schedule('30 7 * * *', async () => {
    const [teachers] = await pool.execute("SELECT id FROM users WHERE role = 'teacher' AND is_active = 1");
    for (const teacher of teachers) {
      try {
        const result = await sendDailyReminders(teacher.id);
        if (result?.summary.failedCount) console.error('Nhắc lịch thất bại:', result.summary.failedCount);
      } catch (err) {
        console.error('Không gửi được lịch dạy:', err.message);
      }
    }
  }, {timezone:'Asia/Ho_Chi_Minh', noOverlap:true});
}

// Teacher: Send reminders for all classes scheduled TODAY
app.post('/api/teacher/send-today-reminders', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const result = await sendDailyReminders(req.user.id);
    if (!result) return res.status(400).json({error:'Hôm nay không có lịch dạy.'});
    const {summary, todayName} = result;

    if (summary.failedCount > 0 && summary.sentCount === 0 && summary.simulatedCount === 0) {
      return res.status(502).json({
        success: false,
        error: summary.errors[0] || 'Gửi email nhắc lịch học hôm nay thất bại.',
        ...summary
      });
    }

    if (summary.failedCount > 0) {
      return res.json({
        success: true,
        partial: true,
        ...summary,
        warning: summary.errors[0],
        message: `Đã gửi được ${summary.sentCount + summary.simulatedCount} email (${todayName}), nhưng có ${summary.failedCount} email bị lỗi: ${summary.errors[0] || ''}`
      });
    }

    const modeNote = summary.simulatedCount > 0 && summary.sentCount === 0 ? ' (chế độ mô phỏng)' : '';
    res.json({
      success: true,
      ...summary,
      message: `Đã gửi thông báo nhắc lịch học hôm nay (${todayName}) đến ${summary.sentCount + summary.simulatedCount} học sinh${modeNote}${summary.skippedCount ? ` (bỏ qua ${summary.skippedCount} em chưa có email hợp lệ)` : ''}!`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Send manual reminder to a specific class
app.post('/api/teacher/send-reminder', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { class_id, custom_message } = req.body;

    const [classRows] = await pool.execute('SELECT * FROM classes WHERE id = ? AND teacher_id = ?', [class_id, req.user.id]);
    if (classRows.length === 0) return res.status(404).json({ error: 'Không tìm thấy lớp học' });
    const cls = classRows[0];

    const [students] = await pool.execute(`
      SELECT u.id, u.full_name, u.email
      FROM users u
      JOIN class_members cm ON u.id = cm.student_id
      WHERE cm.class_id = ?
    `, [class_id]);

    if (students.length === 0) {
      return res.status(400).json({ error: 'Lớp này hiện chưa có học sinh nào' });
    }

    const results = await runInBatches(students, 3, (st) =>
      sendClassReminderEmail(
        st.email,
        st.full_name,
        cls.name,
        custom_message || 'Buổi học sắp diễn ra',
        'Tại nhà cô / Theo lịch xếp'
      )
    );
    const summary = summarizeEmailBatchResults(results);

    if (summary.failedCount > 0 && summary.sentCount === 0 && summary.simulatedCount === 0) {
      return res.status(502).json({
        success: false,
        error: summary.errors[0] || 'Gửi email thất bại. Vui lòng kiểm tra cấu hình Gmail / Webhook bên dưới.',
        ...summary
      });
    }

    if (summary.sentCount === 0 && summary.simulatedCount === 0 && summary.skippedCount > 0) {
      return res.status(400).json({
        success: false,
        error: `Tất cả ${summary.skippedCount} học sinh trong lớp này chưa có địa chỉ email hợp lệ.`,
        ...summary
      });
    }

    if (summary.failedCount > 0) {
      return res.json({
        success: true,
        partial: true,
        ...summary,
        warning: summary.errors[0],
        message: `Đã gửi thành công ${summary.sentCount + summary.simulatedCount} email, thất bại ${summary.failedCount} email: ${summary.errors[0] || ''}`
      });
    }

    const modeNote = summary.simulatedCount > 0 && summary.sentCount === 0 ? ' (đang ở chế độ mô phỏng)' : '';
    res.json({
      success: true,
      ...summary,
      message: `Đã gửi thông báo nhắc học đến ${summary.sentCount + summary.simulatedCount} học sinh${modeNote}${summary.skippedCount ? ` (bỏ qua ${summary.skippedCount} em chưa có email)` : ''}!`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/email-logs', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const [logs] = await pool.execute('SELECT * FROM email_logs ORDER BY sent_at DESC LIMIT 30');
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/teacher/smtp-config', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { user, pass, webhookUrl } = await getSmtpConfig();
    const smtpConfigured = !!(user && pass);
    const webhookConfigured = !!webhookUrl;
    res.json({
      configured: webhookConfigured || smtpConfigured,
      smtpConfigured,
      webhookConfigured,
      mode: webhookConfigured ? 'webhook' : (smtpConfigured ? 'smtp' : 'simulated'),
      email: user || '',
      webhook_url: webhookUrl || ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/teacher/smtp-config', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { email, app_password, webhook_url } = req.body || {};
    const existing = await getSmtpConfig();
    const cleanEmail = email !== undefined ? String(email).trim() : existing.user;
    const cleanPass = app_password ? String(app_password).trim().replace(/\s+/g, '') : '';
    const hasWebhookField = webhook_url !== undefined;
    const cleanWebhook = hasWebhookField ? String(webhook_url || '').trim() : existing.webhookUrl;

    if (!cleanWebhook && (!cleanEmail || (!cleanPass && !existing.pass))) {
      return res.status(400).json({ error: 'Vui lòng nhập Gmail + Mật khẩu ứng dụng (hoặc link Google Apps Script Webhook)' });
    }

    const pairs = [];
    if (cleanEmail) {
      process.env.SMTP_USER = cleanEmail;
      process.env.SMTP_FROM = `"Lớp Học Cô Trinh" <${cleanEmail}>`;
      pairs.push(['smtp_user', cleanEmail]);
    }
    if (cleanPass) {
      process.env.SMTP_PASS = cleanPass;
      pairs.push(['smtp_pass', cleanPass]);
    }
    if (hasWebhookField) {
      process.env.EMAIL_WEBHOOK_URL = cleanWebhook;
      pairs.push(['email_webhook_url', cleanWebhook]);
    }

    for (const [k, v] of pairs) {
      await pool.execute(`
        INSERT INTO system_settings (setting_key, setting_value)
        VALUES (?, ?)
        ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()
      `, [k, v]);
    }

    res.json({
      success: true,
      mode: cleanWebhook ? 'webhook' : ((cleanEmail && (cleanPass || existing.pass)) ? 'smtp' : 'simulated'),
      message: 'Đã lưu cấu hình gửi Email vào cơ sở dữ liệu vĩnh viễn!'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Send a test email immediately to verify SMTP / Webhook connectivity
app.post('/api/teacher/smtp-test', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const cfg = await getSmtpConfig();
    const targetEmail = String((req.body && req.body.test_email) || cfg.user || (await getTeacherEmail())).trim();
    const { timeStr } = getVietnamDateParts();

    const result = await sendAppEmail({
      to: targetEmail,
      subject: '[Lớp Học Cô Trinh] Kiểm tra kết nối gửi Email thành công',
      html: `
        <div style="font-family: 'Segoe UI', Tahoma, sans-serif; padding: 20px; border: 2px solid #cde4dc; border-radius: 16px; background: #faf6f0; max-width: 520px; margin: 0 auto;">
          <h2 style="color: #2b7a66; margin-top: 0;">✅ Kết nối Email hoạt động bình thường!</h2>
          <p>Hệ thống <strong>Lớp Học Cô Trinh</strong> đã gửi thử email này tới <strong>${targetEmail}</strong> lúc <strong>${timeStr}</strong>.</p>
          <p style="font-size: 12px; color: #7e6857;">Phương thức: <strong>${cfg.webhookUrl ? 'HTTPS Webhook' : (cfg.user && cfg.pass ? 'Gmail SMTP' : 'Mô phỏng')}</strong></p>
        </div>
      `,
      logBody: `Kiểm tra kết nối gửi mail (${cfg.webhookUrl ? 'Webhook' : 'SMTP'}) lúc ${timeStr}`
    });

    if (!result.success) {
      return res.status(502).json({
        success: false,
        method: result.method,
        error: result.error || 'Không thể gửi email thử nghiệm'
      });
    }

    res.json({
      success: true,
      simulated: !!result.simulated,
      method: result.method,
      targetEmail,
      message: result.simulated
        ? 'Đang ở chế độ mô phỏng (chưa nhập Gmail/Webhook). Hãy lưu Gmail + Mật khẩu ứng dụng để gửi thật.'
        : `Đã gửi email thử thành công tới ${targetEmail} qua ${result.method === 'webhook' ? 'Google Apps Script Webhook' : 'Gmail SMTP'}!`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// CRON JOB GỬI EMAIL TỰ ĐỘNG ĐÃ ĐƯỢC TẮT THEO YÊU CẦU CÔ TRINH (Học sinh không dùng email)

// ==================== ATTENDANCE, TUITION, SEPAY & EXCEL ====================
const DAY_NAME_TO_JS_DAY = {
  'Chủ Nhật': 0,
  'Thứ 2': 1,
  'Thứ 3': 2,
  'Thứ 4': 3,
  'Thứ 5': 4,
  'Thứ 6': 5,
  'Thứ 7': 6
};

function makeInvoiceCode(prefix, year, month, classId, studentId) {
  const cleanPrefix = String(prefix || 'HP').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'HP';
  const yy = String(year).slice(-2);
  const mm = String(month).padStart(2, '0');
  return `${cleanPrefix}${yy}${mm}C${classId}S${studentId}`;
}

let sepayConfigCache = null;
let sepayConfigCacheAt = 0;
const SEPAY_CONFIG_TTL_MS = 30000;

async function getSepayConfig() {
  if (sepayConfigCache && Date.now() - sepayConfigCacheAt < SEPAY_CONFIG_TTL_MS) {
    return sepayConfigCache;
  }
  const cfg = {
    bank_code: process.env.SEPAY_BANK_CODE || '',
    account_number: process.env.SEPAY_ACCOUNT_NUMBER || '',
    account_name: process.env.SEPAY_ACCOUNT_NAME || '',
    webhook_key: process.env.SEPAY_WEBHOOK_KEY || '',
    prefix: (process.env.SEPAY_PREFIX || 'HP').toUpperCase(),
    auto_email: process.env.SEPAY_AUTO_EMAIL !== '0'
  };
  try {
    const [rows] = await pool.execute(`
      SELECT setting_key, setting_value FROM system_settings
      WHERE setting_key IN ('sepay_bank_code', 'sepay_account_number', 'sepay_account_name', 'sepay_webhook_key', 'sepay_prefix', 'sepay_auto_email')
    `);
    for (const r of rows) {
      if (r.setting_key === 'sepay_bank_code' && r.setting_value != null) cfg.bank_code = r.setting_value.trim();
      if (r.setting_key === 'sepay_account_number' && r.setting_value != null) cfg.account_number = r.setting_value.trim();
      if (r.setting_key === 'sepay_account_name' && r.setting_value != null) cfg.account_name = r.setting_value.trim();
      if (r.setting_key === 'sepay_webhook_key' && r.setting_value != null) cfg.webhook_key = r.setting_value.trim();
      if (r.setting_key === 'sepay_prefix' && r.setting_value) cfg.prefix = r.setting_value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'HP';
      if (r.setting_key === 'sepay_auto_email' && r.setting_value != null) cfg.auto_email = r.setting_value !== '0';
    }
  } catch (e) {
    // ignore
  }
  sepayConfigCache = cfg;
  sepayConfigCacheAt = Date.now();
  return cfg;
}

function buildVietQrUrl(sepayCfg, amount, invoiceCode) {
  if (!sepayCfg || !sepayCfg.bank_code || !sepayCfg.account_number || Number(amount) <= 0) {
    return null;
  }
  const params = new URLSearchParams({
    acc: sepayCfg.account_number,
    bank: sepayCfg.bank_code,
    amount: String(Math.round(Number(amount))),
    des: invoiceCode,
    template: 'compact'
  });
  return `https://qr.sepay.vn/img?${params.toString()}`;
}

function attachQrUrl(invoice, sepayCfg) {
  const remain = Math.max(0, Number(invoice.total_amount || 0) - Number(invoice.paid_amount || 0));
  return {
    ...invoice,
    qr_url: buildVietQrUrl(sepayCfg, remain > 0 ? remain : invoice.total_amount, invoice.invoice_code)
  };
}

async function getBillableAttendanceForMonth(classId, month, year, studentId = null) {
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  let sql = `
    SELECT student_id, EXTRACT(DAY FROM attend_date)::int AS day_num, TO_CHAR(attend_date, 'YYYY-MM-DD') AS date_str, status, note
    FROM attendance_records
    WHERE class_id = ? AND attend_date BETWEEN ? AND ?
  `;
  const params = [classId, startDate, endDate];
  if (studentId) {
    sql += ' AND student_id = ?';
    params.push(studentId);
  }
  sql += ' ORDER BY attend_date ASC';
  const [rows] = await pool.execute(sql, params);
  return rows;
}

async function syncInvoiceForStudent(classId, studentId, month, year, overrides = {}, preloaded = {}) {
  const sepayPromise = preloaded.sepayCfg ? Promise.resolve(preloaded.sepayCfg) : getSepayConfig();
  const clsPromise = preloaded.cls
    ? Promise.resolve([[preloaded.cls]])
    : pool.execute('SELECT id, name, subject, grade, tuition_per_session FROM classes WHERE id = ?', [classId]);
  const recPromise = preloaded.records !== undefined
    ? Promise.resolve(preloaded.records)
    : getBillableAttendanceForMonth(classId, month, year, studentId);
  const invPromise = preloaded.existingInvoice !== undefined
    ? Promise.resolve([preloaded.existingInvoice ? [preloaded.existingInvoice] : []])
    : pool.execute(
        'SELECT * FROM tuition_invoices WHERE class_id = ? AND student_id = ? AND month = ? AND year = ?',
        [classId, studentId, month, year]
      );

  const [sepayCfg, [clsRows], records, [existingRows]] = await Promise.all([
    sepayPromise,
    clsPromise,
    recPromise,
    invPromise
  ]);

  if (clsRows.length === 0) throw new Error('Không tìm thấy lớp học');
  const cls = clsRows[0];

  const billableDays = records
    .filter((r) => r.status === 'present' || r.status === 'makeup')
    .map((r) => Number(r.day_num));
  const sessionCount = billableDays.length;

  const hasExplicitOverrides =
    overrides.unit_price !== undefined ||
    overrides.extra_fee !== undefined ||
    overrides.discount !== undefined ||
    overrides.note !== undefined;

  if (existingRows.length > 0) {
    const inv = existingRows[0];

    // Preserve already-paid invoices unless teacher explicitly adjusts overrides
    if (inv.status === 'paid' && !hasExplicitOverrides) {
      return { invoice: attachQrUrl(inv, sepayCfg), attendedDays: billableDays, records };
    }

    const unitPrice = overrides.unit_price !== undefined ? Math.max(0, parseInt(overrides.unit_price, 10) || 0) : Number(inv.unit_price || 0);
    const extraFee = overrides.extra_fee !== undefined ? Math.max(0, parseInt(overrides.extra_fee, 10) || 0) : Number(inv.extra_fee || 0);
    const discount = overrides.discount !== undefined ? Math.max(0, parseInt(overrides.discount, 10) || 0) : Number(inv.discount || 0);
    const note = overrides.note !== undefined ? String(overrides.note || '').trim() : (inv.note || '');
    const totalAmount = Math.max(0, sessionCount * unitPrice + extraFee - discount);
    const paidAmount = Number(inv.paid_amount || 0);
    let status = 'unpaid';
    if (totalAmount > 0 && paidAmount >= totalAmount) status = 'paid';
    else if (paidAmount > 0 && paidAmount < totalAmount) status = 'partial';
    else if (totalAmount === 0 && inv.status === 'paid') status = 'paid';

    const alreadyInSync =
      Number(inv.session_count) === sessionCount &&
      Number(inv.unit_price) === unitPrice &&
      Number(inv.extra_fee) === extraFee &&
      Number(inv.discount) === discount &&
      Number(inv.total_amount) === totalAmount &&
      inv.status === status &&
      String(inv.note || '') === note;

    if (!alreadyInSync) {
      await pool.execute(`
        UPDATE tuition_invoices
        SET session_count = ?, unit_price = ?, extra_fee = ?, discount = ?, total_amount = ?, status = ?, note = ?
        WHERE id = ?
      `, [sessionCount, unitPrice, extraFee, discount, totalAmount, status, note, inv.id]);
    }

    const updatedInv = {
      ...inv,
      session_count: sessionCount,
      unit_price: unitPrice,
      extra_fee: extraFee,
      discount,
      total_amount: totalAmount,
      status,
      note
    };
    return { invoice: attachQrUrl(updatedInv, sepayCfg), attendedDays: billableDays, records };
  }

  const unitPrice = overrides.unit_price !== undefined
    ? Math.max(0, parseInt(overrides.unit_price, 10) || 0)
    : Number(cls.tuition_per_session ?? 60000);
  const extraFee = overrides.extra_fee !== undefined ? Math.max(0, parseInt(overrides.extra_fee, 10) || 0) : 0;
  const discount = overrides.discount !== undefined ? Math.max(0, parseInt(overrides.discount, 10) || 0) : 0;
  const note = overrides.note !== undefined ? String(overrides.note || '').trim() : '';
  const totalAmount = Math.max(0, sessionCount * unitPrice + extraFee - discount);
  const invoiceCode = makeInvoiceCode(sepayCfg.prefix, year, month, classId, studentId);

  const [ins] = await pool.execute(`
    INSERT INTO tuition_invoices (invoice_code, class_id, student_id, month, year, session_count, unit_price, extra_fee, discount, total_amount, paid_amount, status, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unpaid', ?)
    RETURNING id
  `, [invoiceCode, classId, studentId, month, year, sessionCount, unitPrice, extraFee, discount, totalAmount, note]);

  const createdInv = {
    id: ins.insertId,
    invoice_code: invoiceCode,
    class_id: Number(classId),
    student_id: Number(studentId),
    month: Number(month),
    year: Number(year),
    session_count: sessionCount,
    unit_price: unitPrice,
    extra_fee: extraFee,
    discount,
    total_amount: totalAmount,
    paid_amount: 0,
    status: 'unpaid',
    payment_method: null,
    sepay_tx_id: null,
    sepay_reference: null,
    note,
    paid_at: null
  };
  return { invoice: attachQrUrl(createdInv, sepayCfg), attendedDays: billableDays, records };
}

async function sendTuitionReceiptEmail(invoiceId) {
  try {
    const [rows] = await pool.execute(`
      SELECT ti.*, u.full_name AS student_name, u.email AS student_email, c.name AS class_name
      FROM tuition_invoices ti
      JOIN users u ON ti.student_id = u.id
      JOIN classes c ON ti.class_id = c.id
      WHERE ti.id = ?
    `, [invoiceId]);
    if (rows.length === 0) return;
    const inv = rows[0];
    if (!inv.student_email || inv.student_email.endsWith('@student.local')) return;

    const subject = `[Lớp Học Cô Trinh] Xác nhận đã đóng học phí tháng ${inv.month}/${inv.year} - ${inv.student_name}`;
    const htmlBody = `
      <div style="font-family: 'Segoe UI', Tahoma, sans-serif; line-height: 1.6; color: #3d312a; max-width: 600px; margin: 0 auto; padding: 24px; border: 2px solid #cde4dc; border-radius: 18px; background: #faf6f0;">
        <h2 style="color: #5e9385; margin-top: 0;">✅ XÁC NHẬN THANH TOÁN HỌC PHÍ</h2>
        <p>Chào Quý Phụ huynh và em <strong>${inv.student_name}</strong>,</p>
        <p>Cô Trinh đã nhận được khoản thanh toán học phí tháng <strong>${inv.month}/${inv.year}</strong> qua hệ thống SePay:</p>
        <div style="background: #ffffff; padding: 16px; border-radius: 12px; border: 1px solid #cde4dc;">
          <p style="margin: 4px 0;">📚 <strong>Lớp học:</strong> ${inv.class_name}</p>
          <p style="margin: 4px 0;">🗓️ <strong>Số buổi học:</strong> ${inv.session_count} buổi (${formatVnd(inv.unit_price)}đ/buổi)</p>
          <p style="margin: 4px 0;">💰 <strong>Số tiền đã thanh toán:</strong> <strong style="color: #2b7a66;">${formatVnd(inv.paid_amount)}đ</strong></p>
          <p style="margin: 4px 0;">🧾 <strong>Mã hóa đơn:</strong> ${inv.invoice_code}</p>
        </div>
        <p style="margin-top: 16px; font-size: 13px; color: #7e6857;">Cảm ơn Quý Phụ huynh đã đồng hành cùng Lớp Học Cô Trinh!</p>
      </div>
    `;
    await sendAppEmail({
      to: inv.student_email,
      subject,
      html: htmlBody,
      logBody: `Hóa đơn ${inv.invoice_code}: ${formatVnd(inv.paid_amount)}đ`
    });
  } catch (err) {
    console.error('Lỗi gửi mail xác nhận học phí:', err.message);
  }
}

async function sendTuitionNoticeEmail(inv, sepayCfg, baseUrl, customMessage = '') {
  try {
    const remain = Math.max(0, Number(inv.total_amount || 0) - Number(inv.paid_amount || 0));
    const qrUrl = buildVietQrUrl(sepayCfg, remain > 0 ? remain : inv.total_amount, inv.invoice_code);
    const payUrl = `${baseUrl}/pay.html?code=${encodeURIComponent(inv.invoice_code)}`;
    const subject = `[Lớp Học Cô Trinh] 🔔 Thông báo học phí tháng ${inv.month}/${inv.year} — ${inv.student_name}`;

    const bankBlock = sepayCfg.bank_code && sepayCfg.account_number
      ? `
        <div style="margin: 14px 0; text-align: center;">
          ${qrUrl ? `<img src="${qrUrl}" alt="VietQR" style="max-width: 210px; border-radius: 12px; border: 1px solid #cde4dc; background: #fff; padding: 8px;" />` : ''}
          <p style="font-size: 13px; color: #3d312a; margin: 8px 0 0 0;">
            🏦 <strong>${sepayCfg.bank_code}</strong> • STK: <strong>${sepayCfg.account_number}</strong>${sepayCfg.account_name ? ` (${sepayCfg.account_name})` : ''}<br>
            📝 Nội dung CK: <strong style="color: #2b7a66;">${inv.invoice_code}</strong>
          </p>
        </div>
      `
      : '';

    const htmlBody = `
      <div style="font-family: 'Segoe UI', Tahoma, sans-serif; line-height: 1.6; color: #3d312a; max-width: 600px; margin: 0 auto; padding: 24px; border: 2px solid #f7c5cc; border-radius: 18px; background: #faf6f0;">
        <div style="text-align: center; border-bottom: 2px solid #f7c5cc; padding-bottom: 12px; margin-bottom: 16px;">
          <h2 style="color: #e7786b; margin: 0; font-size: 22px;">🌸 LỚP HỌC CÔ TRINH</h2>
          <p style="margin: 4px 0 0 0; font-size: 13px; color: #7e6857;">Thông Báo Học Phí Tháng ${inv.month}/${inv.year}</p>
        </div>

        <p style="font-size: 15px;">Chào Quý Phụ huynh và em <strong>${inv.student_name}</strong>,</p>
        <p style="font-size: 14px;">Cô Trinh gửi thông báo học phí tháng <strong>${inv.month}/${inv.year}</strong> của em:</p>

        <div style="background: #ffffff; padding: 16px; border-radius: 14px; border: 1px solid #cde4dc; margin: 14px 0;">
          <p style="margin: 4px 0;">📚 <strong>Lớp học:</strong> ${inv.class_name}</p>
          <p style="margin: 4px 0;">🗓️ <strong>Số buổi đi học:</strong> ${inv.session_count} buổi (${formatVnd(inv.unit_price)}đ/buổi)</p>
          ${Number(inv.extra_fee) > 0 ? `<p style="margin: 4px 0;">➕ <strong>Phụ phí / Tài liệu:</strong> ${formatVnd(inv.extra_fee)}đ</p>` : ''}
          ${Number(inv.discount) > 0 ? `<p style="margin: 4px 0;">➖ <strong>Giảm trừ:</strong> ${formatVnd(inv.discount)}đ</p>` : ''}
          ${Number(inv.paid_amount) > 0 ? `<p style="margin: 4px 0;">✅ <strong>Đã thanh toán trước:</strong> ${formatVnd(inv.paid_amount)}đ</p>` : ''}
          <p style="margin: 8px 0 0 0; font-size: 16px;">💰 <strong>Số tiền cần đóng:</strong> <strong style="color: #e7786b;">${formatVnd(remain)}đ</strong></p>
        </div>

        ${customMessage ? `<div style="background: #fdf0f2; padding: 10px 14px; border-radius: 10px; border-left: 4px solid #e7786b; font-size: 13px; margin-bottom: 14px;">💬 <strong>Lời nhắn của cô:</strong> ${customMessage}</div>` : ''}
        ${bankBlock}

        <div style="text-align: center; margin: 18px 0;">
          <a href="${payUrl}" target="_blank" style="display: inline-block; background: #e7786b; color: #ffffff; font-weight: bold; padding: 12px 24px; border-radius: 12px; text-decoration: none; font-size: 14px;">
            💳 Bấm Thanh Toán Ngay
          </a>
        </div>

        <p style="margin-top: 16px; font-size: 12px; color: #7e6857; text-align: center;">
          Ba mẹ hoặc em cũng có thể đăng nhập <a href="${baseUrl}/classroom.html" style="color: #e7786b;">Classroom Cô Trinh</a> → mục Học Phí & Điểm Danh để bấm thanh toán.
        </p>
      </div>
    `;

    return await sendAppEmail({
      to: inv.student_email,
      subject,
      html: htmlBody,
      logBody: `Thông báo học phí ${inv.invoice_code}: ${formatVnd(remain)}đ`
    });
  } catch (err) {
    return { success: false, error: err.message };
  }
}

async function processSepayPayload(payload) {
  const sepayCfg = await getSepayConfig();
  const sepayId = String(payload.id || payload.referenceCode || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  const transferType = String(payload.transferType || 'in').toLowerCase();
  const transferAmount = Math.max(0, Math.round(Number(payload.transferAmount || 0)));
  const content = String(payload.content || payload.description || '');
  const codeField = String(payload.code || '');
  const referenceCode = String(payload.referenceCode || codeField || '');
  const gateway = String(payload.gateway || '');
  const transactionDate = String(payload.transactionDate || '');
  const accountNumber = String(payload.accountNumber || '');

  // Idempotency check
  const [dupRows] = await pool.execute('SELECT id, status, matched_invoice_id FROM sepay_transactions WHERE sepay_id = ?', [sepayId]);
  if (dupRows.length > 0) {
    return { success: true, duplicate: true, status: dupRows[0].status, invoice_id: dupRows[0].matched_invoice_id };
  }

  if (transferType !== 'in') {
    await pool.execute(`
      INSERT INTO sepay_transactions (sepay_id, gateway, transaction_date, account_number, transfer_type, transfer_amount, content, reference_code, status, raw_payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ignored_outgoing', ?)
    `, [sepayId, gateway, transactionDate, accountNumber, transferType, transferAmount, content, referenceCode, JSON.stringify(payload)]);
    return { success: true, status: 'ignored_outgoing' };
  }

  const prefixRegex = new RegExp(`\\b(${sepayCfg.prefix}\\d{4}C\\d+S\\d+)\\b`, 'i');
  const fallbackRegex = /\b([A-Z]{2,6}\d{4}C\d+S\d+)\b/i;
  const searchStr = `${codeField} ${content}`;
  const match = searchStr.match(prefixRegex) || searchStr.match(fallbackRegex);

  let matchedInvoice = null;
  if (match) {
    const code = match[1].toUpperCase();
    const [invRows] = await pool.execute('SELECT * FROM tuition_invoices WHERE invoice_code = ?', [code]);
    if (invRows.length > 0) matchedInvoice = invRows[0];
  }

  if (!matchedInvoice) {
    await pool.execute(`
      INSERT INTO sepay_transactions (sepay_id, gateway, transaction_date, account_number, transfer_type, transfer_amount, content, reference_code, status, raw_payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unmatched', ?)
    `, [sepayId, gateway, transactionDate, accountNumber, transferType, transferAmount, content, referenceCode, JSON.stringify(payload)]);
    return { success: true, status: 'unmatched', message: 'Không tìm thấy mã hóa đơn phù hợp trong nội dung chuyển khoản' };
  }

  const newPaidAmount = Number(matchedInvoice.paid_amount || 0) + transferAmount;
  const totalAmount = Number(matchedInvoice.total_amount || 0);
  const newStatus = newPaidAmount >= totalAmount ? 'paid' : 'partial';

  await pool.execute(`
    INSERT INTO sepay_transactions (sepay_id, gateway, transaction_date, account_number, transfer_type, transfer_amount, content, reference_code, matched_invoice_id, status, raw_payload)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'matched', ?)
  `, [sepayId, gateway, transactionDate, accountNumber, transferType, transferAmount, content, referenceCode, matchedInvoice.id, JSON.stringify(payload)]);

  await pool.execute(`
    UPDATE tuition_invoices
    SET paid_amount = ?, status = ?, payment_method = 'sepay', sepay_tx_id = ?, sepay_reference = ?, paid_at = NOW()
    WHERE id = ?
  `, [newPaidAmount, newStatus, sepayId, referenceCode || sepayId, matchedInvoice.id]);

  await pool.execute(`
    INSERT INTO tuition_payments (invoice_id, class_id, student_id, month, year, amount, payment_method, reference_code, note, status, paid_at)
    VALUES (?, ?, ?, ?, ?, ?, 'sepay', ?, ?, 'completed', NOW())
  `, [
    matchedInvoice.id,
    matchedInvoice.class_id,
    matchedInvoice.student_id,
    matchedInvoice.month,
    matchedInvoice.year,
    transferAmount,
    referenceCode || sepayId,
    content.slice(0, 240)
  ]);

  if (newStatus === 'paid' && sepayCfg.auto_email) {
    sendTuitionReceiptEmail(matchedInvoice.id);
  }

  return {
    success: true,
    status: newStatus,
    invoice_id: matchedInvoice.id,
    invoice_code: matchedInvoice.invoice_code,
    paid_amount: newPaidAmount,
    total_amount: totalAmount
  };
}

// Teacher: Update default tuition rate per session for a class
app.put('/api/classes/:id/tuition-rate', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const rate = Number(req.body.tuition_per_session);
    if (req.body.tuition_per_session == null || req.body.tuition_per_session === '' ||
        !Number.isInteger(rate) || rate < 0 || rate > 2147483647)
      return res.status(400).json({error:'Học phí mỗi buổi không hợp lệ.'});
    const [updated] = await pool.execute('UPDATE classes SET tuition_per_session = ? WHERE id = ? AND teacher_id = ?', [rate, req.params.id, req.user.id]);
    if (!updated.affectedRows) return res.status(404).json({error:'Không tìm thấy lớp học.'});
    res.json({ success: true, tuition_per_session: rate });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Get attendance + tuition overview for a class & month
app.get('/api/attendance', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const classId = parseInt(req.query.class_id, 10);
    const { month: curM, year: curY } = (() => {
      const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
      return { month: vn.getUTCMonth() + 1, year: vn.getUTCFullYear() };
    })();
    const month = parseInt(req.query.month, 10) || curM;
    const year = parseInt(req.query.year, 10) || curY;

    if (!classId) return res.status(400).json({ error: 'Vui lòng chọn lớp học' });

    const [
      [clsRows],
      [students],
      [schedules],
      records,
      [existingInvoices],
      sepayCfg
    ] = await Promise.all([
      pool.execute('SELECT * FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]),
      pool.execute(`
        SELECT u.id, u.full_name, u.username, u.email, u.phone
        FROM users u
        JOIN class_members cm ON u.id = cm.student_id
        WHERE cm.class_id = ?
        ORDER BY u.full_name ASC
      `, [classId]),
      pool.execute('SELECT day_of_week, start_time, end_time FROM schedules WHERE class_id = ?', [classId]),
      getBillableAttendanceForMonth(classId, month, year),
      pool.execute('SELECT * FROM tuition_invoices WHERE class_id = ? AND month = ? AND year = ?', [classId, month, year]),
      getSepayConfig()
    ]);

    if (clsRows.length === 0) return res.status(404).json({ error: 'Không tìm thấy lớp học' });
    const cls = clsRows[0];

    const byStudent = {};
    for (const r of records) {
      if (!byStudent[r.student_id]) byStudent[r.student_id] = [];
      byStudent[r.student_id].push(r);
    }

    const invoiceByStudent = {};
    for (const inv of existingInvoices) {
      invoiceByStudent[inv.student_id] = inv;
    }

    const result = await Promise.all(
      students.map(async (st) => {
        const stRecords = byStudent[st.id] || [];
        const existingInv = invoiceByStudent[st.id] || null;
        const { invoice, attendedDays } = await syncInvoiceForStudent(
          classId,
          st.id,
          month,
          year,
          {},
          { cls, records: stRecords, existingInvoice: existingInv, sepayCfg }
        );
        return {
          student: st,
          records: stRecords,
          attendedDays,
          invoice
        };
      })
    );

    res.json({
      classInfo: cls,
      schedules,
      month,
      year,
      sepayConfigured: !!(sepayCfg.bank_code && sepayCfg.account_number),
      students: result
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Toggle or set attendance for 1 student on 1 date
async function attendanceError(classId, attend_date, entries) {
  const date = new Date(attend_date);
  const statuses = ['none','present','makeup','absent_excused','absent_unexcused'];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(attend_date) || !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0,10) !== attend_date || !Array.isArray(entries) || !entries.length ||
      entries.some(item => !item?.student_id || !statuses.includes(item.status))) {
    return 'Kiểm tra ngày học, học sinh và trạng thái điểm danh.';
  }
  const ids = new Set(entries.map(item => Number(item.student_id)));
  const [members] = await pool.execute('SELECT student_id FROM class_members WHERE class_id = ?', [classId]);
  const allowed = new Set(members.map(row => Number(row.student_id)));
  if (ids.size !== entries.length || [...ids].some(id => !allowed.has(id))) {
    return 'Danh sách có học sinh trùng hoặc không thuộc lớp.';
  }
  return null;
}

app.post('/api/attendance/toggle', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { class_id, student_id, attend_date, status, note } = req.body;
    if (!class_id || !student_id || !attend_date) {
      return res.status(400).json({ error: 'Thiếu class_id, student_id hoặc attend_date' });
    }

    const classId = parseInt(class_id, 10);
    const studentId = parseInt(student_id, 10);
    const [clsCheck] = await pool.execute('SELECT id, name, subject, grade, tuition_per_session FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]);
    if (clsCheck.length === 0) return res.status(403).json({ error: 'Không có quyền trên lớp này' });
    const error = await attendanceError(classId, attend_date, [req.body]);
    if (error) return res.status(400).json({error});

    if (!status || status === 'none') {
      await pool.execute(
        'DELETE FROM attendance_records WHERE class_id = ? AND student_id = ? AND attend_date = ?',
        [classId, studentId, attend_date]
      );
    } else {
      await pool.execute(`
        INSERT INTO attendance_records (class_id, student_id, attend_date, status, note)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (class_id, student_id, attend_date) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, updated_at = NOW()
      `, [classId, studentId, attend_date, status, note ? String(note).trim() : '']);
    }

    const [yStr, mStr] = String(attend_date).split('-');
    const synced = await syncInvoiceForStudent(classId, studentId, parseInt(mStr, 10), parseInt(yStr, 10), {}, { cls: clsCheck[0] });
    res.json({ success: true, ...synced });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Bulk mark attendance for a whole class on a specific date
app.post('/api/attendance/bulk-day', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { class_id, attend_date, entries } = req.body;
    if (!class_id || !attend_date || !Array.isArray(entries)) {
      return res.status(400).json({ error: 'Dữ liệu điểm danh không hợp lệ' });
    }

    const classId = parseInt(class_id, 10);
    const [clsCheck] = await pool.execute('SELECT id, name, subject, grade, tuition_per_session FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]);
    if (clsCheck.length === 0) return res.status(403).json({ error: 'Không có quyền trên lớp này' });

    const [yStr, mStr] = String(attend_date).split('-');
    const month = parseInt(mStr, 10);
    const year = parseInt(yStr, 10);
    const error = await attendanceError(classId, attend_date, entries);
    if (error) return res.status(400).json({error});
    const validEntries = entries;

    const toDelete = validEntries.filter((item) => !item.status || item.status === 'none').map((item) => parseInt(item.student_id, 10));
    const toUpsert = validEntries.filter((item) => item.status && item.status !== 'none');

    await Promise.all([
      toDelete.length > 0
        ? pool.query('DELETE FROM attendance_records WHERE class_id = ? AND attend_date = ? AND student_id IN (?)', [classId, attend_date, toDelete])
        : Promise.resolve(),
      toUpsert.length > 0
        ? pool.query(`
            INSERT INTO attendance_records (class_id, student_id, attend_date, status, note)
            VALUES ?
            ON CONFLICT (class_id, student_id, attend_date) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note, updated_at = NOW()
          `, [toUpsert.map((item) => [classId, parseInt(item.student_id, 10), attend_date, item.status, item.note ? String(item.note).trim() : ''])])
        : Promise.resolve()
    ]);

    const [records, [existingInvoices], sepayCfg] = await Promise.all([
      getBillableAttendanceForMonth(classId, month, year),
      pool.execute('SELECT * FROM tuition_invoices WHERE class_id = ? AND month = ? AND year = ?', [classId, month, year]),
      getSepayConfig()
    ]);

    const byStudent = {};
    for (const r of records) {
      if (!byStudent[r.student_id]) byStudent[r.student_id] = [];
      byStudent[r.student_id].push(r);
    }
    const invByStudent = {};
    for (const inv of existingInvoices) invByStudent[inv.student_id] = inv;

    await Promise.all(
      validEntries.map((item) => {
        const sid = parseInt(item.student_id, 10);
        return syncInvoiceForStudent(classId, sid, month, year, {}, {
          cls: clsCheck[0],
          records: byStudent[sid] || [],
          existingInvoice: invByStudent[sid] || null,
          sepayCfg
        });
      })
    );

    res.json({ success: true, message: `Đã lưu điểm danh ngày ${attend_date} cho ${validEntries.length} học sinh` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Pre-fill month attendance according to class weekly schedule
app.post('/api/attendance/auto-fill-schedule', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const classId = parseInt(req.body.class_id, 10);
    const month = parseInt(req.body.month, 10);
    const year = parseInt(req.body.year, 10);

    const [clsCheck] = await pool.execute('SELECT id, name, subject, grade, tuition_per_session FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]);
    if (clsCheck.length === 0) return res.status(403).json({ error: 'Không có quyền trên lớp này' });

    const [[schedules], [students]] = await Promise.all([
      pool.execute('SELECT day_of_week FROM schedules WHERE class_id = ?', [classId]),
      pool.execute('SELECT student_id FROM class_members WHERE class_id = ?', [classId])
    ]);

    const targetDays = new Set(schedules.map((s) => DAY_NAME_TO_JS_DAY[s.day_of_week]).filter((d) => d !== undefined));
    if (targetDays.size === 0) {
      return res.status(400).json({ error: 'Lớp này chưa xếp lịch học trong tuần. Hãy xếp lịch trước hoặc tự tích ngày trên lịch.' });
    }
    if (students.length === 0) return res.status(400).json({ error: 'Lớp này chưa có học sinh nào.' });

    const daysInMonth = new Date(year, month, 0).getDate();
    const bulkValues = [];
    for (let d = 1; d <= daysInMonth; d += 1) {
      const jsDay = new Date(year, month - 1, d).getDay();
      if (!targetDays.has(jsDay)) continue;
      const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      for (const st of students) {
        bulkValues.push([classId, st.student_id, dateStr, 'present']);
      }
    }

    let inserted = 0;
    if (bulkValues.length > 0) {
      const [resIns] = await pool.query(`
        INSERT INTO attendance_records (class_id, student_id, attend_date, status)
        VALUES ?
        ON CONFLICT (class_id, student_id, attend_date) DO NOTHING
      `, [bulkValues]);
      inserted = resIns.affectedRows || 0;
    }

    const [records, [existingInvoices], sepayCfg] = await Promise.all([
      getBillableAttendanceForMonth(classId, month, year),
      pool.execute('SELECT * FROM tuition_invoices WHERE class_id = ? AND month = ? AND year = ?', [classId, month, year]),
      getSepayConfig()
    ]);

    const byStudent = {};
    for (const r of records) {
      if (!byStudent[r.student_id]) byStudent[r.student_id] = [];
      byStudent[r.student_id].push(r);
    }
    const invByStudent = {};
    for (const inv of existingInvoices) invByStudent[inv.student_id] = inv;

    await Promise.all(
      students.map((st) =>
        syncInvoiceForStudent(classId, st.student_id, month, year, {}, {
          cls: clsCheck[0],
          records: byStudent[st.student_id] || [],
          existingInvoice: invByStudent[st.student_id] || null,
          sepayCfg
        })
      )
    );

    res.json({ success: true, message: `Đã điền sẵn ${inserted} lượt điểm danh theo lịch tuần của lớp!` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Update tuition overrides (unit_price, extra_fee, discount, note) for a student/month
app.post('/api/tuition/generate', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { class_id, student_id, month, year, unit_price, extra_fee, discount, note } = req.body;
    const classId = parseInt(class_id, 10);
    const m = parseInt(month, 10);
    const y = parseInt(year, 10);

    const [clsCheck] = await pool.execute('SELECT id FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]);
    if (clsCheck.length === 0) return res.status(403).json({ error: 'Không có quyền trên lớp này' });

    if (student_id) {
      const [members] = await pool.execute('SELECT student_id FROM class_members WHERE class_id = ? AND student_id = ?', [classId, student_id]);
      if (!members.length) return res.status(400).json({error:'Học sinh không thuộc lớp.'});
      const synced = await syncInvoiceForStudent(classId, parseInt(student_id, 10), m, y, { unit_price, extra_fee, discount, note });
      return res.json({ success: true, ...synced });
    }

    const [students] = await pool.execute('SELECT student_id FROM class_members WHERE class_id = ?', [classId]);
    const invoices = [];
    for (const st of students) {
      const synced = await syncInvoiceForStudent(classId, st.student_id, m, y, { unit_price, extra_fee, discount, note });
      invoices.push(synced);
    }
    res.json({ success: true, count: invoices.length, invoices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Send tuition fee notification (in-app Classroom alert + optional Email with VietQR link)
app.post('/api/tuition/notify', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { invoice_id, class_id, month, year, custom_message, origin } = req.body || {};
    const customMsg = custom_message ? String(custom_message).trim() : '';

    let targets = [];
    if (invoice_id) {
      const [rows] = await pool.execute(`
        SELECT ti.*, u.full_name AS student_name, u.email AS student_email, c.name AS class_name
        FROM tuition_invoices ti
        JOIN users u ON ti.student_id = u.id
        JOIN classes c ON ti.class_id = c.id
        WHERE ti.id = ? AND c.teacher_id = ?
      `, [parseInt(invoice_id, 10), req.user.id]);
      if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy hóa đơn' });
      const inv = rows[0];
      if (inv.status === 'paid' || Number(inv.total_amount) <= Number(inv.paid_amount)) {
        return res.status(400).json({ error: 'Học sinh này đã thanh toán đủ hoặc chưa có học phí cần đóng.' });
      }
      targets = rows;
    } else {
      const classId = parseInt(class_id, 10);
      const m = parseInt(month, 10);
      const y = parseInt(year, 10);
      if (!classId || !m || !y) {
        return res.status(400).json({ error: 'Thiếu thông tin lớp học / tháng / năm cần thông báo' });
      }
      const [clsRows] = await pool.execute('SELECT id FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]);
      if (clsRows.length === 0) return res.status(403).json({ error: 'Không có quyền trên lớp này' });

      const [rows] = await pool.execute(`
        SELECT ti.*, u.full_name AS student_name, u.email AS student_email, c.name AS class_name
        FROM tuition_invoices ti
        JOIN users u ON ti.student_id = u.id
        JOIN classes c ON ti.class_id = c.id
        WHERE ti.class_id = ? AND ti.month = ? AND ti.year = ?
          AND ti.status != 'paid' AND ti.total_amount > ti.paid_amount
      `, [classId, m, y]);
      targets = rows;
    }

    if (targets.length === 0) {
      return res.status(400).json({ error: 'Không có học sinh nào cần thông báo học phí (tất cả đã đóng hoặc chưa có buổi học).' });
    }

    const ids = targets.map((t) => t.id);
    await pool.query(
      `UPDATE tuition_invoices SET notified_at = NOW(), notify_count = notify_count + 1 WHERE id IN (?)`,
      [ids]
    );

    const sepayCfg = await getSepayConfig();
    const fallbackOrigin = `${req.protocol}://${req.get('host')}`;
    const baseUrl = String(origin || process.env.PUBLIC_URL || fallbackOrigin).replace(/\/+$/, '');

    const emailResults = await runInBatches(targets, 3, (inv) =>
      sendTuitionNoticeEmail(inv, sepayCfg, baseUrl, customMsg)
    );
    const summary = summarizeEmailBatchResults(emailResults);

    const nowIso = new Date().toISOString();
    let msg = `Đã gửi thông báo học phí cho ${targets.length} học sinh (học sinh sẽ thấy nút Thanh toán ngay trong Classroom)!`;
    if (summary.sentCount > 0) {
      msg += ` Đã gửi kèm ${summary.sentCount} email.`;
    } else if (summary.simulatedCount > 0) {
      msg += ` Đã ghi ${summary.simulatedCount} log email mô phỏng.`;
    }
    if (summary.failedCount > 0) {
      msg += ` (${summary.failedCount} email chưa gửi được: ${summary.errors[0] || 'lỗi SMTP'})`;
    }

    res.json({
      success: true,
      notifiedCount: targets.length,
      notified_at: nowIso,
      ...summary,
      warning: summary.failedCount > 0 ? summary.errors[0] : undefined,
      message: msg
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Mark invoice as paid (cash / manual transfer) or revert to unpaid
app.post('/api/tuition/invoices/:id/mark-paid', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { status, payment_method, paid_amount, note } = req.body;
    const [rows] = await pool.execute(`
      SELECT ti.* FROM tuition_invoices ti
      JOIN classes c ON ti.class_id = c.id
      WHERE ti.id = ? AND c.teacher_id = ?
    `, [req.params.id, req.user.id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy hóa đơn' });
    const inv = rows[0];

    if (status === 'unpaid') {
      await Promise.all([
        pool.execute(`
          UPDATE tuition_invoices
          SET paid_amount = 0, status = 'unpaid', payment_method = NULL, sepay_tx_id = NULL, sepay_reference = NULL, paid_at = NULL
          WHERE id = ?
        `, [inv.id]),
        pool.execute(`UPDATE tuition_payments SET status = 'reverted' WHERE invoice_id = ? AND status = 'completed'`, [inv.id])
      ]);
      return res.json({ success: true, message: 'Đã chuyển hóa đơn về Chưa thanh toán' });
    }

    const finalPaid = paid_amount !== undefined ? Math.max(0, parseInt(paid_amount, 10) || 0) : Number(inv.total_amount);
    const finalStatus = finalPaid >= Number(inv.total_amount) ? 'paid' : (finalPaid > 0 ? 'partial' : 'unpaid');
    const method = payment_method || 'cash';
    const addedAmount = Math.max(0, finalPaid - Number(inv.paid_amount || 0));

    await pool.execute(`
      UPDATE tuition_invoices
      SET paid_amount = ?, status = ?, payment_method = ?, note = COALESCE(?, note), paid_at = NOW()
      WHERE id = ?
    `, [finalPaid, finalStatus, method, note !== undefined ? note : null, inv.id]);

    if (addedAmount > 0) {
      await pool.execute(`
        INSERT INTO tuition_payments (invoice_id, class_id, student_id, month, year, amount, payment_method, reference_code, note, status, paid_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', NOW())
      `, [
        inv.id,
        inv.class_id,
        inv.student_id,
        inv.month,
        inv.year,
        addedAmount,
        method,
        inv.invoice_code,
        note !== undefined && String(note).trim() ? String(note).trim() : 'Cô Trinh xác nhận thu tiền'
      ]);
    }

    res.json({ success: true, message: 'Đã cập nhật trạng thái thanh toán!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: SePay settings
app.get('/api/teacher/sepay-config', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const cfg = await getSepayConfig();
    res.json({
      bank_code: cfg.bank_code,
      account_number: cfg.account_number,
      account_name: cfg.account_name,
      prefix: cfg.prefix,
      auto_email: cfg.auto_email,
      has_webhook_key: !!cfg.webhook_key,
      webhook_key_preview: cfg.webhook_key ? `${cfg.webhook_key.slice(0, 4)}****${cfg.webhook_key.slice(-4)}` : ''
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/teacher/sepay-config', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const { bank_code, account_number, account_name, webhook_key, prefix, auto_email } = req.body;
    const pairs = [
      ['sepay_bank_code', String(bank_code || '').trim()],
      ['sepay_account_number', String(account_number || '').trim()],
      ['sepay_account_name', String(account_name || '').trim().toUpperCase()],
      ['sepay_prefix', (String(prefix || 'HP').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'HP').slice(0, 6)],
      ['sepay_auto_email', auto_email === false || auto_email === '0' ? '0' : '1']
    ];
    if (webhook_key && String(webhook_key).trim()) {
      pairs.push(['sepay_webhook_key', String(webhook_key).trim()]);
    }
    for (const [k, v] of pairs) {
      await pool.execute(`
        INSERT INTO system_settings (setting_key, setting_value)
        VALUES (?, ?)
        ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_at = NOW()
      `, [k, v]);
    }
    sepayConfigCache = null;
    res.json({ success: true, message: 'Đã lưu cấu hình SePay & VietQR vĩnh viễn!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: SePay transaction log
app.get('/api/sepay/transactions', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const [txs] = await pool.execute(`
      SELECT st.*, ti.invoice_code, u.full_name AS student_name
      FROM sepay_transactions st
      LEFT JOIN tuition_invoices ti ON st.matched_invoice_id = ti.id
      LEFT JOIN users u ON ti.student_id = u.id
      ORDER BY st.created_at DESC
      LIMIT 50
    `);
    res.json({ transactions: txs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public SePay Webhook endpoint
app.post('/api/sepay/webhook', async (req, res) => {
  try {
    const sepayCfg = await getSepayConfig();
    if (sepayCfg.webhook_key) {
      const authHeader = String(req.headers['authorization'] || '');
      const m = authHeader.match(/^Apikey\s+(.+)$/i);
      const token = m ? m[1].trim() : '';
      if (token !== sepayCfg.webhook_key) {
        return res.status(401).json({ success: false, error: 'Invalid SePay API Key' });
      }
    }
    const result = await processSepayPayload(req.body || {});
    res.status(200).json(result);
  } catch (err) {
    console.error('SePay webhook error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Student: View own monthly tuition invoices & attended days
app.get('/api/tuition/my-invoices', authenticateToken, async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT ti.*, c.name AS class_name, c.subject, c.grade
      FROM tuition_invoices ti
      JOIN classes c ON ti.class_id = c.id
      WHERE ti.student_id = ?
      ORDER BY ti.year DESC, ti.month DESC, c.name ASC
    `, [req.user.id]);

    const sepayCfg = await getSepayConfig();
    const out = [];
    for (const inv of rows) {
      const records = await getBillableAttendanceForMonth(inv.class_id, inv.month, inv.year, req.user.id);
      const attendedDays = records
        .filter((r) => r.status === 'present' || r.status === 'makeup')
        .map((r) => Number(r.day_num));
      const remain = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));
      out.push({
        ...inv,
        attendedDays,
        remain_amount: remain,
        bank_info: {
          bank_code: sepayCfg.bank_code,
          account_number: sepayCfg.account_number,
          account_name: sepayCfg.account_name
        },
        qr_url: buildVietQrUrl(sepayCfg, remain > 0 ? remain : inv.total_amount, inv.invoice_code)
      });
    }
    res.json({ invoices: out });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public Parent Payment Page API (used by pay.html?code=...)
app.get('/api/public/invoice/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const [rows] = await pool.execute(`
      SELECT ti.*, u.full_name AS student_name, c.name AS class_name, c.subject, c.grade
      FROM tuition_invoices ti
      JOIN users u ON ti.student_id = u.id
      JOIN classes c ON ti.class_id = c.id
      WHERE ti.invoice_code = ?
    `, [code]);
    if (rows.length === 0) return res.status(404).json({ error: 'Không tìm thấy phiếu học phí này' });

    const inv = rows[0];
    const records = await getBillableAttendanceForMonth(inv.class_id, inv.month, inv.year, inv.student_id);
    const attendedDays = records
      .filter((r) => r.status === 'present' || r.status === 'makeup')
      .map((r) => Number(r.day_num));
    const sepayCfg = await getSepayConfig();
    const remain = Math.max(0, Number(inv.total_amount) - Number(inv.paid_amount));

    res.json({
      invoice: {
        ...inv,
        attendedDays,
        remain_amount: remain,
        bank_info: {
          bank_code: sepayCfg.bank_code,
          account_number: sepayCfg.account_number,
          account_name: sepayCfg.account_name
        },
        qr_url: buildVietQrUrl(sepayCfg, remain > 0 ? remain : inv.total_amount, inv.invoice_code)
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Export Excel (.xlsx) matching Cô Trinh's exact calendar template
app.get('/api/tuition/export-excel', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const classId = parseInt(req.query.class_id, 10);
    const studentId = req.query.student_id ? parseInt(req.query.student_id, 10) : null;
    const now = new Date();
    const month = parseInt(req.query.month, 10) || (now.getMonth() + 1);
    const year = parseInt(req.query.year, 10) || now.getFullYear();

    if (!classId) return res.status(400).json({ error: 'Vui lòng chọn lớp học cần xuất Excel' });

    const [clsRows] = await pool.execute('SELECT * FROM classes WHERE id = ? AND teacher_id = ?', [classId, req.user.id]);
    if (clsRows.length === 0) return res.status(404).json({ error: 'Không tìm thấy lớp học' });
    const cls = clsRows[0];

    const [students] = await pool.execute(`
      SELECT u.id, u.full_name, u.username
      FROM users u
      JOIN class_members cm ON u.id = cm.student_id
      WHERE cm.class_id = ? ${studentId ? 'AND u.id = ?' : ''}
      ORDER BY u.full_name ASC
    `, studentId ? [classId, studentId] : [classId]);

    if (students.length === 0) return res.status(404).json({ error: 'Không tìm thấy học sinh để xuất Excel' });

    const exportRows = [];
    for (const st of students) {
      const { invoice, attendedDays } = await syncInvoiceForStudent(classId, st.id, month, year);
      exportRows.push({
        studentName: st.full_name,
        username: st.username,
        className: cls.name,
        subject: cls.subject,
        sessionCount: invoice.session_count,
        unitPrice: invoice.unit_price,
        extraFee: invoice.extra_fee,
        discount: invoice.discount,
        totalAmount: invoice.total_amount,
        paidAmount: invoice.paid_amount,
        status: invoice.status,
        paymentMethod: invoice.payment_method,
        sepayReference: invoice.sepay_reference,
        paidAt: invoice.paid_at,
        invoiceCode: invoice.invoice_code,
        note: invoice.note,
        attendedDays
      });
    }

    let wb;
    let filename;
    const mm = String(month).padStart(2, '0');
    if (studentId && exportRows.length === 1) {
      const row = exportRows[0];
      wb = await buildSingleStudentWorkbook({
        month,
        year,
        subject: cls.subject,
        className: cls.name,
        studentName: row.studentName,
        unitPrice: row.unitPrice,
        extraFee: row.extraFee,
        discount: row.discount,
        sessionCount: row.sessionCount,
        totalAmount: row.totalAmount,
        paidAmount: row.paidAmount,
        status: row.status,
        note: row.note,
        invoiceCode: row.invoiceCode,
        attendedDays: row.attendedDays
      });
      filename = `HocPhi_${row.username}_T${mm}_${year}.xlsx`;
    } else {
      wb = await buildClassSummaryWorkbook({
        classInfo: cls,
        month,
        year,
        rows: exportRows
      });
      filename = `ThongKe_HocPhi_Lop${cls.id}_T${mm}_${year}.xlsx`;
    }

    const buffer = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error('Excel export error:', err);
    res.status(500).json({ error: 'Lỗi xuất file Excel: ' + err.message });
  }
});

async function computeTeacherSalaryStats(teacherId, year) {
  const [
    [invRows],
    [payAggRows],
    [paymentRows]
  ] = await Promise.all([
    pool.execute(`
      SELECT ti.month, ti.class_id, c.name AS class_name, c.subject, c.color,
             SUM(ti.session_count) AS sessions,
             SUM(ti.total_amount) AS expected,
             SUM(ti.paid_amount) AS paid,
             SUM(CASE WHEN ti.status = 'paid' THEN 1 ELSE 0 END) AS paid_students,
             COUNT(*) AS total_students
      FROM tuition_invoices ti
      JOIN classes c ON ti.class_id = c.id
      WHERE c.teacher_id = ? AND ti.year = ?
      GROUP BY ti.month, ti.class_id, c.name, c.subject, c.color
      ORDER BY ti.month ASC, c.name ASC
    `, [teacherId, year]),
    pool.execute(`
      SELECT tp.month, tp.payment_method, SUM(tp.amount) AS method_total
      FROM tuition_payments tp
      JOIN classes c ON tp.class_id = c.id
      WHERE c.teacher_id = ? AND tp.year = ? AND tp.status = 'completed'
      GROUP BY tp.month, tp.payment_method
    `, [teacherId, year]),
    pool.execute(`
      SELECT tp.*, u.full_name AS student_name, u.username, c.name AS class_name, ti.invoice_code
      FROM tuition_payments tp
      JOIN classes c ON tp.class_id = c.id
      JOIN users u ON tp.student_id = u.id
      LEFT JOIN tuition_invoices ti ON tp.invoice_id = ti.id
      WHERE c.teacher_id = ? AND tp.year = ?
      ORDER BY tp.paid_at DESC, tp.id DESC
      LIMIT 120
    `, [teacherId, year])
  ]);

  const monthsMap = {};
  for (let m = 1; m <= 12; m += 1) {
    monthsMap[m] = {
      month: m,
      sessions: 0,
      expected: 0,
      paid: 0,
      unpaid: 0,
      sepayPaid: 0,
      cashPaid: 0,
      paidStudents: 0,
      totalStudents: 0,
      collectionRate: 0
    };
  }

  const byClassByMonth = { '0': {} };
  for (let m = 1; m <= 12; m += 1) byClassByMonth[String(m)] = {};

  for (const r of invRows) {
    const m = Number(r.month);
    const sessions = Number(r.sessions || 0);
    const expected = Number(r.expected || 0);
    const paid = Number(r.paid || 0);
    const unpaid = Math.max(0, expected - paid);
    const paidStudents = Number(r.paid_students || 0);
    const totalStudents = Number(r.total_students || 0);

    if (monthsMap[m]) {
      monthsMap[m].sessions += sessions;
      monthsMap[m].expected += expected;
      monthsMap[m].paid += paid;
      monthsMap[m].paidStudents += paidStudents;
      monthsMap[m].totalStudents += totalStudents;
    }

    const mKey = String(m);
    byClassByMonth[mKey][r.class_id] = {
      class_id: r.class_id,
      class_name: r.class_name,
      subject: r.subject,
      color: r.color || '#E7786B',
      sessions,
      expected,
      paid,
      unpaid,
      paidStudents,
      totalStudents
    };

    if (!byClassByMonth['0'][r.class_id]) {
      byClassByMonth['0'][r.class_id] = {
        class_id: r.class_id,
        class_name: r.class_name,
        subject: r.subject,
        color: r.color || '#E7786B',
        sessions: 0,
        expected: 0,
        paid: 0,
        unpaid: 0,
        paidStudents: 0,
        totalStudents: 0
      };
    }
    const yrCls = byClassByMonth['0'][r.class_id];
    yrCls.sessions += sessions;
    yrCls.expected += expected;
    yrCls.paid += paid;
    yrCls.unpaid = Math.max(0, yrCls.expected - yrCls.paid);
  }

  for (const p of payAggRows) {
    const m = Number(p.month);
    const amt = Number(p.method_total || 0);
    if (!monthsMap[m]) continue;
    if (p.payment_method === 'sepay') monthsMap[m].sepayPaid += amt;
    else monthsMap[m].cashPaid += amt;
  }

  const months = [];
  const yearlyTotals = { sessions: 0, expected: 0, paid: 0, unpaid: 0, sepayPaid: 0, cashPaid: 0, collectionRate: 0 };

  for (let m = 1; m <= 12; m += 1) {
    const row = monthsMap[m];
    // Reconcile sepayPaid + cashPaid so it stays accurate even if legacy paid invoices weren't split cleanly
    if (row.sepayPaid + row.cashPaid === 0 && row.paid > 0) {
      row.cashPaid = row.paid;
    }
    row.unpaid = Math.max(0, row.expected - row.paid);
    row.collectionRate = row.expected > 0 ? Math.min(100, Math.round((row.paid / row.expected) * 100)) : 0;
    months.push(row);

    yearlyTotals.sessions += row.sessions;
    yearlyTotals.expected += row.expected;
    yearlyTotals.paid += row.paid;
    yearlyTotals.sepayPaid += row.sepayPaid;
    yearlyTotals.cashPaid += row.cashPaid;
  }
  yearlyTotals.unpaid = Math.max(0, yearlyTotals.expected - yearlyTotals.paid);
  yearlyTotals.collectionRate = yearlyTotals.expected > 0
    ? Math.min(100, Math.round((yearlyTotals.paid / yearlyTotals.expected) * 100))
    : 0;

  const classMapNormalized = {};
  for (const key of Object.keys(byClassByMonth)) {
    classMapNormalized[key] = Object.values(byClassByMonth[key]).sort((a, b) => b.paid - a.paid || b.expected - a.expected);
  }

  return {
    year,
    yearlyTotals,
    months,
    byClassByMonth: classMapNormalized,
    payments: paymentRows
  };
}

// Teacher: Monthly salary statistics + payment ledger
app.get('/api/teacher/salary-stats', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
    const year = parseInt(req.query.year, 10) || vn.getUTCFullYear();
    const stats = await computeTeacherSalaryStats(req.user.id, year);
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Teacher: Export yearly salary & payment history Excel
app.get('/api/tuition/export-salary-excel', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return res.status(403).json({ error: 'Chỉ giáo viên có quyền' });
    const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
    const year = parseInt(req.query.year, 10) || vn.getUTCFullYear();
    const stats = await computeTeacherSalaryStats(req.user.id, year);
    const wb = await buildYearlySalaryWorkbook(stats);
    const buffer = await wb.xlsx.writeBuffer();
    const filename = `ThongKe_TienLuong_Nam_${year}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error('Export yearly salary error:', err);
    res.status(500).json({ error: 'Lỗi xuất Excel thống kê lương: ' + err.message });
  }
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('Unhandled express error:', err);
  res.status(500).json({ error: 'Đã xảy ra sự cố nội bộ trên máy chủ: ' + err.message });
});

// Socket.IO and Express must share the same HTTP server, including on Vercel.
server.initializeDatabase = initializeDatabase;
module.exports = server;
if (require.main === module && !onVercel) {
  server.listen(PORT, () => console.log('Lớp học Cô Trinh · http://localhost:' + PORT));
}
