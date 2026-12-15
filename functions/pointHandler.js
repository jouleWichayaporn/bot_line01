require('dotenv').config();
const { getAllRows, appendRow, updateStudentScore, clearAllCache } = require('../database/googleSheets');
const { isAdminUser, pickField } = require('../utils/helpers');
const { resetAttendanceHydration } = require('./attendanceHandler');
const {
    SYSTEM_ROUND_ID,
    isSystemEnabled,
    setSystemEnabled,
    resetSystemHydration
} = require('../utils/systemState');

let currentActivity = {
    isOpen: false,
    roundId: '',
    keywords: [],
    points: 0,
    claimedUsers: new Set(),
    claimedCodes: new Set()
};

let activityHydrated = false;
let activityHydrationPromise = null;

async function ensureActivityHydrated() {
    if (activityHydrated) return;

    if (!activityHydrationPromise) {
        activityHydrationPromise = (async () => {
            try {
                const rounds = await getAllRows('Rounds').catch(() => []);
                // Track latest status of each round in sheet order
                let latestOpenRound = null;
                const roundStates = new Map();

                rounds.forEach(row => {
                    const roundId = String(pickField(row, ['roundId', 'id', 'รหัสรอบ'], 0)).trim();
                    const keywordsRaw = String(pickField(row, ['keywords', 'keyword', 'คำตอบ'], 1)).trim();
                    const points = Number(pickField(row, ['points', 'score', 'คะแนน'], 2)) || 0;
                    const status = String(pickField(row, ['status', 'state', 'สถานะ'], 3)).trim().toUpperCase();

                    if (!roundId || roundId === SYSTEM_ROUND_ID) return;
                    roundStates.set(roundId, { roundId, keywordsRaw, points, status });
                });

                // Find the most recent round whose final status is OPEN
                for (const info of roundStates.values()) {
                    if (info.status === 'OPEN') {
                        latestOpenRound = info;
                    } else if (latestOpenRound && latestOpenRound.roundId === info.roundId && info.status === 'CLOSED') {
                        latestOpenRound = null;
                    }
                }

                if (latestOpenRound) {
                    const keywords = latestOpenRound.keywordsRaw
                        .split(',')
                        .map(k => k.trim().toLowerCase())
                        .filter(Boolean);

                    const claimedUsers = new Set();
                    const claimedCodes = new Set();

                    // Reconstruct who already claimed this round from ScoreHistory
                    const [history, students] = await Promise.all([
                        getAllRows('ScoreHistory').catch(() => []),
                        getAllRows('Students').catch(() => [])
                    ]);

                    const codeToLineId = new Map();
                    students.forEach(s => {
                        const code = String(s.studentCode || '').trim();
                        const uid = String(s.lineUserId || '').trim();
                        if (code && uid) codeToLineId.set(code, uid);
                    });

                    history.forEach(h => {
                        const code = String(pickField(h, ['studentCode', 'code', 'รหัสนักศึกษา'], 1)).trim();
                        const reason = String(pickField(h, ['reason', 'note', 'detail', 'รายละเอียด'], 4));
                        if (code && reason.includes(`[${latestOpenRound.roundId}]`)) {
                            claimedCodes.add(code);
                            const uid = codeToLineId.get(code);
                            if (uid) claimedUsers.add(uid);
                        }
                    });

                    currentActivity = {
                        isOpen: true,
                        roundId: latestOpenRound.roundId,
                        keywords,
                        points: latestOpenRound.points,
                        claimedUsers,
                        claimedCodes
                    };
                }
            } catch (err) {
                console.error('Hydrate Activity Error:', err.message);
            } finally {
                activityHydrated = true;
                activityHydrationPromise = null;
            }
        })();
    }

    await activityHydrationPromise;
}

function createTeacherMenuMessage(text, systemEnabled = true) {
    return {
        type: 'text',
        text: text,
        quickReply: {
            items: [
                {
                    type: 'action',
                    action: {
                        type: 'message',
                        label: systemEnabled ? '🔴 ปิดระบบชั่วคราว' : '🟢 เปิดใช้งานระบบ',
                        text: systemEnabled ? '!ปิดระบบ' : '!เปิดระบบ'
                    }
                },
                {
                    type: 'action',
                    action: {
                        type: 'postback',
                        label: '📝 วิธีใช้คำสั่งอาจารย์',
                        data: 'GUIDE_SET_ANSWER',
                        displayText: '!วิธีตั้งคำตอบ'
                    }
                },
                {
                    type: 'action',
                    action: {
                        type: 'message',
                        label: '📊 เช็กสถานะรอบนี้',
                        text: '!สถานะ'
                    }
                },
                {
                    type: 'action',
                    action: {
                        type: 'message',
                        label: '🔴 ปิดรับคำตอบ',
                        text: '!ปิดกิจกรรม'
                    }
                },
                {
                    type: 'action',
                    action: {
                        type: 'message',
                        label: '🔄 รีเฟรชข้อมูลชีต',
                        text: '!รีเฟรช'
                    }
                }
            ]
        }
    };
}

function findStudentByCodeOrName(students, query) {
    const target = String(query || '').trim().toLowerCase();
    if (!target) return null;
    return students.find(s => String(s.studentCode || '').trim().toLowerCase() === target) ||
           students.find(s => String(s.fullname || '').trim().toLowerCase() === target) ||
           null;
}

function getTeacherHelpText() {
    return [
        '📝 คำสั่งสำหรับอาจารย์ผู้สอน:',
        '',
        '1) เปิดรอบตอบคำถาม:',
        '!ตั้งคำตอบ คำตอบ1, คำตอบ2 | คะแนน',
        'ตัวอย่าง: !ตั้งคำตอบ มาครับ, เช็กชื่อ | 5',
        '',
        '2) ปิดรอบตอบคำถาม:',
        '!ปิดกิจกรรม',
        '',
        '3) เพิ่ม / หักคะแนนรายคน:',
        '!ให้คะแนน รหัสหรือชื่อ | คะแนน | เหตุผล',
        '!หักคะแนน รหัสหรือชื่อ | คะแนน | เหตุผล',
        'ตัวอย่าง: !ให้คะแนน 660001 | 5 | ช่วยงานหน้าห้อง',
        '',
        '4) เช็กชื่อแทนนักศึกษา:',
        '!เช็คชื่อ รหัสหรือชื่อ',
        '',
        '5) เปิด / ปิดระบบทั้งหมดชั่วคราว:',
        '!เปิดระบบ  หรือ  !ปิดระบบ',
        '',
        '6) รีเฟรชข้อมูลจาก Google Sheets:',
        '!รีเฟรช'
    ].join('\n');
}

async function handleTeacherScoreAdjustment(cleanText, isDeduct) {
    const prefix = isDeduct ? '!หักคะแนน' : '!ให้คะแนน';
    const content = cleanText.slice(prefix.length).trim();
    const parts = content.split('|').map(p => p.trim());

    if (parts.length < 2 || !parts[0] || !parts[1]) {
        return `⚠️ รูปแบบไม่ถูกต้อง\nใช้: ${prefix} รหัสนักศึกษาหรือชื่อ | คะแนน | เหตุผล (ไม่บังคับ)\nตัวอย่าง: ${prefix} 660001 | 5 | ตอบคำถามในห้อง`;
    }

    const amount = Number(parts[1]);
    if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount <= 0 || amount > 1000) {
        return '⚠️ กรุณาระบุคะแนนเป็นจำนวนเต็มบวก (1 - 1000)';
    }

    const students = await getAllRows('Students');
    const student = findStudentByCodeOrName(students, parts[0]);
    if (!student) {
        return `❌ ไม่พบนักศึกษา "${parts[0]}" ในระบบ`;
    }

    const delta = isDeduct ? -amount : amount;
    const oldScore = Number(student.totalScore) || 0;
    const newTotalScore = oldScore + delta;
    const reason = parts[2] || (isDeduct ? 'อาจารย์หักคะแนน' : 'อาจารย์ให้คะแนนพิเศษ');
    const studentCode = String(student.studentCode).trim();
    const timestamp = new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });

    appendRow('ScoreHistory', [
        timestamp,
        studentCode,
        isDeduct ? 'TEACHER_DEDUCT' : 'TEACHER_ADD',
        delta,
        reason
    ]).catch(err => console.error('Save Score Adjustment Error:', err.message));

    updateStudentScore(studentCode, newTotalScore)
        .catch(err => console.error('Update Score Adjustment Error:', err.message));

    const sign = delta > 0 ? `+${delta}` : `${delta}`;
    return `${isDeduct ? '➖' : '➕'} บันทึกคะแนนเรียบร้อยแล้ว\n👤 ${student.fullname} (${studentCode})\n⭐ เปลี่ยนแปลง: ${sign} คะแนน (${oldScore} → ${newTotalScore})\n📌 เหตุผล: ${reason}`;
}

async function handleGroupMessage(lineUserId, messageText) {
    const cleanText = String(messageText || '').trim();
    const isTeacher = isAdminUser(lineUserId);

    // Useful utility to get one's own LINE User ID
    if (cleanText === '!ไอดี') {
        return `🆔 LINE User ID ของคุณคือ:\n${lineUserId || 'ไม่พบ User ID (กรุณาเพิ่มเพื่อนบอทก่อน)'}`;
    }

    // Teacher-only commands
    if (cleanText === '!เปิดระบบ') {
        if (!isTeacher) return '⛔ คำสั่งเปิด/ปิดระบบสงวนสิทธิ์เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        setSystemEnabled(true);
        return createTeacherMenuMessage(
            '🟢 เปิดใช้งานระบบเรียบร้อยแล้ว!\nนักศึกษาสามารถเช็กชื่อ ลงทะเบียน และร่วมกิจกรรมได้ตามปกติครับ',
            true
        );
    }

    if (cleanText === '!ปิดระบบ') {
        if (!isTeacher) return '⛔ คำสั่งเปิด/ปิดระบบสงวนสิทธิ์เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        setSystemEnabled(false);
        return createTeacherMenuMessage(
            '🔴 ปิดระบบชั่วคราวเรียบร้อยแล้ว!\nนักศึกษาจะไม่สามารถเช็กชื่อ ลงทะเบียน หรือตอบคำถามได้ จนกว่าอาจารย์จะพิมพ์ !เปิดระบบ',
            false
        );
    }

    if (cleanText === '!เมนู' || cleanText === '!จัดการ') {
        if (!isTeacher) return '⛔ เมนูนี้สงวนสิทธิ์เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';

        const systemEnabled = await isSystemEnabled();
        await ensureActivityHydrated();
        const sysLine = systemEnabled ? '🟢 สถานะระบบ: เปิดใช้งานอยู่' : '🔴 สถานะระบบ: ปิดชั่วคราว';
        const statusText = currentActivity.isOpen
            ? `🟢 กิจกรรม: กำลังเปิดรับคำตอบ (${currentActivity.roundId})\n📝 คำตอบ: ${currentActivity.keywords.join(', ')}\n⭐ คะแนน: +${currentActivity.points} คะแนน\n👥 ตอบถูกแล้ว: ${currentActivity.claimedUsers.size} คน`
            : '🔴 กิจกรรม: ปิดรับคำตอบอยู่';

        return createTeacherMenuMessage(
            `👩‍🏫 แผงควบคุมสำหรับอาจารย์\n${sysLine}\n${statusText}\n\nกดเลือกคำสั่งจากปุ่มด้านล่างได้เลยครับ 👇`,
            systemEnabled
        );
    }

    if (cleanText === '!วิธีตั้งคำตอบ' || cleanText === '!คำสั่งอาจารย์') {
        if (!isTeacher) return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        return getTeacherHelpText();
    }

    if (cleanText === '!สถานะ') {
        if (!isTeacher) return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        const systemEnabled = await isSystemEnabled();
        await ensureActivityHydrated();
        const sysLine = systemEnabled ? '🟢 สถานะระบบ: เปิดใช้งานอยู่' : '🔴 สถานะระบบ: ปิดชั่วคราว';
        if (!currentActivity.isOpen) {
            return createTeacherMenuMessage(`${sysLine}\n🔴 กิจกรรม: ยังไม่ได้เปิดรอบกิจกรรมครับ`, systemEnabled);
        }
        return createTeacherMenuMessage(
            `${sysLine}\n🟢 รอบปัจจุบัน: ${currentActivity.roundId}\n📝 คำตอบ: ${currentActivity.keywords.join(' หรือ ')}\n⭐ คะแนน: +${currentActivity.points}\n👥 รับคะแนนแล้ว: ${currentActivity.claimedUsers.size} คน`,
            systemEnabled
        );
    }

    if (cleanText === '!รีเฟรช' || cleanText === '!รีเฟรชข้อมูล') {
        if (!isTeacher) return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        clearAllCache();
        resetAttendanceHydration();
        resetSystemHydration();
        activityHydrated = false;
        const students = await getAllRows('Students', true);
        await Promise.all([ensureActivityHydrated(), isSystemEnabled()]);
        return `🔄 รีเฟรชข้อมูลจาก Google Sheets เรียบร้อยแล้ว\n👥 พบข้อมูลนักศึกษาทั้งหมด ${students.length} คน`;
    }

    if (cleanText === '!ให้คะแนน' || cleanText.startsWith('!ให้คะแนน ')) {
        if (!isTeacher) return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        return handleTeacherScoreAdjustment(cleanText, false);
    }

    if (cleanText === '!หักคะแนน' || cleanText.startsWith('!หักคะแนน ')) {
        if (!isTeacher) return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        return handleTeacherScoreAdjustment(cleanText, true);
    }

    if (cleanText === '!ตั้งคำตอบ' || cleanText.startsWith('!ตั้งคำตอบ ')) {
        if (!isTeacher) {
            return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        }

        await ensureActivityHydrated();

        const content = cleanText.replace(/^!ตั้งคำตอบ/, '').trim();
        if (!content) {
            return '⚠️ กรุณาระบุคำตอบด้วยครับ เช่น !ตั้งคำตอบ มาครับ | 5';
        }

        const parts = content.split('|');
        const keywords = parts[0].split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
        if (keywords.length === 0) {
            return '⚠️ กรุณาระบุคำตอบด้วยครับ เช่น !ตั้งคำตอบ มาครับ | 5';
        }

        let points = 5;
        if (parts[1] !== undefined && parts[1].trim() !== '') {
            points = Number(parts[1].trim());
            if (!Number.isFinite(points) || !Number.isInteger(points) || points <= 0 || points > 1000) {
                return '⚠️ คะแนนต้องเป็นจำนวนเต็มบวก (1 - 1000) เช่น !ตั้งคำตอบ มาครับ | 5';
            }
        }

        // Close any previous open round in sheet log before starting a new one
        if (currentActivity.isOpen && currentActivity.roundId) {
            appendRow('Rounds', [
                currentActivity.roundId,
                currentActivity.keywords.join(', '),
                currentActivity.points,
                'CLOSED'
            ]).catch(err => console.error('Auto-close Previous Round Error:', err.message));
        }

        const roundId = 'R' + Date.now().toString().slice(-5);

        currentActivity = {
            isOpen: true,
            roundId,
            keywords,
            points,
            claimedUsers: new Set(),
            claimedCodes: new Set()
        };

        appendRow('Rounds', [roundId, keywords.join(', '), points, 'OPEN'])
            .catch(err => console.error('Save Round Error:', err.message));

        return createTeacherMenuMessage(
            `🟢 เปิดรับคำตอบแล้ว! (รอบ ${roundId})\n📝 คำตอบ: ${keywords.join(' หรือ ')}\n⭐ คะแนน: +${points} คะแนน`
        );
    }

    if (cleanText === '!ปิดกิจกรรม') {
        if (!isTeacher) {
            return '⛔ คำสั่งนี้ใช้ได้เฉพาะอาจารย์ผู้สอนเท่านั้นครับ';
        }

        await ensureActivityHydrated();
        if (!currentActivity.isOpen) {
            return 'ℹ️ ตอนนี้ไม่มีรอบกิจกรรมที่เปิดอยู่ครับ';
        }

        const count = currentActivity.claimedUsers.size;
        const closedRound = { ...currentActivity };
        currentActivity.isOpen = false;

        appendRow('Rounds', [
            closedRound.roundId,
            closedRound.keywords.join(', '),
            closedRound.points,
            'CLOSED'
        ]).catch(err => console.error('Close Round Error:', err.message));

        return `🔴 ปิดรับคำตอบรอบ ${closedRound.roundId} เรียบร้อยแล้ว (มีผู้ได้รับคะแนนทั้งหมด ${count} คน)`;
    }

    // Student answer matching
    if (!(await isSystemEnabled())) return null;
    await ensureActivityHydrated();
    if (!currentActivity.isOpen) return null;
    if (!currentActivity.keywords.includes(cleanText.toLowerCase())) return null;
    if (!lineUserId) return null;

    if (currentActivity.claimedUsers.has(lineUserId)) {
        return 'ℹ️ คุณได้รับคะแนนรอบนี้ไปแล้วครับ';
    }

    const students = await getAllRows('Students');
    const student = students.find(s => String(s.lineUserId || '').trim() === String(lineUserId).trim());
    if (!student) {
        return '⚠️ คุณยังไม่ได้ลงทะเบียน กรุณาพิมพ์ "ลงทะเบียน" ก่อนร่วมกิจกรรมครับ';
    }

    const studentCode = String(student.studentCode).trim();
    if (currentActivity.claimedCodes.has(studentCode)) {
        currentActivity.claimedUsers.add(lineUserId);
        return 'ℹ️ คุณได้รับคะแนนรอบนี้ไปแล้วครับ';
    }

    currentActivity.claimedUsers.add(lineUserId);
    currentActivity.claimedCodes.add(studentCode);

    const newTotalScore = (Number(student.totalScore) || 0) + currentActivity.points;
    const timestamp = new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });

    appendRow('ScoreHistory', [
        timestamp,
        studentCode,
        'ADD_ACTIVITY',
        currentActivity.points,
        `ร่วมกิจกรรมรอบ [${currentActivity.roundId}] ตอบ "${cleanText}"`
    ]).catch(err => console.error('Save History Error:', err.message));

    updateStudentScore(studentCode, newTotalScore)
        .catch(err => console.error('Update Score Error:', err.message));

    return `✅ ยินดีด้วย! ${student.fullname}\nรับเพิ่ม +${currentActivity.points} คะแนน (รวม ${newTotalScore} คะแนน)`;
}

module.exports = { handleGroupMessage, getTeacherHelpText };
