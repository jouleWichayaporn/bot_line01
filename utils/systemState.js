const { getAllRows, appendRow } = require('../database/googleSheets');
const { pickField } = require('./helpers');

const SYSTEM_ROUND_ID = 'SYSTEM_STATUS';

let systemState = {
    enabled: true,
    hydrated: false
};
let hydrationPromise = null;

async function ensureSystemHydrated() {
    if (systemState.hydrated) return;

    if (!hydrationPromise) {
        hydrationPromise = (async () => {
            try {
                const rounds = await getAllRows('Rounds').catch(() => []);
                let latestStatus = null;

                rounds.forEach(row => {
                    const roundId = String(pickField(row, ['roundId', 'id', 'รหัสรอบ'], 0)).trim();
                    if (roundId !== SYSTEM_ROUND_ID) return;
                    const status = String(pickField(row, ['status', 'state', 'สถานะ'], 3)).trim().toUpperCase();
                    if (status === 'ON' || status === 'OFF') {
                        latestStatus = status;
                    }
                });

                if (latestStatus !== null) {
                    systemState.enabled = latestStatus === 'ON';
                }
            } catch (err) {
                console.error('Hydrate System Status Error:', err.message);
            } finally {
                systemState.hydrated = true;
                hydrationPromise = null;
            }
        })();
    }

    await hydrationPromise;
}

async function isSystemEnabled() {
    await ensureSystemHydrated();
    return systemState.enabled;
}

function setSystemEnabled(enabled) {
    const nextState = Boolean(enabled);
    systemState.enabled = nextState;
    systemState.hydrated = true;

    appendRow('Rounds', [
        SYSTEM_ROUND_ID,
        'SYSTEM',
        0,
        nextState ? 'ON' : 'OFF'
    ]).catch(err => console.error('Save System Status Error:', err.message));

    return nextState;
}

function resetSystemHydration() {
    systemState.hydrated = false;
    hydrationPromise = null;
}

module.exports = {
    SYSTEM_ROUND_ID,
    isSystemEnabled,
    setSystemEnabled,
    resetSystemHydration
};
