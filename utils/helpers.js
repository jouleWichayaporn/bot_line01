function getAdminIds() {
    return (process.env.ADMIN_USER_ID || '')
        .split(',')
        .map(id => id.trim())
        .filter(Boolean);
}

function isAdminUser(userId) {
    if (!userId) return false;
    return getAdminIds().includes(String(userId).trim());
}

/**
 * Normalize row fields from Google Sheets regardless of exact header casing/language.
 */
function pickField(row, candidateKeys, fallbackIndex = null) {
    if (!row || typeof row !== 'object') return '';
    for (const key of candidateKeys) {
        if (row[key] !== undefined && row[key] !== null && String(row[key]).trim() !== '') {
            return row[key];
        }
    }
    if (fallbackIndex !== null) {
        const values = Object.values(row);
        if (values[fallbackIndex] !== undefined && values[fallbackIndex] !== null) {
            return values[fallbackIndex];
        }
    }
    return '';
}

module.exports = {
    getAdminIds,
    isAdminUser,
    pickField
};
