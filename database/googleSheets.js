require('dotenv').config();

const GAS_WEBAPP_URL = process.env.GAS_WEBAPP_URL;
const FETCH_TIMEOUT_MS = Number(process.env.GAS_TIMEOUT_MS || 15000);
const MAX_RETRIES = 2;

// Cache in memory with per-sheet TTL
const cache = {
  Students: { data: null, updatedAt: 0, ttl: 5 * 60 * 1000 },
  Attendance: { data: null, updatedAt: 0, ttl: 60 * 1000 },
  ScoreHistory: { data: null, updatedAt: 0, ttl: 60 * 1000 },
  Rounds: { data: null, updatedAt: 0, ttl: 60 * 1000 }
};

// Serialized write queue to prevent hitting Google Apps Script concurrently
const writeQueue = [];
let isProcessingQueue = false;
let queueIdleWaiters = [];

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function callGoogleSheetOnce(payload) {
  if (!GAS_WEBAPP_URL) {
    throw new Error('ไม่พบค่า GAS_WEBAPP_URL ในไฟล์ .env หรือ Environment Variables');
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(GAS_WEBAPP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      signal: controller.signal
    });

    const text = await response.text();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${text.slice(0, 150)}`);
    }

    let result;
    try {
      result = JSON.parse(text);
    } catch {
      throw new Error(`Google Apps Script ส่งข้อมูลไม่ใช่ JSON (อาจยังไม่ได้ Deploy เป็น Anyone): ${text.slice(0, 120)}`);
    }

    if (result.status === 'error') {
      throw new Error(result.message || 'Google Apps Script error');
    }

    return result;
  } finally {
    clearTimeout(timeout);
  }
}

async function callGoogleSheet(payload) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await callGoogleSheetOnce(payload);
    } catch (err) {
      lastError = err;
      // Don't retry config errors
      if (err.message && err.message.includes('GAS_WEBAPP_URL')) {
        throw err;
      }
      if (attempt < MAX_RETRIES) {
        const delayMs = 500 * Math.pow(2, attempt);
        await sleep(delayMs);
      }
    }
  }
  throw lastError;
}

async function processWriteQueue() {
  if (isProcessingQueue || writeQueue.length === 0) return;
  isProcessingQueue = true;

  while (writeQueue.length > 0) {
    const task = writeQueue.shift();
    try {
      const res = await callGoogleSheet(task.payload);
      if (task.resolve) task.resolve(res || { status: 'success' });
    } catch (err) {
      console.error('Queue Write Error:', err.message);
      if (task.reject) task.reject(err);
    }
    if (writeQueue.length > 0) {
      await sleep(400);
    }
  }

  isProcessingQueue = false;
  const waiters = queueIdleWaiters.splice(0, queueIdleWaiters.length);
  waiters.forEach(resolve => resolve());
}

/**
 * Fetch all rows from a sheet (uses in-memory cache when fresh).
 */
async function getAllRows(sheetName, forceRefresh = false) {
  const now = Date.now();
  const entry = cache[sheetName];
  if (!forceRefresh && entry && Array.isArray(entry.data) && (now - entry.updatedAt < entry.ttl)) {
    return entry.data;
  }

  const result = await callGoogleSheet({ action: 'getAll', sheetName });
  const rows = Array.isArray(result.data) ? result.data : [];
  if (entry) {
    entry.data = rows;
    entry.updatedAt = now;
  }
  return rows;
}

function clearCache(sheetName) {
  if (sheetName && cache[sheetName]) {
    cache[sheetName].data = null;
    cache[sheetName].updatedAt = 0;
  }
}

function clearStudentCache() {
  clearCache('Students');
}

function clearAllCache() {
  Object.keys(cache).forEach(clearCache);
}

function updateLocalStudentScore(studentCode, newTotalScore) {
  if (Array.isArray(cache.Students.data)) {
    const student = cache.Students.data.find(
      s => String(s.studentCode).trim() === String(studentCode).trim()
    );
    if (student) {
      student.totalScore = newTotalScore;
    }
  }
}

/**
 * Queue an appendRow write. Returns a Promise that resolves once written to Google Sheets.
 * Invalidates that sheet's cache after completion so subsequent reads see fresh data.
 */
function appendRow(sheetName, rowData) {
  return new Promise((resolve, reject) => {
    writeQueue.push({
      payload: { action: 'appendRow', sheetName, rowData },
      resolve: (res) => {
        clearCache(sheetName);
        resolve(res);
      },
      reject
    });
    processWriteQueue();
  });
}

/**
 * Queue a student score update and update local cache immediately.
 */
function updateStudentScore(studentCode, newTotalScore) {
  updateLocalStudentScore(studentCode, newTotalScore);
  return new Promise((resolve, reject) => {
    writeQueue.push({
      payload: {
        action: 'updateStudentScore',
        sheetName: 'Students',
        studentCode: String(studentCode).trim(),
        newTotalScore: Number(newTotalScore)
      },
      resolve,
      reject
    });
    processWriteQueue();
  });
}

function getQueueLength() {
  return writeQueue.length + (isProcessingQueue ? 1 : 0);
}

/**
 * Wait for all queued writes to finish (for graceful shutdown).
 */
async function flushWriteQueue(timeoutMs = 10000) {
  if (writeQueue.length === 0 && !isProcessingQueue) return;
  await Promise.race([
    new Promise(resolve => queueIdleWaiters.push(resolve)),
    sleep(timeoutMs)
  ]);
}

module.exports = {
  getAllRows,
  appendRow,
  updateStudentScore,
  clearStudentCache,
  clearCache,
  clearAllCache,
  getQueueLength,
  flushWriteQueue
};
