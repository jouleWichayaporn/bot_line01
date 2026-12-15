const { appendRow, getAllRows } = require('./database/googleSheets');

async function test() {
  console.log('กำลังส่งข้อมูลทดสอบไปที่ Google Sheets...');
  await appendRow('Students', [
    '660001', 'ทดสอบ ระบบ', 'ปวช.2', '1', 'เทคโนโลยีสารสนเทศ', 'U1234567890', 0, new Date().toLocaleDateString('th-TH')
  ]);
  console.log('บันทึกสำเร็จ! กำลังดึงข้อมูลกลับมาตรวจสอบ...');
  const students = await getAllRows('Students');
  console.log('ข้อมูลในชีต Students:', students);
}

test().catch(console.error);