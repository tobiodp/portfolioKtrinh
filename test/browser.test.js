const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { promisify } = require('node:util');
const execFile = promisify(require('node:child_process').execFile);

function checkClassroom() {
  const byId = id => document.getElementById(id);
  const check = (ok, label) => { if (!ok) throw Error(label); };
  try {
    openCreateStudentAccountModal();
    check(!byId('studentAccountModal').classList.contains('hidden'), 'create student');
    studentAccountsCache = [{id:7, full_name:'An', email:'an@example.org'}];
    openEditStudentAccountModal(7);
    check(byId('saEmail').value === 'an@example.org', 'edit student');
    tuitionCache = {classInfo:{tuition_per_session:0}, students:[
      {student:{id:7,full_name:'An'},invoice:{id:1,total_amount:50000,paid_amount:0,status:'unpaid',invoice_code:'TEST01'},attendedDays:[2]}
    ]};
    renderTuitionFromCache();
    check(byId('classTuitionRateInput').value === '0', 'zero rate');
    check(document.querySelector('[onclick^="notifySingleStudentTuition"]'), 'notify student');
    byId('feeState').value = 'paid';
    filterFees();
    check(document.querySelector('[data-fee]').hidden, 'fee filter');
    openSubmitModal(1);
    byId('subContent').value = 'draft';
    openSubmitModal(2);
    check(!byId('subContent').value, 'student draft');
    check(!renderAttachmentHTML('/uploads/test.pdf').includes('<img'), 'PDF');
    document.body.dataset.check = 'passed';
  } catch (e) { document.body.dataset.check = e.message; }
}

test('Chrome: tài khoản học sinh, học phí và bài tập', {skip:!process.env.CHROME_BIN}, async t => {
  const root = path.join(__dirname,'../public');
  const app = require('express')();
  const page = fs.readFileSync(path.join(root,'classroom.html'),'utf8');
  app.get('/', (_,res) => res.send(page.replace('</body>',
    '<script>addEventListener("DOMContentLoaded", '+checkClassroom.toString()+')</script></body>')));
  app.use('/assets',require('express').static(path.join(root,'assets')));
  const server = app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const profile = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'classroom-check-'));
  t.after(() => fs.rmSync(profile,{recursive:true,force:true,maxRetries:5}));
  const {stdout} = await execFile(process.env.CHROME_BIN,[
    '--headless','--disable-gpu','--disable-background-networking','--no-first-run',
    '--user-data-dir='+profile,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--dump-dom','http://127.0.0.1:'+server.address().port
  ],{timeout:30000,maxBuffer:5000000,windowsHide:true});
  assert.equal(stdout.match(/data-check="([^"]+)"/)?.[1],'passed');
});
