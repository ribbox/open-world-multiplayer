import crypto from 'crypto';

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function accountKey(name) {
    return String(name || '').trim().toLowerCase();
}

export function hashPassword(password, salt) {
    return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

export function makeRecoveryCode(randomBytes = crypto.randomBytes) {
    const bytes = randomBytes(12);
    let raw = '';
    for (let i = 0; i < 12; i++) raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
    return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 12);
}

export function normalizeRecovery(value) {
    const raw = String(value || '').toUpperCase().replace(/[^A-Z2-9]/g, '');
    return /^[A-Z2-9]{12}$/.test(raw) ? raw : '';
}

export function setRecovery(account, randomBytes = crypto.randomBytes) {
    const code = makeRecoveryCode(randomBytes);
    account.recoverySalt = randomBytes(16).toString('hex');
    account.recoveryHash = hashPassword(normalizeRecovery(code), account.recoverySalt);
    return code;
}

export function sameSecret(leftHex, rightHex) {
    const left = Buffer.from(String(leftHex || ''), 'hex');
    const right = Buffer.from(String(rightHex || ''), 'hex');
    if (left.length === 0 || left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
}

export function createResetGuard() {
    const resetFails = new Map();
    function resetBlocked(key) {
        const row = resetFails.get(key);
        if (!row) return false;
        if (row.until > Date.now()) return true;
        if (row.until) resetFails.delete(key);
        return false;
    }
    function resetMiss(key) {
        const row = resetFails.get(key) || { n: 0, until: 0 };
        row.n += 1;
        if (row.n >= 8) {
            row.until = Date.now() + 15 * 60 * 1000;
            row.n = 0;
        }
        resetFails.set(key, row);
    }
    function resetClear(key) {
        resetFails.delete(key);
    }
    return { resetBlocked, resetMiss, resetClear };
}

export function bearerToken(req) {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!/^[a-f0-9]{20,64}$/.test(token)) return '';
    return token;
}

export function findAccountByToken(accounts, token) {
    if (!token) return null;
    return Object.values(accounts || {}).find(
        account => Array.isArray(account.tokens) && account.tokens.includes(token)
    ) || null;
}
