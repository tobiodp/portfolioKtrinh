const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');

test('Classroom HTTP với hai lớp độc lập', async t => {
  t.mock.method(require('dotenv'), 'config', () => ({}));
  process.env.VERCEL = '1';
  process.env.SMTP_USER = process.env.SMTP_PASS = process.env.EMAIL_WEBHOOK_URL = '';
  process.env.JWT_SECRET = require('node:crypto').randomUUID();
  const db = new DatabaseSync(':memory:');
  db.function('NOW', () => new Date().toISOString());
  db.exec(`
    CREATE TABLE classes(id INTEGER PRIMARY KEY, teacher_id INT, name TEXT, color TEXT, subject TEXT, grade TEXT, description TEXT, tuition_per_session INT);
    INSERT INTO classes(id,teacher_id) VALUES (10,1),(20,2);
    CREATE TABLE users(id INTEGER PRIMARY KEY, full_name TEXT, email TEXT, phone TEXT, username TEXT, role TEXT, password_hash TEXT);
    INSERT INTO users(id) VALUES (1),(2),(3),(4);
    ALTER TABLE users ADD COLUMN is_active INT DEFAULT 1;
    UPDATE users SET role='teacher',email='teacher@example.org' WHERE id=1;
    UPDATE users SET email='student@example.org',full_name='An' WHERE id=3;
    CREATE TABLE email_logs(recipient_email TEXT,subject TEXT,body TEXT,status TEXT);
    CREATE TABLE system_settings(setting_key TEXT,setting_value TEXT);
    CREATE TABLE leads(id INTEGER PRIMARY KEY,name TEXT,phone TEXT,grade TEXT,format TEXT,note TEXT,created_at TEXT);
    CREATE TABLE class_members(class_id INT, student_id INT, joined_at TEXT, UNIQUE(class_id,student_id));
    INSERT INTO class_members(class_id,student_id) VALUES (10,3),(20,4);
    CREATE TABLE assignments(id INTEGER PRIMARY KEY, class_id INT, teacher_id INT, title TEXT,
      description TEXT, due_date TEXT, attachment_url TEXT, created_at TEXT);
    CREATE TABLE submissions(id INTEGER PRIMARY KEY, assignment_id INT, student_id INT, content TEXT,
      attachment_url TEXT, submitted_at TEXT, score TEXT, feedback TEXT, UNIQUE(assignment_id,student_id));
    CREATE TABLE schedules(id INTEGER PRIMARY KEY, class_id INT, day_of_week TEXT,
      start_time TEXT, end_time TEXT, room_location TEXT);
  `);
  t.mock.method(require('../db').pool, 'execute', async (sql, args = []) => {
    const rows = db.prepare(sql).all(...args);
    rows.affectedRows = db.prepare('SELECT changes() AS n').get().n;
    rows.insertId = rows[0]?.id;
    return [rows];
  });
  const server = require('../server');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); db.close(); });

  async function api(id, method, path, body, expected = 200) {
    const token = jwt.sign({id,role:id <= 2 ? 'teacher' : 'student'}, process.env.JWT_SECRET);
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method, headers: {Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
      body: JSON.stringify(body)
    });
    const data = await res.json();
    assert.equal(res.status, expected, method + ' ' + path + ' ' + JSON.stringify(data));
    return data;
  }

  await t.test('Tạo lớp miễn phí, cập nhật học phí, thêm học sinh và đăng nhập', async () => {
    const {classId} = await api(1,'POST','classes',{name:'Toán',subject:'Toán',grade:'7',tuition_per_session:'0'});
    const path = 'classes/' + classId;
    assert.equal(db.prepare('SELECT tuition_per_session FROM classes WHERE id=?').get(classId).tuition_per_session,0);
    await api(2,'PUT',path+'/tuition-rate',{tuition_per_session:50000},404);
    await api(1,'PUT',path+'/tuition-rate',{tuition_per_session:-1},400);
    await api(1,'PUT',path+'/tuition-rate',{tuition_per_session:50000});
    const student = {username:'test_student',password:'test-only-pwd',full_name:'Học sinh'};
    await api(2,'POST',path+'/students',student,404);
    await api(1,'POST',path+'/students',student);
    await api(3,'GET',path+'/students',undefined,403);
    const {students} = await api(1,'GET',path+'/students');
    assert.equal(students.length,1);
    assert.equal(students[0].username,student.username);
    const result = await api(3,'POST','auth/login',student);
    assert.equal(jwt.verify(result.token,process.env.JWT_SECRET).id,students[0].id);
    await api(1,'DELETE',path+'/students/'+students[0].id);
    assert.equal((await api(1,'GET',path+'/students')).students.length,0);
  });

  await t.test('Giao, nộp, chấm điểm 0, nộp lại và phân quyền theo lớp', async () => {
    const task = {class_id:10, title:'Bài tập'};
    await api(2,'POST','assignments',task,404);
    assert.equal((await api(1,'POST','assignments',task)).assignmentId,1);
    const submit = 'assignments/1/submit';
    await api(4,'POST',submit,{content:'xyz'},404);
    await api(3,'POST',submit,{content:' '},400);
    await api(3,'POST',submit,{content:'Bài làm'});
    const list = 'assignments/1/submissions';
    assert.equal((await api(2,'GET',list)).submissions.length,0);
    assert.equal((await api(1,'GET',list)).submissions[0].content,'Bài làm');
    const grade = 'submissions/1/grade';
    await api(2,'POST',grade,{score:9},404);
    await api(3,'POST',grade,{score:9},403);
    for (const score of ['',-1,11,null,'X']) await api(1,'POST',grade,{score},400);
    await api(1,'POST',grade,{score:0,feedback:'Làm lại'});
    assert.equal((await api(3,'GET','assignments')).assignments[0].score,'0');
    await api(3,'POST',submit,{attachment_url:'/uploads/bai.pdf'});
    const {submissions} = await api(1,'GET',list);
    assert.equal(submissions.length,1);
    assert.equal(submissions[0].score,null);
    assert.equal(submissions[0].feedback,null);
    await api(2,'DELETE','assignments/1',undefined,404);
    await api(1,'DELETE','assignments/1');
  });

  await t.test('Kiểm tra điểm danh và hóa đơn trước khi ghi dữ liệu', async () => {
    const entry = {class_id:10, student_id:4, attend_date:'2026-02-28', status:'present'};
    await api(1,'POST','attendance/toggle',entry,400);
    await api(1,'POST','attendance/toggle',{...entry,student_id:3,attend_date:'2026-02-29'},400);
    const member = {...entry,student_id:3};
    await api(1,'POST','attendance/bulk-day',{...entry,entries:[member,member]},400);
    await api(1,'POST','tuition/generate',{...entry,month:2,year:2026},400);
  });

  await t.test('Đăng ký học thử, xem danh sách và mô phỏng nhắc lịch', async () => {
    await api(3,'POST','leads',{name:'Test',phone:'0900000000'});
    await api(3,'GET','teacher/leads',undefined,403);
    assert.equal((await api(1,'GET','teacher/leads')).leads.length,1);
    const info = await api(1,'GET','teacher/today-classes');
    assert.equal(info.autoReminders,false);
    const {scheduleId} = await api(1,'POST','schedules',{class_id:10,day_of_week:info.todayName,start_time:'12:00',end_time:'13:00'});
    const result = await api(1,'POST','teacher/send-today-reminders',{});
    assert.equal(result.simulatedCount,1);
    await api(1,'DELETE','schedules/'+scheduleId);
  });

  await t.test('Tạo, đổi, xem, xóa lịch và kiểm tra giờ học', async () => {
    const slot = {class_id:10,day_of_week:'Thứ 2',start_time:'08:00',end_time:'09:00'};
    await api(1,'POST','schedules',{...slot,end_time:'07:00'},400);
    await api(2,'POST','schedules',slot,404);
    assert.equal((await api(1,'POST','schedules',slot)).scheduleId,1);
    await api(1,'PUT','schedules/1',{...slot,class_id:20},404);
    await api(2,'PUT','schedules/1',{...slot,class_id:20},404);
    await api(1,'PUT','schedules/1',{...slot,end_time:'10:00'});
    assert.equal((await api(3,'GET','schedules')).schedules[0].end_time,'10:00');
    assert.equal((await api(4,'GET','schedules')).schedules.length,0);
    await api(2,'DELETE','schedules/1',undefined,404);
    await api(1,'DELETE','schedules/1');
    assert.equal((await api(1,'GET','schedules')).schedules.length,0);
  });
});
