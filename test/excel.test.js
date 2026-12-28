const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const {buildClassSummaryWorkbook, buildSingleStudentWorkbook, buildYearlySalaryWorkbook} = require('../tuition-excel');

async function readBack(wb) {
  const saved = new ExcelJS.Workbook();
  await saved.xlsx.load(await wb.xlsx.writeBuffer());
  return saved.worksheets;
}

test('Excel học phí lớp, phiếu cá nhân và thống kê năm', async () => {
  const row = {
    studentName:'An', month:2, year:2024, attendedDays:[1,29], sessionCount:2,
    unitPrice:50000, totalAmount:100000, paidAmount:40000, status:'partial'
  };
  const sheets = await readBack(await buildClassSummaryWorkbook({
    classInfo:{name:'Toán 7'}, month:2, year:2024, rows:[row, {...row,studentName:'An'}]
  }));
  assert.equal(sheets.length,3);
  assert.notEqual(sheets[1].name,sheets[2].name);
  assert.equal(sheets[0].getCell('J5').value,60000);
  assert.equal((await readBack(await buildSingleStudentWorkbook(row))).length,1);
  const annual = await readBack(await buildYearlySalaryWorkbook({
    year:2024, yearlyTotals:{paid:40000,collectionRate:40}, months:[{month:2,paid:40000}], payments:[]
  }));
  assert.equal(annual.length,2);
  assert.equal(annual[0].getCell('F5').value,40000);
});
