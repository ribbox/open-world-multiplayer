/** Default loot tables and weighted row picks (pure / injectable RNG). */

export const LOOT_TABLES = {
    hide: [
        { kind: 'leather', weight: 34 },
        { kind: 'junk', weight: 26, names: ['Tusk', 'Torn hide', 'Bone chip'] },
        { kind: 'coins', weight: 16 },
        { kind: 'health', weight: 14 },
        { kind: 'cloth', weight: 6 },
        { kind: 'recipe', weight: 4, sets: ['leather'] }
    ],
    silk: [
        { kind: 'silk', weight: 36 },
        { kind: 'cloth', weight: 10 },
        { kind: 'herb', weight: 14 },
        { kind: 'junk', weight: 12, names: ['Webbing', 'Dried silk', 'Chitin'] },
        { kind: 'mana', weight: 14 },
        { kind: 'coins', weight: 10 },
        { kind: 'recipe', weight: 8, sets: ['cloth'] },
        { kind: 'health', weight: 6 }
    ],
    bandit: [
        { kind: 'coins', weight: 34 },
        { kind: 'junk', weight: 18, names: ['Bent dagger', 'Torn bandana', 'Rusty key'] },
        { kind: 'leather', weight: 14 },
        { kind: 'recipe', weight: 14, sets: ['weapon', 'leather'] },
        { kind: 'health', weight: 10 },
        { kind: 'ore', weight: 10 }
    ],
    ore: [
        { kind: 'ore', weight: 32 },
        { kind: 'stone', weight: 18 },
        { kind: 'junk', weight: 14, names: ['Ogre tooth', 'Cracked club', 'Flint'] },
        { kind: 'coins', weight: 12 },
        { kind: 'health', weight: 12 },
        { kind: 'recipe', weight: 12, sets: ['plate', 'weapon'] }
    ],
    wisp: [
        { kind: 'gem', weight: 22 },
        { kind: 'mana', weight: 22 },
        { kind: 'cloth', weight: 14 },
        { kind: 'recipe', weight: 18, sets: ['magic'] },
        { kind: 'coins', weight: 12 },
        { kind: 'junk', weight: 12, names: ['Wisp ash', 'Faded rune', 'Glass bead'] }
    ],
    plate: [
        { kind: 'ore', weight: 22 },
        { kind: 'armor', weight: 20 },
        { kind: 'coins', weight: 18 },
        { kind: 'recipe', weight: 16, sets: ['plate', 'weapon'] },
        { kind: 'health', weight: 12 },
        { kind: 'junk', weight: 12, names: ['Broken rivet', 'Dented plate', 'Banner scrap'] }
    ],
    magic: [
        { kind: 'gem', weight: 20 },
        { kind: 'mana', weight: 18 },
        { kind: 'recipe', weight: 22, sets: ['magic'] },
        { kind: 'cloth', weight: 14 },
        { kind: 'coins', weight: 12 },
        { kind: 'junk', weight: 14, names: ['Hexed bead', 'Burnt page', 'Black candle'] }
    ],
    boss: [
        { kind: 'coins', weight: 26 },
        { kind: 'bag', weight: 16, bags: ['linen-sack', 'traveler-pack'] },
        { kind: 'bag', weight: 6, bags: ['deep-pack'] },
        { kind: 'health', weight: 14 },
        { kind: 'armor', weight: 16 },
        { kind: 'gem', weight: 10 },
        { kind: 'recipe', weight: 12, sets: ['weapon', 'plate', 'cloth', 'leather', 'magic'] }
    ]
};

export function tableWeight(table) {
    return table.reduce((sum, row) => sum + (Number(row.weight) || 0), 0);
}

/** Pick one weighted row. `rand` is a [0,1) float (defaults to Math.random). */
export function rollRow(table, rand = Math.random) {
    if (!Array.isArray(table) || !table.length) return null;
    const total = tableWeight(table);
    if (total <= 0) return table[table.length - 1];
    let roll = rand() * total;
    for (const row of table) {
        roll -= row.weight;
        if (roll <= 0) return row;
    }
    return table[table.length - 1];
}

/** Deterministic coin quantity for a given level and [0,1) roll. */
export function coinQty(level, roll = Math.random()) {
    const lv = Math.max(1, Math.round(level) || 1);
    return lv * 4 + Math.floor(roll * (lv * 2 + 1));
}

export function cloneLootTables(source = LOOT_TABLES) {
    return JSON.parse(JSON.stringify(source));
}
