const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// Configure mock env before importing modules
process.env.GAS_WEBAPP_URL = 'https://mock-gas.local/exec';
process.env.ADMIN_USER_ID = 'U_TEACHER_1, U_TEACHER_2';
process.env.CHANNEL_ACCESS_TOKEN = 'mock_token';
process.env.CHANNEL_SECRET = 'mock_secret';
process.env.LIFF_ID = '123456-mock';
process.env.ADMIN_PIN = '9999';

function getTodayThaiDate() {
    return new Date().toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' });
}

// In-memory mock Google Sheets store
let sheetsData = {};

function resetMockSheets() {
    sheetsData = {
        Students: [
            {
                studentCode: '660001',
                fullname: 'สมชาย ใจดี',
                level: 'ปวช 1',
                classroom: '1_1',
                department: 'IT',
                lineUserId: 'U_STUDENT_1',
                totalScore: 10,
                registerDate: '1/12/2569'
            },
            {
                studentCode: '660002',
                fullname: 'สมหญิง รักเรียน',
                level: 'ปวช 2',
                classroom: '2_1',
                department: 'IT',
                lineUserId: 'U_STUDENT_2',
                totalScore: 5,
                registerDate: '1/12/2569'
            }
        ],
        Attendance: [],
        ScoreHistory: [],
        Rounds: []
    };
}

global.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (body.action === 'getAll') {
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: 'success', data: sheetsData[body.sheetName] || [] })
        };
    }
    if (body.action === 'appendRow') {
        const list = sheetsData[body.sheetName] || [];
        if (body.sheetName === 'Attendance') {
            list.push({
                date: body.rowData[0],
                studentCode: body.rowData[1],
                fullname: body.rowData[2],
                time: body.rowData[3]
            });
        } else if (body.sheetName === 'ScoreHistory') {
            list.push({
                timestamp: body.rowData[0],
                studentCode: body.rowData[1],
                type: body.rowData[2],
                points: body.rowData[3],
                reason: body.rowData[4]
            });
        } else if (body.sheetName === 'Rounds') {
            list.push({
                roundId: body.rowData[0],
                keywords: body.rowData[1],
                points: body.rowData[2],
                status: body.rowData[3]
            });
        } else if (body.sheetName === 'Students') {
            list.push({
                studentCode: body.rowData[0],
                fullname: body.rowData[1],
                level: body.rowData[2],
                classroom: body.rowData[3],
                department: body.rowData[4],
                lineUserId: body.rowData[5],
                totalScore: body.rowData[6],
                registerDate: body.rowData[7]
            });
        }
        sheetsData[body.sheetName] = list;
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: 'success' })
        };
    }
    if (body.action === 'updateStudentScore') {
        const student = (sheetsData.Students || []).find(
            s => String(s.studentCode).trim() === String(body.studentCode).trim()
        );
        if (student) student.totalScore = body.newTotalScore;
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ status: 'success' })
        };
    }
    return { ok: false, status: 400, text: async () => 'Unknown action' };
};

const { isAdminUser } = require('../utils/helpers');
const { clearAllCache, flushWriteQueue } = require('../database/googleSheets');
const { handleAttendance, resetAttendanceHydration } = require('../functions/attendanceHandler');
const { handleGroupMessage } = require('../functions/pointHandler');
const { resetSystemHydration } = require('../utils/systemState');
const { app, escapeCsvCell } = require('../server');

describe('Helpers & Multi-admin', () => {
    it('recognizes comma-separated admin IDs', () => {
        assert.equal(isAdminUser('U_TEACHER_1'), true);
        assert.equal(isAdminUser('U_TEACHER_2'), true);
        assert.equal(isAdminUser('U_STUDENT_1'), false);
        assert.equal(isAdminUser(''), false);
    });

    it('escapes CSV formula injection safely', () => {
        assert.equal(escapeCsvCell('=CMD()'), "'=CMD()");
        assert.equal(escapeCsvCell('สมชาย, ใจดี'), '"สมชาย, ใจดี"');
    });
});

describe('Attendance Handler', () => {
    beforeEach(() => {
        resetMockSheets();
        clearAllCache();
        resetAttendanceHydration();
    });

    it('blocks student from checking in for another student', async () => {
        const reply = await handleAttendance('U_STUDENT_1', 'เช็คชื่อ สมหญิง รักเรียน');
        assert.match(reply, /เฉพาะบัญชี LINE ของตนเอง/);
        await flushWriteQueue();
        assert.equal(sheetsData.Attendance.length, 0);
    });

    it('prevents duplicate check-in even after simulated restart', async () => {
        const first = await handleAttendance('U_STUDENT_1', 'เช็คชื่อ');
        assert.match(first, /เช็กชื่อเข้าเรียนสำเร็จ/);
        await flushWriteQueue();
        assert.equal(sheetsData.Attendance.length, 1);

        // Simulate restart by resetting in-memory hydration & cache
        clearAllCache();
        resetAttendanceHydration();

        const second = await handleAttendance('U_STUDENT_1', 'เช็คชื่อ');
        assert.match(second, /เรียบร้อยแล้ว/);
        await flushWriteQueue();
        assert.equal(sheetsData.Attendance.length, 1);
    });

    it('allows teacher to check in a student by code', async () => {
        const reply = await handleAttendance('U_TEACHER_2', '!เช็คชื่อ 660002');
        assert.match(reply, /สมหญิง รักเรียน/);
        assert.match(reply, /บันทึกโดยอาจารย์/);
        await flushWriteQueue();
        assert.equal(sheetsData.Attendance.length, 1);
        assert.equal(sheetsData.Attendance[0].date, getTodayThaiDate());
    });
});

describe('Point & Teacher Commands Handler', () => {
    beforeEach(() => {
        resetMockSheets();
        clearAllCache();
        resetSystemHydration();
    });

    it('validates points in !ตั้งคำตอบ and blocks NaN', async () => {
        const bad = await handleGroupMessage('U_TEACHER_1', '!ตั้งคำตอบ ตอบถูก | abc');
        assert.match(bad, /จำนวนเต็มบวก/);

        const nonAdmin = await handleGroupMessage('U_STUDENT_1', '!ตั้งคำตอบ ตอบถูก | 5');
        assert.match(nonAdmin, /เฉพาะอาจารย์/);
    });

    it('runs quiz round, awards points once, and closes round', async () => {
        const openMsg = await handleGroupMessage('U_TEACHER_2', '!ตั้งคำตอบ โหนดเจเอส, nodejs | 5');
        assert.match(openMsg.text, /เปิดรับคำตอบแล้ว/);

        const win = await handleGroupMessage('U_STUDENT_1', 'NodeJS');
        assert.match(win, /รับเพิ่ม \+5 คะแนน \(รวม 15 คะแนน\)/);

        const dup = await handleGroupMessage('U_STUDENT_1', 'nodejs');
        assert.match(dup, /ได้รับคะแนนรอบนี้ไปแล้ว/);

        const closeMsg = await handleGroupMessage('U_TEACHER_1', '!ปิดกิจกรรม');
        assert.match(closeMsg, /ปิดรับคำตอบ/);
        await flushWriteQueue();

        assert.equal(sheetsData.Students[0].totalScore, 15);
        assert.equal(sheetsData.Rounds.some(r => r.status === 'CLOSED'), true);
    });

    it('allows teacher to add and deduct points manually', async () => {
        const addMsg = await handleGroupMessage('U_TEACHER_1', '!ให้คะแนน 660002 | 10 | พรีเซนต์ดีมาก');
        assert.match(addMsg, /\+10 คะแนน \(5 → 15\)/);

        const deductMsg = await handleGroupMessage('U_TEACHER_2', '!หักคะแนน สมหญิง รักเรียน | 3 | มาสาย');
        assert.match(deductMsg, /-3 คะแนน \(15 → 12\)/);

        await flushWriteQueue();
        assert.equal(sheetsData.Students[1].totalScore, 12);
        assert.equal(sheetsData.ScoreHistory.length, 2);
    });

    it('lets only teacher toggle system ON/OFF and persists across restart', async () => {
        const studentDeny = await handleGroupMessage('U_STUDENT_1', '!ปิดระบบ');
        assert.match(studentDeny, /เฉพาะอาจารย์/);

        const openRound = await handleGroupMessage('U_TEACHER_1', '!ตั้งคำตอบ ทดสอบ | 5');
        assert.match(openRound.text, /เปิดรับคำตอบแล้ว/);

        const closeSys = await handleGroupMessage('U_TEACHER_1', '!ปิดระบบ');
        assert.match(closeSys.text, /ปิดระบบชั่วคราวเรียบร้อย/);
        await flushWriteQueue();

        // Simulate restart
        clearAllCache();
        resetSystemHydration();

        // Quiz answer from student is blocked while system is OFF
        const blockedAnswer = await handleGroupMessage('U_STUDENT_1', 'ทดสอบ');
        assert.equal(blockedAnswer, null);

        // Teacher turns system back ON
        const openSys = await handleGroupMessage('U_TEACHER_2', '!เปิดระบบ');
        assert.match(openSys.text, /เปิดใช้งานระบบเรียบร้อย/);
        await flushWriteQueue();

        const allowedAnswer = await handleGroupMessage('U_STUDENT_1', 'ทดสอบ');
        assert.match(allowedAnswer, /รับเพิ่ม \+5 คะแนน/);
    });
});

const http = require('node:http');

function requestHttp(port, method, path, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString('utf8')
            }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

describe('HTTP Server Endpoints', () => {
    it('serves /health, /dashboard.html, /dasboard.html redirect, /api/dashboard, /api/register, and PIN-protected CSV export', async () => {
        resetMockSheets();
        clearAllCache();

        const server = app.listen(0);
        const port = server.address().port;

        try {
            const health = await requestHttp(port, 'GET', '/health');
            assert.equal(health.status, 200);
            const healthJson = JSON.parse(health.body);
            assert.equal(healthJson.status, 'ok');
            assert.equal(healthJson.configured.adminPin, true);

            const dash = await requestHttp(port, 'GET', '/dashboard.html');
            assert.equal(dash.status, 200);
            assert.match(dash.body, /Classroom Dashboard/);

            const oldRedirect = await requestHttp(port, 'GET', '/dasboard.html');
            assert.equal(oldRedirect.status, 301);
            assert.equal(oldRedirect.headers.location, '/dashboard.html');

            const dashApi = await requestHttp(port, 'GET', '/api/dashboard');
            assert.equal(dashApi.status, 200);
            const dashData = JSON.parse(dashApi.body);
            assert.equal(dashData.status, 'success');
            assert.equal(dashData.students.length, 2);

            const checkReg = await requestHttp(port, 'GET', '/api/student/check?lineUserId=U_STUDENT_1');
            assert.equal(checkReg.status, 200);
            assert.equal(JSON.parse(checkReg.body).registered, true);

            // Register new student
            const regPayload = JSON.stringify({
                studentCode: '660003',
                fullname: 'ทดสอบ ระบบ',
                level: 'ปวช 3',
                classroom: '3_1',
                department: 'IT',
                lineUserId: 'U_STUDENT_3'
            });
            const regRes = await requestHttp(port, 'POST', '/api/register', {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(regPayload)
            }, regPayload);
            assert.equal(regRes.status, 200);
            assert.equal(JSON.parse(regRes.body).status, 'success');

            // Duplicate student rejected
            const dupRes = await requestHttp(port, 'POST', '/api/register', {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(regPayload)
            }, regPayload);
            assert.equal(dupRes.status, 400);

            // Export CSV requires PIN when ADMIN_PIN is set
            const exportNoPin = await requestHttp(port, 'GET', '/api/export/students.csv');
            assert.equal(exportNoPin.status, 401);

            const exportWithPin = await requestHttp(port, 'GET', '/api/export/students.csv', { 'x-admin-pin': '9999' });
            assert.equal(exportWithPin.status, 200);
            assert.equal(exportWithPin.body.startsWith('\uFEFF'), true);
            assert.match(exportWithPin.body, /660001,สมชาย ใจดี/);
        } finally {
            server.closeAllConnections?.();
            server.close();
        }
    });
});
