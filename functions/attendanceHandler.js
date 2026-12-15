const { getAllRows, appendRow } = require('../database/googleSheets');
const { isAdminUser, pickField } = require('../utils/helpers');

// In-memory cache of today's check-ins, hydrated from Google Sheets on first check-in or after restart
let todayRecords = {
    dateStr: '',
    hydrated: false,
    checkedStudents: new Set()
};
let hydrationPromise = null;

function getTodayDateString() {
    return new Date().toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' });
}

function getCurrentTimeString() {
    return new Date().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok' });
}

function normalizeSheetDateToThaiString(rawDate) {
    const str = String(rawDate || '').trim();
    if (!str) return '';
    // If Google Sheets serialized a Date object as ISO string (e.g. 2026-12-15T...)
    if (/^\d{4}-\d{2}-\d{2}T/.test(str)) {
        const d = new Date(str);
        if (!Number.isNaN(d.getTime())) {
            return d.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' });
        }
    }
    return str;
}

async function ensureTodayHydrated(today) {
    if (todayRecords.dateStr !== today) {
        todayRecords = {
            dateStr: today,
            hydrated: false,
            checkedStudents: new Set()
        };
        hydrationPromise = null;
    }

    if (todayRecords.hydrated) return;

    if (!hydrationPromise) {
        hydrationPromise = (async () => {
            try {
                const rows = await getAllRows('Attendance');
                rows.forEach(row => {
                    const rowDate = normalizeSheetDateToThaiString(
                        pickField(row, ['date', 'Date', 'attendanceDate', 'วันที่'], 0)
                    );
                    const code = String(
                        pickField(row, ['studentCode', 'code', 'รหัสนักศึกษา'], 1)
                    ).trim();

                    if (rowDate === today && code) {
                        todayRecords.checkedStudents.add(`${today}_${code}`);
                    }
                });
                todayRecords.hydrated = true;
            } catch (err) {
                console.error('Hydrate Attendance Error:', err.message);
                // Mark hydrated for this attempt so we don't spin endlessly on a missing sheet
                todayRecords.hydrated = true;
            } finally {
                hydrationPromise = null;
            }
        })();
    }

    await hydrationPromise;
}

function resetAttendanceHydration() {
    todayRecords.hydrated = false;
    hydrationPromise = null;
}

async function handleAttendance(lineUserId, messageText) {
    const cleanText = String(messageText || '').trim();

    const isTeacherCommand = cleanText === '!เช็คชื่อ' || cleanText === '!เช็กชื่อ' ||
                             cleanText.startsWith('!เช็คชื่อ ') || cleanText.startsWith('!เช็กชื่อ ');
    const isStudentCommand = cleanText === 'เช็คชื่อ' || cleanText === 'เช็กชื่อ' ||
                             cleanText.startsWith('เช็คชื่อ ') || cleanText.startsWith('เช็กชื่อ ');

    if (!isTeacherCommand && !isStudentCommand) {
        return null;
    }

    const isAdmin = isAdminUser(lineUserId);
    const inputTarget = cleanText.replace(/^!?(เช็คชื่อ|เช็กชื่อ)/, '').trim();

    if (isTeacherCommand && !isAdmin) {
        return '⛔ คำสั่ง !เช็คชื่อ สงวนสิทธิ์เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
    }

    if (isStudentCommand && inputTarget && !isAdmin) {
        return '⛔ นักศึกษาสามารถเช็กชื่อได้เฉพาะบัญชี LINE ของตนเองเท่านั้นครับ\nกรุณาพิมพ์แค่คำว่า "เช็คชื่อ"';
    }

    const today = getTodayDateString();
    const currentTime = getCurrentTimeString();

    await ensureTodayHydrated(today);

    const students = await getAllRows('Students');
    let student = null;

    if (inputTarget) {
        // Teacher checking in a student by studentCode or fullname
        const targetLower = inputTarget.toLowerCase();
        student = students.find(s =>
            String(s.studentCode || '').trim().toLowerCase() === targetLower ||
            String(s.fullname || '').trim().toLowerCase() === targetLower
        );
        if (!student) {
            return `❌ ไม่พบนักศึกษา "${inputTarget}" ในระบบ\nลองระบุเป็นรหัสนักศึกษา หรือชื่อ-นามสกุลให้ตรงกับที่ลงทะเบียนครับ`;
        }
    } else {
        if (!lineUserId) {
            return '⚠️ ไม่สามารถระบุบัญชี LINE ของคุณได้ กรุณาพิมพ์ในแชทหรือเพิ่มเพื่อนบอทก่อนครับ';
        }
        student = students.find(s => String(s.lineUserId || '').trim() === String(lineUserId).trim());
        if (!student) {
            return '⚠️ คุณยังไม่ได้ลงทะเบียนในระบบ กรุณาพิมพ์ "ลงทะเบียน" ก่อนเช็กชื่อครับ';
        }
    }

    const studentCode = String(student.studentCode).trim();
    const fullname = String(student.fullname).trim();
    const recordKey = `${today}_${studentCode}`;

    if (todayRecords.checkedStudents.has(recordKey)) {
        return `ℹ️ ${fullname} (${studentCode})\nได้เช็กชื่อเข้าเรียนของวันที่ ${today} ไปเรียบร้อยแล้วครับ`;
    }

    // Lock in memory immediately before queuing async sheet write
    todayRecords.checkedStudents.add(recordKey);

    appendRow('Attendance', [
        today,
        studentCode,
        fullname,
        currentTime
    ]).catch(err => {
        console.error('Save Attendance Error:', err.message);
        todayRecords.checkedStudents.delete(recordKey);
    });

    const byTeacherNote = inputTarget ? '\n👩‍🏫 (บันทึกโดยอาจารย์)' : '';
    return `✅ เช็กชื่อเข้าเรียนสำเร็จ!\n👤 ชื่อ: ${fullname}\n🆔 รหัส: ${studentCode}\n📅 วันที่: ${today} (เวลา ${currentTime} น.)${byTeacherNote}`;
}

module.exports = { handleAttendance, resetAttendanceHydration, normalizeSheetDateToThaiString };
