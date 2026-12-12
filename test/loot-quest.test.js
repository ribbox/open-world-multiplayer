import test from 'node:test';
import assert from 'node:assert/strict';
import { LOOT_TABLES, coinQty, rollRow, tableWeight, cloneLootTables } from '../lib/loot-tables.js';
import { applyKillProgress, normalizeQuestState, questComplete } from '../lib/quest-progress.js';

test('loot tables have positive weights', () => {
    for (const [name, table] of Object.entries(LOOT_TABLES)) {
        assert.ok(tableWeight(table) > 0, name);
        assert.ok(table.every(row => row.kind && row.weight > 0), name);
    }
});

test('rollRow respects weights with a fixed RNG', () => {
    const table = [
        { kind: 'a', weight: 1 },
        { kind: 'b', weight: 9 }
    ];
    assert.equal(rollRow(table, () => 0).kind, 'a');
    assert.equal(rollRow(table, () => 0.05).kind, 'a');
    assert.equal(rollRow(table, () => 0.2).kind, 'b');
    assert.equal(coinQty(3, 0), 12);
    assert.equal(coinQty(3, 0.99), 12 + Math.floor(0.99 * 7));
});

test('cloneLootTables deep-copies defaults', () => {
    const copy = cloneLootTables();
    copy.hide[0].weight = 999;
    assert.notEqual(LOOT_TABLES.hide[0].weight, 999);
});

test('applyKillProgress advances kill and named quests', () => {
    const defs = {
        boars: { id: 'boars', type: 'kill', mob: 'boar', count: 3, name: 'Boar hunt' },
        boss: { id: 'boss', type: 'named', named: 'Prior', count: 1, name: 'Prior', item: 'Prior Sigil' }
    };
    const start = {
        boars: { state: 'active', count: 1, failed: false },
        boss: { state: 'active', count: 0, failed: false }
    };
    const afterBoar = applyKillProgress(start, defs, { kind: 'boar', name: 'Boar' });
    assert.equal(afterBoar.changed, true);
    assert.equal(afterBoar.quests.boars.count, 2);
    assert.deepEqual(afterBoar.progress, ['Boar hunt 2/3']);

    const afterBoss = applyKillProgress(afterBoar.quests, defs, { kind: 'cultist', name: 'Prior', questId: 'boss' });
    assert.equal(afterBoss.quests.boss.count, 1);
    assert.deepEqual(afterBoss.namedItems, [{ questId: 'boss', item: 'Prior Sigil' }]);
    assert.equal(questComplete(afterBoss.quests.boss, defs.boss), true);
});

test('normalizeQuestState drops unknown quests and clamps counts', () => {
    const defs = { a: { count: 5 } };
    const next = normalizeQuestState({
        a: { state: 'done', count: 99, failed: true },
        missing: { state: 'active', count: 1 }
    }, defs);
    assert.deepEqual(next, { a: { state: 'done', count: 5, failed: true } });
});
