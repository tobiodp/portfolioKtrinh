const ExcelJS = require('exceljs');

const THIN_BLACK = { style: 'thin', color: { argb: 'FF000000' } };
const ALL_BORDERS = {
  top: THIN_BLACK,
  left: THIN_BLACK,
  bottom: THIN_BLACK,
  right: THIN_BLACK
};

function formatVnd(amount) {
  const n = Math.round(Number(amount) || 0);
  return n.toLocaleString('vi-VN');
}

function getDaysInMonth(month, year) {
  return new Date(year, month, 0).getDate();
}

function sanitizeSheetName(raw, usedNames) {
  let clean = String(raw || 'HocSinh')
    .replace(/[\\/*?:\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) clean = 'HocSinh';
  clean = clean.slice(0, 28);
  let candidate = clean;
  let idx = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    const suffix = `_${idx}`;
    candidate = clean.slice(0, 31 - suffix.length) + suffix;
    idx += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

function buildCalendarMatrix(month, year) {
  const totalDays = getDaysInMonth(month, year);
  const firstJsDay = new Date(year, month - 1, 1).getDay(); // 0=Sun..6=Sat
  const offset = (firstJsDay + 6) % 7; // 0=Mon..6=Sun
  const weeks = [];
  let currentWeek = new Array(7).fill(null);

  for (let day = 1; day <= totalDays; day += 1) {
    const col = (offset + day - 1) % 7;
    currentWeek[col] = day;
    if (col === 6 || day === totalDays) {
      weeks.push(currentWeek);
      currentWeek = new Array(7).fill(null);
    }
  }
  return weeks;
}

function styleRangeBorder(sheet, startRow, startCol, endRow, endCol) {
  for (let r = startRow; r <= endRow; r += 1) {
    for (let c = startCol; c <= endCol; c += 1) {
      sheet.getCell(r, c).border = ALL_BORDERS;
    }
  }
}

/**
 * Build a student monthly calendar sheet matching Cô Trinh's exact Excel layout.
 * @param {ExcelJS.Workbook} workbook
 * @param {object} data
 */
function buildStudentCalendarSheet(workbook, data, usedNames = new Set()) {
  const month = Number(data.month);
  const year = Number(data.year);
  const daysInMonth = getDaysInMonth(month, year);
  const mm = String(month).padStart(2, '0');
  const subjectText = (data.subject || 'TOÁN').toUpperCase();
  const className = data.className || '';
  const studentName = data.studentName || '';
  const unitPrice = Number(data.unitPrice || 0);
  const extraFee = Number(data.extraFee || 0);
  const discount = Number(data.discount || 0);
  const attendedDays = new Set((data.attendedDays || []).map(Number));
  const sessionCount = Number(data.sessionCount != null ? data.sessionCount : attendedDays.size);
  const totalAmount = Number(
    data.totalAmount != null
      ? data.totalAmount
      : Math.max(0, sessionCount * unitPrice + extraFee - discount)
  );
  const statusLabel =
    data.status === 'paid'
      ? 'ĐÃ THANH TOÁN'
      : data.status === 'partial'
        ? `ĐÃ ĐÓNG ${formatVnd(data.paidAmount || 0)}đ`
        : 'CHƯA THANH TOÁN';

  const sheetTitle = sanitizeSheetName(data.sheetName || studentName || 'Phieu_Hoc_Phi', usedNames);
  const sheet = workbook.addWorksheet(sheetTitle, {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 1 }
  });

  // 7 columns: THỨ 2 -> CHỦ NHẬT
  sheet.columns = [
    { width: 15 },
    { width: 15 },
    { width: 15 },
    { width: 15 },
    { width: 15 },
    { width: 15 },
    { width: 15 }
  ];

  // Row 1: HỌC PHÍ THÁNG X
  sheet.mergeCells('A1:G1');
  const r1 = sheet.getCell('A1');
  r1.value = `HỌC PHÍ THÁNG ${month}`;
  r1.font = { name: 'Times New Roman', size: 15, bold: true };
  r1.alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(1).height = 24;

  // Row 2: MÔN ...
  sheet.mergeCells('A2:G2');
  const r2 = sheet.getCell('A2');
  r2.value = `MÔN ${subjectText}`;
  r2.font = { name: 'Times New Roman', size: 14, bold: true };
  r2.alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(2).height = 22;

  // Row 3: Từ ngày ... đến ...
  sheet.mergeCells('A3:G3');
  const r3 = sheet.getCell('A3');
  r3.value = `Từ ngày 1/${month}/${year} đến ${daysInMonth}/${month}/${year}`;
  r3.font = { name: 'Times New Roman', size: 12 };
  r3.alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(3).height = 20;

  // Row 4: LỊCH DẠY / LỚP / HỌC SINH
  sheet.mergeCells('A4:G4');
  const r4 = sheet.getCell('A4');
  r4.value = studentName
    ? `LỚP: ${className.toUpperCase()}  —  HỌC SINH: ${studentName.toUpperCase()}${data.invoiceCode ? `  (${data.invoiceCode})` : ''}`
    : `LỊCH DẠY: ${className.toUpperCase()}`;
  r4.font = { name: 'Times New Roman', size: 12, bold: true };
  r4.alignment = { horizontal: 'left', vertical: 'middle' };
  sheet.getRow(4).height = 22;

  // Row 5: THÁNG MM/YYYY
  sheet.mergeCells('A5:G5');
  const r5 = sheet.getCell('A5');
  r5.value = `THÁNG ${mm}/${year}`;
  r5.font = { name: 'Times New Roman', size: 12, bold: true, italic: true };
  r5.alignment = { horizontal: 'center', vertical: 'middle' };
  styleRangeBorder(sheet, 5, 1, 5, 7);
  sheet.getRow(5).height = 22;

  // Row 6: THỨ 2 .. CHỦ NHẬT
  const dayHeaders = ['THỨ 2', 'THỨ 3', 'THỨ 4', 'THỨ 5', 'THỨ 6', 'THỨ 7', 'CHỦ NHẬT'];
  dayHeaders.forEach((label, idx) => {
    const cell = sheet.getCell(6, idx + 1);
    cell.value = label;
    cell.font = { name: 'Times New Roman', size: 12, bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle' };
    cell.border = ALL_BORDERS;
  });
  sheet.getRow(6).height = 22;

  // Calendar week rows
  const weeks = buildCalendarMatrix(month, year);
  let rowCursor = 7;
  for (const week of weeks) {
    sheet.getRow(rowCursor).height = 22;
    for (let col = 0; col < 7; col += 1) {
      const cell = sheet.getCell(rowCursor, col + 1);
      const dayVal = week[col];
      cell.value = dayVal || '';
      cell.font = { name: 'Times New Roman', size: 12 };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
      cell.border = ALL_BORDERS;
      if (dayVal && attendedDays.has(dayVal)) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFFFFF00' }
        };
        cell.font = { name: 'Times New Roman', size: 12, bold: true };
      }
    }
    rowCursor += 1;
  }

  // Row: Tổng: X buổi
  sheet.mergeCells(rowCursor, 1, rowCursor, 7);
  const totalSessCell = sheet.getCell(rowCursor, 1);
  totalSessCell.value = `Tổng: ${sessionCount} buổi`;
  totalSessCell.font = { name: 'Times New Roman', size: 12, bold: true };
  totalSessCell.alignment = { horizontal: 'center', vertical: 'middle' };
  styleRangeBorder(sheet, rowCursor, 1, rowCursor, 7);
  sheet.getRow(rowCursor).height = 22;
  rowCursor += 1;

  // Footer 2 rows: Ghi chú | Số buổi / Học phí | Tổng học phí
  const f1 = rowCursor;
  const f2 = rowCursor + 1;
  sheet.getRow(f1).height = 22;
  sheet.getRow(f2).height = 22;

  sheet.mergeCells(f1, 1, f2, 1);
  const noteCell = sheet.getCell(f1, 1);
  const noteParts = ['Ghi chú'];
  if (data.note) noteParts.push(data.note);
  noteParts.push(statusLabel);
  noteCell.value = noteParts.join('\n');
  noteCell.font = { name: 'Times New Roman', size: 11, bold: true };
  noteCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };

  sheet.mergeCells(f1, 2, f1, 3);
  const sbCell = sheet.getCell(f1, 2);
  sbCell.value = `Số buổi học: ${sessionCount} buổi`;
  sbCell.font = { name: 'Times New Roman', size: 12 };
  sbCell.alignment = { horizontal: 'left', vertical: 'middle' };

  sheet.mergeCells(f2, 2, f2, 3);
  const hpCell = sheet.getCell(f2, 2);
  hpCell.value = `Học phí: ${formatVnd(unitPrice)}đ/buổi`;
  hpCell.font = { name: 'Times New Roman', size: 12 };
  hpCell.alignment = { horizontal: 'left', vertical: 'middle' };

  sheet.mergeCells(f1, 4, f2, 7);
  const sumCell = sheet.getCell(f1, 4);
  const baseSum = sessionCount * unitPrice;
  let sumText = `Tổng học phí: ${sessionCount} buổi x ${formatVnd(unitPrice)}đ = ${formatVnd(baseSum)}đ`;
  if (extraFee > 0 || discount > 0) {
    const extras = [];
    if (extraFee > 0) extras.push(`+ Phụ phí ${formatVnd(extraFee)}đ`);
    if (discount > 0) extras.push(`- Giảm trừ ${formatVnd(discount)}đ`);
    sumText += `\n${extras.join(' ')} = ${formatVnd(totalAmount)}đ`;
  }
  sumCell.value = sumText;
  sumCell.font = { name: 'Times New Roman', size: 12, bold: true };
  sumCell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };

  styleRangeBorder(sheet, f1, 1, f2, 7);
  return sheet;
}

async function buildSingleStudentWorkbook(studentData) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Classroom Cô Trinh';
  wb.created = new Date();
  buildStudentCalendarSheet(wb, studentData, new Set());
  return wb;
}

async function buildClassSummaryWorkbook({ classInfo, month, year, rows }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Classroom Cô Trinh';
  wb.created = new Date();
  const usedNames = new Set();

  const summary = wb.addWorksheet(sanitizeSheetName('Thong_Ke_Tong_Hop', usedNames), {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1 }
  });

  summary.columns = [
    { width: 6 },   // A: STT
    { width: 24 },  // B: Họ tên
    { width: 16 },  // C: Tài khoản
    { width: 12 },  // D: Số buổi
    { width: 14 },  // E: Đơn giá
    { width: 13 },  // F: Phụ phí
    { width: 13 },  // G: Giảm trừ
    { width: 16 },  // H: Tổng phải đóng
    { width: 15 },  // I: Đã đóng
    { width: 15 },  // J: Còn nợ
    { width: 16 },  // K: Trạng thái
    { width: 22 },  // L: Hình thức / SePay
    { width: 18 },  // M: Ngày thanh toán
    { width: 18 },  // N: Mã hóa đơn
    { width: 32 }   // O: Ngày đi học
  ];

  const mm = String(month).padStart(2, '0');
  summary.mergeCells('A1:O1');
  const t1 = summary.getCell('A1');
  t1.value = `THỐNG KÊ ĐIỂM DANH & HỌC PHÍ THÁNG ${mm}/${year}`;
  t1.font = { name: 'Times New Roman', size: 15, bold: true };
  t1.alignment = { horizontal: 'center', vertical: 'middle' };
  summary.getRow(1).height = 26;

  summary.mergeCells('A2:O2');
  const t2 = summary.getCell('A2');
  t2.value = classInfo
    ? `Lớp: ${classInfo.name} (${classInfo.grade} - ${classInfo.subject})  |  Đơn giá mặc định: ${formatVnd(classInfo.tuition_per_session || 60000)}đ/buổi`
    : `Tất cả các lớp học tháng ${mm}/${year}`;
  t2.font = { name: 'Times New Roman', size: 12, italic: true };
  t2.alignment = { horizontal: 'center', vertical: 'middle' };
  summary.getRow(2).height = 20;

  const headers = [
    'STT',
    'Họ và tên học sinh',
    'Tài khoản',
    'Số buổi',
    'Đơn giá (đ)',
    'Phụ phí (đ)',
    'Giảm trừ (đ)',
    'Tổng học phí (đ)',
    'Đã đóng (đ)',
    'Còn nợ (đ)',
    'Trạng thái',
    'Hình thức / Mã SePay',
    'Ngày thanh toán',
    'Mã hóa đơn',
    'Các ngày đi học'
  ];

  summary.getRow(4).height = 26;
  headers.forEach((h, idx) => {
    const cell = summary.getCell(4, idx + 1);
    cell.value = h;
    cell.font = { name: 'Times New Roman', size: 11, bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3EDE2' } };
    cell.border = ALL_BORDERS;
  });

  const startDataRow = 5;
  rows.forEach((row, idx) => {
    const rIdx = startDataRow + idx;
    const totalAmount = Number(row.totalAmount || 0);
    const paidAmount = Number(row.paidAmount || 0);
    const remain = Math.max(0, totalAmount - paidAmount);
    const statusText =
      row.status === 'paid'
        ? 'Đã thanh toán'
        : row.status === 'partial'
          ? 'Đóng một phần'
          : 'Chưa đóng';
    const methodText =
      row.paymentMethod === 'sepay'
        ? `SePay${row.sepayReference ? ` (${row.sepayReference})` : ''}`
        : row.paymentMethod === 'cash'
          ? 'Tiền mặt'
          : row.paymentMethod === 'bank_transfer'
            ? 'Chuyển khoản tay'
            : '-';
    const paidAtText = row.paidAt
      ? new Date(row.paidAt).toLocaleString('vi-VN')
      : '-';

    const vals = [
      idx + 1,
      row.studentName,
      row.username,
      Number(row.sessionCount || 0),
      Number(row.unitPrice || 0),
      Number(row.extraFee || 0),
      Number(row.discount || 0),
      totalAmount,
      paidAmount,
      remain,
      statusText,
      methodText,
      paidAtText,
      row.invoiceCode || '-',
      (row.attendedDays || []).join(', ')
    ];

    summary.getRow(rIdx).height = 21;
    vals.forEach((v, cIdx) => {
      const c = summary.getCell(rIdx, cIdx + 1);
      c.value = v;
      c.font = { name: 'Times New Roman', size: 11 };
      c.border = ALL_BORDERS;
      if (cIdx === 0 || cIdx === 3) {
        c.alignment = { horizontal: 'center', vertical: 'middle' };
      } else if (cIdx >= 4 && cIdx <= 9) {
        c.numFmt = '#,##0';
        c.alignment = { horizontal: 'right', vertical: 'middle' };
      } else {
        c.alignment = { horizontal: 'left', vertical: 'middle' };
      }
      if (cIdx === 10) {
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: row.status === 'paid' ? 'FFD1FAE5' : 'FFFEF3C7' }
        };
        c.font = { name: 'Times New Roman', size: 11, bold: true };
      }
    });
  });

  if (rows.length > 0) {
    const endDataRow = startDataRow + rows.length - 1;
    const sumRowIdx = endDataRow + 1;
    summary.getRow(sumRowIdx).height = 24;
    summary.mergeCells(sumRowIdx, 1, sumRowIdx, 3);
    const lbl = summary.getCell(sumRowIdx, 1);
    lbl.value = `TỔNG CỘNG (${rows.length} học sinh)`;
    lbl.font = { name: 'Times New Roman', size: 11, bold: true };
    lbl.alignment = { horizontal: 'center', vertical: 'middle' };

    const colLetters = ['D', 'F', 'G', 'H', 'I', 'J'];
    const colIndices = [4, 6, 7, 8, 9, 10];
    colIndices.forEach((ci, idx) => {
      const colL = colLetters[idx];
      const cell = summary.getCell(sumRowIdx, ci);
      cell.value = { formula: `SUM(${colL}${startDataRow}:${colL}${endDataRow})` };
      cell.font = { name: 'Times New Roman', size: 11, bold: true };
      cell.alignment = { horizontal: ci === 4 ? 'center' : 'right', vertical: 'middle' };
      if (ci !== 4) cell.numFmt = '#,##0';
    });

    for (let ci = 1; ci <= 15; ci += 1) {
      const c = summary.getCell(sumRowIdx, ci);
      c.border = ALL_BORDERS;
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDF0F2' } };
    }
  }

  // Individual student calendar sheets matching the uploaded Excel template
  for (const row of rows) {
    buildStudentCalendarSheet(wb, {
      month,
      year,
      subject: row.subject || (classInfo ? classInfo.subject : 'TOÁN'),
      className: row.className || (classInfo ? classInfo.name : ''),
      studentName: row.studentName,
      sheetName: row.studentName,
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
    }, usedNames);
  }

  return wb;
}

/**
 * Build a yearly teacher salary & payment ledger workbook (2 sheets: Luong_12_Thang + Lich_Su_Nop_Hoc_Phi).
 */
async function buildYearlySalaryWorkbook({ year, yearlyTotals, months, payments }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Lớp Học Cô Trinh';
  wb.created = new Date();

  const sheet = wb.addWorksheet('Luong_12_Thang', {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 1 }
  });

  sheet.columns = [
    { width: 14 },
    { width: 14 },
    { width: 18 },
    { width: 18 },
    { width: 20 },
    { width: 20 },
    { width: 18 },
    { width: 14 }
  ];

  sheet.mergeCells('A1:H1');
  const t1 = sheet.getCell('A1');
  t1.value = `THỐNG KÊ TIỀN LƯƠNG / THU NHẬP HỌC PHÍ NĂM ${year}`;
  t1.font = { name: 'Times New Roman', size: 15, bold: true };
  t1.alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(1).height = 26;

  sheet.mergeCells('A2:H2');
  const t2 = sheet.getCell('A2');
  t2.value = `LỚP HỌC CÔ TRINH — TỔNG THỰC NHẬN: ${formatVnd(yearlyTotals.paid)}đ (${yearlyTotals.collectionRate}% tổng dự thu)`;
  t2.font = { name: 'Times New Roman', size: 11, italic: true };
  t2.alignment = { horizontal: 'center', vertical: 'middle' };
  sheet.getRow(2).height = 20;

  const headers = [
    'Tháng',
    'Tổng buổi',
    'Dự thu (VNĐ)',
    'Thu SePay (VNĐ)',
    'Tiền mặt / CK tay',
    'Thực nhận (VNĐ)',
    'Còn chưa thu',
    'Tỷ lệ thu (%)'
  ];
  const hRow = sheet.getRow(4);
  hRow.height = 24;
  headers.forEach((h, i) => {
    const cell = hRow.getCell(i + 1);
    cell.value = h;
    cell.font = { name: 'Times New Roman', size: 11, bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = ALL_BORDERS;
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFAF6F0' } };
  });

  let rowIdx = 5;
  for (const m of months || []) {
    const row = sheet.getRow(rowIdx);
    row.height = 21;
    const vals = [
      `Tháng ${m.month}`,
      Number(m.sessions || 0),
      Number(m.expected || 0),
      Number(m.sepayPaid || 0),
      Number(m.cashPaid || 0),
      Number(m.paid || 0),
      Number(m.unpaid || 0),
      `${Number(m.collectionRate || 0)}%`
    ];
    vals.forEach((v, i) => {
      const c = row.getCell(i + 1);
      c.value = v;
      c.font = { name: 'Times New Roman', size: 11, bold: i === 0 || i === 5 };
      c.border = ALL_BORDERS;
      c.alignment = {
        horizontal: i === 0 || i === 7 ? 'center' : 'right',
        vertical: 'middle'
      };
      if (i >= 1 && i <= 6) c.numFmt = '#,##0';
      if (i === 5 && Number(m.paid) > 0) {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
      }
    });
    rowIdx += 1;
  }

  const totalRow = sheet.getRow(rowIdx);
  totalRow.height = 24;
  [
    'TỔNG CẢ NĂM',
    Number(yearlyTotals.sessions || 0),
    Number(yearlyTotals.expected || 0),
    Number(yearlyTotals.sepayPaid || 0),
    Number(yearlyTotals.cashPaid || 0),
    Number(yearlyTotals.paid || 0),
    Number(yearlyTotals.unpaid || 0),
    `${Number(yearlyTotals.collectionRate || 0)}%`
  ].forEach((v, i) => {
    const c = totalRow.getCell(i + 1);
    c.value = v;
    c.font = { name: 'Times New Roman', size: 11, bold: true };
    c.border = ALL_BORDERS;
    c.alignment = { horizontal: i === 0 || i === 7 ? 'center' : 'right', vertical: 'middle' };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDF0F2' } };
    if (i >= 1 && i <= 6) c.numFmt = '#,##0';
  });

  // Sheet 2: Detailed Payment Ledger
  const ledger = wb.addWorksheet('Lich_Su_Nop_Hoc_Phi', {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  });
  ledger.columns = [
    { width: 20 },
    { width: 24 },
    { width: 24 },
    { width: 14 },
    { width: 16 },
    { width: 18 },
    { width: 18 },
    { width: 14 },
    { width: 28 }
  ];

  ledger.mergeCells('A1:I1');
  const lTitle = ledger.getCell('A1');
  lTitle.value = `SỔ LỊCH SỬ NỘP HỌC PHÍ NĂM ${year}`;
  lTitle.font = { name: 'Times New Roman', size: 14, bold: true };
  lTitle.alignment = { horizontal: 'center', vertical: 'middle' };
  ledger.getRow(1).height = 24;

  const lHeaders = ['Thời gian nộp', 'Học sinh', 'Lớp học', 'Kỳ học phí', 'Số tiền (VNĐ)', 'Hình thức', 'Mã GD / HĐ', 'Trạng thái', 'Ghi chú'];
  const lhRow = ledger.getRow(3);
  lhRow.height = 22;
  lHeaders.forEach((h, i) => {
    const c = lhRow.getCell(i + 1);
    c.value = h;
    c.font = { name: 'Times New Roman', size: 11, bold: true };
    c.alignment = { horizontal: 'center', vertical: 'middle' };
    c.border = ALL_BORDERS;
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFAF6F0' } };
  });

  let lIdx = 4;
  for (const p of payments || []) {
    const row = ledger.getRow(lIdx);
    row.height = 20;
    const methodLabel = p.payment_method === 'sepay' ? 'SePay tự động' : (p.payment_method === 'cash' ? 'Tiền mặt' : 'CK thủ công');
    const stLabel = p.status === 'completed' ? 'Thành công' : 'Đã hoàn tác';
    const dt = p.paid_at ? new Date(p.paid_at).toLocaleString('vi-VN') : '';
    [
      dt,
      p.student_name || '',
      p.class_name || '',
      `T${String(p.month).padStart(2, '0')}/${p.year}`,
      Number(p.amount || 0),
      methodLabel,
      p.reference_code || p.invoice_code || '',
      stLabel,
      p.note || ''
    ].forEach((v, i) => {
      const c = row.getCell(i + 1);
      c.value = v;
      c.font = { name: 'Times New Roman', size: 10.5 };
      c.border = ALL_BORDERS;
      c.alignment = { horizontal: i === 4 ? 'right' : (i === 3 || i === 7 ? 'center' : 'left'), vertical: 'middle' };
      if (i === 4) c.numFmt = '#,##0';
    });
    lIdx += 1;
  }

  return wb;
}

module.exports = {
  buildStudentCalendarSheet,
  buildSingleStudentWorkbook,
  buildClassSummaryWorkbook,
  buildYearlySalaryWorkbook,
  getDaysInMonth,
  formatVnd
};
