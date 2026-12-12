/** Pure combat / progression helpers shared by the server and tests. */

export const MAX_LEVEL = 60;
export const STAT_KEYS = ['strength', 'stamina', 'intellect'];

export const DEFAULT_WORLD_RULES = {
    hpBase: 6,
    hpPerLevel: 4,
    grayLevels: 5,
    xpPerMobLevel: 20,
    xpLevelScale: 250,
    spawnPerMin: 4,
    spawnCap: 8,
    dungeonResetMin: 5
};

export function sanitizeName(name) {
    const cleaned = String(name || '').replace(/[^\w \-'.]/g, '').trim().slice(0, 16);
    return cleaned || 'Player';
}

export function xpToNext(level, rules = DEFAULT_WORLD_RULES) {
    const scale = Math.max(0.5, (rules.xpLevelScale || 100) / 100);
    return Math.max(1, Math.round(50 * level * scale));
}

export function maxHpFor(level) {
    return 20 + (level - 1) * 4;
}

export function npcMaxHp(level, rules = DEFAULT_WORLD_RULES) {
    return Math.max(1, rules.hpBase + level * rules.hpPerLevel);
}

export function damageScale(playerLevel, mobLevel) {
    const gap = (mobLevel || 1) - (playerLevel || 1);
    if (gap <= 0) return 1;
    const mild = Math.pow(0.85, Math.min(gap, 3));
    const steep = gap > 3 ? Math.pow(0.62, gap - 3) : 1;
    return Math.max(0.05, mild * steep);
}

export function xpForKill(playerLevel, npcLevel, elite, rules = DEFAULT_WORLD_RULES) {
    if (!npcLevel || npcLevel <= playerLevel - rules.grayLevels) return 0;
    const base = rules.xpPerMobLevel * npcLevel;
    return elite ? Math.round(base * 1.5) : base;
}

/** Apply XP without mutating external state. Returns next level/xp and whether a level-up happened. */
export function applyXp(level, xp, amount, rules = DEFAULT_WORLD_RULES) {
    let nextLevel = Math.max(1, Math.round(level) || 1);
    let nextXp = Math.max(0, Number(xp) || 0) + Math.max(0, Number(amount) || 0);
    let leveled = false;
    if (nextLevel >= MAX_LEVEL) {
        return { level: MAX_LEVEL, xp: 0, leveled: false };
    }
    while (nextLevel < MAX_LEVEL && nextXp >= xpToNext(nextLevel, rules)) {
        nextXp -= xpToNext(nextLevel, rules);
        nextLevel += 1;
        leveled = true;
    }
    if (nextLevel >= MAX_LEVEL) {
        return { level: MAX_LEVEL, xp: 0, leveled };
    }
    return { level: nextLevel, xp: nextXp, leveled };
}

export function gearAmount(level) {
    return Math.max(1, Math.round((level * level) / 33));
}

export function gearReq(level) {
    return Math.max(1, Math.round(level) || 1);
}

export function gatherYield(node) {
    const id = String((node && node.id) || '');
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 33 + id.charCodeAt(i)) >>> 0;
    return 1 + (h % 5);
}

export function gatherDrop(node) {
    const qty = gatherYield(node);
    if (node.type === 'tree') return { kind: 'wood', name: 'Wood', qty };
    if (node.type === 'rock') return { kind: 'stone', name: 'Stone', qty };
    if (node.type === 'herb') return { kind: 'herb', name: 'Herb', qty };
    if (node.type === 'sulfur') return { kind: 'powder', name: 'Powder', qty };
    return null;
}

export function cleanStats(raw) {
    const stats = {};
    for (const key of STAT_KEYS) {
        const n = Math.max(0, Math.round(Number(raw && raw[key]) || 0));
        if (n) stats[key] = n;
    }
    return stats;
}

export function mobBias(kind, style) {
    if (style === 'caster') return 'intellect';
    return kind === 'wisp' || kind === 'cultist' ? 'intellect' : 'strength';
}

export function mobStatBlock(level, kind, style) {
    const lv = Math.max(1, Math.round(level) || 1);
    const stamina = lv;
    const primary = lv + 1;
    if (kind === 'cultist') return { strength: Math.max(1, Math.round(primary * 0.75)), stamina, intellect: primary };
    if (mobBias(kind, style) === 'intellect') return { strength: 0, stamina, intellect: primary };
    return { strength: primary, stamina, intellect: 0 };
}

export function classBaseStats(player) {
    const steps = Math.max(0, (player.level || 1) - 1);
    if (player.class === 'mage' || player.class === 'warlock') {
        return { strength: 0, stamina: 1 + Math.floor(steps / 2), intellect: 1 + steps };
    }
    if (player.class === 'paladin') {
        return { strength: 1 + steps, stamina: 1 + Math.floor(steps / 2), intellect: Math.floor(steps / 3) };
    }
    if (player.class === 'warrior' || player.class === 'hunter' || player.class === 'rogue') {
        return { strength: 1 + steps, stamina: 1 + Math.floor(steps / 2), intellect: 0 };
    }
    return { strength: 1, stamina: 1, intellect: 0 };
}

export function gearFocus(tableId) {
    if (tableId === 'silk' || tableId === 'wisp' || tableId === 'magic') return 'intellect';
    return 'strength';
}

/** Coin cost to reset talents at a trainer. Scales with level. */
export function talentResetCost(level) {
    const lv = Math.max(1, Math.round(Number(level) || 1));
    return 40 + lv * 12;
}

/** Coin cost for a full meal (HP + mana) at an inn. */
export function innMealCost(level) {
    const lv = Math.max(1, Math.round(Number(level) || 1));
    return 8 + lv * 2;
}

/**
 * Opt-in PvP gate. Pure helper for attack checks.
 * Both fighters must flag PvP, neither may be in a camp, and party mates are safe.
 */
export function pvpBlockedReason(attacker, defender) {
    if (!attacker || !defender) return 'No target';
    if (!attacker.pvp) return 'Enable PvP in Settings first';
    if (!defender.pvp) return 'They have not enabled PvP';
    if (attacker.safe || defender.safe) return 'This camp is safe';
    if (attacker.partyId && defender.partyId && attacker.partyId === defender.partyId) {
        return 'Cannot attack a party member';
    }
    if (attacker.ghost || defender.ghost) return 'Cannot attack a ghost';
    return null;
}
