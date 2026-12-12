import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
    accountKey,
    hashPassword,
    makeRecoveryCode,
    normalizeRecovery,
    sameSecret,
    setRecovery
} from '../server/auth.js';
import { loadSave, writeSaveAtomic, emptySave } from '../server/persistence.js';

test('account helpers hash and compare secrets', () => {
    assert.equal(accountKey('  Ada '), 'ada');
    const salt = 'abc';
    const hash = hashPassword('secret', salt);
    assert.equal(sameSecret(hash, hashPassword('secret', salt)), true);
    assert.equal(sameSecret(hash, hashPassword('other', salt)), false);
    assert.equal(normalizeRecovery('ab23-cd45-ef67'), 'AB23CD45EF67');
    const code = makeRecoveryCode(() => Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const account = {};
    const recovery = setRecovery(account, () => Buffer.alloc(16, 7));
    assert.ok(account.recoveryHash);
    assert.equal(normalizeRecovery(recovery).length, 12);
});

test('writeSaveAtomic replaces file and keeps a backup', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owm-save-'));
    const savePath = path.join(dir, 'save.json');
    writeSaveAtomic(savePath, { players: { a: 1 }, accounts: {} });
    writeSaveAtomic(savePath, { players: { b: 2 }, accounts: {} });
    const loaded = loadSave(savePath);
    assert.deepEqual(loaded.players, { b: 2 });
    assert.ok(fs.existsSync(savePath + '.bak'));
    const bak = JSON.parse(fs.readFileSync(savePath + '.bak', 'utf8'));
    assert.deepEqual(bak.players, { a: 1 });
    assert.deepEqual(loadSave(path.join(dir, 'missing.json')), emptySave());
});
