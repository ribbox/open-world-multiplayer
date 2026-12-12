import fs from 'fs';
import path from 'path';

const EMPTY_SAVE = {
    resources: {},
    respawnAt: {},
    resourceMap: {},
    players: {},
    mail: {},
    market: [],
    hands: [],
    accounts: {}
};

export function emptySave() {
    return {
        resources: {},
        respawnAt: {},
        resourceMap: {},
        players: {},
        mail: {},
        market: [],
        hands: [],
        accounts: {}
    };
}

export function loadSave(savePath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(savePath, 'utf8'));
        return {
            resources: parsed.resources && typeof parsed.resources === 'object' ? parsed.resources : {},
            respawnAt: parsed.respawnAt && typeof parsed.respawnAt === 'object' ? parsed.respawnAt : {},
            resourceMap: parsed.resourceMap && typeof parsed.resourceMap === 'object' ? parsed.resourceMap : {},
            players: parsed.players && typeof parsed.players === 'object' ? parsed.players : {},
            mail: parsed.mail && typeof parsed.mail === 'object' ? parsed.mail : {},
            market: Array.isArray(parsed.market) ? parsed.market : [],
            hands: Array.isArray(parsed.hands) ? parsed.hands : [],
            accounts: parsed.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {}
        };
    } catch {
        return emptySave();
    }
}

/** Write JSON atomically (tmp + rename) and keep one rotating backup. */
export function writeSaveAtomic(savePath, data, options = {}) {
    const dir = path.dirname(savePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = savePath + '.tmp';
    const bak = savePath + '.bak';
    const body = JSON.stringify(data);
    fs.writeFileSync(tmp, body);
    try {
        if (fs.existsSync(savePath)) fs.copyFileSync(savePath, bak);
    } catch {
        // Backup is best-effort.
    }
    fs.renameSync(tmp, savePath);
    if (options.trimBackup === false) return;
}

export function createSaveScheduler(savePath, getSave, delayMs = 200) {
    let timer = null;
    function flush() {
        timer = null;
        try {
            writeSaveAtomic(savePath, getSave());
        } catch (err) {
            console.error('Save failed', err);
        }
    }
    function schedule() {
        if (timer) return;
        timer = setTimeout(flush, delayMs);
    }
    function flushNow() {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        flush();
    }
    return { schedule, flushNow };
}

export { EMPTY_SAVE };
