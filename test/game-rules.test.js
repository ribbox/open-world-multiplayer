import test from 'node:test';
import assert from 'node:assert/strict';
import {
    applyXp,
    damageScale,
    gatherDrop,
    gatherYield,
    gearAmount,
    gearFocus,
    gearReq,
    innMealCost,
    maxHpFor,
    npcMaxHp,
    pvpBlockedReason,
    sanitizeName,
    talentResetCost,
    xpForKill,
    xpToNext,
    DEFAULT_WORLD_RULES,
    MAX_LEVEL
} from '../lib/game-rules.js';
import { itemRarity, sellPrice } from '../worldgen.js';

test('xpToNext scales with level and rules', () => {
    assert.equal(xpToNext(1, { xpLevelScale: 100 }), 50);
    assert.equal(xpToNext(2, { xpLevelScale: 100 }), 100);
    assert.equal(xpToNext(1, { xpLevelScale: 250 }), 125);
});

test('xpForKill ignores gray mobs and boosts elites', () => {
    const rules = { ...DEFAULT_WORLD_RULES, grayLevels: 5, xpPerMobLevel: 20 };
    assert.equal(xpForKill(10, 5, false, rules), 0);
    assert.equal(xpForKill(10, 6, false, rules), 120);
    assert.equal(xpForKill(10, 6, true, rules), 180);
});

test('applyXp levels up and caps at MAX_LEVEL', () => {
    const rules = { xpLevelScale: 100 };
    const one = applyXp(1, 40, 20, rules);
    assert.deepEqual(one, { level: 2, xp: 10, leveled: true });

    const capped = applyXp(MAX_LEVEL, 10, 50, rules);
    assert.deepEqual(capped, { level: MAX_LEVEL, xp: 0, leveled: false });
});

test('damageScale falls off against higher mobs', () => {
    assert.equal(damageScale(10, 10), 1);
    assert.ok(damageScale(10, 11) < 1);
    assert.ok(damageScale(10, 20) < damageScale(10, 13));
    assert.ok(damageScale(10, 30) >= 0.05);
});

test('gather yield is deterministic per node id', () => {
    const a = gatherYield({ id: '1,2,3', type: 'tree' });
    const b = gatherYield({ id: '1,2,3', type: 'tree' });
    assert.equal(a, b);
    assert.ok(a >= 1 && a <= 5);
    assert.deepEqual(gatherDrop({ id: '0,0,0', type: 'rock' }), {
        kind: 'stone',
        name: 'Stone',
        qty: gatherYield({ id: '0,0,0', type: 'rock' })
    });
});

test('gear helpers and prices', () => {
    assert.equal(gearAmount(1), 1);
    assert.equal(gearReq(4.6), 5);
    assert.equal(gearFocus('wisp'), 'intellect');
    assert.equal(gearFocus('bandit'), 'strength');
    assert.equal(maxHpFor(5), 36);
    assert.equal(npcMaxHp(3, { hpBase: 6, hpPerLevel: 4 }), 18);
    assert.equal(sanitizeName('  Bob!!!  '), 'Bob');
    assert.equal(sellPrice({ kind: 'cloth', armor: 1, stats: { intellect: 2 } }), itemRarity({ kind: 'cloth' }) * 4);
});

test('coin sinks scale with level', () => {
    assert.equal(talentResetCost(1), 52);
    assert.equal(talentResetCost(10), 160);
    assert.equal(innMealCost(1), 10);
    assert.equal(innMealCost(20), 48);
});

test('opt-in PvP blocks until both flag and leave camp', () => {
    assert.equal(pvpBlockedReason({ pvp: false }, { pvp: true }), 'Enable PvP in Settings first');
    assert.equal(pvpBlockedReason({ pvp: true }, { pvp: false }), 'They have not enabled PvP');
    assert.equal(pvpBlockedReason({ pvp: true, safe: true }, { pvp: true }), 'This camp is safe');
    assert.equal(
        pvpBlockedReason({ pvp: true, partyId: 'p1' }, { pvp: true, partyId: 'p1' }),
        'Cannot attack a party member'
    );
    assert.equal(pvpBlockedReason({ pvp: true }, { pvp: true }), null);
});
