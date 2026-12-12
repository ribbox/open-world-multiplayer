/**
 * Pure quest kill progress. Does not touch inventory or persistence.
 * Returns an updated quests map plus progress labels.
 */
export function applyKillProgress(playerQuests, questDefs, npc) {
    const next = {};
    for (const [id, row] of Object.entries(playerQuests || {})) {
        next[id] = { ...row };
    }
    const progress = [];
    let changed = false;
    const namedItems = [];

    for (const [id, quest] of Object.entries(questDefs || {})) {
        const row = next[id];
        if (!row || row.state !== 'active' || row.failed || row.count >= quest.count) continue;
        if (quest.dungeonId && npc.dungeonId !== quest.dungeonId) continue;
        const namedHit = quest.named && npc.name === quest.named;
        const kindHit = quest.mob && npc.kind === quest.mob;
        let progressed = false;
        if (quest.type === 'kill' && kindHit) {
            row.count += 1;
            changed = true;
            progressed = true;
        } else if (quest.type === 'named' && (npc.questId === id || namedHit)) {
            row.count = 1;
            changed = true;
            progressed = true;
            if (quest.item) namedItems.push({ questId: id, item: quest.item });
        } else if (quest.type === 'protect' && npc.questId === id) {
            row.count += 1;
            changed = true;
            progressed = true;
        }
        if (progressed) progress.push((quest.name || 'Quest') + ' ' + row.count + '/' + (quest.count || 1));
    }

    return { quests: next, changed, progress, namedItems };
}

/** Normalize stored quest rows against the live quest catalog. */
export function normalizeQuestState(raw, questDefs) {
    const next = {};
    const source = raw && typeof raw === 'object' ? raw : {};
    for (const [id, row] of Object.entries(source)) {
        if (!questDefs[id] || !row) continue;
        next[id] = {
            state: row.state === 'done' ? 'done' : 'active',
            count: Math.max(0, Math.min(questDefs[id].count, Number(row.count) || 0)),
            failed: !!row.failed
        };
    }
    return next;
}

export function questComplete(row, quest) {
    if (!row || !quest) return false;
    if (row.state === 'done') return true;
    if (row.failed) return false;
    return row.count >= (quest.count || 1);
}
