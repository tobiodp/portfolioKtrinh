function updateQuickNav(tab) {
  const nav = document.getElementById('quickNav');
  const active = nav.querySelector('[data-tab="' + tab + '"]') || nav.lastElementChild;
  for (const button of nav.children) {
    if (button === active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

function filterStudy(state) {
  const tools = document.getElementById('studyTools');
  const cards = document.querySelectorAll('#studentAssignmentsList [data-study]');
  const progress = tools.querySelector('progress');
  let completed = 0, visible = 0;
  for (const card of cards) {
    if (card.dataset.study !== '1') completed++;
    card.hidden = !!state && Number(card.dataset.study) !== state;
    if (!card.hidden) visible++;
  }
  progress.max = cards.length;
  progress.value = completed;
  tools.querySelector('label').textContent = 'Em đã nộp ' + completed + '/' + cards.length + ' bài';
  tools.querySelectorAll('button').forEach((button, i) => button.setAttribute('aria-pressed', i === state));
  tools.querySelector('p').textContent = visible ? '' : ['','Em đã nộp đủ bài.','Không có bài chờ chấm.','Chưa có bài được chấm.'][state];
}

function filterFees() {
  const query = normalizeSearch(document.getElementById('feeQuery').value.trim());
  const state = document.getElementById('feeState').value;
  const rows = document.querySelectorAll('#tuitionStudentsBody [data-fee]');
  let visible = 0;
  for (const row of rows) {
    row.hidden = (state && row.dataset.fee !== state) || !normalizeSearch(row.cells[0].textContent).includes(query);
    if (!row.hidden) visible++;
  }
  document.getElementById('feeCount').textContent = visible ? visible + '/' + rows.length + ' học sinh' : 'Không tìm thấy học sinh phù hợp';
}

let reviewingInvoice = false;
async function markInvoicePaid(invoiceId, status) {
  if (reviewingInvoice) return;
  const bill = tuitionCache;
  const item = bill?.students.find(s => Number(s.invoice.id) === Number(invoiceId));
  if (!item) return showToast('Vui lòng tải lại danh sách học phí.', 'error');
  const undo = status === 'unpaid';
  const inv = item.invoice;
  const paid = Number(inv.paid_amount || 0);
  const amount = undo ? paid : Number(inv.total_amount) - paid;
  if (!undo && !(amount > 0)) return showToast('Hóa đơn không còn số tiền cần thu.', 'error');
  const dialog = document.getElementById('cashReview');
  dialog.dataset.undo = undo;
  dialog.querySelector('h2').textContent = undo ? 'Hoàn tác thanh toán?' : 'Cô đã nhận tiền mặt?';
  dialog.querySelector('#cashInfo').textContent = item.student.full_name + ' · ' + bill.classInfo.name + '\nTháng ' + bill.month + '/' + bill.year + ' · ' + inv.invoice_code;
  dialog.querySelector('strong').textContent = fmtVnd(amount) + ' đ';
  dialog.querySelector('#cashNote').textContent = undo
    ? 'Mọi khoản đã ghi nhận trên hóa đơn này, kể cả chuyển khoản, sẽ bị hủy. Hệ thống không chuyển tiền trả lại.'
    : (paid ? 'Đã đóng ' + fmtVnd(paid) + ' đ. ' : '') + 'Chỉ xác nhận khi đã nhận đủ số tiền trên.';
  dialog.querySelector('#cashAccept').textContent = undo ? 'Hoàn tác tất cả' : 'Đã nhận đủ';
  reviewingInvoice = true;
  try {
    dialog.returnValue = '';
    dialog.showModal();
    await new Promise(resolve => dialog.addEventListener('close', resolve, {once:true}));
    if (dialog.returnValue !== 'ok') return;
    if (bill !== tuitionCache) return showToast('Dữ liệu đã thay đổi. Vui lòng kiểm tra lại.', 'error');
    const res = await fetch(API_BASE + '/api/tuition/invoices/' + invoiceId + '/mark-paid', {
      method:'POST', headers:getAuthHeaders(), body:JSON.stringify({status, payment_method:'cash'})
    });
    const data = await res.json();
    showToast(res.ok ? data.message : data.error || 'Không cập nhật được hóa đơn.', res.ok ? 'success' : 'error');
    if (res.ok) await loadTeacherTuition();
  } catch {
    showToast('Chưa xác định được kết quả. Tải lại học phí để kiểm tra trước khi thử lại.', 'error');
  } finally {
    reviewingInvoice = false;
  }
}
