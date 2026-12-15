require('dotenv').config();

const express = require('express');
const path = require('path');
const line = require('@line/bot-sdk');
const {
    getAllRows,
    appendRow,
    clearStudentCache,
    clearAllCache,
    getQueueLength,
    flushWriteQueue
} = require('./database/googleSheets');
const { handleGroupMessage } = require('./functions/pointHandler');
const {
    handleAttendance,
    resetAttendanceHydration,
    normalizeSheetDateToThaiString
} = require('./functions/attendanceHandler');
const { isAdminUser, pickField } = require('./utils/helpers');
const { isSystemEnabled, resetSystemHydration } = require('./utils/systemState');

const app = express();
app.set('trust proxy', 1);

const config = {
    channelAccessToken: process.env.CHANNEL_ACCESS_TOKEN || '',
    channelSecret: process.env.CHANNEL_SECRET || ''
};

const hasLineConfig = Boolean(config.channelAccessToken && config.channelSecret);
const client = hasLineConfig
    ? new line.messagingApi.MessagingApiClient({ channelAccessToken: config.channelAccessToken })
    : null;
const lineMiddleware = hasLineConfig
    ? line.middleware(config)
    : (req, res) => res.status(503).json({ status: 'error', message: 'LINE credentials are not configured' });

const LIFF_URL = process.env.LIFF_ID
    ? `https://liff.line.me/${String(process.env.LIFF_ID).trim()}`
    : '';
const ADMIN_PIN = String(process.env.ADMIN_PIN || '').trim();

const pendingRegistrations = new Set();

function getBaseUrl(req) {
    if (process.env.PUBLIC_URL) {
        return String(process.env.PUBLIC_URL).trim().replace(/\/+$/, '');
    }
    const rawProto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const protocol = String(rawProto).split(',')[0].trim();
    return `${protocol}://${req.get('host')}`;
}

function sanitizeInput(value, maxLen = 120) {
    return String(value || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[<>]/g, '')
        .trim()
        .slice(0, maxLen);
}

function escapeCsvCell(value) {
    let str = String(value ?? '').replace(/\r?\n/g, ' ');
    // Neutralize CSV formula injection in Excel
    if (/^[=+\-@]/.test(str)) {
        str = `'${str}`;
    }
    if (/[",]/.test(str)) {
        str = `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

function requireAdminPin(req, res, next) {
    if (!ADMIN_PIN) return next();
    const provided = String(
        req.headers['x-admin-pin'] || req.query.pin || (req.body && req.body.pin) || ''
    ).trim();
    if (provided !== ADMIN_PIN) {
        return res.status(401).json({
            status: 'error',
            code: 'ADMIN_PIN_REQUIRED',
            message: 'รหัสผ่านอาจารย์ (ADMIN_PIN) ไม่ถูกต้อง'
        });
    }
    next();
}

function createMainMenuFlex(baseUrl, isAdmin, systemEnabled = true) {
    const dashboardUrl = `${baseUrl}/dashboard.html`;
    const registerUrl = LIFF_URL || `${baseUrl}/register.html`;

    const bodyContents = [
        {
            type: 'button',
            style: 'primary',
            color: '#06C755',
            action: { type: 'uri', label: '📝 ลงทะเบียนนักศึกษา', uri: registerUrl }
        },
        {
            type: 'button',
            style: 'primary',
            color: '#0284C7',
            margin: 'sm',
            action: { type: 'uri', label: '📊 เว็บ Dashboard เช็กคะแนน', uri: dashboardUrl }
        },
        {
            type: 'button',
            style: 'secondary',
            margin: 'sm',
            action: { type: 'message', label: '🙋‍♂️ เช็กชื่อเข้าเรียน', text: 'เช็คชื่อ' }
        },
        {
            type: 'button',
            style: 'secondary',
            margin: 'sm',
            action: { type: 'message', label: '🏆 เช็กคะแนนส่วนตัว', text: 'เช็กคะแนน' }
        }
    ];

    if (isAdmin) {
        bodyContents.push(
            { type: 'separator', margin: 'md' },
            {
                type: 'text',
                text: `🔐 เมนูควบคุมสำหรับอาจารย์ (${systemEnabled ? '🟢 ระบบเปิดอยู่' : '🔴 ระบบปิดชั่วคราว'})`,
                size: 'xs',
                color: '#64748B',
                margin: 'md',
                weight: 'bold'
            },
            {
                type: 'button',
                style: 'primary',
                color: systemEnabled ? '#DC2626' : '#16A34A',
                margin: 'sm',
                action: {
                    type: 'message',
                    label: systemEnabled ? '🔴 ปิดระบบชั่วคราว' : '🟢 เปิดใช้งานระบบ',
                    text: systemEnabled ? '!ปิดระบบ' : '!เปิดระบบ'
                }
            },
            {
                type: 'button',
                style: 'primary',
                color: '#334155',
                margin: 'sm',
                action: { type: 'message', label: '🎛️ แผงควบคุม & คำสั่งอาจารย์', text: '!จัดการ' }
            },
            {
                type: 'button',
                style: 'secondary',
                margin: 'sm',
                action: { type: 'message', label: '📊 เช็กสถานะกิจกรรม', text: '!สถานะ' }
            },
            {
                type: 'button',
                style: 'primary',
                color: '#EF4444',
                margin: 'sm',
                action: { type: 'message', label: '⛔ ปิดกิจกรรมรอบปัจจุบัน', text: '!ปิดกิจกรรม' }
            }
        );
    }

    return {
        type: 'flex',
        altText: 'เมนูหลัก Classroom Bot',
        contents: {
            type: 'bubble',
            header: {
                type: 'box',
                layout: 'vertical',
                backgroundColor: '#1E293B',
                contents: [
                    { type: 'text', text: '🎓 Classroom Bot Menu', color: '#FFFFFF', weight: 'bold', size: 'lg' },
                    { type: 'text', text: 'เลือกทำรายการที่ต้องการด้านล่าง', color: '#CBD5E1', size: 'xs', margin: 'xs' }
                ]
            },
            body: {
                type: 'box',
                layout: 'vertical',
                contents: bodyContents
            }
        }
    };
}

// LINE Webhook (must be registered before express.json())
app.post('/webhook', lineMiddleware, (req, res) => {
    res.status(200).end();

    const baseUrl = getBaseUrl(req);
    const events = req.body.events || [];

    events.forEach(async (event) => {
        try {
            if (!client) return;

            const userId = event.source && event.source.userId ? String(event.source.userId).trim() : '';
            const isAdmin = isAdminUser(userId);
            const systemEnabled = await isSystemEnabled();
            const registerLink = LIFF_URL || `${baseUrl}/register.html`;

            if (event.type === 'follow' || event.type === 'join') {
                const welcomeText = (!systemEnabled && !isAdmin)
                    ? '🔴 ขณะนี้ระบบ Classroom Bot ปิดให้บริการชั่วคราวโดยอาจารย์ผู้สอนครับ'
                    : `ยินดีต้อนรับสู่ Classroom Bot 🎉\n\nกรุณาลงทะเบียนข้อมูลนักศึกษาผ่านลิงก์ด้านล่างนี้ก่อนเริ่มใช้งานครับ:\n👉 ${registerLink}\n\n(พิมพ์คำว่า "menu" เพื่อดูคำสั่งทั้งหมด)`;
                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [{
                        type: 'text',
                        text: welcomeText
                    }]
                });
                return;
            }

            if (event.type !== 'message' || !event.message || event.message.type !== 'text') return;
            const message = event.message.text.trim();

            // When system is OFF, block student commands cleanly while allowing teachers full control
            if (!systemEnabled && !isAdmin) {
                const lowerMsg = message.toLowerCase();
                const isStudentCmd =
                    lowerMsg === 'hello' || lowerMsg === 'hi' ||
                    lowerMsg === 'menu' || message === 'เมนู' ||
                    message === 'ขอลงทะเบียน' || message === 'ลงทะเบียน' ||
                    message === 'คะแนน' || message === 'เช็กคะแนน' || message === 'เช็คคะแนน' ||
                    message === 'เช็คชื่อ' || message === 'เช็กชื่อ' ||
                    message.startsWith('เช็คชื่อ ') || message.startsWith('เช็กชื่อ ');

                if (message.startsWith('!')) {
                    // Let teacher-only handlers return proper permission denied message
                    const attendanceReply = await handleAttendance(userId, message);
                    const reply = attendanceReply || await handleGroupMessage(userId, message);
                    if (reply) {
                        const msgObject = typeof reply === 'string' ? { type: 'text', text: reply } : reply;
                        await client.replyMessage({ replyToken: event.replyToken, messages: [msgObject] });
                    }
                    return;
                }

                if (isStudentCmd) {
                    await client.replyMessage({
                        replyToken: event.replyToken,
                        messages: [{ type: 'text', text: '🔴 ขณะนี้ระบบปิดให้บริการชั่วคราวโดยอาจารย์ผู้สอนครับ' }]
                    });
                }
                return;
            }

            if (message.toLowerCase() === 'hello' || message.toLowerCase() === 'hi') {
                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [{
                        type: 'text',
                        text: 'สวัสดี! นี่คือบอทผู้ช่วยเก็บคะแนนและเช็กชื่อ สามารถพิมพ์ "ลงทะเบียน" หรือ "menu" เพื่อเริ่มต้นใช้งานได้เลย ✨'
                    }]
                });
                return;
            }

            if (message === 'ขอลงทะเบียน' || message === 'ลงทะเบียน') {
                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [{
                        type: 'text',
                        text: `📝 ลิงก์สำหรับลงทะเบียนนักศึกษา:\n${registerLink}`
                    }]
                });
                return;
            }

            // "menu" / "เมนู" shows Flex menu; "!เมนู" goes to teacher Quick Reply panel
            if (message.toLowerCase() === 'menu' || message === 'เมนู') {
                const menuFlex = createMainMenuFlex(baseUrl, isAdmin, systemEnabled);
                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [menuFlex]
                });
                return;
            }

            if (message === 'คะแนน' || message === 'เช็กคะแนน' || message === 'เช็คคะแนน') {
                if (!userId) {
                    await client.replyMessage({
                        replyToken: event.replyToken,
                        messages: [{ type: 'text', text: '⚠️ ไม่พบบัญชี LINE ของคุณ กรุณาเพิ่มเพื่อนบอทก่อนครับ' }]
                    });
                    return;
                }
                const students = await getAllRows('Students');
                const student = students.find(s => String(s.lineUserId || '').trim() === userId);
                const replyText = student
                    ? `📊 ข้อมูลคะแนนของคุณ\nชื่อ: ${student.fullname}\nรหัส: ${student.studentCode}\n🏆 คะแนนสะสม: ${Number(student.totalScore) || 0} คะแนน\n\nดูอันดับทั้งหมด: ${baseUrl}/dashboard.html`
                    : `⚠️ ไม่พบข้อมูลของคุณในระบบ กรุณาลงทะเบียนที่นี่:\n${registerLink}`;

                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [{ type: 'text', text: replyText }]
                });
                return;
            }

            const attendanceReply = await handleAttendance(userId, message);
            if (attendanceReply) {
                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [{ type: 'text', text: attendanceReply }]
                });
                return;
            }

            const activityReply = await handleGroupMessage(userId, message);
            if (activityReply) {
                const msgObject = typeof activityReply === 'string'
                    ? { type: 'text', text: activityReply }
                    : activityReply;

                await client.replyMessage({
                    replyToken: event.replyToken,
                    messages: [msgObject]
                });
            }
        } catch (error) {
            console.error('Event Error:', error.message);
        }
    });
});

// Security headers + JSON parser
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

app.use(express.json({ limit: '1mb' }));

// Backward-compatible aliases for old typo filenames
app.get('/dasboard.html', (req, res) => res.redirect(301, '/dashboard.html'));
app.get('/stlye.css', (req, res) => res.redirect(301, '/style.css'));

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', async (req, res) => {
    const systemEnabled = await isSystemEnabled().catch(() => true);
    res.json({
        status: 'ok',
        systemEnabled,
        uptimeSeconds: Math.floor(process.uptime()),
        queueLength: getQueueLength(),
        configured: {
            line: hasLineConfig,
            gas: Boolean(process.env.GAS_WEBAPP_URL),
            liff: Boolean(process.env.LIFF_ID),
            admin: Boolean(process.env.ADMIN_USER_ID),
            adminPin: Boolean(ADMIN_PIN)
        },
        timestamp: new Date().toISOString()
    });
});

app.get('/api/config', async (req, res) => {
    const systemEnabled = await isSystemEnabled().catch(() => true);
    res.json({
        liffId: process.env.LIFF_ID || '',
        adminPinEnabled: Boolean(ADMIN_PIN),
        systemEnabled
    });
});

app.get('/api/student/check', async (req, res) => {
    try {
        const lineUserId = sanitizeInput(req.query.lineUserId, 80);
        if (!lineUserId) {
            return res.status(400).json({ status: 'error', message: 'Missing lineUserId' });
        }
        const students = await getAllRows('Students');
        const student = students.find(s => String(s.lineUserId || '').trim() === lineUserId);
        if (!student) {
            return res.json({ status: 'success', registered: false, student: null });
        }
        return res.json({
            status: 'success',
            registered: true,
            student: {
                studentCode: String(student.studentCode || '').trim(),
                fullname: String(student.fullname || '').trim(),
                level: String(student.level || '-').trim(),
                classroom: String(student.classroom || '-').trim(),
                totalScore: Number(student.totalScore) || 0
            }
        });
    } catch (error) {
        console.error('Check Student Error:', error.message);
        res.status(500).json({ status: 'error', message: 'ไม่สามารถตรวจสอบข้อมูลได้' });
    }
});

app.get('/api/dashboard', async (req, res) => {
    try {
        const [students, attendance, history] = await Promise.all([
            getAllRows('Students'),
            getAllRows('Attendance').catch(() => []),
            getAllRows('ScoreHistory').catch(() => [])
        ]);

        const attendanceCount = {};
        attendance.forEach(row => {
            const code = String(pickField(row, ['studentCode', 'code', 'รหัสนักศึกษา'], 1)).trim();
            if (code) attendanceCount[code] = (attendanceCount[code] || 0) + 1;
        });

        const studentNameMap = {};
        const formattedStudents = students.map(s => {
            const code = String(s.studentCode || '').trim();
            const fullname = String(s.fullname || '').trim();
            if (code) studentNameMap[code] = fullname;
            return {
                studentCode: code,
                fullname,
                level: String(s.level || '-').trim(),
                classroom: String(s.classroom || '-').trim(),
                department: String(s.department || '-').trim(),
                totalScore: Number(s.totalScore) || 0,
                attendanceDays: attendanceCount[code] || 0,
                registerDate: String(s.registerDate || '-').trim()
            };
        });

        const formattedHistory = history
            .map(row => {
                const timestamp = String(pickField(row, ['timestamp', 'date', 'time', 'วันที่เวลา', 'เวลา'], 0)).trim();
                const studentCode = String(pickField(row, ['studentCode', 'code', 'รหัสนักศึกษา'], 1)).trim();
                const actionType = String(pickField(row, ['type', 'action', 'ประเภท'], 2)).trim();
                const points = Number(pickField(row, ['points', 'score', 'คะแนน'], 3)) || 0;
                const reason = String(pickField(row, ['reason', 'note', 'detail', 'รายละเอียด'], 4)).trim();
                return {
                    timestamp,
                    studentCode,
                    fullname: studentNameMap[studentCode] || studentCode,
                    type: actionType,
                    points,
                    reason
                };
            })
            .filter(h => h.studentCode || h.reason)
            .reverse()
            .slice(0, 500);

        const totalScoreSum = formattedStudents.reduce((sum, s) => sum + s.totalScore, 0);
        const systemEnabled = await isSystemEnabled().catch(() => true);

        res.json({
            status: 'success',
            systemEnabled,
            students: formattedStudents,
            scoreHistory: formattedHistory,
            stats: {
                totalStudents: formattedStudents.length,
                totalAttendance: attendance.length,
                totalScoreSum
            },
            lastUpdated: new Date().toISOString()
        });
    } catch (error) {
        console.error('Dashboard API Error:', error.message);
        res.status(500).json({ status: 'error', message: 'ไม่สามารถโหลดข้อมูล Dashboard ได้' });
    }
});

app.post('/api/refresh', requireAdminPin, async (req, res) => {
    try {
        clearAllCache();
        resetAttendanceHydration();
        resetSystemHydration();
        const students = await getAllRows('Students', true);
        await isSystemEnabled().catch(() => true);
        res.json({ status: 'success', message: 'รีเฟรชข้อมูลล่าสุดเรียบร้อยแล้ว', count: students.length });
    } catch (error) {
        console.error('Refresh API Error:', error.message);
        res.status(500).json({ status: 'error', message: 'รีเฟรชข้อมูลไม่สำเร็จ' });
    }
});

app.get('/api/export/students.csv', requireAdminPin, async (req, res) => {
    try {
        const [students, attendance] = await Promise.all([
            getAllRows('Students', true),
            getAllRows('Attendance', true).catch(() => [])
        ]);

        const attendanceCount = {};
        attendance.forEach(row => {
            const code = String(pickField(row, ['studentCode', 'code', 'รหัสนักศึกษา'], 1)).trim();
            if (code) attendanceCount[code] = (attendanceCount[code] || 0) + 1;
        });

        const header = ['รหัสนักศึกษา', 'ชื่อ-นามสกุล', 'ระดับชั้น', 'ห้อง', 'สาขา', 'คะแนนสะสม', 'จำนวนครั้งเข้าเรียน', 'วันที่ลงทะเบียน'];
        const lines = [header.map(escapeCsvCell).join(',')];

        students
            .slice()
            .sort((a, b) => (Number(b.totalScore) || 0) - (Number(a.totalScore) || 0))
            .forEach(s => {
                const code = String(s.studentCode || '').trim();
                lines.push([
                    code,
                    String(s.fullname || '').trim(),
                    String(s.level || '-').trim(),
                    String(s.classroom || '-').trim(),
                    String(s.department || '-').trim(),
                    Number(s.totalScore) || 0,
                    attendanceCount[code] || 0,
                    String(s.registerDate || '-').trim()
                ].map(escapeCsvCell).join(','));
            });

        const csvContent = '\uFEFF' + lines.join('\r\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="students-scores.csv"');
        res.send(csvContent);
    } catch (error) {
        console.error('Export Students CSV Error:', error.message);
        res.status(500).json({ status: 'error', message: 'Export ข้อมูลนักศึกษาไม่สำเร็จ' });
    }
});

app.get('/api/export/attendance.csv', requireAdminPin, async (req, res) => {
    try {
        const attendance = await getAllRows('Attendance', true).catch(() => []);
        const header = ['วันที่', 'เวลา', 'รหัสนักศึกษา', 'ชื่อ-นามสกุล'];
        const lines = [header.map(escapeCsvCell).join(',')];

        attendance.forEach(row => {
            const rawDate = pickField(row, ['date', 'Date', 'attendanceDate', 'วันที่'], 0);
            const dateStr = normalizeSheetDateToThaiString(rawDate);
            const code = String(pickField(row, ['studentCode', 'code', 'รหัสนักศึกษา'], 1)).trim();
            const fullname = String(pickField(row, ['fullname', 'name', 'ชื่อ-นามสกุล'], 2)).trim();
            const timeStr = String(pickField(row, ['time', 'Time', 'เวลา'], 3)).trim();

            lines.push([dateStr, timeStr, code, fullname].map(escapeCsvCell).join(','));
        });

        const csvContent = '\uFEFF' + lines.join('\r\n');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="attendance-records.csv"');
        res.send(csvContent);
    } catch (error) {
        console.error('Export Attendance CSV Error:', error.message);
        res.status(500).json({ status: 'error', message: 'Export ประวัติเข้าเรียนไม่สำเร็จ' });
    }
});

app.post('/api/register', async (req, res) => {
    if (!(await isSystemEnabled().catch(() => true))) {
        return res.status(403).json({
            status: 'error',
            message: '🔴 ขณะนี้ระบบปิดรับลงทะเบียนชั่วคราวโดยอาจารย์ผู้สอนครับ'
        });
    }

    const studentCode = sanitizeInput(req.body.studentCode, 30);
    const fullname = sanitizeInput(req.body.fullname, 100);
    const level = sanitizeInput(req.body.level, 40);
    const classroom = sanitizeInput(req.body.classroom, 40);
    const department = sanitizeInput(req.body.department || '-', 80) || '-';
    const lineUserId = sanitizeInput(req.body.lineUserId, 80);

    if (!studentCode || !fullname || !level || !classroom || !lineUserId) {
        return res.status(400).json({ status: 'error', message: 'กรุณากรอกข้อมูลให้ครบทุกช่อง' });
    }

    if (!/^[A-Za-z0-9\-_]{3,30}$/.test(studentCode)) {
        return res.status(400).json({ status: 'error', message: 'รหัสนักศึกษาควรเป็นตัวเลขหรือตัวอักษรภาษาอังกฤษ 3-30 ตัว' });
    }

    const codeKey = `code:${studentCode.toLowerCase()}`;
    const lineKey = `line:${lineUserId}`;
    if (pendingRegistrations.has(codeKey) || pendingRegistrations.has(lineKey)) {
        return res.status(429).json({ status: 'error', message: 'กำลังบันทึกข้อมูลอยู่ กรุณารอสักครู่ครับ' });
    }

    pendingRegistrations.add(codeKey);
    pendingRegistrations.add(lineKey);

    try {
        const students = await getAllRows('Students', true);
        if (students.find(s => String(s.studentCode || '').trim().toLowerCase() === studentCode.toLowerCase())) {
            return res.status(400).json({ status: 'error', message: `รหัสนักศึกษา ${studentCode} ลงทะเบียนไปแล้ว` });
        }
        if (students.find(s => String(s.lineUserId || '').trim() === lineUserId)) {
            return res.status(400).json({ status: 'error', message: 'บัญชี LINE นี้ลงทะเบียนไปแล้ว' });
        }

        const registerDate = new Date().toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' });
        await appendRow('Students', [
            studentCode,
            fullname,
            level,
            classroom,
            department,
            lineUserId,
            0,
            registerDate
        ]);

        clearStudentCache();
        res.json({ status: 'success', message: 'ลงทะเบียนสำเร็จ! คุณสามารถร่วมกิจกรรมในกลุ่ม LINE ได้ทันที' });
    } catch (error) {
        console.error('Register Error:', error.message);
        res.status(500).json({ status: 'error', message: 'เกิดข้อผิดพลาดในการเชื่อมต่อฐานข้อมูล' });
    } finally {
        pendingRegistrations.delete(codeKey);
        pendingRegistrations.delete(lineKey);
    }
});

app.get('/', (req, res) => {
    res.send('Classroom Point Bot is running!');
});

const PORT = process.env.PORT || 3000;
let server = null;

async function shutdown(signal) {
    console.log(`Received ${signal}, flushing write queue and shutting down...`);
    if (server) {
        server.close(async () => {
            await flushWriteQueue(10000);
            process.exit(0);
        });
        if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections();
        }
        setTimeout(async () => {
            await flushWriteQueue(5000);
            process.exit(0);
        }, 11000).unref();
    } else {
        await flushWriteQueue(5000);
        process.exit(0);
    }
}

if (require.main === module) {
    server = app.listen(PORT, () => {
        console.log(`Server running on port ${PORT}`);
    });
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { app, escapeCsvCell, sanitizeInput };
