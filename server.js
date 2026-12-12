import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { chunkResources, zoneAt, zoneNpc, zoneCamp, zoneCampPlan, campSpot, campOffset, zoneInWorld, clampWorld, sellPrice, fogCellsAround, terrainHeight, designedZoneAt, listDesignedZones, listRoads, applyWorldConfig, installMaps, activateMap, currentMapId, mapBriefs, worldShape, boundaryInset, blocksClimb, swimTooFar, customMap, waterAt, ZONE_SIZE, WORLD_RADIUS, CITY_RADIUS, listDungeons, dungeonById, dungeonWorld, dungeonClamp, dungeonBlocked, dungeonTravel, zoneNameOnMap, sanitizeMobThemes, pushMap, withMap, cleanEdge } from './worldgen.js';
import { defaultIconName, iconKeyFromChoice } from './icons.js';
import { buildWorkbook, readWorkbook, spreadsheetUrl, clipboardSheets } from './sheets.js';
import {
    MAX_LEVEL,
    DEFAULT_WORLD_RULES,
    sanitizeName,
    xpToNext as xpToNextFor,
    maxHpFor,
    npcMaxHp as npcMaxHpFor,
    damageScale,
    xpForKill as xpForKillOf,
    applyXp,
    gearAmount,
    gearReq,
    gatherYield,
    gatherDrop,
    cleanStats,
    mobBias,
    mobStatBlock,
    classBaseStats,
    gearFocus,
    talentResetCost,
    innMealCost,
    pvpBlockedReason
} from './lib/game-rules.js';
import { LOOT_TABLES, rollRow, cloneLootTables } from './lib/loot-tables.js';
import { applyKillProgress, normalizeQuestState } from './lib/quest-progress.js';
import { clampMove, takeActionSlot, zoneAnchor } from './lib/authority.js';
import { loadSave, createSaveScheduler } from './server/persistence.js';
import {
    accountKey,
    hashPassword,
    normalizeRecovery,
    setRecovery,
    sameSecret,
    createResetGuard,
    bearerToken,
    findAccountByToken
} from './server/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = createServer(app);
const wss = new WebSocketServer({ server });

const PORT = process.env.PORT || 3000;
const GATHER_RANGE = 3.2;
const GATHER_COOLDOWN_MS = 400;
const COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22', '#1abc9c', '#ec4899'];
const worldRules = { ...DEFAULT_WORLD_RULES };
let lootTables = null;

const dataDir = path.join(__dirname, 'data');
const savePath = path.join(dataDir, 'save.json');
const worldPath = path.join(dataDir, 'world.json');
const worldSeedPath = path.join(__dirname, 'seed', 'world.json');

app.use((req, res, next) => {
    if (req.path.startsWith('/data') || req.path === '/server.js' || req.path === '/package.json' || req.path === '/Dockerfile') {
        res.status(404).end();
        return;
    }
    next();
});
app.use('/vendor/three', express.static(path.join(__dirname, 'node_modules/three')));
app.get('/setup', (_req, res) => res.sendFile(path.join(__dirname, 'setup.html')));
app.get('/supervise', (_req, res) => res.sendFile(path.join(__dirname, 'supervise.html')));
app.use(express.static(__dirname));
app.use(express.json({ limit: '1mb' }));
const perfPath = path.join(dataDir, 'perf.log');
app.post('/api/perf', (req, res) => {
    const lines = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
    const text = lines.slice(0, 40).map(line => String(line).replace(/[\r\n]/g, ' ').slice(0, 500)).filter(Boolean).join('\n');
    if (!text) {
        res.json({ ok: true });
        return;
    }
    fs.mkdir(dataDir, { recursive: true }, () => {
        fs.appendFile(perfPath, text + '\n', () => {
            fs.stat(perfPath, (err, stat) => {
                if (err || !stat || stat.size < 1500000) return;
                fs.readFile(perfPath, (readErr, raw) => {
                    if (readErr || !raw) return;
                    fs.writeFile(perfPath, raw.subarray(Math.max(0, raw.length - 700000)), () => {});
                });
            });
        });
    });
    res.json({ ok: true });
});
app.get('/api/perf', (req, res) => {
    res.download(perfPath, 'perf.log', (err) => {
        if (err && !res.headersSent) res.status(404).type('text/plain').send('No performance log yet');
    });
});

const save = loadSave(savePath);
const saveScheduler = createSaveScheduler(savePath, () => save);
function scheduleSave() {
    saveScheduler.schedule();
}

function colorFor(id) {
    let h = 0;
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
    return COLORS[h % COLORS.length];
}

function resourceById(id) {
    if (typeof id !== 'string') return null;
    const parts = id.split(',');
    if (parts.length !== 3) return null;
    const cx = Number(parts[0]);
    const cz = Number(parts[1]);
    const index = Number(parts[2]);
    if (!Number.isInteger(cx) || !Number.isInteger(cz) || !Number.isInteger(index) || index < 0) return null;
    const list = chunkResources(cx, cz);
    return list[index] || null;
}

function resourceKey(mapId, id) {
    return mapId ? mapId + '::' + id : id;
}

function splitResourceKey(key) {
    const mark = String(key).indexOf('::');
    if (mark === -1) return { mapId: '', id: String(key) };
    return { mapId: key.slice(0, mark), id: key.slice(mark + 2) };
}

function hitsFor(mapId, id) {
    const key = resourceKey(mapId, id);
    if (Object.prototype.hasOwnProperty.call(save.resources, key)) return save.resources[key];
    if (mapId && Object.prototype.hasOwnProperty.call(save.resources, id)) return save.resources[id];
    const base = resourceById(id);
    return base ? base.hits : null;
}


const RESOURCE_RESPAWN_MS = { herb: 60000, tree: 180000, rock: 180000, sulfur: 180000 };
const resourceRespawn = new Map();

function respawnDelay(node) {
    return (node && RESOURCE_RESPAWN_MS[node.type]) || 180000;
}

function rememberRespawn(key, at, mapId) {
    if (!save.respawnAt) save.respawnAt = {};
    if (!save.resourceMap) save.resourceMap = {};
    save.respawnAt[key] = at;
    if (mapId) save.resourceMap[key] = mapId;
}

function clearResource(mapId, id) {
    const key = resourceKey(mapId, id);
    delete save.resources[key];
    if (mapId) delete save.resources[id];
    if (save.respawnAt) {
        delete save.respawnAt[key];
        delete save.respawnAt[id];
    }
    if (save.resourceMap) {
        delete save.resourceMap[key];
        delete save.resourceMap[id];
    }
}

function scheduleResourceRespawn(node, now = Date.now(), mapId = currentMapId()) {
    if (!node || !(node.hits > 0)) return;
    const key = resourceKey(mapId, node.id);
    const at = now + respawnDelay(node);
    resourceRespawn.set(key, { at, mapId: mapId || '', id: node.id });
    rememberRespawn(key, at, mapId);
}

function nodeOnMap(mapId, id) {
    return withMap(mapId, () => resourceById(id));
}

function armDepletedResources() {
    resourceRespawn.clear();
    const now = Date.now();
    if (!save.respawnAt || typeof save.respawnAt !== 'object') save.respawnAt = {};
    if (!save.resourceMap || typeof save.resourceMap !== 'object') save.resourceMap = {};
    let changed = false;
    for (const [key, hits] of Object.entries(save.resources)) {
        if (hits > 0) continue;
        const split = splitResourceKey(key);
        const mapId = save.resourceMap[key] || split.mapId || '';
        const id = split.id;
        let at = Number(save.respawnAt[key]);
        if (!Number.isFinite(at) || at <= 0) {
            at = now + respawnDelay(nodeOnMap(mapId, id));
            rememberRespawn(key, at, mapId);
            changed = true;
        }
        resourceRespawn.set(key, { at, mapId, id });
    }
    if (changed) scheduleSave();
}

function tickResourceRespawn(now) {
    if (!resourceRespawn.size) return;
    const due = [];
    for (const [key, row] of resourceRespawn) {
        const at = typeof row === 'number' ? row : row.at;
        if (at > now) continue;
        const split = splitResourceKey(key);
        due.push({
            key,
            mapId: row && typeof row === 'object' ? (row.mapId || split.mapId || '') : split.mapId,
            id: row && typeof row === 'object' && row.id ? row.id : split.id
        });
    }
    if (!due.length) return;
    const dueRows = due;
    let changed = false;
    for (const row of dueRows) {
        resourceRespawn.delete(row.key);
        const base = withMap(row.mapId, () => resourceById(row.id));
        clearResource(row.mapId, row.id);
        changed = true;
        if (base && base.hits > 0) broadcast({ type: 'resource', id: base.id, hits: base.hits, mapId: row.mapId || '' });
    }
    if (changed) scheduleSave();
}

const players = new Map();
const npcs = new Map();
const AGGRO_RANGE = 9;
const ATTACK_RANGE = 2.6;
const NPC_HIT_RANGE = 1.55;
const SETTLEMENT_RADIUS = 14;

const CITY_PEOPLE = [
    { name: 'Arlo', title: 'Porter', text: 'The south road is the busy one.', lx: -23, lz: 0 },
    { name: 'Bess', title: 'Clerk', text: 'The hall keeps the city books.', lx: 23, lz: 0 },
    { name: 'Cora', title: 'Crier', text: 'No fighting inside the city.', lx: 0, lz: 23 },
    { name: 'Dara', title: 'Weaver', text: 'The stalls change by the hour.', lx: 0, lz: -23 },
    { name: 'Ewan', title: 'Mason', text: 'These streets were cut for wagons.', lx: -37, lz: 23 },
    { name: 'Faye', title: 'Baker', text: 'The ovens are down the west row.', lx: 37, lz: -23 },
    { name: 'Gita', title: 'Scout', text: 'The wilds start past the last house.', lx: -23, lz: 37 },
    { name: 'Ivo', title: 'Lampman', text: 'I walk the avenues until dusk.', lx: 23, lz: -37 },
    { name: 'Joss', title: 'Herbalist', text: 'The city is safe. The road is not.', lx: -37, lz: -23 },
    { name: 'Kira', title: 'Runner', text: 'Messages go from hall to gate.', lx: 37, lz: 23 },
    { name: 'Ludo', title: 'Singer', text: 'The square is for talk, not swords.', lx: 0, lz: 37 },
    { name: 'Nima', title: 'Watch', text: 'I keep an eye on the outer street.', lx: 0, lz: -37 }
];

const NPC_KINDS = {
    boar: { id: 'boar', name: 'Wild Boar', tint: '#8d6a3a', loot: 'hide' },
    wolf: { id: 'wolf', name: 'Wolf', tint: '#7f8c8d', loot: 'hide' },
    spider: { id: 'spider', name: 'Moss Spider', tint: '#1e8449', loot: 'silk' },
    bandit: { id: 'bandit', name: 'Bandit', tint: '#c0392b', loot: 'bandit' },
    ogre: { id: 'ogre', name: 'Hill Ogre', tint: '#6e4b2a', loot: 'ore' },
    wisp: { id: 'wisp', name: 'Fen Wisp', tint: '#5dade2', loot: 'wisp' },
    knight: { id: 'knight', name: 'Plate Knight', tint: '#d5d8dc', loot: 'plate' },
    cultist: { id: 'cultist', name: 'Cultist', tint: '#8e44ad', loot: 'magic' }
};

const GLADE_INN = campSpot('hamlet', 'inn', 0, 6);
const GLADE_SHOP = campOffset(0, 6, -5.2, -0.2);
const GLADE_TRAIN = campOffset(0, 6, -5.0, 2.8);
const GLADE_QUEST = campOffset(0, 6, 5.2, 2.8);
const GLADE_BANK = campOffset(0, 6, 3.6, 2.2);
const GLADE_BROKER = campOffset(0, 6, 5.2, 0.6);
const DEFAULT_SPAWN = { x: GLADE_INN.x, z: GLADE_INN.z, name: 'Holt' };

const CIVILIANS = [
    { id: 'mira', name: 'Mira', role: 'shop', title: 'Shop assistant', tint: '#f1c40f', x: GLADE_SHOP.x, z: GLADE_SHOP.z, text: 'I buy what you carry and sell potions and crafting skills. Bring coins.' },
    { id: 'bram', name: 'Bram', role: 'trainer', title: 'Trainer', tint: '#5dade2', x: GLADE_TRAIN.x, z: GLADE_TRAIN.z, text: 'Choose a class, then train your spells with me. I also teach crafting tiers.' },
    { id: 'sela', name: 'Sela', role: 'quest', title: 'Quest giver', tint: '#2ecc71', x: GLADE_QUEST.x, z: GLADE_QUEST.z, text: 'The boars are tearing up the glade.', quest: 'boar-tusks' },
    { id: 'holt', name: 'Holt', role: 'inn', title: 'Travel inn', tint: '#e67e22', x: GLADE_INN.x, z: GLADE_INN.z, travel: true, text: 'This is the travel inn. Set your rest here, or travel to another land. Press H to return.' },
    { id: 'nessa', name: 'Nessa', role: 'bank', title: 'Banker', tint: '#f4d03f', x: GLADE_BANK.x, z: GLADE_BANK.z, text: 'The vault is only here, in the main settlement. I will hold what you do not want to carry.' },
    { id: 'quill', name: 'Quill', role: 'broker', title: 'Market broker', tint: '#d4a017', x: GLADE_BROKER.x, z: GLADE_BROKER.z, text: 'The board lists goods from every land. Only bag items that were never worn, and never taken from a named foe.' },
    { id: 'wren', name: 'Wren', role: 'quest', title: 'Fen watcher', tint: '#5dade2', x: 160, z: 30, text: 'The chapel drowned, but the prior did not. Clear the fen, then take a party of four through the portal.' }
];
const STORY_CIVS = CIVILIANS.map(civ => ({ ...civ }));

function pushCampRole(list, camp, zone, index, role, title, tint, text) {
    const name = camp[role];
    if (!name) return;
    const spot = campSpot(camp.layout, role, camp.x, camp.z);
    if (!campStanding(spot.x, spot.z)) return;
    const travel = role === 'inn' && !!camp.travel;
    list.push({
        id: 'd' + role + '-' + zone.id + '-' + index,
        name,
        role,
        title: travel ? 'Travel inn' : title,
        tint,
        x: spot.x,
        z: spot.z,
        text: travel
            ? 'This is the travel inn in ' + zone.name + '. Set your rest here, or travel to another land. Press H to return.'
            : text,
        quest: '',
        travel
    });
    const placed = list[list.length - 1];
    placed.homeX = placed.x;
    placed.homeZ = placed.z;
    faceFolk(placed, camp.x, camp.z);
}

function folkHash(id) {
    let h = 2166136261;
    const s = String(id || 'folk');
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
}

function faceFolk(civ, campX, campZ) {
    const h = folkHash(civ.id || civ.name);
    const jitter = ((h % 9) - 4) * 0.42;
    if (campX == null || campZ == null) civ.rotY = (h % 628) / 100;
    else civ.rotY = Math.atan2(campX - civ.x, campZ - civ.z) + jitter;
}

function besideFolk(x, z, mapId) {
    let px = x;
    let pz = z;
    for (let n = 0; n < 5; n++) {
        const hit = CIVILIANS.find(civ => !civ.dungeonId && (civ.mapId || '') === (mapId || '') && Math.hypot(civ.x - px, civ.z - pz) < 1.7);
        if (!hit) return { x: px, z: pz };
        let dx = px - hit.x;
        let dz = pz - hit.z;
        if (Math.hypot(dx, dz) < 0.15) {
            dx = 2.2;
            dz = -1.4;
        }
        const len = Math.hypot(dx, dz) || 1;
        const nx = hit.x + (dx / len) * 2.5;
        const nz = hit.z + (dz / len) * 2.5;
        if (!campStanding(nx, nz) && !onLand(nx, nz)) return { x: px + 2.2, z: pz - 1.4 };
        px = nx;
        pz = nz;
    }
    return { x: px, z: pz };
}

function onLand(x, z) {
    return boundaryInset(x, z) >= 6 && !waterAt(x, z);
}

function campStanding(x, z) {
    if (designedZoneAt(x, z) && boundaryInset(x, z) >= -2) return true;
    return boundaryInset(x, z) >= 0 && !waterAt(x, z);
}

function mapSpawn() {
    if (customMap()) {
        const sites = campSites();
        const hub = sites.find(site => site.travel) || sites[0];
        if (hub) {
            const spot = campSpot(hub.layout || 'hamlet', 'inn', hub.x, hub.z);
            if (onLand(spot.x, spot.z)) {
                const clear = besideFolk(spot.x, spot.z, currentMapId());
                return { x: clear.x, z: clear.z, name: hub.travel ? 'Travel inn' : 'Inn', mapId: currentMapId() };
            }
            if (onLand(hub.x, hub.z)) return { x: hub.x, z: hub.z, name: 'Camp', mapId: currentMapId() };
        }
        const zone = listDesignedZones()[0];
        if (zone && zone.points && zone.points[0]) return { x: zone.points[0][0], z: zone.points[0][1], name: zone.name || 'Camp', mapId: currentMapId() };
    }
    const home = besideFolk(DEFAULT_SPAWN.x, DEFAULT_SPAWN.z, currentMapId());
    return { x: home.x, z: home.z, name: DEFAULT_SPAWN.name, mapId: currentMapId() };
}

function rebuildCivilians() {
    const briefs = mapBriefs();
    const runs = briefs.length ? briefs : [{ id: '' }];
    CIVILIANS.length = 0;
    const sites = [];
    runs.forEach((brief, index) => {
        withMap(brief.id, () => {
        const before = CIVILIANS.length;
        if (!customMap()) {
            const story = STORY_CIVS.map(civ => ({ ...civ }));
            if (index > 0 && brief.id) {
                for (const civ of story) civ.id = brief.id + ':' + civ.id;
            }
            CIVILIANS.push(...story);
            for (const civ of CIVILIANS.slice(before)) {
                if (!civ.dungeonId && civ.rotY == null) faceFolk(civ, 0, 6);
            }
            for (let zx = -WORLD_RADIUS; zx <= WORLD_RADIUS; zx++) {
                for (let zz = -WORLD_RADIUS; zz <= WORLD_RADIUS; zz++) {
                    if (zx === 0 && zz === 0) continue;
                    const plan = zoneCampPlan(zx, zz);
                    if (!onLand(plan.x, plan.z)) continue;
                    const drawn = designedZoneAt(plan.x, plan.z);
                    if (drawn && drawn.camps.length) continue;
                    CIVILIANS.push(...plan.folk.filter(person => onLand(person.x, person.z)));
                }
            }
        }
        for (const zone of listDesignedZones()) {
            zone.camps.forEach((camp, index) => {
                if (!campStanding(camp.x, camp.z)) return;
                pushCampRole(CIVILIANS, camp, zone, index, 'inn', 'Innkeeper', '#e67e22', 'I keep the inn in ' + zone.name + '. Set your rest here, then press H to return. Travel is only from the dedicated inn.');
                pushCampRole(CIVILIANS, camp, zone, index, 'shop', 'Shop', '#f1c40f', 'I buy and sell in ' + zone.name + '.');
                pushCampRole(CIVILIANS, camp, zone, index, 'trainer', 'Trainer', '#5dade2', 'I train spells in ' + zone.name + '.');
                pushCampRole(CIVILIANS, camp, zone, index, 'quest', 'Quest giver', '#2ecc71', 'I keep the road through ' + zone.name + '.');
                pushCampRole(CIVILIANS, camp, zone, index, 'broker', 'Market broker', '#d4a017', 'I keep the market board in ' + zone.name + '. List bag goods, or buy what others have listed.');
                if (camp.layout === 'city') {
                    CITY_PEOPLE.forEach((person, n) => {
                        const spot = campOffset(camp.x, camp.z, person.lx, person.lz);
                        if (!campStanding(spot.x, spot.z)) return;
                        const civ = {
                            id: 'dcitizen-' + zone.id + '-' + index + '-' + n,
                            name: person.name,
                            role: 'citizen',
                            title: person.title,
                            tint: '#f6e7c1',
                            x: spot.x,
                            z: spot.z,
                            homeX: spot.x,
                            homeZ: spot.z,
                            text: person.text,
                            quest: '',
                            roam: 18
                        };
                        faceFolk(civ, camp.x, camp.z);
                        CIVILIANS.push(civ);
                    });
                }
            });
        }
        for (const dungeon of listDungeons()) {
            const live = dungeonById(dungeon.id) || dungeon;
            const samples = live.samples && live.samples.length ? live.samples : live.points;
            const spotLocal = retreatAlong(samples, 3.4);
            const spot = dungeonWorld(live, spotLocal[0], spotLocal[1]);
            CIVILIANS.push({
                id: 'dend-' + dungeon.id,
                name: dungeon.endName || 'Warden',
                role: 'quest',
                title: 'Inside ' + dungeon.name,
                tint: '#bb88ff',
                x: spot.x,
                z: spot.z,
                text: 'The only way out is the portal. I take what you finished in here.',
                quest: '',
                dungeonId: dungeon.id
            });
        }
        if (customMap() && !CIVILIANS.slice(before).some(civ => civ.role === 'bank')) {
            const inns = CIVILIANS.slice(before).filter(civ => civ.role === 'inn');
            const hub = inns.find(civ => civ.travel) || inns[0];
            if (hub) {
                CIVILIANS.push({
                    id: 'nessa',
                    name: 'Nessa',
                    role: 'bank',
                    title: 'Banker',
                    tint: '#f4d03f',
                    x: hub.x + 2.4,
                    z: hub.z,
                    text: 'The vault is only here, in the main settlement. I will hold what you do not want to carry.'
                });
            }
        }
        for (let i = before; i < CIVILIANS.length; i++) {
            const civ = CIVILIANS[i];
            civ.mapId = brief.id || '';
            if (index > 0 && brief.id && !String(civ.id).startsWith(brief.id + ':')) civ.id = brief.id + ':' + civ.id;
            if (!civ.dungeonId) {
                if (civ.homeX == null) {
                    civ.homeX = civ.x;
                    civ.homeZ = civ.z;
                }
                if (civ.rotY == null) faceFolk(civ, null, null);
            }
        }
        for (const site of campSites()) sites.push({ x: site.x, z: site.z, mapId: brief.id || '', r: site.layout === 'city' ? CITY_RADIUS : SETTLEMENT_RADIUS });
        });
    });
    settlementSites = sites;
    if (briefs[0]) activateMap(briefs[0].id);
}

function campSites() {
    const sites = [];
    if (!customMap() && onLand(0, 6)) sites.push({ id: 'glade', x: 0, z: 6, layout: 'hamlet', travel: true });
    if (!customMap()) {
        for (let zx = -WORLD_RADIUS; zx <= WORLD_RADIUS; zx++) {
            for (let zz = -WORLD_RADIUS; zz <= WORLD_RADIUS; zz++) {
                if (zx === 0 && zz === 0) continue;
                const plan = zoneCampPlan(zx, zz);
                if (!onLand(plan.x, plan.z)) continue;
                const drawn = designedZoneAt(plan.x, plan.z);
                if (drawn && drawn.camps.length) continue;
                sites.push({ id: plan.id, x: plan.x, z: plan.z, layout: plan.layout });
            }
        }
    }
    for (const zone of listDesignedZones()) {
        zone.camps.forEach((camp, index) => {
            if (!campStanding(camp.x, camp.z)) return;
            sites.push({ id: 'dcamp-' + zone.id + '-' + index, x: camp.x, z: camp.z, layout: camp.layout || 'hamlet', travel: !!camp.travel });
        });
    }
    return sites;
}

let settlementSites = [];
function rememberSettlements() {
    settlementSites = campSites().map(site => ({ x: site.x, z: site.z }));
}

function inSettlement(x, z) {
    return !!settlementAt(x, z);
}

function settlementAt(x, z) {
    let best = null;
    const mapId = currentMapId();
    for (const site of settlementSites) {
        if (mapId && site.mapId && site.mapId !== mapId) continue;
        const dx = x - site.x;
        const dz = z - site.z;
        const radius = site.r || SETTLEMENT_RADIUS;
        const d = dx * dx + dz * dz;
        if (d <= radius * radius && (!best || d < best.d)) best = { x: site.x, z: site.z, d, r: radius };
    }
    return best;
}

function outsideSettlement(x, z) {
    const site = settlementAt(x, z);
    if (!site) return { x, z };
    const dist = Math.sqrt(site.d) || 1;
    let dx = (x - site.x) / dist;
    let dz = (z - site.z) / dist;
    if (!dx && !dz) { dx = 1; dz = 0; }
    const reach = site.r + 2;
    return { x: site.x + dx * reach, z: site.z + dz * reach };
}

rebuildCivilians();

function publicCivilian(civ) {
    const quests = Array.isArray(civ.quests) ? civ.quests : (civ.quest ? [civ.quest] : []);
    return { id: civ.id, name: civ.name, role: civ.role, title: civ.title, tint: civ.tint, x: civ.x, z: civ.z, rotY: civ.rotY || 0, text: civ.text, quest: quests[0] || '', quests, dungeonId: civ.dungeonId || '', travel: !!civ.travel };
}

const QUEST_TYPES = ['kill', 'gather', 'named', 'protect', 'travel'];
const MOB_IDS = ['boar', 'wolf', 'spider', 'bandit', 'ogre', 'wisp', 'knight', 'cultist'];

function questBlurb(quest) {
    if (quest.custom && quest.text) return quest.text;
    if (quest.type === 'travel') {
        const found = zoneRecord(quest.travelZone);
        const place = found ? found.zone.name : 'the next camp';
        const role = { inn: 'inn', shop: 'shop', trainer: 'trainer', quest: 'quest giver' }[quest.travelRole] || 'inn';
        return 'Travel to the ' + role + ' in ' + place + '.';
    }
    const mob = NPC_KINDS[quest.mob];
    const label = mob ? mob.name : 'creature';
    const many = quest.count === 1 ? label : label + 's';
    let text;
    if (quest.type === 'gather') {
        const who = quest.named || many;
        text = 'Gather ' + quest.count + ' ' + (quest.item || 'items') + '. ' + who + ' sometimes leave them in a chest.';
    } else if (quest.type === 'named') text = 'Kill ' + (quest.elite ? 'the elite ' : '') + (quest.named || label) + '.';
    else if (quest.type === 'protect') text = 'Protect ' + (quest.named || 'the villager') + '. They leave the camp. Defeat ' + quest.count + ' attackers.';
    else text = 'Kill ' + quest.count + ' ' + many + '.';
    if (quest.dungeonId) {
        const cave = dungeonById(quest.dungeonId);
        if (cave) text += ' Do this in ' + cave.name + ', then turn it in at the end.';
    }
    return text;
}

function zoneRecord(zoneId) {
    if (!zoneId || !worldConfig) return null;
    const maps = Array.isArray(worldConfig.maps) && worldConfig.maps.length ? worldConfig.maps : [{ id: '', zones: worldConfig.zones || [] }];
    for (const map of maps) {
        const zone = (map.zones || []).find(entry => entry && entry.id === zoneId);
        if (zone) return { zone, map };
    }
    return null;
}

function travelSpot(quest) {
    const found = zoneRecord(quest && quest.travelZone);
    if (!found) return null;
    const camps = Array.isArray(found.zone.camps) ? found.zone.camps : [];
    const index = Math.max(0, Math.min(5, Number(quest.travelCamp) || 0));
    const camp = camps[index] || camps[0];
    if (!camp || !Number.isFinite(Number(camp.x)) || !Number.isFinite(Number(camp.z))) return null;
    return {
        x: Number(camp.x),
        z: Number(camp.z),
        mapId: found.map.id || '',
        layout: camp.layout || 'hamlet',
        zoneName: found.zone.name || 'the camp'
    };
}

function noteTravel(player) {
    if (!player || !player.quests || player.ghost || player.dungeonId) return;
    const now = Date.now();
    for (const [id, quest] of Object.entries(QUESTS)) {
        if (quest.type !== 'travel') continue;
        const row = player.quests[id];
        if (!row || row.state !== 'active' || row.failed) continue;
        const spot = travelSpot(quest);
        if (!spot) continue;
        if (spot.mapId && player.mapId && spot.mapId !== player.mapId) continue;
        const reach = spot.layout === 'city' ? CITY_RADIUS : SETTLEMENT_RADIUS + 4;
        if (Math.hypot(player.x - spot.x, player.z - spot.z) > reach) continue;
        if (quest.rewardKind && quest.rewardKind !== 'coins') {
            const reward = rewardFromCatalog(quest);
            if (addToSlots(player, reward)) {
                if (now - (player.travelFullNote || 0) > 8000) {
                    player.travelFullNote = now;
                    send(player.ws, { type: 'quests', ok: false, reason: 'Inventory full', quests: player.quests });
                }
                return;
            }
        }
        row.state = 'done';
        row.count = 1;
        row.failed = false;
        if (quest.coins) addToSlots(player, { kind: 'coins', name: 'Coins', qty: quest.coins });
        const leveled = grantXp(player, quest.xp || 0);
        savePlayer(player);
        send(player.ws, {
            type: 'quests',
            ok: true,
            note: 'Quest complete. Reached ' + spot.zoneName,
            leveled,
            quests: player.quests,
            questDefs: publicQuests(),
            inventory: inventoryOf(player),
            ...statsOf(player)
        });
        return;
    }
}

const QUESTS = {
    'boar-tusks': {
        id: 'boar-tusks',
        name: 'Boar Tusks',
        text: 'Kill 3 wild boars in Camp Glade.',
        custom: true,
        type: 'kill',
        mob: 'boar',
        kind: 'boar',
        count: 3,
        coins: 20,
        xp: 50,
        minLevel: 1,
        giver: 'Sela',
        requires: '',
        item: '',
        named: '',
        rewardKind: '',
        rewardName: '',
        rewardQty: 1,
        designed: false
    },
    'pack-for-the-road': {
        id: 'pack-for-the-road',
        name: 'Pack for the Road',
        text: 'Kill 4 wolves. Holt will give you a linen sack.',
        custom: true,
        type: 'kill',
        mob: 'wolf',
        kind: 'wolf',
        count: 4,
        coins: 15,
        xp: 40,
        minLevel: 1,
        giver: 'Holt',
        requires: '',
        item: '',
        named: '',
        rewardKind: 'bag',
        rewardName: 'Linen Sack',
        rewardQty: 1,
        designed: false
    }
};

function questZoneName(quest) {
    if (quest && quest.dungeonId) {
        const cave = dungeonById(quest.dungeonId);
        if (cave) return cave.name;
    }
    if (!quest || !quest.zoneId) return '';
    const zone = listDesignedZones().find(entry => entry.id === quest.zoneId);
    return zone ? zone.name : '';
}

function publicQuests() {
    const out = {};
    for (const [id, quest] of Object.entries(QUESTS)) {
        out[id] = {
            name: quest.name,
            text: questBlurb(quest),
            count: quest.count,
            coins: quest.coins,
            xp: quest.xp,
            type: quest.type || 'kill',
            minLevel: quest.minLevel || 1,
            requires: quest.requires || '',
            item: quest.item || '',
            named: quest.named || '',
            zoneId: quest.zoneId || '',
            zoneName: questZoneName(quest),
            dungeonId: quest.dungeonId || '',
            giver: quest.giver || '',
            travelZone: quest.travelZone || '',
            travelName: (zoneRecord(quest.travelZone) || {}).zone ? zoneRecord(quest.travelZone).zone.name : '',
            travelRole: quest.travelRole || '',
            travelCamp: quest.travelCamp || 0,
            rewardKind: quest.rewardKind || '',
            rewardName: quest.rewardName || '',
            rewardQty: quest.rewardQty || 1
        };
    }
    return out;
}

function firstMapId() {
    const briefs = mapBriefs();
    return briefs.length ? briefs[0].id : '';
}

function startMapId() {
    const briefs = mapBriefs();
    if (!briefs.length) return '';
    let best = briefs[0];
    for (const brief of briefs) {
        if ((brief.minLevel || 1) < (best.minLevel || 1)) best = brief;
    }
    return best.id;
}

function knownMap(id) {
    return mapBriefs().some(brief => brief.id === id);
}

function readSpawn(prof) {
    const spawn = prof && prof.spawn;
    const x = Number(spawn && spawn.x);
    const z = Number(spawn && spawn.z);
    const hasPoint = Number.isFinite(x) && Number.isFinite(z);
    let mapId = String((spawn && spawn.mapId) || '');
    if (!knownMap(mapId)) mapId = hasPoint ? firstMapId() : startMapId();
    return withMap(mapId, () => {
        if (!hasPoint) return mapSpawn();
        if (customMap() && boundaryInset(x, z) < 0) return mapSpawn();
        return { x, z, name: String((spawn && spawn.name) || 'Inn').slice(0, 16), mapId: currentMapId() };
    });
}

function loadQuests(prof) {
    prof.quests = normalizeQuestState(prof.quests, QUESTS);
}

function nearCivilian(player, id) {
    const civ = CIVILIANS.find(entry => entry.id === id);
    if (!civ) return null;
    if (civ.mapId && player.mapId && civ.mapId !== player.mapId) return null;
    if (Math.hypot(civ.x - player.x, civ.z - player.z) > 3.6) return null;
    return civ;
}

function nearRole(player, role) {
    return CIVILIANS.find(civ => civ.role === role && (!civ.mapId || !player.mapId || civ.mapId === player.mapId) && Math.hypot(civ.x - player.x, civ.z - player.z) <= 3.6) || null;
}

function nearTravelInn(player) {
    return CIVILIANS.find(civ => civ.role === 'inn' && civ.travel && (!civ.mapId || !player.mapId || civ.mapId === player.mapId) && Math.hypot(civ.x - player.x, civ.z - player.z) <= 3.6) || null;
}

function travelGate(mapId) {
    return CIVILIANS.find(civ => civ.role === 'inn' && civ.travel && (civ.mapId || '') === (mapId || '')) || null;
}

function placePlayer(player, data) {
    if (typeof data.x === 'number' && Number.isFinite(data.x)) player.x = data.x;
    if (typeof data.z === 'number' && Number.isFinite(data.z)) player.z = data.z;
    const edge = clampWorld(player.x, player.z, 2.2);
    player.x = edge.x;
    player.z = edge.z;
}

function noteKill(player, npc) {
    const result = applyKillProgress(player.quests, QUESTS, npc);
    player.quests = result.quests;
    let item = false;
    for (const named of result.namedItems) {
        const leftover = addToSlots(player, { kind: 'quest', name: named.item, qty: 1 });
        if (leftover) player.questNote = 'Bag full';
        else item = true;
    }
    if (result.changed || item) player.questDirty = true;
    if (result.changed) savePlayer(player);
    return { changed: result.changed, item, progress: result.progress };
}

function questDoneByName(player, name) {
    const needle = String(name || '').trim().toLowerCase();
    if (!needle) return true;
    return Object.entries(player.quests || {}).some(([id, row]) => row.state === 'done' && QUESTS[id] && QUESTS[id].name.toLowerCase() === needle);
}

function civInZone(zoneId, role, camp, name) {
    const wanted = String(name || '').trim().toLowerCase();
    const generic = !wanted || wanted === 'innkeeper' || wanted === 'quest giver' || wanted === 'shop' || wanted === 'trainer';
    if (zoneId && role && Number.isInteger(camp)) {
        const tail = 'd' + role + '-' + zoneId + '-' + camp;
        const exact = CIVILIANS.find(civ => civ.id === tail || String(civ.id).endsWith(':' + tail));
        if (exact && (generic || exact.name.toLowerCase() === wanted)) return exact;
    }
    if (zoneId && wanted) {
        const named = CIVILIANS.find(civ => String(civ.id).includes('-' + zoneId + '-') && civ.name.toLowerCase() === wanted && (!role || civ.role === role))
            || CIVILIANS.find(civ => String(civ.id).includes('-' + zoneId + '-') && civ.name.toLowerCase() === wanted);
        if (named) return named;
    }
    return null;
}

function offersQuest(civ, questId) {
    const quest = questId && QUESTS[questId];
    if (!civ || !quest) return false;
    if (Array.isArray(civ.quests) && civ.quests.includes(questId)) return true;
    if (civ.quest === questId) return true;
    if (civ.dungeonId && quest.dungeonId === civ.dungeonId) return true;
    if (!quest.giver || civ.name.toLowerCase() !== quest.giver.toLowerCase()) return false;
    if (quest.zoneId && !String(civ.id).includes('-' + quest.zoneId + '-')) return false;
    return true;
}

function bindQuestGivers() {
    for (const civ of CIVILIANS) {
        civ.quests = civ.quest && QUESTS[civ.quest] ? [civ.quest] : [];
    }
    for (const [id, quest] of Object.entries(QUESTS)) {
        if (!quest.designed || !quest.giver) continue;
        const giver = civInZone(quest.zoneId, quest.giverRole, quest.giverCamp, quest.giver)
            || CIVILIANS.find(civ => civ.role === 'quest' && civ.name.toLowerCase() === quest.giver.toLowerCase())
            || CIVILIANS.find(civ => civ.name.toLowerCase() === quest.giver.toLowerCase());
        if (!giver) continue;
        if (!giver.quests.includes(id)) giver.quests.push(id);
        giver.quest = giver.quests[0] || '';
    }
}

function guidedFirstHourQuests(zoneId, giver) {
    return {
        'qh-first-blades': {
            id: 'qh-first-blades',
            name: 'First Blades',
            text: 'Camps are safe. Step outside the shrine and kill 3 wild boars to learn combat.',
            custom: true,
            type: 'kill',
            mob: 'boar',
            kind: 'boar',
            count: 3,
            coins: 12,
            xp: 35,
            minLevel: 1,
            giver,
            zoneId,
            requires: '',
            item: '',
            named: '',
            rewardKind: '',
            rewardName: '',
            rewardQty: 1,
            designed: true
        },
        'qh-boar-hide': {
            id: 'qh-boar-hide',
            name: 'Hide for the Road',
            text: 'Loot 2 Boar Hide from gold chests left by boars, then return to turn in.',
            custom: true,
            type: 'gather',
            mob: 'boar',
            kind: 'boar',
            count: 2,
            coins: 15,
            xp: 45,
            minLevel: 1,
            giver,
            zoneId,
            requires: 'First Blades',
            item: 'Boar Hide',
            named: '',
            rewardKind: '',
            rewardName: '',
            rewardQty: 1,
            designed: true
        },
        'qh-camp-raider': {
            id: 'qh-camp-raider',
            name: 'The Camp Raider',
            text: 'A larger boar stalks the glade. Defeat the Camp Raider, then return.',
            custom: true,
            type: 'named',
            mob: 'boar',
            kind: 'boar',
            count: 1,
            coins: 25,
            xp: 70,
            minLevel: 1,
            giver,
            zoneId,
            requires: 'Hide for the Road',
            item: '',
            named: 'Camp Raider',
            elite: true,
            rewardKind: 'bag',
            rewardName: 'Linen Sack',
            rewardQty: 1,
            designed: true
        },
        'qh-south-host': {
            id: 'qh-south-host',
            name: 'Meet the Host',
            text: 'Travel south to the second shrine camp and speak with Host. The Bandit Hollow portal is near that road.',
            custom: true,
            type: 'travel',
            mob: 'boar',
            kind: 'boar',
            count: 1,
            coins: 30,
            xp: 80,
            minLevel: 1,
            giver,
            zoneId,
            requires: 'The Camp Raider',
            item: '',
            named: '',
            travelZone: zoneId,
            travelRole: 'inn',
            travelCamp: 1,
            rewardKind: '',
            rewardName: '',
            rewardQty: 1,
            designed: true
        }
    };
}

function ensureGuidedFirstHour() {
    if (QUESTS['qh-first-blades'] || QUESTS['qs7mta7']) return;
    const zones = listDesignedZones();
    if (!zones.length) return;
    const zone = zones.find(entry => /start/i.test(entry.name || '')) || zones[0];
    const camps = Array.isArray(zone.camps) ? zone.camps : [];
    const camp = camps[0] || {};
    const giver = String(camp.inn || camp.quest || 'kevin').trim() || 'kevin';
    const pack = guidedFirstHourQuests(zone.id, giver);
    for (const quest of Object.values(pack)) {
        QUESTS[quest.id] = { ...quest, guardHp: 0, guardMax: 0 };
    }
}

function installQuests(list) {
    for (const key of Object.keys(QUESTS)) delete QUESTS[key];
    if (!customMap()) {
        QUESTS['boar-tusks'] = {
            id: 'boar-tusks',
            name: 'Boar Tusks',
            text: 'Kill 3 wild boars in Camp Glade.',
            custom: true,
            type: 'kill',
            mob: 'boar',
            kind: 'boar',
            count: 3,
            coins: 20,
            xp: 50,
            minLevel: 1,
            giver: 'Sela',
            requires: '',
            item: '',
            named: '',
            rewardKind: '',
            rewardName: '',
            rewardQty: 1,
            designed: false
        };
        QUESTS['pack-for-the-road'] = {
            id: 'pack-for-the-road',
            name: 'Pack for the Road',
            text: 'Kill 4 wolves. Holt will give you a linen sack.',
            custom: true,
            type: 'kill',
            mob: 'wolf',
            kind: 'wolf',
            count: 4,
            coins: 15,
            xp: 40,
            minLevel: 1,
            giver: 'Holt',
            requires: '',
            item: '',
            named: '',
            rewardKind: 'bag',
            rewardName: 'Linen Sack',
            rewardQty: 1,
            designed: false
        };
        Object.assign(QUESTS, storyQuests());
    }
    for (const quest of list || []) {
        QUESTS[quest.id] = { ...quest, designed: true, guardHp: 0, guardMax: 0 };
    }
    ensureGuidedFirstHour();
    bindQuestGivers();
}

function storyQuests() {
    return {
        'fen-wolves': {
            id: 'fen-wolves',
            name: 'Wolves of the Fen',
            text: 'Kill 5 wolves east of the river. Wren waits by the drowned chapel.',
            custom: true,
            type: 'kill',
            mob: 'wolf',
            kind: 'wolf',
            count: 5,
            coins: 25,
            xp: 70,
            minLevel: 2,
            giver: 'Wren',
            requires: 'Boar Tusks',
            item: '',
            named: '',
            rewardKind: '',
            rewardName: '',
            rewardQty: 1,
            designed: false
        },
        'chapel-spiders': {
            id: 'chapel-spiders',
            name: 'What Crawled Out',
            text: 'Kill 4 moss spiders. They came out of the chapel.',
            custom: true,
            type: 'kill',
            mob: 'spider',
            kind: 'spider',
            count: 4,
            coins: 30,
            xp: 80,
            minLevel: 2,
            giver: 'Wren',
            requires: 'Wolves of the Fen',
            item: '',
            named: '',
            rewardKind: '',
            rewardName: '',
            rewardQty: 1,
            designed: false
        },
        prior: {
            id: 'prior',
            name: 'The Drowned Prior',
            text: 'Enter the Drowned Chapel with up to three allies and kill the Drowned Prior.',
            custom: true,
            type: 'named',
            mob: 'cultist',
            kind: 'cultist',
            count: 1,
            coins: 80,
            xp: 160,
            minLevel: 3,
            giver: 'Wren',
            requires: 'What Crawled Out',
            item: '',
            named: 'Drowned Prior',
            dungeonId: 'chapel',
            rewardKind: 'bag',
            rewardName: 'Traveler Pack',
            rewardQty: 1,
            designed: false
        }
    };
}

function giverOf(quest) {
    return civInZone(quest.zoneId, quest.giverRole, quest.giverCamp, quest.giver)
        || CIVILIANS.find(civ => civ.name.toLowerCase() === String(quest.giver || '').toLowerCase())
        || null;
}

function beginEscort(civ, quest) {
    if (civ.homeX == null) {
        civ.homeX = civ.x;
        civ.homeZ = civ.z;
    }
    const site = settlementAt(civ.homeX, civ.homeZ) || { x: civ.homeX, z: civ.homeZ };
    let dx = civ.homeX - site.x;
    let dz = civ.homeZ - site.z;
    if (Math.hypot(dx, dz) < 0.8) {
        dx = 1;
        dz = 0.35;
    }
    const len = Math.hypot(dx, dz) || 1;
    civ.escort = {
        questId: quest.id,
        dx: dx / len,
        dz: dz / len,
        outsideAt: inSettlement(civ.x, civ.z) ? 0 : Date.now()
    };
}

function protectPressure(escort, quest, now) {
    if (!escort || !escort.outsideAt) return { count: 0, interval: 3600 };
    const seconds = (now - escort.outsideAt) / 1000;
    if (seconds < 3) return { count: 0, interval: 3600 };
    const count = Math.max(1, Math.min(quest.count, 1 + Math.floor((seconds - 3) / 10)));
    const interval = Math.max(1100, 3400 - seconds * 55);
    return { count, interval };
}

function stepCiv(civ, gx, gz, stepMax) {
    let dx = gx - civ.x;
    let dz = gz - civ.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.6) return false;
    const step = Math.min(stepMax, dist);
    dx /= dist;
    dz /= dist;
    const held = clampWorld(civ.x + dx * step, civ.z + dz * step, 2);
    if (!onLand(held.x, held.z)) {
        if (civ.escort) {
            const c = Math.cos(0.9);
            const s = Math.sin(0.9);
            const ndx = civ.escort.dx * c - civ.escort.dz * s;
            const ndz = civ.escort.dx * s + civ.escort.dz * c;
            civ.escort.dx = ndx;
            civ.escort.dz = ndz;
        }
        return false;
    }
    civ.x = held.x;
    civ.z = held.z;
    civ.rotY = Math.atan2(dx, dz);
    return true;
}

let lastCivMove = 0;
function tickEscorts(dt, now) {
    let moved = false;
    for (const civ of CIVILIANS) {
        if (!civ.escort) continue;
        const popEscortMap = pushMap(civ.mapId);
        try {
        const quest = QUESTS[civ.escort.questId];
        const active = quest && someoneNeeds(civ.escort.questId) && (quest.guardHp || 0) > 0;
        if (!active) {
            if (civ.homeX == null) {
                civ.escort = null;
                continue;
            }
            if (stepCiv(civ, civ.homeX, civ.homeZ, 2.4 * dt)) moved = true;
            if (Math.hypot(civ.x - civ.homeX, civ.z - civ.homeZ) < 0.8) {
                civ.x = civ.homeX;
                civ.z = civ.homeZ;
                civ.escort = null;
                moved = true;
            }
            continue;
        }
        const site = settlementAt(civ.homeX, civ.homeZ) || { x: civ.homeX, z: civ.homeZ, r: SETTLEMENT_RADIUS };
        const goal = (site.r || SETTLEMENT_RADIUS) + 22;
        if (stepCiv(civ, site.x + civ.escort.dx * goal, site.z + civ.escort.dz * goal, 2.2 * dt)) moved = true;
        if (!inSettlement(civ.x, civ.z) && !civ.escort.outsideAt) civ.escort.outsideAt = now;
        } finally { popEscortMap(); }
    }
    if (moved && now - lastCivMove > 200) {
        lastCivMove = now;
        const civs = CIVILIANS.filter(civ => civ.escort || (civ.homeX != null && Math.hypot(civ.x - civ.homeX, civ.z - civ.homeZ) > 0.4));
        if (civs.length) broadcast({ type: 'civMove', civs: civs.map(civ => ({ id: civ.id, x: civ.x, z: civ.z, rotY: civ.rotY || 0 })) });
    }
}

function folkNear(civ) {
    for (const player of players.values()) {
        if ((player.mapId || '') !== (civ.mapId || '')) continue;
        if (player.dungeonId) continue;
        if (Math.hypot(player.x - (civ.homeX ?? civ.x), player.z - (civ.homeZ ?? civ.z)) < (civ.roam ? 140 : 64)) return true;
    }
    return false;
}

let lastFolkMove = 0;
function tickFolk(dt, now) {
    let moved = false;
    for (const civ of CIVILIANS) {
        if (civ.dungeonId || civ.escort || civ.homeX == null) continue;
        const popFolkMap = pushMap(civ.mapId);
        try {
        if (!folkNear(civ)) continue;
        if ([...players.values()].some(player => (player.mapId || '') === (civ.mapId || '') && Math.hypot(player.x - civ.x, player.z - civ.z) < 2.4)) continue;
        if (!civ.wander) civ.wander = { until: now + 600 + (folkHash(civ.id) % 2200), tx: civ.x, tz: civ.z };
        if (now < civ.wander.until) continue;
        let dx = civ.wander.tx - civ.x;
        let dz = civ.wander.tz - civ.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.2) {
            const ang = Math.random() * Math.PI * 2;
            const reach = civ.roam || 1.15;
            const rad = civ.roam ? 4 + Math.random() * Math.max(1, reach - 4) : 0.35 + Math.random() * reach;
            civ.wander.tx = civ.homeX + Math.sin(ang) * rad;
            civ.wander.tz = civ.homeZ + Math.cos(ang) * rad;
            civ.wander.until = now + (civ.roam ? 400 : 1600) + Math.random() * (civ.roam ? 900 : 2600);
            civ.rotY = Math.atan2(civ.wander.tx - civ.x, civ.wander.tz - civ.z);
            moved = true;
            continue;
        }
        const step = Math.min((civ.roam ? 1.45 : 0.65) * dt, dist);
        dx /= dist;
        dz /= dist;
        const held = clampWorld(civ.x + dx * step, civ.z + dz * step, 2);
        if (!onLand(held.x, held.z) && !campStanding(held.x, held.z)) {
            civ.wander.tx = civ.homeX;
            civ.wander.tz = civ.homeZ;
            civ.wander.until = now + 1400;
            continue;
        }
        civ.x = held.x;
        civ.z = held.z;
        civ.rotY = Math.atan2(dx, dz);
        moved = true;
        } finally { popFolkMap(); }
    }
    if (moved && now - lastFolkMove > 180) {
        lastFolkMove = now;
        const civs = CIVILIANS.filter(civ => civ.wander && !civ.dungeonId && !civ.escort && folkNear(civ));
        if (civs.length) broadcast({ type: 'civMove', civs: civs.map(civ => ({ id: civ.id, x: civ.x, z: civ.z, rotY: civ.rotY || 0 })) });
    }
}

function attackSpot(civ, index) {
    const escort = civ.escort || { dx: 1, dz: 0 };
    let dist = 12 + index * 4;
    for (let n = 0; n < 6; n++) {
        const px = civ.x + escort.dx * dist + escort.dz * ((index % 3) - 1) * 3;
        const pz = civ.z + escort.dz * dist - escort.dx * ((index % 3) - 1) * 3;
        const edge = clampWorld(px, pz, 2);
        if (onLand(edge.x, edge.z) && !inSettlement(edge.x, edge.z)) return edge;
        dist += 6;
    }
    return clampWorld(civ.x + escort.dx * 16, civ.z + escort.dz * 16, 2);
}

function protectTarget(quest) {
    return civInZone(quest.zoneId, quest.protectRole, quest.protectCamp, quest.named)
        || CIVILIANS.find(civ => civ.name.toLowerCase() === String(quest.named || '').toLowerCase())
        || null;
}

function someoneNeeds(questId) {
    const quest = QUESTS[questId];
    if (!quest) return false;
    for (const player of players.values()) {
        const row = player.quests && player.quests[questId];
        if (row && row.state === 'active' && !row.failed && row.count < quest.count) return true;
    }
    return false;
}

function dropQuestMob(npc) {
    if (!npcs.has(npc.id)) return;
    npcs.delete(npc.id);
    broadcast({ type: 'npcUnload', ids: [npc.id] });
}

function spawnQuestMob(quest, questId, index, x, z, guardId) {
    const kind = NPC_KINDS[quest.mob] || NPC_KINDS.boar;
    const npc = {
        id: guardId ? 'qa-' + questId + '-' + index : 'qn-' + questId,
        zx: Math.round(x / ZONE_SIZE),
        zz: Math.round(z / ZONE_SIZE),
        pinned: true,
        mapId: currentMapId(),
        questId,
        guardId: guardId || '',
        x, z,
        kind: kind.id,
        name: quest.type === 'named' ? (quest.named || kind.name) : kind.name,
        tint: kind.tint,
        loot: kind.loot,
        level: Math.max(1, quest.minLevel || 1),
        alive: true,
        aggroId: null,
        attackAt: 0
    };
    mixOgre(npc, quest.type === 'named');
    const zone = designedZoneAt(x, z);
    const elite = quest.type === 'named' ? !!quest.elite : !!(zone && zone.elite);
    const base = quest.type !== 'named' && zone && zone.hp > 0 ? zone.hp : 0;
    applyElite(npc, elite, base);
    npc.homeX = x;
    npc.homeZ = z;
    pickWander(npc);
    npcs.set(npc.id, npc);
    return npc;
}

function spotNear(x, z, index) {
    const angle = index * 1.7;
    let px = x + Math.cos(angle) * (8 + index * 2);
    let pz = z + Math.sin(angle) * (8 + index * 2);
    if (!onLand(px, pz)) {
        px = x;
        pz = z;
    }
    return { x: px, z: pz };
}

function respawnPinned(npc) {
    if (npc.dungeonId) {
        dropQuestMob(npc);
        return;
    }
    const quest = QUESTS[npc.questId];
    if (!quest || !someoneNeeds(npc.questId) || (quest.type === 'protect' && (quest.guardHp || 0) <= 0)) {
        dropQuestMob(npc);
        return;
    }
    npc.alive = true;
    npc.hp = npc.maxHp;
    npc.aggroId = null;
    pickWander(npc);
}

function failProtect(questId) {
    const quest = QUESTS[questId];
    if (!quest) return;
    quest.guardHp = 0;
    for (const npc of [...npcs.values()]) {
        if (npc.questId === questId) dropQuestMob(npc);
    }
    for (const player of players.values()) {
        const row = player.quests && player.quests[questId];
        if (!row || row.state !== 'active' || row.failed) continue;
        row.failed = true;
        row.count = 0;
        savePlayer(player);
        send(player.ws, { type: 'quests', ok: false, reason: (quest.named || 'They') + ' has fallen', quests: player.quests });
    }
}

function namedMobPresent(questId) {
    const now = Date.now();
    for (const npc of npcs.values()) {
        if (!npc || npc.questId !== questId) continue;
        if (npc.alive || (npc.respawnAt || 0) > now) return true;
    }
    return false;
}

function namedLostOnReload(quest) {
    if (!quest || quest.type !== 'named') return false;
    if (quest.dungeonId) return false;
    return !namedMobPresent(quest.id);
}

function dungeonIsInstanced(dungeonId) {
    const maps = worldConfig && Array.isArray(worldConfig.maps) ? worldConfig.maps : [];
    for (const map of maps) {
        const cave = (map.dungeons || []).find(entry => entry && entry.id === dungeonId);
        if (cave) return !!cave.instanced;
    }
    const cave = dungeonById(dungeonId);
    return !!(cave && cave.instanced);
}

function failNamedRow(row, quest) {
    if (!namedLostOnReload(quest)) return false;
    if (!row || row.state !== 'active' || row.failed) return false;
    if ((row.count || 0) >= (quest.count || 1)) return false;
    row.failed = true;
    row.count = 0;
    return true;
}

function failMissingNamedQuests() {
    for (const player of players.values()) {
        const gone = [];
        for (const [id, row] of Object.entries(player.quests || {})) {
            if (failNamedRow(row, QUESTS[id])) gone.push(QUESTS[id].named || QUESTS[id].name || 'The quarry');
        }
        if (!gone.length) continue;
        savePlayer(player);
        const who = gone.length === 1 ? gone[0] : 'Named foes';
        send(player.ws, { type: 'quests', ok: false, reason: who + ' is gone. Speak to the giver.', quests: player.quests });
    }
    let dirty = false;
    for (const prof of Object.values(save.players)) {
        if (!prof || !prof.quests || typeof prof.quests !== 'object') continue;
        for (const [id, row] of Object.entries(prof.quests)) {
            if (failNamedRow(row, QUESTS[id])) dirty = true;
        }
    }
    if (dirty) scheduleSave();
}

function playerOnObjective(player, quest) {
    if (!player || player.ghost) return false;
    if (quest.zoneId) {
        const here = designedZoneAt(player.x, player.z);
        if (here && here.id === quest.zoneId) return true;
    }
    const giver = giverOf(quest);
    if (giver && (!giver.mapId || !player.mapId || giver.mapId === player.mapId) && Math.hypot(player.x - giver.x, player.z - giver.z) < 90) return true;
    return !quest.zoneId && Math.hypot(player.x, player.z) < 110;
}

function aliveKindNear(x, z, kind, range, mapId) {
    let count = 0;
    const mid = mapId || currentMapId();
    for (const npc of npcs.values()) {
        if (!npc.alive || npc.kind !== kind) continue;
        if (mid && (npc.mapId || '') !== mid) continue;
        if (Math.hypot(npc.x - x, npc.z - z) <= range) count += 1;
    }
    return count;
}

function herdStillNeeded(npc) {
    for (const player of players.values()) {
        if ((player.mapId || '') !== (npc.mapId || '')) continue;
        if (Math.hypot(player.x - npc.homeX, player.z - npc.homeZ) > 100) continue;
        for (const quest of Object.values(QUESTS)) {
            if (quest.mob !== npc.kind || (quest.type !== 'kill' && quest.type !== 'gather')) continue;
            const row = player.quests && player.quests[quest.id];
            if (!row || row.state !== 'active' || row.failed || row.count >= quest.count) continue;
            if (playerOnObjective(player, quest)) return true;
        }
    }
    return false;
}

function respawnHerd(npc) {
    npc.alive = true;
    npc.hp = npc.maxHp;
    npc.aggroId = null;
    npc.x = npc.homeX;
    npc.z = npc.homeZ;
    pickWander(npc);
}

function spawnHerdMob(quest, x, z) {
    const kind = NPC_KINDS[quest.mob] || NPC_KINDS.boar;
    for (let attempt = 0; attempt < 8; attempt++) {
        const angle = Math.random() * Math.PI * 2;
        const dist = 16 + Math.random() * 24;
        const px = x + Math.cos(angle) * dist;
        const pz = z + Math.sin(angle) * dist;
        if (!onLand(px, pz)) continue;
        if (quest.zoneId) {
            const here = designedZoneAt(px, pz);
            if (!here || here.id !== quest.zoneId) continue;
        }
        let level = quest.minLevel || 1;
        let loot = kind.loot;
        let bonusHp = 0;
        const ground = designedZoneAt(px, pz);
        if (ground && ground.mob === quest.mob) {
            level = ground.level || level;
            loot = ground.loot || loot;
            bonusHp = ground.hp || 0;
        }
        const npc = {
            id: 'qh-' + quest.id + '-' + Math.random().toString(36).slice(2, 7),
            zx: Math.round(px / ZONE_SIZE),
            zz: Math.round(pz / ZONE_SIZE),
            herd: true,
            mapId: currentMapId(),
            x: px,
            z: pz,
            homeX: px,
            homeZ: pz,
            kind: kind.id,
            name: kind.name,
            tint: kind.tint,
            loot,
            level,
            alive: true,
            aggroId: null,
            attackAt: 0
        };
        mixOgre(npc, false);
        applyElite(npc, ground && ground.elite, bonusHp);
        pickWander(npc);
        npcs.set(npc.id, npc);
        return npc;
    }
    return null;
}

function topUpQuestMobs() {
    for (const player of players.values()) {
        const popQuestMap = pushMap(player.mapId);
        try {
        for (const quest of Object.values(QUESTS)) {
            if (quest.type !== 'kill' && quest.type !== 'gather') continue;
            if (!quest.mob) continue;
            const row = player.quests && player.quests[quest.id];
            if (!row || row.state !== 'active' || row.failed || row.count >= quest.count) continue;
            if (!playerOnObjective(player, quest)) continue;
            let near = aliveKindNear(player.x, player.z, quest.mob, 70, player.mapId);
            let added = 0;
            while (near < 6 && added < 3) {
                const npc = spawnHerdMob(quest, player.x, player.z);
                if (!npc) break;
                near += 1;
                added += 1;
            }
        }
        } finally { popQuestMap(); }
    }
    for (const npc of [...npcs.values()]) {
        if (!npc.herd || npc.aggroId) continue;
        if (!herdStillNeeded(npc)) dropQuestMob(npc);
    }
}

let lastQuestSync = 0;
function syncQuestActors(now) {
    if (now - lastQuestSync < 1000) return;
    lastQuestSync = now;
    for (const [id, quest] of Object.entries(QUESTS)) {
        if (quest.type === 'named') {
            const mobs = [...npcs.values()].filter(npc => npc.questId === id);
            if (mobs.some(npc => npc.dungeonId || npc.instanceId)) continue;
            if (!someoneNeeds(id)) {
                for (const npc of mobs) if (!npc.alive) dropQuestMob(npc);
                continue;
            }
            if (mobs.some(npc => npc.alive || npc.respawnAt > now)) continue;
            const giver = giverOf(quest) || { x: 0, z: 8 };
            withMap(giver.mapId, () => {
                const spot = spotNear(giver.x, giver.z, 1);
                spawnQuestMob(quest, id, 0, spot.x, spot.z, '');
            });
        } else if (quest.type === 'protect') {
            if (!someoneNeeds(id)) {
                for (const npc of [...npcs.values()]) if (npc.questId === id) dropQuestMob(npc);
                continue;
            }
            const civ = protectTarget(quest);
            if (!civ) continue;
            withMap(civ.mapId, () => {
                if (!quest.guardMax) quest.guardMax = 50 + quest.count * 20;
                if (!quest.guardHp) quest.guardHp = quest.guardMax;
                if (!civ.escort || civ.escort.questId !== id) beginEscort(civ, quest);
                const pressure = protectPressure(civ.escort, quest, now);
                quest.attackEvery = pressure.interval;
                const alive = [...npcs.values()].filter(npc => npc.questId === id && (npc.alive || npc.respawnAt > now));
                for (let i = alive.length; i < pressure.count; i++) {
                    const spot = attackSpot(civ, alive.length + i + 1);
                    spawnQuestMob(quest, id, now + i, spot.x, spot.z, civ.id);
                }
            });
        }
    }
    topUpQuestMobs();
}

function coinRoom() {
    return true;
}

function xpToNext(level) {
    return xpToNextFor(level, worldRules);
}

function npcMaxHp(level) {
    return npcMaxHpFor(level, worldRules);
}

const STAT_KEYS = ['strength', 'stamina', 'intellect'];

function eliteStrike(npc, target) {
    const hp = Math.max(1, target.maxHp || target.hp || 1);
    const armor = Math.max(0, target.armor || 0);
    const level = Math.max(1, target.level || 1);
    const gap = (npc.level || 1) - level;
    if (gap >= 5) return hp;
    const soften = level;
    const resist = armor / (armor + soften);
    let portion = 0.75;
    if (gap >= 3) portion = 0.85;
    else if (gap > 0) portion += gap * 0.08;
    else portion *= Math.max(0.4, 1 + gap * 0.045);
    return Math.max(1, Math.round(hp * portion * (1 - resist)));
}

function mobHitDamage(npc, victim, casting) {
    const block = npc.stats || mobStatBlock(npc.level, npc.kind, npc.style);
    const primary = Math.max(1, casting ? (block.intellect || npc.level || 1) : (block.strength || npc.level || 1));
    const mobLevel = Math.max(1, npc.level || 1);
    const targetLevel = Math.max(1, victim.level || mobLevel);
    const raw = 3 + mobLevel * (0.9 + mobLevel * 0.028) + primary * 0.55;
    const gap = mobLevel - targetLevel;
    const perLevel = 0.1 + mobLevel * 0.006;
    const gapMod = gap >= 0
        ? Math.min(4.5, 1 + gap * perLevel)
        : Math.max(0.35, 1 + gap * 0.12);
    const armor = Math.max(0, victim.armor || 0);
    const soften = 18 + targetLevel;
    const resist = armor / (armor + soften);
    return Math.max(1, Math.round(raw * gapMod * (1 - resist * 0.55)));
}


function totalStats(player) {
    const total = classBaseStats(player);
    for (const slot of EQUIP_SLOTS) {
        const piece = player.equipment && player.equipment[slot];
        if (!piece || !piece.stats) continue;
        for (const key of STAT_KEYS) total[key] += piece.stats[key] || 0;
    }
    return total;
}

function mixOgre(npc, keepName) {
    if (npc.kind !== 'ogre') {
        npc.style = '';
        return;
    }
    if (npc.style !== 'caster' && npc.style !== 'brute') npc.style = Math.random() < 0.5 ? 'caster' : 'brute';
    if (npc.style === 'caster') npc.tint = '#6c4c9a';
    else npc.tint = '#6e4b2a';
    if (keepName) return;
    npc.name = npc.style === 'caster' ? 'Ogre Shaman' : 'Hill Ogre';
}

function applyElite(npc, elite, baseHp) {
    npc.elite = !!elite;
    npc.stats = mobStatBlock(npc.level, npc.kind, npc.style);
    const base = baseHp > 0 ? baseHp : npcMaxHp(npc.level);
    const lv = Math.max(1, npc.level || 1);
    const grown = base + (npc.stats.stamina || 0) * 2;
    const bulk = 1 + Math.max(0, lv - 10) * 0.035 + Math.max(0, lv - 35) * 0.09;
    const hp = Math.max(1, Math.round(grown * bulk));
    npc.maxHp = npc.elite ? Math.round(hp * 2.5) : hp;
    npc.hp = npc.maxHp;
}

function bladeKind(piece) {
    if (!piece || piece.kind !== 'weapon') return '';
    if (piece.weapon === 'dagger' || piece.weapon === 'sword' || piece.weapon === 'greatsword') return piece.weapon;
    return '';
}

function heldBlades(player) {
    const gear = player && player.equipment;
    return {
        main: bladeKind(gear && gear.weapon),
        off: bladeKind(gear && gear.offhand)
    };
}

function publicGear(player) {
    const gear = {};
    const slots = ['head', 'shoulders', 'chest', 'legs', 'feet', 'cloak', 'offhand'];
    for (const slot of slots) {
        const piece = player.equipment && player.equipment[slot];
        if (!piece) continue;
        const style = piece.style === 'plate' || piece.style === 'leather' || piece.style === 'cloth' ? piece.style : '';
        if (!style) continue;
        gear[slot] = { style, level: piece.reqLevel || 1, magic: !!piece.magic };
    }
    return gear;
}

function publicPlayer(id, p) {
    return {
        id,
        x: p.x,
        y: p.y,
        z: p.z,
        rotY: p.rotY,
        tool: p.tool,
        name: p.name,
        color: p.color,
        hp: p.hp,
        maxHp: p.maxHp,
        ghost: !!p.ghost,
        mounted: !!p.mounted,
        corpse: p.corpse || null,
        gear: publicGear(p),
        blades: heldBlades(p),
        stealth: !!(p.stealthUntil && p.stealthUntil > Date.now()),
        pvp: !!p.pvp
    };
}

function publicNpc(n) {
    return {
        id: n.id,
        x: n.x,
        z: n.z,
        rotY: n.rotY,
        level: n.level,
        hp: n.hp,
        maxHp: n.maxHp,
        name: n.name,
        kind: n.kind,
        style: n.style || '',
        tint: n.tint,
        elite: !!n.elite,
        dummy: !!n.dummy,
        wounded: !!n.wounded,
        dungeonId: n.dungeonId || ''
    };
}

function zoneKey(zx, zz) {
    return zx + ',' + zz;
}

function clampToZone(npc, x, z) {
    const half = ZONE_SIZE / 2 - 8;
    const cx = npc.zx * ZONE_SIZE;
    const cz = npc.zz * ZONE_SIZE;
    return {
        x: Math.max(cx - half, Math.min(cx + half, x)),
        z: Math.max(cz - half, Math.min(cz + half, z))
    };
}

function placeNpc(npc, spot) {
    if (!npc.mapId) npc.mapId = currentMapId();
    const profile = zoneNpc(npc.zx, npc.zz);
    const kind = NPC_KINDS[profile.kind] || NPC_KINDS.boar;
    const span = ZONE_SIZE - 44;
    let x = spot ? spot.x : npc.zx * ZONE_SIZE;
    let z = spot ? spot.z : npc.zz * ZONE_SIZE;
    if (!spot) {
        for (let n = 0; n < 8; n++) {
            x = npc.zx * ZONE_SIZE + (Math.random() - 0.5) * span;
            z = npc.zz * ZONE_SIZE + (Math.random() - 0.5) * span;
            if (Math.hypot(x, z) > 16) break;
        }
        if (Math.hypot(x, z) < 16) x += 18;
    }
    const camp = zoneCamp(npc.zx, npc.zz);
    if (Math.hypot(x - camp.x, z - camp.z) < 16) {
        x = camp.x + 22;
        z = camp.z + 8;
    }
    const placed = clampToZone(npc, x, z);
    npc.x = placed.x;
    npc.z = placed.z;
    npc.kind = kind.id;
    npc.name = kind.name;
    npc.tint = kind.tint;
    npc.loot = kind.loot;
    npc.level = profile.level;
    npc.maxHp = npcMaxHp(npc.level);
    const drawn = designedZoneAt(npc.x, npc.z);
    if (drawn) {
        const shaped = NPC_KINDS[drawn.mob] || kind;
        npc.kind = shaped.id;
        npc.name = shaped.name;
        npc.tint = shaped.tint;
        npc.loot = drawn.loot || shaped.loot;
        npc.level = drawn.level;
    }
    mixOgre(npc, false);
    if (drawn) applyElite(npc, drawn.elite, drawn.hp);
    else applyElite(npc, false, 0);
    if (!npc.dungeonId && inSettlement(npc.x, npc.z)) {
        const out = outsideSettlement(npc.x, npc.z);
        const shifted = clampToZone(npc, out.x, out.z);
        npc.x = shifted.x;
        npc.z = shifted.z;
    }
    npc.alive = true;
    npc.aggroId = null;
    npc.threat = null;
    npc.homeX = npc.x;
    npc.homeZ = npc.z;
    npc.attackAt = 0;
    pickWander(npc);
}

function pickWander(npc) {
    if (npc.dungeonId) {
        const angle = Math.random() * Math.PI * 2;
        const dist = 0.35 + Math.random() * 0.9;
        npc.wanderX = npc.homeX + Math.cos(angle) * dist;
        npc.wanderZ = npc.homeZ + Math.sin(angle) * dist;
        npc.wanderUntil = Date.now() + 2500 + Math.random() * 3000;
        return;
    }
    const angle = Math.random() * Math.PI * 2;
    const dist = npc.pack && !npc.elite ? (1.1 + Math.random() * 1.5) : (4 + Math.random() * 14);
    const next = clampToZone(npc, npc.homeX + Math.cos(angle) * dist, npc.homeZ + Math.sin(angle) * dist);
    const clear = inSettlement(next.x, next.z) ? outsideSettlement(next.x, next.z) : next;
    npc.wanderX = clear.x;
    npc.wanderZ = clear.z;
    npc.wanderUntil = Date.now() + 3000 + Math.random() * 4000;
}

function areaOfCell(zx, zz) {
    const cx = zx * ZONE_SIZE;
    const cz = zz * ZONE_SIZE;
    if (!zoneInWorld(zx, zz)) return null;
    if (boundaryInset(cx, cz) < 24) return null;
    if (customMap()) {
        const zone = designedZoneAt(cx, cz);
        if (!zone) return null;
        return { key: 'd:' + zone.id, zone, zx, zz };
    }
    return { key: 'g:' + zx + ',' + zz, zone: null, zx, zz };
}

function spawnRules(area) {
    if (area.zone) {
        return { perMin: area.zone.perMin, cap: area.zone.cap };
    }
    return { perMin: worldRules.spawnPerMin, cap: worldRules.spawnCap };
}

function livingInArea(area) {
    let count = 0;
    for (const npc of npcs.values()) {
        if (!npc.alive || npc.questId || npc.pinned || npc.herd) continue;
        if ((npc.mapId || '') !== (area.mapId || '')) continue;
        if (area.zone) {
            const at = designedZoneAt(npc.x, npc.z);
            if (at && at.id === area.zone.id) count++;
        } else if (npc.zx === area.zx && npc.zz === area.zz) count++;
    }
    return count;
}

function randomInZone(zone) {
    const pts = zone.points || [];
    if (pts.length < 3) return null;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [x, z] of pts) {
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
    }
    for (let n = 0; n < 16; n++) {
        const x = minX + Math.random() * (maxX - minX);
        const z = minZ + Math.random() * (maxZ - minZ);
        const at = designedZoneAt(x, z);
        if (!at || at.id !== zone.id) continue;
        if (!onLand(x, z)) continue;
        if (Math.hypot(x, z) < 18) continue;
        return { x, z };
    }
    return null;
}

let ambientSeq = 1;
const zoneSpawns = new Map();
let activeAreas = new Map();

function packOrigin(spot, cell) {
    if (spot) return { x: spot.x, z: spot.z };
    const span = ZONE_SIZE - 44;
    let x = cell.zx * ZONE_SIZE;
    let z = cell.zz * ZONE_SIZE;
    for (let n = 0; n < 8; n++) {
        x = cell.zx * ZONE_SIZE + (Math.random() - 0.5) * span;
        z = cell.zz * ZONE_SIZE + (Math.random() - 0.5) * span;
        if (Math.hypot(x, z) > 16) break;
    }
    return { x, z };
}

function packPoint(origin, index, count) {
    if (!origin || count <= 1) return origin;
    const ang = (index / count) * Math.PI * 2;
    const ring = count === 2 ? 1.35 : 1.9;
    return { x: origin.x + Math.cos(ang) * ring, z: origin.z + Math.sin(ang) * ring };
}

function spawnAmbient(area) {
    withMap(area.mapId, () => {
        const room = spawnRules(area).cap - livingInArea(area);
        if (room <= 0) return;
        const elite = !!(area.zone && area.zone.elite);
        const count = elite ? 1 : Math.min(room, 1 + Math.floor(Math.random() * 5));
        const spot = area.zone ? randomInZone(area.zone) : null;
        if (area.zone && !spot) return;
        const cell = spot ? zoneAt(spot.x, spot.z) : { zx: area.zx, zz: area.zz };
        const origin = count > 1 ? packOrigin(spot, cell) : null;
        const pack = count > 1 ? ('p' + ambientSeq) : '';
        for (let i = 0; i < count; i++) {
            const npc = {
                id: 'a' + (ambientSeq++),
                zx: cell.zx,
                zz: cell.zz,
                ambient: true,
                pack,
                mapId: area.mapId || currentMapId()
            };
            placeNpc(npc, count > 1 ? packPoint(origin, i, count) : spot);
            if (elite) npc.pack = '';
            if (area.zone) {
                const at = designedZoneAt(npc.x, npc.z);
                if (!at || at.id !== area.zone.id) continue;
            }
            if (!onLand(npc.x, npc.z)) continue;
            npcs.set(npc.id, npc);
        }
    });
}

function fillArea(area, cap) {
    let guard = 0;
    while (livingInArea(area) < cap && guard < cap * 4) {
        const before = npcs.size;
        spawnAmbient(area);
        guard++;
        if (npcs.size === before && guard > cap) break;
    }
}

function tickAreaSpawns(area, now) {
    withMap(area.mapId, () => {
    const rules = spawnRules(area);
    let plan = zoneSpawns.get(area.key);
    if (!plan) {
        fillArea(area, rules.cap);
        const times = [];
        for (let i = 0; i < rules.perMin; i++) times.push(now + Math.random() * 60000);
        times.sort((a, b) => a - b);
        plan = { until: now + 60000, times };
        zoneSpawns.set(area.key, plan);
    } else if (now >= plan.until) {
        const times = [];
        for (let i = 0; i < rules.perMin; i++) times.push(now + Math.random() * 60000);
        times.sort((a, b) => a - b);
        plan = { until: now + 60000, times };
        zoneSpawns.set(area.key, plan);
    }
    while (plan.times.length && plan.times[0] <= now) {
        const due = plan.times.shift();
        if (now - due > 1500) continue;
        if (livingInArea(area) >= rules.cap) continue;
        spawnAmbient(area);
    }
    });
}

function downNpc(npc) {
    npc.hp = 0;
    npc.alive = false;
    if (npc.dungeonId) return;
    if (npc.herd || npc.pinned || npc.questId) npc.respawnAt = Date.now() + 8000;
    else npc.ambientGone = true;
}

function refreshNpcZones() {
    const groups = new Map();
    for (const player of players.values()) {
        const id = player.mapId || firstMapId();
        if (!id) continue;
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(player);
    }
    const areas = new Map();
    const wantByMap = new Map();
    for (const [mapId, marks] of groups) {
        withMap(mapId, () => {
        const want = new Set();
        for (const mark of marks) {
            const here = zoneAt(mark.x, mark.z);
            for (let dx = -2; dx <= 2; dx++) {
                for (let dz = -2; dz <= 2; dz++) want.add(zoneKey(here.zx + dx, here.zz + dz));
            }
        }
        wantByMap.set(mapId, want);
        for (const key of want) {
            const [zx, zz] = key.split(',').map(Number);
            const area = areaOfCell(zx, zz);
            if (!area) continue;
            area.mapId = mapId;
            area.key = mapId + ':' + area.key;
            areas.set(area.key, area);
        }
        if (customMap()) {
            for (const mark of marks) {
                const zone = designedZoneAt(mark.x, mark.z);
                if (!zone) continue;
                const cell = zoneAt(mark.x, mark.z);
                const key = mapId + ':d:' + zone.id;
                areas.set(key, { key, zone, zx: cell.zx, zz: cell.zz, mapId });
            }
        }
        });
    }
    activeAreas = areas;
    const unload = [];
    for (const [id, npc] of npcs) {
        if (npc.pinned || npc.instanceId) continue;
        const want = wantByMap.get(npc.mapId || '');
        if (want && want.has(zoneKey(npc.zx, npc.zz))) continue;
        unload.push(id);
        npcs.delete(id);
    }
    if (unload.length) broadcast({ type: 'npcUnload', ids: unload });
}

function fogStored(mapId, cell) {
    return (mapId || firstMapId() || 'map') + '|' + cell;
}

function fogCell(stored, mapId) {
    const bar = String(stored || '').indexOf('|');
    if (bar < 0) return mapId && mapId === firstMapId() ? stored : '';
    return stored.slice(0, bar) === mapId ? stored.slice(bar + 1) : '';
}

function fogOn(player) {
    const mapId = player.mapId || firstMapId();
    const out = [];
    for (const key of player.explored || []) {
        const cell = fogCell(key, mapId);
        if (cell) out.push(cell);
    }
    return out;
}

function revealFog(player) {
    if (!player.explored) player.explored = new Set();
    const add = [];
    const legacy = player.mapId && player.mapId === firstMapId();
    const cells = withMap(player.mapId, () => fogCellsAround(player.x, player.z));
    for (const key of cells) {
        const stored = fogStored(player.mapId, key);
        if (player.explored.has(stored) || (legacy && player.explored.has(key))) continue;
        player.explored.add(stored);
        add.push(key);
    }
    if (!add.length) return add;
    const prof = save.players[player.persistentId];
    if (prof) prof.explored = Array.from(player.explored);
    scheduleSave();
    return add;
}

function restoreFoughtMobs(player) {
    for (const npc of npcs.values()) {
        if (!npc.alive || npc.hp >= npc.maxHp) continue;
        const mine = fightingPlayer(npc, player);
        const near = Math.hypot(npc.x - player.x, npc.z - player.z) < 28;
        if (!mine && !near) continue;
        const other = nearestPlayer(npc, 12);
        if (other && other !== player) continue;
        npc.hp = npc.maxHp;
        npc.aggroId = null;
        broadcast({
            type: 'npcHit',
            id: npc.id,
            hp: npc.hp,
            maxHp: npc.maxHp,
            alive: true,
            x: npc.x,
            z: npc.z,
            level: npc.level,
            name: npc.name,
            tint: npc.tint
        });
    }
}

function becomeGhost(player, now) {
    if (player.ghost) return;
    dropStealth(player, null);
    player.mounted = false;
    restoreFoughtMobs(player);
    player.ghost = true;
    player.minion = null;
    let corpse = { x: player.x, z: player.z };
    if (player.dungeonId) {
        const cave = dungeonById(player.dungeonId);
        const instId = player.instanceId || '';
        player.dungeonId = '';
        player.instanceId = '';
        if (cave) corpse = { x: cave.portal.x + 3, z: cave.portal.z };
        if (instId) clearInstanceIfEmpty(instId);
    }
    player.corpse = corpse;
    let home = player.spawn;
    if (!home || (home.mapId && player.mapId && home.mapId !== player.mapId)) {
        home = withMap(player.mapId, () => mapSpawn());
    }
    player.hp = 0;
    player.absorb = 0;
    player.absorbUntil = 0;
    player.x = home.x;
    player.y = 0;
    player.z = home.z;
    player.invulnUntil = now + 1500;
    const revealed = revealFog(player);
    if (revealed.length) send(player.ws, { type: 'fog', add: revealed });
    send(player.ws, { type: 'died', x: player.x, y: 0, z: player.z, corpse: player.corpse, ...statsOf(player) });
    dropThreat(player.persistentId);
    dropThreat(player.persistentId + ':pet');
    dropThreat(player.persistentId + ':minion');
    broadcastSeen(player, { type: 'ghost', ...publicPlayer(player.persistentId, player) });
    refreshSight(player);
    savePlayer(player);
}

function stealthed(player, now) {
    return !!(player && player.stealthUntil && player.stealthUntil > (now || Date.now()));
}

function stealthSight(npc, player) {
    if (!stealthed(player)) return AGGRO_RANGE;
    const gap = (npc.level || 1) - (player.level || 1);
    if (gap <= 0) return 0;
    return Math.min(AGGRO_RANGE, 1.5 + gap * 1.7);
}

function veilThreat(player) {
    for (const npc of npcs.values()) {
        if (!npc.threat || !npc.alive || npc.dummy) continue;
        const see = stealthSight(npc, player);
        if (Math.hypot((player.x || 0) - npc.x, (player.z || 0) - npc.z) > see) npc.threat.delete(player.persistentId);
    }
}

function dropStealth(player, why) {
    if (!stealthed(player)) return;
    player.stealthUntil = 0;
    if (player.ws) send(player.ws, { type: 'stealth', on: false, text: why == null ? '' : (why || 'Stealth fades') });
}

function seenByStronger(player) {
    for (const npc of npcs.values()) {
        if (!npc.alive || (npc.level || 1) <= (player.level || 1)) continue;
        if ((npc.mapId || '') !== (player.mapId || '')) continue;
        if ((npc.instanceId || '') !== (player.instanceId || '')) continue;
        if ((npc.dungeonId || '') !== (player.dungeonId || '')) continue;
        const see = stealthSight(npc, player);
        if (see > 0 && Math.hypot(player.x - npc.x, player.z - npc.z) <= see) return true;
    }
    return false;
}

function dungeonThreat(npc) {
    const cave = dungeonById(npc.dungeonId);
    if (!cave) return null;
    let best = null;
    let bestD = AGGRO_RANGE * AGGRO_RANGE;
    for (const player of players.values()) {
        if (player.hp <= 0 || player.ghost) continue;
        if ((player.mapId || '') !== (npc.mapId || '')) continue;
        if (player.dungeonId !== npc.dungeonId) continue;
        if ((player.instanceId || '') !== (npc.instanceId || '')) continue;
        if (dungeonTravel(cave, player.x, player.z) < 5) continue;
        const see = stealthSight(npc, player);
        if (see <= 0) continue;
        const dx = player.x - npc.x;
        const dz = player.z - npc.z;
        const d = dx * dx + dz * dz;
        if (d > see * see) continue;
        if (d < bestD) {
            bestD = d;
            best = player;
        }
    }
    return best;
}

function nearestPlayer(npc, range) {
    let best = null;
    let bestD = range * range;
    for (const player of players.values()) {
        if (player.hp <= 0 || player.ghost || player.dungeonId) continue;
        if ((player.mapId || '') !== (npc.mapId || '')) continue;
        if (inSettlement(player.x, player.z)) continue;
        const see = Math.min(range, stealthSight(npc, player));
        if (see <= 0) continue;
        const dx = player.x - npc.x;
        const dz = player.z - npc.z;
        const d = dx * dx + dz * dz;
        if (d > see * see) continue;
        if (d < bestD) {
            bestD = d;
            best = player;
        }
    }
    return best;
}

function talentRank(player, id) {
    if (!player || !player.talents) return 0;
    return player.talents[id] || 0;
}

function ranksIn(player, ids) {
    let total = 0;
    for (const id of ids) total += talentRank(player, id);
    return total;
}

function maxManaFor(player) {
    return 10 + ((player.level || 1) - 1) * 4 + ranksIn(player, ['meditation', 'reservoir', 'ward', 'torment']) * 2;
}

function xpForKill(player, npc) {
    if (!npc) return 0;
    return xpForKillOf(player.level, npc.level, npc.elite, worldRules);
}

function grantXp(player, amount) {
    const before = player.level || 1;
    const next = applyXp(player.level, player.xp, amount, worldRules);
    player.level = next.level;
    player.xp = next.xp;
    if (next.leveled) {
        refreshDerived(player);
        player.hp = player.maxHp;
        player.mana = player.maxMana;
    } else if (before >= MAX_LEVEL) {
        refreshDerived(player);
    }
    savePlayer(player);
    return next.leveled;
}

function statsOf(player) {
    return {
        level: player.level,
        xp: player.xp,
        xpToNext: player.level >= MAX_LEVEL ? 0 : xpToNext(player.level),
        hp: Math.floor(player.hp),
        maxHp: player.maxHp,
        mana: Math.floor(player.mana),
        maxMana: player.maxMana,
        absorb: Date.now() < (player.absorbUntil || 0) ? Math.floor(player.absorb || 0) : 0,
        armor: player.armor,
        points: talentPoints(player),
        stats: player.stats || { strength: 0, stamina: 0, intellect: 0 }
    };
}

function noteMana(player) {
    player.manaShown = Math.floor(player.mana);
    player.hpShown = Math.floor(player.hp);
    player.manaSent = Date.now();
    send(player.ws, { type: 'stats', ...statsOf(player) });
}

const parties = new Map();
const partyInvites = new Map();
let partySeq = 1;
const PARTY_MAX = 5;
const PARTY_RANGE = 30;

function playersNamed(name) {
    const want = String(name || '').trim().toLowerCase();
    if (!want) return [];
    const found = [];
    for (const other of players.values()) {
        if ((other.name || '').toLowerCase() === want) found.push(other);
    }
    return found;
}

function handleChat(player, data) {
    const text = String(data.text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!text) return;
    const now = Date.now();
    if (player.lastChat && now - player.lastChat < 400) return;
    player.lastChat = now;
    const channel = data.channel === 'party' || data.channel === 'whisper' ? data.channel : 'world';
    if (channel === 'world') {
        broadcast({ type: 'chat', channel: 'world', from: player.name, text });
        return;
    }
    if (channel === 'party') {
        const party = partyOf(player);
        if (!party) {
            send(player.ws, { type: 'chat', channel: 'party', system: true, text: 'You are not in a party' });
            return;
        }
        const msg = { type: 'chat', channel: 'party', from: player.name, text };
        for (const id of party.members) {
            const member = players.get(id);
            if (member) send(member.ws, msg);
        }
        return;
    }
    let target = data.toId ? players.get(String(data.toId)) : null;
    if (!target && data.to) {
        const named = playersNamed(data.to);
        if (named.length > 1) {
            send(player.ws, { type: 'chat', channel: 'whisper', system: true, text: 'More than one ' + data.to + '. Target them and use /t' });
            return;
        }
        target = named[0] || null;
    }
    if (!target) {
        send(player.ws, { type: 'chat', channel: 'whisper', system: true, text: 'No player named ' + (data.to || 'that') });
        return;
    }
    if (target === player) {
        send(player.ws, { type: 'chat', channel: 'whisper', system: true, text: 'You cannot whisper yourself' });
        return;
    }
    const msg = { type: 'chat', channel: 'whisper', from: player.name, to: target.name, text };
    send(target.ws, msg);
    send(player.ws, { ...msg, self: true });
}

function partyOf(player) {
    if (!player || !player.partyId) return null;
    return parties.get(player.partyId) || null;
}

function partyMembersNear(player) {
    const party = partyOf(player);
    const ids = party ? party.members : [player.persistentId];
    const near = [];
    for (const id of ids) {
        const member = id === player.persistentId ? player : players.get(id);
        if (!member || member.ghost || member.hp <= 0) continue;
        if ((member.dungeonId || '') !== (player.dungeonId || '')) continue;
        if ((member.instanceId || '') !== (player.instanceId || '')) continue;
        if (Math.hypot(member.x - player.x, member.z - player.z) > PARTY_RANGE) continue;
        near.push(member);
    }
    if (!near.includes(player)) near.unshift(player);
    return near;
}

function mobTag(npc) {
    return (npc && npc.name) || 'Mob';
}

function tellCombat(player, text, kind) {
    if (!player || !player.ws || !text) return;
    send(player.ws, { type: 'combatLog', text: String(text).slice(0, 220), kind: kind || 'combat' });
}

function tellParty(actor, text, kind) {
    const party = partyOf(actor);
    if (!party) return;
    for (const id of party.members) {
        if (id === actor.persistentId) continue;
        const member = players.get(id);
        if (!member || member.ghost) continue;
        if ((member.mapId || '') !== (actor.mapId || '')) continue;
        if ((member.instanceId || '') !== (actor.instanceId || '')) continue;
        if ((member.dungeonId || '') !== (actor.dungeonId || '')) continue;
        if (Math.hypot(member.x - actor.x, member.z - actor.z) > PARTY_RANGE) continue;
        tellCombat(member, text, kind);
    }
}

function awardKill(killer, npc) {
    const members = partyMembersNear(killer);
    const earning = members.filter(member => xpForKill(member, npc) > 0);
    const count = earning.length;
    let killerGain = 0;
    let killerLevel = false;
    let killerProgress = [];
    for (const member of members) {
        const full = xpForKill(member, npc);
        const share = count > 1 && full > 0 ? Math.floor(full / count) + (member === earning[0] ? full % count : 0) : full;
        const gained = share > 0 ? share : 0;
        const leveled = gained > 0 ? grantXp(member, gained) : false;
        const noted = noteKill(member, npc);
        if (member === killer) {
            killerGain = gained;
            killerLevel = leveled;
            killerProgress = noted.progress || [];
            continue;
        }
        send(member.ws, {
            type: 'partyAward',
            gained,
            leveled,
            name: npc.name,
            quests: member.quests,
            inventory: member.questDirty ? inventoryOf(member) : undefined,
            questNote: member.questNote || '',
            ...statsOf(member)
        });
        member.questDirty = false;
        member.questNote = '';
    }
    return { gained: killerGain, leveled: killerLevel, members, progress: killerProgress };
}

function publicParty(party) {
    return {
        id: party.id,
        leader: party.leader,
        members: party.members.map(id => {
            const member = players.get(id);
            return {
                id,
                name: member ? member.name : 'Offline',
                level: member ? member.level : 1,
                hp: member ? Math.floor(member.hp) : 0,
                maxHp: member ? member.maxHp : 1,
                mana: member ? Math.floor(member.mana) : 0,
                maxMana: member ? member.maxMana : 1,
                ghost: member ? !!member.ghost : false
            };
        })
    };
}

function sendParty(party) {
    const msg = { type: 'party', party: party ? publicParty(party) : null };
    const ids = party ? party.members : [];
    for (const id of ids) {
        const member = players.get(id);
        if (member) send(member.ws, msg);
    }
}

function clearParty(party) {
    parties.delete(party.id);
    for (const id of party.members) {
        const member = players.get(id);
        if (!member) continue;
        member.partyId = null;
        send(member.ws, { type: 'party', party: null });
    }
}

function leaveParty(player) {
    const party = partyOf(player);
    if (!party) return;
    party.members = party.members.filter(id => id !== player.persistentId);
    player.partyId = null;
    send(player.ws, { type: 'party', party: null });
    if (party.members.length < 2) clearParty(party);
    else {
        if (party.leader === player.persistentId) party.leader = party.members[0];
        sendParty(party);
    }
}

function syncPartyVitals() {
    for (const party of parties.values()) {
        const sig = party.members.map(id => {
            const member = players.get(id);
            if (!member) return 'x';
            return [Math.floor(member.hp), Math.floor(member.mana), member.maxHp, member.maxMana, member.ghost ? 1 : 0, member.name].join(':');
        }).join('|');
        if (sig === party.sig) continue;
        party.sig = sig;
        sendParty(party);
    }
}

const ABILITIES = {
    sword: { weapon: 'sword', mana: 0, range: 2.6, damage: (level) => 4 + level },
    'power-strike': { weapon: 'sword', mana: 6, range: 2.6, damage: (level) => 8 + level * 2 },
    hamstring: { weapon: 'sword', mana: 4, range: 2.6, slow: 5000, damage: (level) => 2 + level },
    execute: { weapon: 'sword', mana: 8, range: 2.6, execute: 2, damage: (level) => 6 + level * 2 },
    cleave: { weapon: 'sword', mana: 5, range: 2.6, aoe: 2.6, damage: (level) => 6 + level },
    whirlwind: { weapon: 'sword', mana: 10, range: 3.2, aoe: 3.2, aoeSelf: true, damage: (level) => 5 + level },
    staff: { weapon: 'staff', mana: 5, range: 8, bolt: true, damage: (level) => 4 + level },
    'arcane-bolt': { weapon: 'staff', mana: 8, range: 8, bolt: true, damage: (level) => 6 + level },
    'frost-bolt': { weapon: 'staff', mana: 7, range: 8, bolt: true, slow: 4000, damage: (level) => 5 + level },
    'arcane-surge': { weapon: 'staff', mana: 14, range: 8, bolt: true, damage: (level) => 12 + level * 2 },
    mend: { weapon: 'staff', mana: 8, range: 0, heal: (level) => 8 + level * 2 },
    barrier: { weapon: 'staff', mana: 12, range: 0, absorb: (level) => 6 + level * 2 },
    'frost-nova': { weapon: 'staff', mana: 12, range: 4.2, aoe: 4.2, aoeSelf: true, slow: 3500, damage: (level) => 4 + level },
    bow: { weapon: 'bow', mana: 0, range: 9, bolt: true, damage: (level) => 4 + level },
    'aimed-shot': { weapon: 'bow', mana: 6, range: 9, bolt: true, damage: (level) => 8 + level * 2 },
    'wing-clip': { weapon: 'bow', mana: 4, range: 9, bolt: true, slow: 4000, damage: (level) => 2 + level },
    'multi-shot': { weapon: 'bow', mana: 8, range: 9, aoe: 2.8, damage: (level) => 5 + level },
    'kill-shot': { weapon: 'bow', mana: 8, range: 9, bolt: true, execute: 2, damage: (level) => 6 + level * 2 },
    wand: { weapon: 'wand', mana: 5, range: 8, bolt: true, damage: (level) => 4 + level },
    'shadow-bolt': { weapon: 'wand', mana: 8, range: 8, bolt: true, damage: (level) => 7 + level },
    'drain-life': { weapon: 'wand', mana: 8, range: 8, bolt: true, leech: 1, damage: (level) => 4 + level },
    curse: { weapon: 'wand', mana: 6, range: 8, bolt: true, slow: 5000, damage: (level) => 3 + level },
    hellfire: { weapon: 'wand', mana: 12, range: 4.2, aoe: 4.2, aoeSelf: true, damage: (level) => 5 + level },
    'soul-burn': { weapon: 'wand', mana: 14, range: 8, bolt: true, execute: 2, damage: (level) => 8 + level * 2 },
    stab: { weapon: 'sword', mana: 0, range: 2.6, damage: (level) => 5 + level },
    backstab: { weapon: 'sword', mana: 6, range: 2.6, damage: (level) => 9 + level * 2 },
    gouge: { weapon: 'sword', mana: 4, range: 2.6, slow: 5000, damage: (level) => 2 + level },
    eviscerate: { weapon: 'sword', mana: 8, range: 2.6, execute: 2, damage: (level) => 7 + level * 2 },
    fan: { weapon: 'sword', mana: 8, range: 2.6, aoe: 2.4, aoeSelf: true, damage: (level) => 4 + level },
    stealth: { weapon: 'sword', mana: 8, range: 0, stealth: true },
    strike: { weapon: 'sword', mana: 0, range: 2.6, damage: (level) => 4 + level },
    smite: { weapon: 'sword', mana: 6, range: 2.6, damage: (level) => 7 + level * 2 },
    rebuke: { weapon: 'sword', mana: 4, range: 2.6, slow: 5000, damage: (level) => 2 + level },
    judgment: { weapon: 'sword', mana: 8, range: 2.6, execute: 2, damage: (level) => 6 + level * 2 },
    consecrate: { weapon: 'sword', mana: 10, range: 3.2, aoe: 2.8, aoeSelf: true, damage: (level) => 5 + level },
    'lay-hands': { weapon: 'sword', mana: 10, range: 0, heal: (level) => 6 + level * 2 }
};
const ABILITY_COOLDOWN = {
    sword: 1000,
    'power-strike': 6000,
    hamstring: 8000,
    execute: 8000,
    cleave: 8000,
    whirlwind: 12000,
    staff: 1000,
    'arcane-bolt': 1800,
    'frost-bolt': 2200,
    'arcane-surge': 8000,
    mend: 5000,
    barrier: 18000,
    'frost-nova': 14000,
    bow: 1000,
    'aimed-shot': 6000,
    'wing-clip': 8000,
    'multi-shot': 8000,
    'kill-shot': 8000,
    wand: 1000,
    'shadow-bolt': 2000,
    'drain-life': 5000,
    curse: 8000,
    hellfire: 12000,
    'soul-burn': 8000,
    stab: 1000,
    backstab: 6000,
    gouge: 8000,
    eviscerate: 8000,
    fan: 10000,
    stealth: 20000,
    strike: 1000,
    smite: 6000,
    rebuke: 8000,
    judgment: 8000,
    consecrate: 12000,
    'lay-hands': 8000,
    evasion: 30000,
    adrenaline: 45000,
    'divine-shield': 45000,
    blessing: 60000,
    'battle-shout': 45000,
    rally: 60000,
    'frost-armor': 30000,
    blink: 20000,
    'raise-dead': 40000,
    'dread-guard': 60000
};
const POTION_COOLDOWN = 12000;
const BOMB_COOLDOWN = 4000;

function cooldownLeft(player, key, now) {
    const until = player.cds && player.cds[key];
    return until ? Math.max(0, until - now) : 0;
}

function startCooldown(player, key, ms, now) {
    if (!player.cds) player.cds = {};
    player.cds[key] = now + ms;
}

const BAR_PAGES = 3;
const BAR_SLOTS = 8;
const ACTION_IDS = new Set(['sword', 'power-strike', 'hamstring', 'execute', 'cleave', 'whirlwind', 'staff', 'arcane-bolt', 'frost-bolt', 'arcane-surge', 'mend', 'barrier', 'frost-nova', 'bow', 'aimed-shot', 'wing-clip', 'multi-shot', 'kill-shot', 'wand', 'shadow-bolt', 'drain-life', 'curse', 'hellfire', 'soul-burn', 'stab', 'backstab', 'gouge', 'eviscerate', 'fan', 'stealth', 'strike', 'smite', 'rebuke', 'judgment', 'consecrate', 'lay-hands', 'gather', 'health', 'mana', 'bomb', 'lure', 'battle-shout', 'rally', 'frost-armor', 'blink', 'raise-dead', 'dread-guard', 'evasion', 'adrenaline', 'divine-shield', 'blessing']);
const BAR_UTILITY = new Set(['gather', 'health', 'mana', 'bomb', 'lure']);

function blankActionBar() {
    return Array.from({ length: BAR_PAGES }, () => Array(BAR_SLOTS).fill(null));
}

function defaultActionBar(className) {
    const bar = blankActionBar();
    const kit = CLASS_KITS[className];
    const attack = kit && kit.trained && kit.trained[0];
    if (attack) bar[0][0] = attack;
    if (className === 'rogue') bar[0][1] = 'stealth';
    return bar;
}

function actionAllowed(player, id) {
    if (!id || !ACTION_IDS.has(id)) return false;
    if (BAR_UTILITY.has(id)) return true;
    if (SPECIALS[id]) return !!(player && player.specials && player.specials.includes(id));
    if (!player || !player.class) return false;
    return knownSpells(player).includes(id);
}

function sanitizeActionBar(pages, player) {
    if (!Array.isArray(pages)) return defaultActionBar(player && player.class);
    const bar = blankActionBar();
    const extra = [];
    pages.forEach((row, page) => {
        if (!Array.isArray(row)) return;
        row.forEach((id, index) => {
            if (!actionAllowed(player, id)) return;
            if (page < BAR_PAGES && index < BAR_SLOTS && !bar[page][index]) bar[page][index] = id;
            else extra.push(id);
        });
    });
    for (let page = 0; page < BAR_PAGES && extra.length; page++) {
        for (let index = 0; index < BAR_SLOTS && extra.length; index++) {
            if (!bar[page][index]) bar[page][index] = extra.shift();
        }
    }
    return bar;
}

const EQUIP_SLOTS = ['head', 'neck', 'shoulders', 'cloak', 'chest', 'hands', 'waist', 'legs', 'feet', 'weapon', 'offhand'];
const CLASS_KITS = {
    warrior: {
        weapon: { kind: 'weapon', weapon: 'sword', name: 'Worn Sword', qty: 1, armor: 0, amount: 0, slot: 'weapon', stats: { strength: 1 }, reqLevel: 1 },
        trained: ['sword']
    },
    mage: {
        weapon: { kind: 'weapon', weapon: 'staff', name: 'Apprentice Staff', qty: 1, armor: 0, amount: 0, slot: 'weapon', stats: { intellect: 1 }, reqLevel: 1 },
        trained: ['staff']
    },
    hunter: {
        weapon: { kind: 'weapon', weapon: 'bow', name: 'Short Bow', qty: 1, armor: 0, amount: 0, slot: 'weapon', stats: { strength: 1 }, reqLevel: 1 },
        trained: ['bow']
    },
    warlock: {
        weapon: { kind: 'weapon', weapon: 'wand', name: 'Apprentice Wand', qty: 1, armor: 0, amount: 0, slot: 'weapon', stats: { intellect: 1 }, reqLevel: 1 },
        trained: ['wand']
    },
    rogue: {
        weapon: { kind: 'weapon', weapon: 'dagger', name: 'Worn Dagger', qty: 1, armor: 0, amount: 0, slot: 'weapon', stats: { strength: 1 }, reqLevel: 1 },
        trained: ['stab', 'stealth']
    },
    paladin: {
        weapon: { kind: 'weapon', weapon: 'sword', name: 'Worn Blade', qty: 1, armor: 0, amount: 0, slot: 'weapon', stats: { strength: 1 }, reqLevel: 1 },
        trained: ['strike']
    }
};
const SPELLS = {
    sword: { class: 'warrior', name: 'Sword', level: 1, cost: 0, maxRank: 5, rankCost: 8, mana: 0, manaRank: 2, power: 4, scale: 1 },
    'power-strike': { class: 'warrior', name: 'Power Strike', level: 1, cost: 0, maxRank: 5, rankCost: 12, mana: 6, manaRank: 3, power: 8, scale: 2 },
    hamstring: { class: 'warrior', name: 'Hamstring', level: 2, cost: 12, maxRank: 5, rankCost: 10, mana: 4, manaRank: 2, power: 2, scale: 1 },
    execute: { class: 'warrior', name: 'Execute', level: 6, cost: 30, maxRank: 5, rankCost: 16, mana: 8, manaRank: 4, power: 6, scale: 2, execute: true },
    cleave: { class: 'warrior', name: 'Cleave', level: 4, cost: 20, maxRank: 5, rankCost: 16, mana: 5, manaRank: 3, power: 6, scale: 1 },
    whirlwind: { class: 'warrior', name: 'Whirlwind', level: 8, cost: 40, maxRank: 5, rankCost: 18, mana: 10, manaRank: 4, power: 5, scale: 1 },
    staff: { class: 'mage', name: 'Staff', level: 1, cost: 0, maxRank: 5, rankCost: 8, mana: 5, manaRank: 3, power: 4, scale: 1 },
    'arcane-bolt': { class: 'mage', name: 'Arcane Missile', level: 1, cost: 0, maxRank: 5, rankCost: 12, mana: 8, manaRank: 4, power: 6, scale: 1 },
    'frost-bolt': { class: 'mage', name: 'Frost Bolt', level: 3, cost: 15, maxRank: 5, rankCost: 12, mana: 7, manaRank: 3, power: 5, scale: 1 },
    mend: { class: 'mage', name: 'Mend', level: 2, cost: 15, maxRank: 5, rankCost: 12, mana: 8, manaRank: 4, power: 8, scale: 2, effect: 'heal' },
    barrier: { class: 'mage', name: 'Barrier', level: 6, cost: 28, maxRank: 5, rankCost: 16, mana: 12, manaRank: 4, power: 6, scale: 2, effect: 'shield' },
    'frost-nova': { class: 'mage', name: 'Frost Nova', level: 8, cost: 36, maxRank: 5, rankCost: 18, mana: 12, manaRank: 5, power: 4, scale: 1 },
    'arcane-surge': { class: 'mage', name: 'Arcane Surge', level: 4, cost: 25, maxRank: 5, rankCost: 18, mana: 14, manaRank: 6, power: 12, scale: 2 },
    bow: { class: 'hunter', name: 'Bow', level: 1, cost: 0, maxRank: 5, rankCost: 8, mana: 0, manaRank: 2, power: 4, scale: 1 },
    'aimed-shot': { class: 'hunter', name: 'Aimed Shot', level: 1, cost: 0, maxRank: 5, rankCost: 12, mana: 6, manaRank: 3, power: 8, scale: 2 },
    'wing-clip': { class: 'hunter', name: 'Wing Clip', level: 2, cost: 12, maxRank: 5, rankCost: 10, mana: 4, manaRank: 2, power: 2, scale: 1 },
    'multi-shot': { class: 'hunter', name: 'Multi-Shot', level: 4, cost: 20, maxRank: 5, rankCost: 16, mana: 8, manaRank: 3, power: 5, scale: 1 },
    'kill-shot': { class: 'hunter', name: 'Kill Shot', level: 6, cost: 30, maxRank: 5, rankCost: 16, mana: 8, manaRank: 4, power: 6, scale: 2, execute: true },
    wand: { class: 'warlock', name: 'Wand', level: 1, cost: 0, maxRank: 5, rankCost: 8, mana: 5, manaRank: 3, power: 4, scale: 1 },
    'shadow-bolt': { class: 'warlock', name: 'Shadow Bolt', level: 1, cost: 0, maxRank: 5, rankCost: 12, mana: 8, manaRank: 4, power: 7, scale: 1 },
    'drain-life': { class: 'warlock', name: 'Drain Life', level: 2, cost: 15, maxRank: 5, rankCost: 12, mana: 8, manaRank: 4, power: 4, scale: 1, leech: 1 },
    curse: { class: 'warlock', name: 'Curse', level: 3, cost: 15, maxRank: 5, rankCost: 12, mana: 6, manaRank: 3, power: 3, scale: 1 },
    hellfire: { class: 'warlock', name: 'Hellfire', level: 8, cost: 36, maxRank: 5, rankCost: 18, mana: 12, manaRank: 5, power: 5, scale: 1 },
    'soul-burn': { class: 'warlock', name: 'Soul Burn', level: 6, cost: 30, maxRank: 5, rankCost: 18, mana: 14, manaRank: 6, power: 8, scale: 2, execute: true },
    stab: { class: 'rogue', name: 'Stab', level: 1, cost: 0, maxRank: 5, rankCost: 8, mana: 0, manaRank: 2, power: 5, scale: 1 },
    backstab: { class: 'rogue', name: 'Backstab', level: 1, cost: 0, maxRank: 5, rankCost: 12, mana: 6, manaRank: 3, power: 9, scale: 2 },
    gouge: { class: 'rogue', name: 'Gouge', level: 2, cost: 12, maxRank: 5, rankCost: 10, mana: 4, manaRank: 2, power: 2, scale: 1 },
    eviscerate: { class: 'rogue', name: 'Eviscerate', level: 6, cost: 30, maxRank: 5, rankCost: 16, mana: 8, manaRank: 4, power: 7, scale: 2, execute: true },
    fan: { class: 'rogue', name: 'Fan of Knives', level: 4, cost: 20, maxRank: 5, rankCost: 16, mana: 8, manaRank: 3, power: 4, scale: 1 },
    stealth: { class: 'rogue', name: 'Stealth', level: 1, cost: 0, maxRank: 1, rankCost: 0, mana: 8, manaRank: 0, effect: 'stealth' },
    strike: { class: 'paladin', name: 'Strike', level: 1, cost: 0, maxRank: 5, rankCost: 8, mana: 0, manaRank: 2, power: 4, scale: 1 },
    smite: { class: 'paladin', name: 'Smite', level: 1, cost: 0, maxRank: 5, rankCost: 12, mana: 6, manaRank: 3, power: 7, scale: 2 },
    rebuke: { class: 'paladin', name: 'Rebuke', level: 2, cost: 12, maxRank: 5, rankCost: 10, mana: 4, manaRank: 2, power: 2, scale: 1 },
    judgment: { class: 'paladin', name: 'Judgment', level: 6, cost: 30, maxRank: 5, rankCost: 16, mana: 8, manaRank: 4, power: 6, scale: 2, execute: true },
    consecrate: { class: 'paladin', name: 'Consecrate', level: 8, cost: 36, maxRank: 5, rankCost: 18, mana: 10, manaRank: 4, power: 5, scale: 1 },
    'lay-hands': { class: 'paladin', name: 'Lay on Hands', level: 2, cost: 15, maxRank: 5, rankCost: 12, mana: 10, manaRank: 4, power: 6, scale: 2, effect: 'heal' }
};

const SPECIALS = {
    'call-pet': { class: 'hunter', level: 20, cost: 60, name: 'Call Pet', text: 'A wolf stays with you. Attack sends it at your target. Follow and Stay hold it.' },
    'pet-bite': { class: 'hunter', level: 40, cost: 120, name: 'Bite', text: 'Order the wolf to bite your target. A heavy hit, then it keeps attacking.' },
    'battle-shout': { class: 'warrior', level: 20, cost: 60, name: 'Battle Shout', text: 'Your attacks hit harder for 15 seconds.' },
    rally: { class: 'warrior', level: 40, cost: 120, name: 'Rally', text: 'Recover a large share of your health.' },
    'frost-armor': { class: 'mage', level: 20, cost: 60, name: 'Frost Armor', text: 'A cold shell soaks damage for 20 seconds.' },
    blink: { class: 'mage', level: 40, cost: 120, name: 'Blink', text: 'Step forward a short way.' },
    'raise-dead': { class: 'warlock', level: 20, cost: 60, name: 'Raise Dead', text: 'A corpse fights your target for 20 seconds.' },
    'dread-guard': { class: 'warlock', level: 40, cost: 120, name: 'Dread Guard', text: 'A tougher corpse fights your target for 25 seconds.' },
    evasion: { class: 'rogue', level: 20, cost: 60, name: 'Evasion', text: 'A light step soaks the next hits for 12 seconds.' },
    adrenaline: { class: 'rogue', level: 40, cost: 120, name: 'Adrenaline', text: 'Your attacks hit harder for 15 seconds.' },
    'divine-shield': { class: 'paladin', level: 20, cost: 60, name: 'Divine Shield', text: 'A holy shell soaks damage for 12 seconds.' },
    blessing: { class: 'paladin', level: 40, cost: 120, name: 'Blessing', text: 'Recover a large share of your health.' }
};
const TREE = {
    sword: { class: 'warrior', spell: 'sword', requires: null },
    'power-strike': { class: 'warrior', spell: 'power-strike', requires: 'sword' },
    might: { class: 'warrior', name: 'Might', max: 5, requires: 'power-strike', text: '+1 melee damage per rank' },
    hamstring: { class: 'warrior', spell: 'hamstring', requires: 'might' },
    execute: { class: 'warrior', spell: 'execute', requires: 'hamstring' },
    cleave: { class: 'warrior', spell: 'cleave', requires: 'sword' },
    sweep: { class: 'warrior', name: 'Sweep', max: 5, requires: 'cleave', text: '+0.6m area per rank' },
    whirlwind: { class: 'warrior', spell: 'whirlwind', requires: 'sweep' },
    frenzy: { class: 'warrior', name: 'Frenzy', max: 5, requires: 'whirlwind', text: '+1 melee damage per rank' },
    toughness: { class: 'warrior', name: 'Toughness', max: 5, requires: 'sword', text: '+1 armor per rank' },
    stalwart: { class: 'warrior', name: 'Stalwart', max: 5, requires: 'toughness', text: '+4 health per rank' },
    defiance: { class: 'warrior', name: 'Defiance', max: 5, requires: 'stalwart', text: '+1 armor per rank' },
    'last-stand': { class: 'warrior', name: 'Last Stand', max: 5, requires: 'defiance', text: '+4 health per rank' },
    staff: { class: 'mage', spell: 'staff', requires: null },
    'arcane-bolt': { class: 'mage', spell: 'arcane-bolt', requires: 'staff' },
    'arcane-power': { class: 'mage', name: 'Arcane Power', max: 5, requires: 'arcane-bolt', text: '+1 spell damage per rank' },
    'arcane-surge': { class: 'mage', spell: 'arcane-surge', requires: 'arcane-power' },
    focus: { class: 'mage', name: 'Focus', max: 5, requires: 'arcane-surge', text: '+1 spell damage per rank' },
    'frost-bolt': { class: 'mage', spell: 'frost-bolt', requires: 'staff' },
    blast: { class: 'mage', name: 'Blast', max: 5, requires: 'frost-bolt', text: '+0.6m area per rank' },
    'frost-nova': { class: 'mage', spell: 'frost-nova', requires: 'blast' },
    winter: { class: 'mage', name: 'Winter', max: 5, requires: 'frost-nova', text: '+0.6m area per rank' },
    mend: { class: 'mage', spell: 'mend', requires: 'staff' },
    meditation: { class: 'mage', name: 'Meditation', max: 5, requires: 'mend', text: '+2 max mana per rank' },
    barrier: { class: 'mage', spell: 'barrier', requires: 'meditation' },
    ward: { class: 'mage', name: 'Ward', max: 5, requires: 'barrier', text: '+2 max mana per rank' },
    bow: { class: 'hunter', spell: 'bow', requires: null },
    'aimed-shot': { class: 'hunter', spell: 'aimed-shot', requires: 'bow' },
    precision: { class: 'hunter', name: 'Precision', max: 5, requires: 'aimed-shot', text: '+1 shot damage per rank' },
    'kill-shot': { class: 'hunter', spell: 'kill-shot', requires: 'precision' },
    'eagle-eye': { class: 'hunter', name: 'Eagle Eye', max: 5, requires: 'kill-shot', text: '+1 shot damage per rank' },
    'wing-clip': { class: 'hunter', spell: 'wing-clip', requires: 'bow' },
    'thick-hide': { class: 'hunter', name: 'Thick Hide', max: 5, requires: 'wing-clip', text: '+1 armor per rank' },
    endure: { class: 'hunter', name: 'Endure', max: 5, requires: 'thick-hide', text: '+4 health per rank' },
    stonehide: { class: 'hunter', name: 'Stonehide', max: 5, requires: 'endure', text: '+1 armor per rank' },
    'multi-shot': { class: 'hunter', spell: 'multi-shot', requires: 'bow' },
    volley: { class: 'hunter', name: 'Volley', max: 5, requires: 'multi-shot', text: '+0.6m area per rank' },
    barrage: { class: 'hunter', name: 'Barrage', max: 5, requires: 'volley', text: '+0.6m area per rank' },
    salvo: { class: 'hunter', name: 'Salvo', max: 5, requires: 'barrage', text: '+0.6m area per rank' },
    wand: { class: 'warlock', spell: 'wand', requires: null },
    'shadow-bolt': { class: 'warlock', spell: 'shadow-bolt', requires: 'wand' },
    affliction: { class: 'warlock', name: 'Affliction', max: 5, requires: 'shadow-bolt', text: '+1 spell damage per rank' },
    'soul-burn': { class: 'warlock', spell: 'soul-burn', requires: 'affliction' },
    ruin: { class: 'warlock', name: 'Ruin', max: 5, requires: 'soul-burn', text: '+1 spell damage per rank' },
    curse: { class: 'warlock', spell: 'curse', requires: 'wand' },
    immolate: { class: 'warlock', name: 'Immolate', max: 5, requires: 'curse', text: '+0.6m area per rank' },
    'drain-life': { class: 'warlock', spell: 'drain-life', requires: 'immolate' },
    siphon: { class: 'warlock', name: 'Siphon', max: 5, requires: 'drain-life', text: '+1 spell damage per rank' },
    hellfire: { class: 'warlock', spell: 'hellfire', requires: 'wand' },
    reservoir: { class: 'warlock', name: 'Reservoir', max: 5, requires: 'hellfire', text: '+2 max mana per rank' },
    torment: { class: 'warlock', name: 'Torment', max: 5, requires: 'reservoir', text: '+2 max mana per rank' },
    'soul-link': { class: 'warlock', name: 'Soul Link', max: 5, requires: 'torment', text: '+4 health per rank' },
    stab: { class: 'rogue', spell: 'stab', requires: null },
    backstab: { class: 'rogue', spell: 'backstab', requires: 'stab' },
    lethal: { class: 'rogue', name: 'Lethal', max: 5, requires: 'backstab', text: '+1 melee damage per rank' },
    eviscerate: { class: 'rogue', spell: 'eviscerate', requires: 'lethal' },
    murder: { class: 'rogue', name: 'Murder', max: 5, requires: 'eviscerate', text: '+1 melee damage per rank' },
    gouge: { class: 'rogue', spell: 'gouge', requires: 'stab' },
    'leather-skin': { class: 'rogue', name: 'Leather Skin', max: 5, requires: 'gouge', text: '+1 armor per rank' },
    grit: { class: 'rogue', name: 'Grit', max: 5, requires: 'leather-skin', text: '+4 health per rank' },
    sinew: { class: 'rogue', name: 'Sinew', max: 5, requires: 'grit', text: '+1 armor per rank' },
    endurance: { class: 'rogue', name: 'Endurance', max: 5, requires: 'sinew', text: '+4 health per rank' },
    fan: { class: 'rogue', spell: 'fan', requires: 'stab' },
    scatter: { class: 'rogue', name: 'Scatter', max: 5, requires: 'fan', text: '+0.6m area per rank' },
    flurry: { class: 'rogue', name: 'Flurry', max: 5, requires: 'scatter', text: '+0.6m area per rank' },
    storm: { class: 'rogue', name: 'Storm', max: 5, requires: 'flurry', text: '+0.6m area per rank' },
    strike: { class: 'paladin', spell: 'strike', requires: null },
    smite: { class: 'paladin', spell: 'smite', requires: 'strike' },
    zeal: { class: 'paladin', name: 'Zeal', max: 5, requires: 'smite', text: '+1 melee damage per rank' },
    judgment: { class: 'paladin', spell: 'judgment', requires: 'zeal' },
    conviction: { class: 'paladin', name: 'Conviction', max: 5, requires: 'judgment', text: '+1 melee damage per rank' },
    rebuke: { class: 'paladin', spell: 'rebuke', requires: 'strike' },
    bulwark: { class: 'paladin', name: 'Bulwark', max: 5, requires: 'rebuke', text: '+1 armor per rank' },
    resolve: { class: 'paladin', name: 'Resolve', max: 5, requires: 'bulwark', text: '+4 health per rank' },
    aegis: { class: 'paladin', name: 'Aegis', max: 5, requires: 'resolve', text: '+1 armor per rank' },
    fortitude: { class: 'paladin', name: 'Fortitude', max: 5, requires: 'aegis', text: '+4 health per rank' },
    'lay-hands': { class: 'paladin', spell: 'lay-hands', requires: 'strike' },
    prayer: { class: 'paladin', name: 'Prayer', max: 5, requires: 'lay-hands', text: '+2 max mana per rank' },
    consecrate: { class: 'paladin', spell: 'consecrate', requires: 'prayer' },
    radiance: { class: 'paladin', name: 'Radiance', max: 5, requires: 'consecrate', text: '+0.6m area per rank' },
    grace: { class: 'paladin', name: 'Grace', max: 5, requires: 'radiance', text: '+2 max mana per rank' }
};
const TALENTS = Object.fromEntries(Object.entries(TREE).filter(([, node]) => !node.spell).map(([id, node]) => [id, {
    class: node.class,
    name: node.name,
    max: node.max,
    requires: node.requires ? { [node.requires]: 1 } : null,
    text: node.text
}]));

function weaponFamily(weapon) {
    if (weapon === 'axe' || weapon === 'mace' || weapon === 'dagger' || weapon === 'spear' || weapon === 'hammer' || weapon === 'greatsword') return 'sword';
    if (weapon === 'crossbow' || weapon === 'shortbow' || weapon === 'longbow') return 'bow';
    return weapon || '';
}

function isTwoHandSword(item) {
    return !!(item && item.kind === 'weapon' && item.weapon === 'greatsword');
}

function abilityRank(player, id) {
    const maxRank = (SPELLS[id] && SPELLS[id].maxRank) || 1;
    const rank = (player.spellRanks && player.spellRanks[id]) || 1;
    return Math.max(1, Math.min(maxRank, rank));
}

function abilityCost(id, rank) {
    const spell = SPELLS[id];
    const base = spell && spell.mana != null ? spell.mana : ((ABILITIES[id] && ABILITIES[id].mana) || 0);
    const step = spell && spell.manaRank != null ? spell.manaRank : 0;
    return base + Math.max(0, rank - 1) * step;
}

function rankPower(rank) {
    return 1 + Math.max(0, rank - 1) * 0.2;
}

function spellAmount(id, level) {
    const spell = SPELLS[id];
    if (!spell || spell.power == null) return 0;
    return spell.power + (level || 1) * (spell.scale || 0);
}

const COMBAT_HOLD = 6000;

function enterCombat(player, now) {
    player.combatUntil = (now || Date.now()) + COMBAT_HOLD;
}

const RECIPES = {
    'cloth-hat': { name: 'Cloth Hat', set: 'cloth', slot: 'head', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 2 } },
    'cloth-robe': { name: 'Cloth Robe', set: 'cloth', slot: 'chest', kind: 'armor', style: 'cloth', armor: 2, cost: { cloth: 4 } },
    'cloth-gloves': { name: 'Cloth Gloves', set: 'cloth', slot: 'hands', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 2 } },
    'cloth-pants': { name: 'Cloth Pants', set: 'cloth', slot: 'legs', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 3 } },
    'cloth-shoes': { name: 'Cloth Shoes', set: 'cloth', slot: 'feet', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 2 } },
    'cloth-shoulders': { name: 'Cloth Shoulders', set: 'cloth', slot: 'shoulders', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 3 }, loot: true },
    'cloth-sash': { name: 'Cloth Sash', set: 'cloth', slot: 'waist', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 2 }, loot: true },
    'cloth-cloak': { name: 'Cloth Cloak', set: 'cloth', slot: 'cloak', kind: 'armor', style: 'cloth', armor: 1, cost: { cloth: 3 }, loot: true },
    'leather-cap': { name: 'Leather Cap', set: 'leather', slot: 'head', kind: 'armor', style: 'leather', armor: 2, cost: { leather: 2 } },
    'leather-jerkin': { name: 'Leather Jerkin', set: 'leather', slot: 'chest', kind: 'armor', style: 'leather', armor: 3, cost: { leather: 4 } },
    'leather-gloves': { name: 'Leather Gloves', set: 'leather', slot: 'hands', kind: 'armor', style: 'leather', armor: 2, cost: { leather: 2 } },
    'leather-pants': { name: 'Leather Pants', set: 'leather', slot: 'legs', kind: 'armor', style: 'leather', armor: 2, cost: { leather: 3 } },
    'leather-boots': { name: 'Leather Boots', set: 'leather', slot: 'feet', kind: 'armor', style: 'leather', armor: 2, cost: { leather: 2 } },
    'leather-shoulders': { name: 'Leather Shoulders', set: 'leather', slot: 'shoulders', kind: 'armor', style: 'leather', armor: 2, cost: { leather: 3 }, loot: true },
    'leather-belt': { name: 'Leather Belt', set: 'leather', slot: 'waist', kind: 'armor', style: 'leather', armor: 1, cost: { leather: 2 }, loot: true },
    'plate-helm': { name: 'Plate Helm', set: 'plate', slot: 'head', kind: 'armor', style: 'plate', armor: 3, cost: { ore: 3, stone: 1 } },
    'plate-breastplate': { name: 'Plate Breastplate', set: 'plate', slot: 'chest', kind: 'armor', style: 'plate', armor: 5, cost: { ore: 5, stone: 2 } },
    'plate-gauntlets': { name: 'Plate Gauntlets', set: 'plate', slot: 'hands', kind: 'armor', style: 'plate', armor: 3, cost: { ore: 3 } },
    'plate-greaves': { name: 'Plate Greaves', set: 'plate', slot: 'legs', kind: 'armor', style: 'plate', armor: 4, cost: { ore: 4, stone: 1 } },
    'plate-sabatons': { name: 'Plate Sabatons', set: 'plate', slot: 'feet', kind: 'armor', style: 'plate', armor: 3, cost: { ore: 3, stone: 1 } },
    'plate-pauldrons': { name: 'Plate Pauldrons', set: 'plate', slot: 'shoulders', kind: 'armor', style: 'plate', armor: 3, cost: { ore: 3 }, loot: true },
    'plate-belt': { name: 'Plate Belt', set: 'plate', slot: 'waist', kind: 'armor', style: 'plate', armor: 2, cost: { ore: 2 }, loot: true },
    'iron-sword': { name: 'Iron Sword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', armor: 0, cost: { ore: 2, wood: 1 } },
    'iron-greatsword': { name: 'Iron Greatsword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'greatsword', armor: 0, cost: { ore: 4, wood: 2 }, craftLevel: 20 },
    'iron-shield': { name: 'Iron Shield', set: 'weapon', slot: 'offhand', kind: 'armor', style: 'plate', armor: 3, cost: { ore: 3 }, craftLevel: 12 },
    'oak-staff': { name: 'Oak Staff', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'staff', armor: 0, cost: { wood: 3 } },
    'yew-bow': { name: 'Yew Bow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 3 } },
    'oak-wand': { name: 'Oak Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 2, gem: 1 } },
    'iron-buckler': { name: 'Iron Buckler', set: 'weapon', slot: 'offhand', kind: 'armor', style: 'plate', armor: 2, cost: { ore: 3 }, loot: true },
    'rune-blade': { name: 'Rune Blade', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'sword', magic: true, armor: 0, cost: { ore: 2, wood: 1, gem: 1 } },
    'arcane-staff': { name: 'Arcane Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', magic: true, armor: 0, cost: { wood: 2, gem: 1 } },
    'greater-rune-blade': { name: 'Greater Rune Blade', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'sword', magic: true, armor: 0, cost: { ore: 4, wood: 1, gem: 2 }, loot: true },
    'greater-arcane-staff': { name: 'Greater Arcane Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', magic: true, armor: 0, cost: { wood: 3, gem: 2 }, loot: true },
    'spell-focus': { name: 'Spell Focus', set: 'magic', slot: 'offhand', kind: 'armor', style: 'cloth', magic: true, armor: 1, cost: { wood: 1, gem: 1 }, loot: true },
    'gem-pendant': { name: 'Gem Pendant', set: 'magic', slot: 'neck', kind: 'armor', style: 'cloth', magic: true, armor: 1, cost: { cloth: 1, gem: 1 }, loot: true },
    'minor-health': { name: 'Minor Health Potion', set: 'alchemy', kind: 'health', amount: 18, cost: { herb: 2 } },
    'minor-mana': { name: 'Minor Mana Potion', set: 'alchemy', kind: 'mana', amount: 14, cost: { herb: 2 } },
    'greater-health': { name: 'Greater Health Potion', set: 'alchemy', kind: 'health', amount: 40, cost: { herb: 4, powder: 1 }, loot: true },
    'greater-mana': { name: 'Greater Mana Potion', set: 'alchemy', kind: 'mana', amount: 30, cost: { herb: 4, powder: 1 }, loot: true },
    'rough-bomb': { name: 'Rough Bomb', set: 'explosive', kind: 'bomb', amount: 14, cost: { powder: 2, stone: 1 } },
    'distraction': { name: 'Distraction', set: 'explosive', kind: 'lure', amount: 0, cost: { powder: 1, stone: 1 } },
    'bitter-flask': { name: 'Bitter Flask', set: 'explosive', kind: 'bomb', amount: 10, cost: { herb: 2, powder: 1 } },
    'heavy-bomb': { name: 'Heavy Bomb', set: 'explosive', kind: 'bomb', amount: 28, cost: { powder: 3, ore: 1 }, loot: true },
    'silk-robe': { name: 'Silk Robe', set: 'cloth', slot: 'chest', kind: 'armor', style: 'cloth', armor: 4, cost: { cloth: 8 }, tier: 75, craftLevel: 75 },
    'silk-gloves': { name: 'Silk Gloves', set: 'cloth', slot: 'hands', kind: 'armor', style: 'cloth', armor: 2, cost: { cloth: 5 }, tier: 75, craftLevel: 100 },
    'rune-robe': { name: 'Runecloth Robe', set: 'cloth', slot: 'chest', kind: 'armor', style: 'cloth', armor: 6, cost: { cloth: 10, gem: 1 }, tier: 150, craftLevel: 150 },
    'rune-hood': { name: 'Runecloth Hood', set: 'cloth', slot: 'head', kind: 'armor', style: 'cloth', armor: 4, cost: { cloth: 6, gem: 1 }, tier: 150, craftLevel: 180 },
    'arcane-robe': { name: 'Arcanoweave Robe', set: 'cloth', slot: 'chest', kind: 'armor', style: 'cloth', magic: true, armor: 8, cost: { cloth: 12, gem: 2 }, tier: 225, craftLevel: 225 },
    'arcane-hood': { name: 'Arcanoweave Hood', set: 'cloth', slot: 'head', kind: 'armor', style: 'cloth', magic: true, armor: 5, cost: { cloth: 8, gem: 2 }, tier: 225, craftLevel: 260 },
    'silk-shoulders': { name: 'Silk Shoulders', set: 'cloth', slot: 'shoulders', kind: 'armor', style: 'cloth', armor: 2, cost: { cloth: 5 }, tier: 75, craftLevel: 90 },
    'silk-pants': { name: 'Silk Pants', set: 'cloth', slot: 'legs', kind: 'armor', style: 'cloth', armor: 3, cost: { cloth: 6 }, tier: 75, craftLevel: 110 },
    'rune-gloves': { name: 'Runecloth Gloves', set: 'cloth', slot: 'hands', kind: 'armor', style: 'cloth', armor: 3, cost: { cloth: 6, gem: 1 }, tier: 150, craftLevel: 165 },
    'rune-shoulders': { name: 'Runecloth Shoulders', set: 'cloth', slot: 'shoulders', kind: 'armor', style: 'cloth', armor: 4, cost: { cloth: 8, gem: 1 }, tier: 150, craftLevel: 175 },
    'rune-cloak': { name: 'Runecloth Cloak', set: 'cloth', slot: 'cloak', kind: 'armor', style: 'cloth', armor: 3, cost: { cloth: 6, gem: 1 }, tier: 150, craftLevel: 190 },
    'arcane-gloves': { name: 'Arcanoweave Gloves', set: 'cloth', slot: 'hands', kind: 'armor', style: 'cloth', magic: true, armor: 4, cost: { cloth: 8, gem: 2 }, tier: 225, craftLevel: 240 },
    'arcane-shoulders': { name: 'Arcanoweave Shoulders', set: 'cloth', slot: 'shoulders', kind: 'armor', style: 'cloth', magic: true, armor: 5, cost: { cloth: 10, gem: 2 }, tier: 225, craftLevel: 250 },
    'arcane-cloak': { name: 'Arcanoweave Cloak', set: 'cloth', slot: 'cloak', kind: 'armor', style: 'cloth', magic: true, armor: 4, cost: { cloth: 8, gem: 2 }, tier: 225, craftLevel: 270 },
    'cured-jerkin': { name: 'Cured Jerkin', set: 'leather', slot: 'chest', kind: 'armor', style: 'leather', armor: 5, cost: { leather: 8 }, tier: 75, craftLevel: 75 },
    'cured-boots': { name: 'Cured Boots', set: 'leather', slot: 'feet', kind: 'armor', style: 'leather', armor: 3, cost: { leather: 5 }, tier: 75, craftLevel: 100 },
    'thick-jerkin': { name: 'Thick Jerkin', set: 'leather', slot: 'chest', kind: 'armor', style: 'leather', armor: 7, cost: { leather: 10 }, tier: 150, craftLevel: 150 },
    'thick-cap': { name: 'Thick Cap', set: 'leather', slot: 'head', kind: 'armor', style: 'leather', armor: 5, cost: { leather: 6 }, tier: 150, craftLevel: 180 },
    'hardened-jerkin': { name: 'Hardened Jerkin', set: 'leather', slot: 'chest', kind: 'armor', style: 'leather', armor: 9, cost: { leather: 12, gem: 1 }, tier: 225, craftLevel: 225 },
    'hardened-cap': { name: 'Hardened Cap', set: 'leather', slot: 'head', kind: 'armor', style: 'leather', armor: 6, cost: { leather: 8, gem: 1 }, tier: 225, craftLevel: 260 },
    'cured-gloves': { name: 'Cured Gloves', set: 'leather', slot: 'hands', kind: 'armor', style: 'leather', armor: 3, cost: { leather: 5 }, tier: 75, craftLevel: 90 },
    'cured-shoulders': { name: 'Cured Shoulders', set: 'leather', slot: 'shoulders', kind: 'armor', style: 'leather', armor: 3, cost: { leather: 6 }, tier: 75, craftLevel: 110 },
    'thick-gloves': { name: 'Thick Gloves', set: 'leather', slot: 'hands', kind: 'armor', style: 'leather', armor: 4, cost: { leather: 7 }, tier: 150, craftLevel: 165 },
    'thick-boots': { name: 'Thick Boots', set: 'leather', slot: 'feet', kind: 'armor', style: 'leather', armor: 5, cost: { leather: 8 }, tier: 150, craftLevel: 175 },
    'thick-shoulders': { name: 'Thick Shoulders', set: 'leather', slot: 'shoulders', kind: 'armor', style: 'leather', armor: 5, cost: { leather: 8 }, tier: 150, craftLevel: 190 },
    'hardened-gloves': { name: 'Hardened Gloves', set: 'leather', slot: 'hands', kind: 'armor', style: 'leather', armor: 6, cost: { leather: 9, gem: 1 }, tier: 225, craftLevel: 240 },
    'hardened-boots': { name: 'Hardened Boots', set: 'leather', slot: 'feet', kind: 'armor', style: 'leather', armor: 7, cost: { leather: 10, gem: 1 }, tier: 225, craftLevel: 250 },
    'hardened-cloak': { name: 'Hardened Cloak', set: 'leather', slot: 'cloak', kind: 'armor', style: 'leather', armor: 5, cost: { leather: 8, gem: 1 }, tier: 225, craftLevel: 270 },
    'steel-breastplate': { name: 'Steel Breastplate', set: 'plate', slot: 'chest', kind: 'armor', style: 'plate', armor: 7, cost: { ore: 8, stone: 2 }, tier: 75, craftLevel: 75 },
    'steel-helm': { name: 'Steel Helm', set: 'plate', slot: 'head', kind: 'armor', style: 'plate', armor: 5, cost: { ore: 5, stone: 1 }, tier: 75, craftLevel: 100 },
    'mithril-breastplate': { name: 'Mithril Breastplate', set: 'plate', slot: 'chest', kind: 'armor', style: 'plate', armor: 9, cost: { ore: 10, stone: 3, gem: 1 }, tier: 150, craftLevel: 150 },
    'mithril-helm': { name: 'Mithril Helm', set: 'plate', slot: 'head', kind: 'armor', style: 'plate', armor: 6, cost: { ore: 6, stone: 2, gem: 1 }, tier: 150, craftLevel: 180 },
    'thorium-breastplate': { name: 'Thorium Breastplate', set: 'plate', slot: 'chest', kind: 'armor', style: 'plate', armor: 12, cost: { ore: 12, stone: 4, gem: 2 }, tier: 225, craftLevel: 225 },
    'thorium-helm': { name: 'Thorium Helm', set: 'plate', slot: 'head', kind: 'armor', style: 'plate', armor: 8, cost: { ore: 8, stone: 2, gem: 2 }, tier: 225, craftLevel: 260 },
    'steel-sword': { name: 'Steel Sword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', armor: 0, cost: { ore: 4, wood: 1 }, tier: 75, craftLevel: 75 },
    'broad-greatsword': { name: 'Broad Greatsword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'greatsword', armor: 0, cost: { ore: 6, wood: 2 }, tier: 75, craftLevel: 85 },
    'steel-shield': { name: 'Steel Shield', set: 'weapon', slot: 'offhand', kind: 'armor', style: 'plate', armor: 5, cost: { ore: 5, stone: 1 }, tier: 75, craftLevel: 90 },
    'steel-staff': { name: 'Steel Staff', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'staff', armor: 0, cost: { wood: 6 }, tier: 75, craftLevel: 100 },
    'mithril-sword': { name: 'Mithril Sword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', armor: 0, cost: { ore: 6, wood: 1, gem: 1 }, tier: 150, craftLevel: 150 },
    'mithril-greatsword': { name: 'Mithril Greatsword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'greatsword', armor: 0, cost: { ore: 8, wood: 2, gem: 1 }, tier: 150, craftLevel: 160 },
    'mithril-shield': { name: 'Mithril Shield', set: 'weapon', slot: 'offhand', kind: 'armor', style: 'plate', armor: 7, cost: { ore: 7, stone: 2, gem: 1 }, tier: 150, craftLevel: 170 },
    'mithril-staff': { name: 'Mithril Staff', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'staff', armor: 0, cost: { wood: 8, gem: 1 }, tier: 150, craftLevel: 180 },
    'thorium-sword': { name: 'Thorium Sword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', armor: 0, cost: { ore: 8, wood: 2, gem: 2 }, tier: 225, craftLevel: 225 },
    'thorium-greatsword': { name: 'Thorium Greatsword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'greatsword', armor: 0, cost: { ore: 10, wood: 3, gem: 2 }, tier: 225, craftLevel: 235 },
    'thorium-shield': { name: 'Thorium Shield', set: 'weapon', slot: 'offhand', kind: 'armor', style: 'plate', armor: 9, cost: { ore: 9, stone: 2, gem: 2 }, tier: 225, craftLevel: 245 },
    'thorium-staff': { name: 'Thorium Staff', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'staff', armor: 0, cost: { wood: 10, gem: 2 }, tier: 225, craftLevel: 260 },
    'ash-bow': { name: 'Ash Bow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 5 }, tier: 75, craftLevel: 85 },
    'recurve-bow': { name: 'Recurve Bow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 8 }, tier: 150, craftLevel: 160 },
    'longbow': { name: 'Longbow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 10, gem: 1 }, tier: 225, craftLevel: 240 },
    'bone-wand': { name: 'Bone Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 4, gem: 1 }, tier: 75, craftLevel: 90 },
    'shadow-wand': { name: 'Shadow Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 6, gem: 1 }, tier: 150, craftLevel: 170 },
    'void-wand': { name: 'Void Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 8, gem: 2 }, tier: 225, craftLevel: 250 },
    'bright-blade': { name: 'Bright Rune Blade', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'sword', magic: true, armor: 0, cost: { ore: 3, wood: 1, gem: 1 }, tier: 75, craftLevel: 75 },
    'bright-staff': { name: 'Bright Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', magic: true, armor: 0, cost: { wood: 3, gem: 2 }, tier: 75, craftLevel: 100 },
    'sun-blade': { name: 'Sun Blade', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'sword', magic: true, armor: 0, cost: { ore: 4, gem: 2 }, tier: 150, craftLevel: 150 },
    'sun-staff': { name: 'Sun Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', magic: true, armor: 0, cost: { wood: 4, gem: 3 }, tier: 150, craftLevel: 180 },
    'star-blade': { name: 'Star Blade', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'sword', magic: true, armor: 0, cost: { ore: 6, gem: 3 }, tier: 225, craftLevel: 225 },
    'star-staff': { name: 'Star Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', magic: true, armor: 0, cost: { wood: 6, gem: 4 }, tier: 225, craftLevel: 260 },
    'hawk-bow': { name: 'Hawk Bow', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'bow', magic: true, armor: 0, cost: { wood: 4, gem: 1 }, tier: 75, craftLevel: 90 },
    'eagle-bow': { name: 'Eagle Bow', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'bow', magic: true, armor: 0, cost: { wood: 6, gem: 2 }, tier: 150, craftLevel: 170 },
    'phoenix-bow': { name: 'Phoenix Bow', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'bow', magic: true, armor: 0, cost: { wood: 8, gem: 3 }, tier: 225, craftLevel: 250 },
    'ember-wand': { name: 'Ember Wand', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'wand', magic: true, armor: 0, cost: { wood: 3, gem: 2 }, tier: 75, craftLevel: 100 },
    'hex-wand': { name: 'Hex Wand', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'wand', magic: true, armor: 0, cost: { wood: 4, gem: 3 }, tier: 150, craftLevel: 180 },
    'soul-wand': { name: 'Soul Wand', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'wand', magic: true, armor: 0, cost: { wood: 6, gem: 4 }, tier: 225, craftLevel: 260 },
    'strong-health': { name: 'Strong Health Potion', set: 'alchemy', kind: 'health', amount: 55, cost: { herb: 6, powder: 1 }, tier: 75, craftLevel: 75 },
    'strong-mana': { name: 'Strong Mana Potion', set: 'alchemy', kind: 'mana', amount: 40, cost: { herb: 6, powder: 1 }, tier: 75, craftLevel: 100 },
    'mighty-health': { name: 'Mighty Health Potion', set: 'alchemy', kind: 'health', amount: 80, cost: { herb: 8, powder: 2 }, tier: 150, craftLevel: 150 },
    'mighty-mana': { name: 'Mighty Mana Potion', set: 'alchemy', kind: 'mana', amount: 60, cost: { herb: 8, powder: 2 }, tier: 150, craftLevel: 180 },
    'flask-health': { name: 'Health Flask', set: 'alchemy', kind: 'health', amount: 120, cost: { herb: 10, powder: 3, gem: 1 }, tier: 225, craftLevel: 225 },
    'flask-mana': { name: 'Mana Flask', set: 'alchemy', kind: 'mana', amount: 90, cost: { herb: 10, powder: 3, gem: 1 }, tier: 225, craftLevel: 260 },
    'packed-bomb': { name: 'Packed Bomb', set: 'explosive', kind: 'bomb', amount: 36, cost: { powder: 4, stone: 2 }, tier: 75, craftLevel: 75 },
    'packed-flask': { name: 'Packed Flask', set: 'explosive', kind: 'bomb', amount: 22, cost: { herb: 4, powder: 2 }, tier: 75, craftLevel: 100 },
    'siege-bomb': { name: 'Siege Bomb', set: 'explosive', kind: 'bomb', amount: 50, cost: { powder: 6, ore: 2 }, tier: 150, craftLevel: 150 },
    'siege-flask': { name: 'Siege Flask', set: 'explosive', kind: 'bomb', amount: 36, cost: { herb: 6, powder: 3 }, tier: 150, craftLevel: 180 },
    'devastation': { name: 'Devastation Charge', set: 'explosive', kind: 'bomb', amount: 70, cost: { powder: 8, ore: 2, gem: 1 }, tier: 225, craftLevel: 225 },
    'ruin-flask': { name: 'Ruin Flask', set: 'explosive', kind: 'bomb', amount: 50, cost: { herb: 8, powder: 4, gem: 1 }, tier: 225, craftLevel: 260 },
    'healing-draught': { name: 'Healing Draught', set: 'alchemy', kind: 'health', amount: 10, cost: { herb: 1 }, craftLevel: 8 },
    'mana-draught': { name: 'Mana Draught', set: 'alchemy', kind: 'mana', amount: 8, cost: { herb: 1 }, craftLevel: 22 },
    'bracing-health': { name: 'Bracing Potion', set: 'alchemy', kind: 'health', amount: 48, cost: { herb: 5, powder: 1 }, tier: 75, craftLevel: 85 },
    'bracing-mana': { name: 'Bracing Mana', set: 'alchemy', kind: 'mana', amount: 32, cost: { herb: 5 }, tier: 75, craftLevel: 115 },
    'potent-health': { name: 'Potent Health Potion', set: 'alchemy', kind: 'health', amount: 95, cost: { herb: 9, powder: 2 }, tier: 150, craftLevel: 165 },
    'potent-mana': { name: 'Potent Mana Potion', set: 'alchemy', kind: 'mana', amount: 70, cost: { herb: 9, powder: 2 }, tier: 150, craftLevel: 195 },
    'elixir-health': { name: 'Health Elixir', set: 'alchemy', kind: 'health', amount: 150, cost: { herb: 12, powder: 4, gem: 1 }, tier: 225, craftLevel: 240 },
    'elixir-mana': { name: 'Mana Elixir', set: 'alchemy', kind: 'mana', amount: 110, cost: { herb: 12, powder: 4, gem: 1 }, tier: 225, craftLevel: 275 },
    'stone-charge': { name: 'Stone Charge', set: 'explosive', kind: 'bomb', amount: 8, cost: { stone: 2, powder: 1 }, craftLevel: 12 },
    'spark-flask': { name: 'Spark Flask', set: 'explosive', kind: 'bomb', amount: 16, cost: { herb: 1, powder: 2 }, craftLevel: 35 },
    'iron-charge': { name: 'Iron Charge', set: 'explosive', kind: 'bomb', amount: 30, cost: { powder: 3, ore: 1 }, tier: 75, craftLevel: 85 },
    'caustic-flask': { name: 'Caustic Flask', set: 'explosive', kind: 'bomb', amount: 28, cost: { herb: 3, powder: 3 }, tier: 75, craftLevel: 120 },
    'ore-charge': { name: 'Ore Charge', set: 'explosive', kind: 'bomb', amount: 44, cost: { powder: 5, ore: 2 }, tier: 150, craftLevel: 165 },
    'venom-flask': { name: 'Venom Flask', set: 'explosive', kind: 'bomb', amount: 42, cost: { herb: 5, powder: 4 }, tier: 150, craftLevel: 195 },
    'gem-charge': { name: 'Gem Charge', set: 'explosive', kind: 'bomb', amount: 85, cost: { powder: 8, ore: 2, gem: 1 }, tier: 225, craftLevel: 240 },
    'void-flask': { name: 'Void Flask', set: 'explosive', kind: 'bomb', amount: 62, cost: { herb: 8, powder: 5, gem: 1 }, tier: 225, craftLevel: 275 },
    'cut-gem': { name: 'Cut Gem', set: 'alchemy', kind: 'gem', yield: { gem: 1 }, cost: { powder: 8 }, buy: true, price: 20, craftLevel: 20 },
    'bright-cut': { name: 'Bright Cut', set: 'alchemy', kind: 'gem', yield: { gem: 1 }, cost: { powder: 6, herb: 1 }, buy: true, price: 80, craftLevel: 90 },
    'rare-cut': { name: 'Rare Cut', set: 'alchemy', kind: 'gem', yield: { gem: 1 }, cost: { powder: 4, herb: 2 }, buy: true, price: 180, craftLevel: 180 },
    'pristine-cut': { name: 'Pristine Cut', set: 'alchemy', kind: 'gem', yield: { gem: 2 }, cost: { powder: 6, herb: 2 }, buy: true, price: 320, craftLevel: 260 },
    'crystal-health': { name: 'Crystal Health Potion', set: 'alchemy', kind: 'health', amount: 180, cost: { herb: 12, powder: 5, gem: 2 }, buy: true, price: 160, craftLevel: 240 },
    'crystal-mana': { name: 'Crystal Mana Potion', set: 'alchemy', kind: 'mana', amount: 130, cost: { herb: 12, powder: 5, gem: 2 }, buy: true, price: 180, craftLevel: 270 },
    'silk-sash': { name: 'Silk Sash', set: 'cloth', slot: 'waist', kind: 'armor', style: 'cloth', armor: 2, cost: { cloth: 4, silk: 2 }, buy: true, price: 24, craftLevel: 40, reqLevel: 10, statsSet: true, stats: { intellect: 3, stamina: 1 } },
    'rune-sash': { name: 'Runecloth Sash', set: 'cloth', slot: 'waist', kind: 'armor', style: 'cloth', armor: 4, cost: { cloth: 8, silk: 4, gem: 1 }, buy: true, price: 80, craftLevel: 120, reqLevel: 26, statsSet: true, stats: { intellect: 6, stamina: 2 } },
    'nightweave-robe': { name: 'Nightweave Robe', set: 'cloth', slot: 'chest', kind: 'armor', style: 'cloth', magic: true, armor: 7, cost: { cloth: 12, silk: 6, gem: 2 }, buy: true, price: 180, craftLevel: 200, reqLevel: 42, statsSet: true, stats: { intellect: 10, stamina: 3 } },
    'starweave-hood': { name: 'Starweave Hood', set: 'cloth', slot: 'head', kind: 'armor', style: 'cloth', magic: true, armor: 6, cost: { cloth: 10, silk: 8, gem: 4 }, buy: true, price: 320, craftLevel: 280, reqLevel: 56, statsSet: true, stats: { intellect: 14, stamina: 4 } },
    'trail-belt': { name: 'Trail Belt', set: 'leather', slot: 'waist', kind: 'armor', style: 'leather', armor: 3, cost: { leather: 5 }, buy: true, price: 28, craftLevel: 50, reqLevel: 14, statsSet: true, stats: { strength: 3, stamina: 2 } },
    'studded-belt': { name: 'Studded Belt', set: 'leather', slot: 'waist', kind: 'armor', style: 'leather', armor: 5, cost: { leather: 8, gem: 1 }, buy: true, price: 90, craftLevel: 140, reqLevel: 30, statsSet: true, stats: { strength: 6, stamina: 3 } },
    'night-jerkin': { name: 'Night Jerkin', set: 'leather', slot: 'chest', kind: 'armor', style: 'leather', armor: 8, cost: { leather: 12, gem: 2 }, buy: true, price: 200, craftLevel: 220, reqLevel: 46, statsSet: true, stats: { strength: 10, stamina: 4 } },
    'shadow-cloak': { name: 'Shadow Cloak', set: 'leather', slot: 'cloak', kind: 'armor', style: 'leather', armor: 6, cost: { leather: 10, gem: 4 }, buy: true, price: 340, craftLevel: 285, reqLevel: 58, statsSet: true, stats: { strength: 12, stamina: 5 } },
    'iron-belt': { name: 'Iron Belt', set: 'plate', slot: 'waist', kind: 'armor', style: 'plate', armor: 4, cost: { ore: 5, stone: 2 }, buy: true, price: 32, craftLevel: 55, reqLevel: 16, statsSet: true, stats: { strength: 4, stamina: 3 } },
    'steel-greaves': { name: 'Steel Greaves', set: 'plate', slot: 'legs', kind: 'armor', style: 'plate', armor: 7, cost: { ore: 8, stone: 3, gem: 1 }, buy: true, price: 100, craftLevel: 150, reqLevel: 32, statsSet: true, stats: { strength: 7, stamina: 5 } },
    'mithril-gauntlets': { name: 'Mithril Gauntlets', set: 'plate', slot: 'hands', kind: 'armor', style: 'plate', armor: 8, cost: { ore: 10, stone: 3, gem: 2 }, buy: true, price: 210, craftLevel: 210, reqLevel: 44, statsSet: true, stats: { strength: 11, stamina: 6 } },
    'thorium-sabatons': { name: 'Thorium Sabatons', set: 'plate', slot: 'feet', kind: 'armor', style: 'plate', armor: 10, cost: { ore: 14, stone: 4, gem: 4 }, buy: true, price: 360, craftLevel: 290, reqLevel: 58, statsSet: true, stats: { strength: 14, stamina: 8 } },
    'bronze-sword': { name: 'Bronze Sword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', armor: 0, cost: { ore: 4, wood: 1 }, buy: true, price: 36, craftLevel: 60, reqLevel: 16, statsSet: true, stats: { strength: 5 } },
    'gemmed-blade': { name: 'Gemmed Blade', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', armor: 0, cost: { ore: 7, wood: 2, gem: 2 }, buy: true, price: 140, craftLevel: 160, reqLevel: 36, statsSet: true, stats: { strength: 10 } },
    'king-blade': { name: 'King Blade', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'sword', magic: true, armor: 0, cost: { ore: 12, wood: 2, gem: 4 }, buy: true, price: 340, craftLevel: 275, reqLevel: 55, statsSet: true, stats: { strength: 16 } },
    'grove-bow': { name: 'Grove Bow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 6 }, buy: true, price: 40, craftLevel: 70, reqLevel: 18, statsSet: true, stats: { strength: 5 } },
    'elder-bow': { name: 'Elder Bow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 8, gem: 2 }, buy: true, price: 160, craftLevel: 175, reqLevel: 38, statsSet: true, stats: { strength: 11 } },
    'warbow': { name: 'Warbow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', magic: true, armor: 0, cost: { wood: 12, gem: 4 }, buy: true, price: 320, craftLevel: 270, reqLevel: 54, statsSet: true, stats: { strength: 15 } },
    'thorn-wand': { name: 'Thorn Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 3, gem: 1 }, buy: true, price: 40, craftLevel: 65, reqLevel: 16, statsSet: true, stats: { intellect: 5 } },
    'night-wand': { name: 'Night Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 6, gem: 2 }, buy: true, price: 150, craftLevel: 170, reqLevel: 36, statsSet: true, stats: { intellect: 10 } },
    'abyss-wand': { name: 'Abyss Wand', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'wand', magic: true, armor: 0, cost: { wood: 8, gem: 4 }, buy: true, price: 300, craftLevel: 265, reqLevel: 52, statsSet: true, stats: { intellect: 15 } },
    'minor-focus': { name: 'Minor Focus', set: 'magic', slot: 'offhand', kind: 'armor', style: 'cloth', magic: true, armor: 2, cost: { wood: 2, gem: 2 }, buy: true, price: 70, craftLevel: 80, reqLevel: 20, statsSet: true, stats: { intellect: 6 } },
    'star-focus': { name: 'Star Focus', set: 'magic', slot: 'offhand', kind: 'armor', style: 'cloth', magic: true, armor: 3, cost: { wood: 3, gem: 3 }, buy: true, price: 170, craftLevel: 190, reqLevel: 40, statsSet: true, stats: { intellect: 11 } },
    'void-focus': { name: 'Void Focus', set: 'magic', slot: 'offhand', kind: 'armor', style: 'cloth', magic: true, armor: 4, cost: { wood: 4, gem: 5 }, buy: true, price: 340, craftLevel: 280, reqLevel: 56, statsSet: true, stats: { intellect: 16 } },
    'copper-dagger': { name: 'Copper Dagger', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'dagger', armor: 0, cost: { copper: 3, wood: 1 }, buy: true, price: 14, craftLevel: 15, buyLevel: 4, reqLevel: 4, statsSet: true, stats: { strength: 2 } },
    'tin-hatchet': { name: 'Tin Hatchet', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'axe', armor: 0, cost: { tin: 3, wood: 2 }, buy: true, price: 22, craftLevel: 35, buyLevel: 8, reqLevel: 8, statsSet: true, stats: { strength: 4 } },
    'iron-mace': { name: 'Iron Mace', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'mace', armor: 0, cost: { iron: 4, wood: 1 }, buy: true, price: 36, craftLevel: 70, buyLevel: 14, reqLevel: 16, statsSet: true, stats: { strength: 6 } },
    'iron-spear': { name: 'Iron Spear', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'spear', armor: 0, cost: { iron: 4, wood: 2, silk: 1 }, buy: true, price: 48, craftLevel: 95, buyLevel: 20, reqLevel: 22, statsSet: true, stats: { strength: 8 } },
    'hunter-crossbow': { name: 'Hunter Crossbow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'crossbow', armor: 0, cost: { iron: 3, wood: 4, silk: 2 }, buy: true, price: 64, craftLevel: 110, buyLevel: 24, reqLevel: 26, statsSet: true, stats: { strength: 9 } },
    'horn-shortbow': { name: 'Horn Shortbow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'shortbow', armor: 0, cost: { wood: 5, silk: 2, copper: 1 }, buy: true, price: 30, craftLevel: 45, buyLevel: 10, reqLevel: 12, statsSet: true, stats: { strength: 4 } },
    'composite-bow': { name: 'Composite Bow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'bow', armor: 0, cost: { wood: 6, silk: 3, iron: 2 }, buy: true, price: 96, craftLevel: 140, buyLevel: 30, reqLevel: 32, statsSet: true, stats: { strength: 11 } },
    'steel-greatsword': { name: 'Steel Greatsword', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'greatsword', armor: 0, cost: { iron: 6, silver: 2, wood: 2, silk: 1 }, buy: true, price: 130, craftLevel: 165, buyLevel: 34, reqLevel: 36, statsSet: true, stats: { strength: 12 } },
    'silver-dagger': { name: 'Silver Dagger', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'dagger', armor: 0, cost: { silver: 4, silk: 2 }, buy: true, price: 150, craftLevel: 180, buyLevel: 36, reqLevel: 38, statsSet: true, stats: { strength: 11 } },
    'mithril-axe': { name: 'Mithril Axe', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'axe', armor: 0, cost: { mithril: 4, wood: 2, silk: 3 }, buy: true, price: 210, craftLevel: 210, buyLevel: 42, reqLevel: 44, statsSet: true, stats: { strength: 14 } },
    'siege-crossbow': { name: 'Siege Crossbow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'crossbow', armor: 0, cost: { mithril: 3, wood: 6, silk: 4 }, buy: true, price: 240, craftLevel: 230, buyLevel: 46, reqLevel: 48, statsSet: true, stats: { strength: 15 } },
    'mithril-spear': { name: 'Mithril Spear', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'spear', armor: 0, cost: { mithril: 5, wood: 2, silk: 3 }, buy: true, price: 260, craftLevel: 245, buyLevel: 48, reqLevel: 50, statsSet: true, stats: { strength: 16 } },
    'wyrm-longbow': { name: 'Wyrm Longbow', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'longbow', magic: true, armor: 0, cost: { wood: 8, silk: 6, thorium: 2, ruby: 1 }, buy: true, price: 340, craftLevel: 275, buyLevel: 52, reqLevel: 54, statsSet: true, stats: { strength: 18 } },
    'thorium-hammer': { name: 'Thorium Hammer', set: 'weapon', slot: 'weapon', kind: 'weapon', weapon: 'hammer', armor: 0, cost: { thorium: 6, wood: 2, silk: 4 }, buy: true, price: 360, craftLevel: 290, buyLevel: 54, reqLevel: 56, statsSet: true, stats: { strength: 18 } },
    'silkbound-staff': { name: 'Silkbound Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', armor: 0, cost: { wood: 4, silk: 4, quartz: 1 }, buy: true, price: 80, craftLevel: 100, buyLevel: 18, reqLevel: 20, statsSet: true, stats: { intellect: 7 } },
    'jade-wand': { name: 'Jade Wand', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'wand', armor: 0, cost: { wood: 2, silk: 2, jade: 1 }, buy: true, price: 110, craftLevel: 145, buyLevel: 28, reqLevel: 30, statsSet: true, stats: { intellect: 9 } },
    'ruby-scepter': { name: 'Ruby Scepter', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'wand', magic: true, armor: 0, cost: { silver: 2, silk: 3, ruby: 2 }, buy: true, price: 220, craftLevel: 215, buyLevel: 42, reqLevel: 44, statsSet: true, stats: { intellect: 13 } },
    'sapphire-staff': { name: 'Sapphire Staff', set: 'magic', slot: 'weapon', kind: 'weapon', weapon: 'staff', magic: true, armor: 0, cost: { wood: 6, silk: 5, sapphire: 2 }, buy: true, price: 300, craftLevel: 255, buyLevel: 50, reqLevel: 52, statsSet: true, stats: { intellect: 16 } },
    'diamond-focus': { name: 'Diamond Focus', set: 'magic', slot: 'offhand', kind: 'armor', style: 'cloth', magic: true, armor: 4, cost: { wood: 2, silk: 4, diamond: 1 }, buy: true, price: 380, craftLevel: 295, buyLevel: 56, reqLevel: 58, statsSet: true, stats: { intellect: 18 } }
};

const CRAFT_SETS = {
    cloth: { name: 'Clothworking', cost: 12, rarity: 1, text: 'Buttons, thread, and bolts, then cloth armor. Higher patterns need rarer metal and silk.' },
    leather: { name: 'Leatherworking', cost: 20, rarity: 2, text: 'Strips, buckles, and laces, then leather armor. Higher patterns need rarer metal.' },
    plate: { name: 'Armorsmithing', cost: 30, rarity: 3, text: 'Sheets, rivets, and straps, then plate. Higher patterns need rarer ore.' },
    weapon: { name: 'Weaponsmithing', cost: 16, rarity: 1, text: 'One-handed swords, shields, and two-handed swords. A two-handed sword hits harder and needs both hands. Higher patterns need rarer ore and wood.' },
    magic: { name: 'Spellforging', cost: 28, rarity: 4, text: 'Focuses and bindings, then enchanted gear. Higher patterns need rarer gems.' },
    alchemy: { name: 'Alchemy', cost: 18, rarity: 2, text: 'Vials and extracts, then potions. Higher recipes need rarer gems.' },
    explosive: { name: 'Explosives', cost: 22, rarity: 2, text: 'A bomb needs a case, powder, and a trigger. Cases start from copper. Triggers start from a gem and iron. Higher bombs need rarer ore and gems.' }
};

const SHOP_GOODS = [
    { id: 'health', name: 'Health potions', kind: 'health', itemName: 'Health potion', amount: 18, qty: 5, cost: 20 },
    { id: 'mana', name: 'Mana potions', kind: 'mana', itemName: 'Mana potion', amount: 14, qty: 5, cost: 20 },
    { id: 'greater-health', name: 'Greater health potions', kind: 'health', itemName: 'Greater health potion', amount: 40, qty: 3, cost: 55 },
    { id: 'greater-mana', name: 'Greater mana potions', kind: 'mana', itemName: 'Greater mana potion', amount: 32, qty: 3, cost: 55 },
    { id: 'rations', name: 'Field rations', kind: 'health', itemName: 'Field rations', amount: 10, qty: 8, cost: 28 },
    { id: 'linen-sack', name: 'Linen sack', kind: 'bag', bag: 'linen-sack', itemName: 'Linen Sack', qty: 1, cost: 45 }
];

const MAX_CRAFT_SKILLS = 2;
const CRAFT_CAP = 300;
const CRAFT_TIERS = [75, 150, 225];
const APPRENTICE_LEVEL = {
    'cloth-hat': 1, 'cloth-gloves': 1, 'cloth-shoes': 15, 'cloth-pants': 30, 'cloth-robe': 50,
    'leather-cap': 1, 'leather-gloves': 10, 'leather-boots': 20, 'leather-pants': 35, 'leather-jerkin': 55,
    'plate-helm': 5, 'plate-gauntlets': 15, 'plate-sabatons': 25, 'plate-greaves': 40, 'plate-breastplate': 55,
    'iron-sword': 1, 'oak-staff': 25, 'yew-bow': 10, 'oak-wand': 25,
    'rune-blade': 15, 'arcane-staff': 40,
    'minor-health': 1, 'minor-mana': 15,
    'rough-bomb': 1, 'bitter-flask': 20, 'distraction': 8
};

for (const [id, recipe] of Object.entries(RECIPES)) {
    recipe.tier = recipe.tier || 0;
    if (!recipe.craftLevel) {
        if (recipe.loot) {
            const greater = /greater|heavy/i.test(recipe.name);
            recipe.tier = greater ? 150 : 75;
            recipe.craftLevel = greater ? 160 : 85;
        } else recipe.craftLevel = APPRENTICE_LEVEL[id] || 1;
    }
    const tier = recipe.tier || 0;
    if (recipe.buy && !recipe.buyLevel) {
        const skill = recipe.craftLevel || 1;
        recipe.buyLevel = skill >= 250 ? 48 : skill >= 200 ? 36 : skill >= 140 ? 24 : skill >= 80 ? 12 : 1;
    }
    if (!recipe.buy && tier) {
        if (recipe.set === 'cloth') recipe.cost = { ...recipe.cost, silk: Math.max(recipe.cost.silk || 0, tier === 75 ? 2 : tier === 150 ? 4 : 6) };
        if (tier >= 75 && recipe.set !== 'alchemy' && recipe.set !== 'cloth') {
            const typed = tier === 75 ? 'iron' : tier === 150 ? 'silver' : 'mithril';
            const oreQty = tier === 75 ? 2 : tier === 150 ? 4 : 6;
            if (recipe.set === 'plate' || recipe.set === 'weapon' || recipe.set === 'explosive' || recipe.cost.ore) {
                recipe.cost = { ...recipe.cost, [typed]: Math.max(recipe.cost[typed] || 0, oreQty) };
            }
        }
        if (tier >= 75 && recipe.set !== 'alchemy' && recipe.set !== 'explosive' && recipe.set !== 'plate') {
            const silkQty = tier === 75 ? 2 : tier === 150 ? 4 : 6;
            if (recipe.set === 'leather' || recipe.set === 'weapon' || recipe.set === 'magic') {
                recipe.cost = { ...recipe.cost, silk: Math.max(recipe.cost.silk || 0, silkQty) };
            }
        }
        if (tier >= 150 && recipe.set !== 'alchemy' && recipe.set !== 'explosive' && recipe.set !== 'cloth') {
            recipe.cost = { ...recipe.cost, gem: Math.max(recipe.cost.gem || 0, tier === 150 ? 1 : 2) };
        }
        if (tier === 225 && (recipe.set === 'alchemy' || recipe.set === 'explosive')) {
            recipe.cost = { ...recipe.cost, gem: Math.max(recipe.cost.gem || 0, 2) };
        }
    }
    if (recipe.cost && recipe.cost.ore) {
        const skill = recipe.craftLevel || 1;
        const grade = tier >= 225 || skill >= 200 ? 'thorium' : tier >= 150 || skill >= 140 ? 'silver' : tier >= 75 || skill >= 50 ? 'iron' : skill >= 25 ? 'tin' : 'copper';
        const next = { ...recipe.cost, [grade]: (recipe.cost[grade] || 0) + recipe.cost.ore };
        delete next.ore;
        recipe.cost = next;
    }
}

function xpToNextCraft(level) {
    return Math.max(1, Math.round((6 + level * 2) * 0.25));
}

function craftXpGain(craftLevel, skill) {
    if (skill >= CRAFT_CAP) return 0;
    const over = skill - craftLevel;
    if (over >= 40) return 0;
    const base = Math.max(1, Math.ceil(craftLevel / 10));
    if (over <= 0) return base;
    return Math.max(1, Math.ceil(base * (40 - over) / 40));
}

const MATERIAL_NAMES = {
    cloth: 'Cloth', leather: 'Leather', ore: 'Ore', gem: 'Gem', wood: 'Wood', stone: 'Stone', herb: 'Herb', powder: 'Powder', silk: 'Silk',
    copper: 'Copper Ore', tin: 'Tin Ore', iron: 'Iron Ore', silver: 'Silver Ore', mithril: 'Mithril Ore', thorium: 'Thorium Ore',
    malachite: 'Malachite', quartz: 'Quartz', jade: 'Jade', ruby: 'Ruby', sapphire: 'Sapphire', diamond: 'Diamond'
};

const ORE_FINDS = [['copper', 46], ['tin', 32], ['iron', 24], ['silver', 6], ['mithril', 2], ['thorium', 1]];
const GEM_FINDS = [['malachite', 26], ['quartz', 20], ['jade', 14], ['ruby', 8], ['sapphire', 5], ['diamond', 2]];

function weightedFind(table) {
    const total = table.reduce((sum, row) => sum + row[1], 0);
    let roll = Math.random() * total;
    for (const row of table) {
        roll -= row[1];
        if (roll <= 0) return row[0];
    }
    return table[table.length - 1][0];
}

function splitNote(table, found) {
    return table.map(([kind]) => found[kind] ? found[kind] + ' ' + (MATERIAL_NAMES[kind] || kind) : '').filter(Boolean).join(', ');
}

function splitRock(player, count) {
    if (!player.materials) player.materials = blankMaterials();
    const have = player.materials.stone || 0;
    if (have < 1) return { error: 'Need 1 stone' };
    let n = count === 'all' ? have : Math.max(1, Math.round(Number(count) || 1));
    n = Math.min(have, n);
    player.materials.stone -= n;
    const found = {};
    const gems = {};
    for (let i = 0; i < n; i++) {
        const ore = weightedFind(ORE_FINDS);
        player.materials[ore] = (player.materials[ore] || 0) + 1;
        found[ore] = (found[ore] || 0) + 1;
        if (Math.random() < 0.05) {
            const gem = weightedFind(GEM_FINDS);
            player.materials[gem] = (player.materials[gem] || 0) + 1;
            gems[gem] = (gems[gem] || 0) + 1;
        }
    }
    savePlayer(player);
    let note = 'Split ' + n + ' stone: ' + splitNote(ORE_FINDS, found) + '.';
    const gemText = splitNote(GEM_FINDS, gems);
    if (gemText) note += ' Gem: ' + gemText + '.';
    return { note };
}

function lootRecipeIds() {
    return Object.keys(RECIPES).filter(id => RECIPES[id].loot && !RECIPES[id].epic);
}

function statsForRecipe(recipe) {
    if (recipe && recipe.statsSet) {
        return { stats: cleanStats(recipe.stats), reqLevel: Math.max(1, Math.round(Number(recipe.reqLevel) || 1)) };
    }
    return craftedStats(recipe);
}

function rewardFromCatalog(quest) {
    if (quest.rewardKind === 'bag') {
        const named = Object.entries(BAGS).find(([, bag]) => bag.name === quest.rewardName);
        return makeBag(named ? named[0] : 'linen-sack');
    }
    const name = quest.rewardName || quest.rewardKind;
    const found = Object.values(RECIPES).find(recipe => recipe.name === name && (!quest.rewardKind || recipe.kind === quest.rewardKind));
    if (!found) return { kind: quest.rewardKind, name, qty: quest.rewardQty || 1 };
    const made = statsForRecipe(found);
    return {
        kind: found.kind,
        name: found.name,
        qty: quest.rewardQty || 1,
        armor: found.armor || 0,
        weapon: found.weapon || '',
        slot: found.slot || '',
        style: found.style || '',
        magic: !!found.magic,
        amount: found.amount || 0,
        icon: found.icon || defaultIconName(found),
        stats: made.stats,
        reqLevel: made.reqLevel
    };
}

function publicCraft() {
    const recipes = {};
    for (const [id, recipe] of Object.entries(RECIPES)) {
        const made = statsForRecipe(recipe);
        recipes[id] = {
            name: recipe.name,
            set: recipe.set,
            slot: recipe.slot,
            kind: recipe.kind,
            style: recipe.style || '',
            armor: recipe.armor || 0,
            weapon: recipe.weapon || '',
            magic: !!recipe.magic,
            cost: recipe.cost,
            loot: !!recipe.loot,
            buy: !!recipe.buy,
            price: recipe.price || 0,
            yield: recipe.yield || null,
            part: !!recipe.part,
            tier: recipe.tier || 0,
            craftLevel: recipe.craftLevel || 1,
            buyLevel: recipe.buyLevel || 0,
            icon: recipe.icon || defaultIconName(recipe),
            stats: made.stats,
            reqLevel: made.reqLevel
        };
    }
    return {
        sets: CRAFT_SETS,
        recipes,
        shop: SHOP_GOODS.map(row => ({
            id: row.id,
            name: row.name,
            kind: row.kind,
            amount: row.amount || 0,
            qty: row.qty || 1,
            cost: row.cost
        }))
    };
}

function emptyEquipment() {
    const gear = {};
    for (const slot of EQUIP_SLOTS) gear[slot] = null;
    return gear;
}

function loadCharacter(prof) {
    prof.legacyArmor = prof.legacyArmor || 0;
    if (!prof.equipment) {
        prof.equipment = emptyEquipment();
        const old = prof.armor || 0;
        if (old > 0) {
            prof.equipment.chest = { kind: 'armor', slot: 'chest', name: 'Salvaged Armor', qty: 1, armor: old, amount: 0, weapon: '' };
            prof.legacyArmor = 0;
        } else {
            prof.legacyArmor = 0;
        }
    } else {
        const next = emptyEquipment();
        for (const slot of EQUIP_SLOTS) next[slot] = prof.equipment[slot] ? copySlot(prof.equipment[slot]) : null;
        prof.equipment = next;
    }
    if (!CLASS_KITS[prof.class]) prof.class = null;
    if (!CLASS_KITS[prof.look]) prof.look = prof.class || '';
    prof.trained = Array.isArray(prof.trained) ? prof.trained.filter(id => SPELLS[id]) : [];
    const rawRanks = prof.spellRanks && typeof prof.spellRanks === 'object' ? { ...prof.spellRanks } : {};
    if (prof.talents && typeof prof.talents === 'object') {
        for (const [id, rank] of Object.entries(prof.talents)) {
            const node = TREE[id];
            if (!node || !node.spell || node.class !== prof.class) continue;
            const maxRank = (SPELLS[node.spell] && SPELLS[node.spell].maxRank) || 1;
            const value = Math.max(0, Math.min(maxRank, Math.round(Number(rank) || 0)));
            if (!value) continue;
            if (!prof.trained.includes(node.spell)) prof.trained.push(node.spell);
            rawRanks[node.spell] = Math.max(Number(rawRanks[node.spell]) || 0, value);
        }
    }
    const talents = {};
    if (prof.talents && typeof prof.talents === 'object') {
        for (const [id, rank] of Object.entries(prof.talents)) {
            const def = TALENTS[id];
            if (!def) continue;
            talents[id] = Math.max(0, Math.min(def.max, Number(rank) || 0));
        }
    }
    prof.talents = talents;
    const ranks = {};
    for (const id of prof.trained) {
        const maxRank = (SPELLS[id] && SPELLS[id].maxRank) || 1;
        ranks[id] = Math.max(1, Math.min(maxRank, Number(rawRanks[id]) || 1));
    }
    prof.spellRanks = ranks;
    prof.specials = (Array.isArray(prof.specials) ? prof.specials : []).filter(id => SPECIALS[id] && SPECIALS[id].class === prof.class);
    const seen = new Set();
    prof.recipes = (Array.isArray(prof.recipes) ? prof.recipes : []).filter(id => {
        if (!RECIPES[id] || seen.has(id)) return false;
        seen.add(id);
        return true;
    });
    if (!prof.craftSkill || typeof prof.craftSkill !== 'object') prof.craftSkill = {};
    const skills = {};
    for (const setId of learnedCraftSets({ recipes: prof.recipes })) {
        const cur = prof.craftSkill[setId] || {};
        const level = Math.max(1, Math.min(CRAFT_CAP, Math.round(Number(cur.level) || 1)));
        const tiers = [0];
        for (const tier of Array.isArray(cur.tiers) ? cur.tiers : []) {
            const value = Number(tier);
            if (CRAFT_TIERS.includes(value) && !tiers.includes(value)) tiers.push(value);
        }
        skills[setId] = { level, xp: Math.max(0, Math.round(Number(cur.xp) || 0)), tiers };
    }
    prof.craftSkill = skills;
    prof.horse = !!prof.horse;
    prof.pvp = !!prof.pvp;
    for (const [setId, skill] of Object.entries(skills)) {
        for (const tier of skill.tiers) {
            for (const id of Object.keys(RECIPES)) {
                const recipe = RECIPES[id];
                if (recipe.set !== setId || (recipe.tier || 0) !== tier || recipe.loot || seen.has(id)) continue;
                prof.recipes.push(id);
                seen.add(id);
            }
        }
    }
    loadQuests(prof);
}

function armorValue(player) {
    let total = ranksIn(player, ['toughness', 'thick-hide', 'defiance', 'stonehide']);
    let worn = false;
    for (const slot of EQUIP_SLOTS) {
        if (slot === 'weapon') continue;
        const piece = player.equipment && player.equipment[slot];
        if (!piece) continue;
        worn = true;
        total += piece.armor || 0;
    }
    if (!worn) total += player.legacyArmor || 0;
    return total;
}

function ensureRogueKit(player) {
    if (!player || player.class !== 'rogue') return;
    if (!Array.isArray(player.trained)) player.trained = ['stab'];
    if (!player.trained.includes('stab')) player.trained.unshift('stab');
    if (!player.spellRanks) player.spellRanks = {};
    const fresh = !player.trained.includes('stealth');
    if (fresh) {
        player.trained.push('stealth');
        player.spellRanks.stealth = 1;
    }
    const worn = player.equipment && player.equipment.weapon;
    if (worn && worn.name === 'Worn Dagger' && worn.weapon === 'sword') worn.weapon = 'dagger';
    if (fresh && Array.isArray(player.actionbar)) {
        const has = player.actionbar.some(row => Array.isArray(row) && row.includes('stealth'));
        if (!has) {
            let placed = false;
            for (const row of player.actionbar) {
                if (!Array.isArray(row)) continue;
                const index = row.indexOf(null);
                if (index >= 0) {
                    row[index] = 'stealth';
                    placed = true;
                    break;
                }
            }
            if (!placed && Array.isArray(player.actionbar[0])) player.actionbar[0][1] = 'stealth';
        }
    }
}

function ensureDistractionRecipe(player) {
    if (!player || !Array.isArray(player.recipes) || player.recipes.includes('distraction')) return;
    const knows = player.recipes.some(id => {
        const recipe = RECIPES[id];
        return recipe && recipe.set === 'explosive' && !recipe.loot && !recipe.buy && !(recipe.tier > 0);
    });
    if (knows) player.recipes.push('distraction');
}

function refreshDerived(player) {
    ensureRogueKit(player);
    ensureDistractionRecipe(player);
    player.stats = totalStats(player);
    player.armor = armorValue(player);
    const nextHp = maxHpFor(player.level) + player.stats.stamina * 4 + ranksIn(player, ['stalwart', 'last-stand', 'endure', 'soul-link']) * 4;
    const nextMana = maxManaFor(player) + player.stats.intellect * 2;
    const wasFull = !player.maxHp || player.hp >= player.maxHp;
    player.maxHp = nextHp;
    if (wasFull || player.hp > nextHp) player.hp = nextHp;
    if (player.mana > nextMana) player.mana = nextMana;
    player.maxMana = nextMana;
}

function pointsEarned(level) {
    const lv = level || 1;
    if (lv < 5) return 0;
    return 1 + Math.floor((lv - 5) / 2);
}

function talentPoints(player) {
    return Math.max(0, pointsEarned(player.level) - ranksSpent(player));
}

function ranksSpent(player) {
    if (!player.class || !CLASS_KITS[player.class]) return 0;
    const free = new Set(CLASS_KITS[player.class].trained);
    let spent = 0;
    for (const [id, node] of Object.entries(TREE)) {
        if (node.class !== player.class) continue;
        const rank = nodeRank(player, id);
        if (!rank) continue;
        if (node.spell && free.has(node.spell)) spent += Math.max(0, rank - 1);
        else spent += rank;
    }
    return spent;
}

function nodeRank(player, id) {
    const node = TREE[id];
    if (!node) return 0;
    if (node.spell) return player.trained.includes(node.spell) ? ((player.spellRanks && player.spellRanks[node.spell]) || 1) : 0;
    return talentRank(player, id);
}

function nodeMax(id) {
    const node = TREE[id];
    if (!node) return 1;
    if (node.spell) return (SPELLS[node.spell] && SPELLS[node.spell].maxRank) || 1;
    return node.max || 1;
}

function knownSpells(player) {
    if (!player.class) return ['sword', 'power-strike', 'staff', 'arcane-bolt', 'mend', 'gather'];
    const known = ['gather'];
    for (const id of player.trained) {
        const spell = SPELLS[id];
        if (!spell || spell.class !== player.class) continue;
        known.push(id);
    }
    return known;
}

function publicCharacter(player) {
    return {
        class: player.class,
        look: player.look || player.class || '',
        equipment: player.equipment,
        trained: player.trained,
        talents: player.talents,
        spellRanks: player.spellRanks || {},
        recipes: player.recipes || [],
        horse: !!player.horse,
        pvp: !!player.pvp,
        talentResetCost: talentResetCost(player.level || 1),
        innMealCost: innMealCost(player.level || 1),
        craft: publicCraft(),
        craftSkill: player.craftSkill || {},
        points: talentPoints(player),
        known: knownSpells(player),
        specials: player.specials || [],
        specialsDef: Object.entries(SPECIALS).map(([id, spec]) => ({ id, class: spec.class, level: spec.level, cost: spec.cost, name: spec.name, text: spec.text })),
        spells: SPELLS,
        tree: TREE,
        talentsDef: TALENTS,
        stats: player.stats || totalStats(player)
    };
}

const MATERIAL_KINDS = ['wood', 'stone', 'cloth', 'leather', 'ore', 'copper', 'tin', 'iron', 'silver', 'mithril', 'thorium', 'gem', 'malachite', 'quartz', 'jade', 'ruby', 'sapphire', 'diamond', 'herb', 'powder', 'silk'];

function blankMaterials() {
    const mats = { wood: 0, stone: 0, cloth: 0, leather: 0, ore: 0, copper: 0, tin: 0, iron: 0, silver: 0, mithril: 0, thorium: 0, gem: 0, malachite: 0, quartz: 0, jade: 0, ruby: 0, sapphire: 0, diamond: 0, herb: 0, powder: 0, silk: 0 };
    for (const kind of MATERIAL_KINDS) if (mats[kind] == null) mats[kind] = 0;
    return mats;
}

const ORE_GRADE = [
    { level: 225, ore: 'thorium', gem: 'diamond' },
    { level: 200, ore: 'mithril', gem: 'sapphire' },
    { level: 140, ore: 'silver', gem: 'ruby' },
    { level: 50, ore: 'iron', gem: 'jade' },
    { level: 25, ore: 'tin', gem: 'quartz' },
    { level: 0, ore: 'copper', gem: 'gem' }
];
const ORE_NAME = { copper: 'Copper', tin: 'Tin', iron: 'Iron', silver: 'Silver', mithril: 'Mithril', thorium: 'Thorium' };
const GEM_NAME = { gem: 'Gem', malachite: 'Malachite', quartz: 'Quartz', jade: 'Jade', ruby: 'Ruby', sapphire: 'Sapphire', diamond: 'Diamond' };
const ORE_QTY = { copper: 1, tin: 2, iron: 2, silver: 3, mithril: 3, thorium: 4 };
const GEM_QTY = { gem: 1, malachite: 1, quartz: 1, jade: 1, ruby: 1, sapphire: 2, diamond: 2 };

function gradeLevel(recipe) {
    const skill = recipe.craftLevel || 1;
    const tier = recipe.tier || 0;
    return Math.max(skill, tier >= 225 ? 225 : tier >= 150 ? 140 : tier >= 75 ? 75 : 0);
}

function oreGemGrade(recipe) {
    const level = gradeLevel(recipe);
    return ORE_GRADE.find(row => level >= row.level) || ORE_GRADE[ORE_GRADE.length - 1];
}

function clothGrade(recipe) {
    const level = gradeLevel(recipe);
    if (level >= 220) return 'arcane';
    if (level >= 140) return 'rune';
    if (level >= 40) return 'silk';
    return 'linen';
}

function hideGrade(recipe) {
    const level = gradeLevel(recipe);
    if (level >= 200) return 'hardened';
    if (level >= 140) return 'thick';
    if (level >= 50) return 'cured';
    return 'raw';
}

function woodGrade(recipe) {
    const level = gradeLevel(recipe);
    if (level >= 160) return 'ironwood';
    if (level >= 40) return 'yew';
    return 'ash';
}

function partTier(level) {
    if (level >= 225) return 225;
    if (level >= 150) return 150;
    if (level >= 75) return 75;
    return 0;
}

function definePart(id, spec) {
    if (RECIPES[id] && RECIPES[id].part) return id;
    const level = spec.craftLevel || 1;
    RECIPES[id] = {
        name: spec.name,
        set: spec.set,
        kind: 'part',
        part: true,
        yield: { [id]: 1 },
        cost: spec.cost,
        tier: spec.tier != null ? spec.tier : partTier(level),
        craftLevel: level,
        icon: spec.icon || 'ore'
    };
    return id;
}

function installCraftParts() {
    for (const [id, recipe] of Object.entries(RECIPES)) {
        if (!recipe || recipe.part) continue;
        if (recipe.tier == null) recipe.tier = 0;
        if (!recipe.craftLevel) {
            if (recipe.loot) {
                const greater = /greater|heavy/i.test(recipe.name || '');
                recipe.tier = recipe.tier || (greater ? 150 : 75);
                recipe.craftLevel = greater ? 160 : 85;
            } else recipe.craftLevel = APPRENTICE_LEVEL[id] || 1;
        }
    }
    const partIds = [];
    const track = (id) => {
        if (!partIds.includes(id)) partIds.push(id);
        return id;
    };
    const gradeOf = (recipe) => oreGemGrade(recipe);
    const triggerMetal = (gem) => {
        if (gem === 'diamond') return ['thorium', 2];
        if (gem === 'sapphire') return ['mithril', 2];
        if (gem === 'ruby') return ['silver', 1];
        return ['iron', 1];
    };

    for (const row of ORE_GRADE) {
        const ore = row.ore;
        const qty = ORE_QTY[ore];
        const level = row.level || 1;
        track(definePart('part-explosive-case-' + ore, {
            name: ORE_NAME[ore] + ' Case', set: 'explosive', icon: 'bomb', craftLevel: level,
            cost: { [ore]: qty }
        }));
        track(definePart('part-cloth-buttons-' + ore, {
            name: ORE_NAME[ore] + ' Buttons', set: 'cloth', icon: 'ore', craftLevel: level,
            cost: { [ore]: Math.max(1, qty - (ore === 'copper' ? 0 : 1)) }
        }));
        track(definePart('part-leather-buckle-' + ore, {
            name: ORE_NAME[ore] + ' Buckle', set: 'leather', icon: 'ore', craftLevel: level,
            cost: { [ore]: Math.max(1, qty - 1) }
        }));
        track(definePart('part-plate-sheet-' + ore, {
            name: ORE_NAME[ore] + ' Sheet', set: 'plate', icon: 'ore', craftLevel: level,
            cost: { [ore]: qty + 1, stone: ore === 'copper' || ore === 'tin' ? 1 : 2 }
        }));
        track(definePart('part-plate-rivets-' + ore, {
            name: ORE_NAME[ore] + ' Rivets', set: 'plate', icon: 'ore', craftLevel: level,
            cost: { [ore]: Math.max(1, Math.ceil(qty / 2)) }
        }));
        track(definePart('part-weapon-blade-' + ore, {
            name: ORE_NAME[ore] + ' Blade', set: 'weapon', icon: 'sword', craftLevel: level,
            cost: { [ore]: qty + 1 }
        }));
        track(definePart('part-weapon-fitting-' + ore, {
            name: ORE_NAME[ore] + ' Fitting', set: 'weapon', icon: 'ore', craftLevel: level,
            cost: { [ore]: Math.max(1, Math.ceil(qty / 2)) }
        }));
        track(definePart('part-magic-core-' + ore, {
            name: ORE_NAME[ore] + ' Core', set: 'magic', icon: 'ore', craftLevel: level,
            cost: { [ore]: qty }
        }));
    }

    const triggerGems = ['gem', 'quartz', 'jade', 'ruby', 'sapphire', 'diamond'];
    const triggerLevel = { gem: 1, quartz: 25, jade: 75, ruby: 140, sapphire: 200, diamond: 225 };
    for (const gem of triggerGems) {
        const [metal, metalQty] = triggerMetal(gem);
        const level = triggerLevel[gem];
        track(definePart('part-explosive-trigger-' + gem, {
            name: (gem === 'gem' ? 'Iron' : GEM_NAME[gem]) + ' Trigger',
            set: 'explosive', icon: 'gem', craftLevel: level,
            cost: { [gem]: GEM_QTY[gem] || 1, [metal]: metalQty }
        }));
        const vialCost = { stone: level >= 200 ? 3 : level >= 75 ? 2 : 1 };
        if (gem !== 'gem') vialCost[gem] = GEM_QTY[gem] || 1;
        if (level < 75) vialCost.herb = 1;
        track(definePart('part-explosive-vial-' + gem, {
            name: (gem === 'gem' ? 'Stone' : GEM_NAME[gem]) + ' Vial',
            set: 'explosive', icon: 'stone', craftLevel: level, cost: vialCost
        }));
        track(definePart('part-magic-focus-' + gem, {
            name: GEM_NAME[gem] + ' Focus', set: 'magic', icon: 'gem', craftLevel: level,
            cost: { [gem]: (GEM_QTY[gem] || 1) + (level >= 200 ? 1 : 0) }
        }));
        if (gem !== 'gem') {
            track(definePart('part-alchemy-catalyst-' + gem, {
                name: GEM_NAME[gem] + ' Catalyst', set: 'alchemy', icon: 'gem', craftLevel: level,
                cost: { [gem]: GEM_QTY[gem] || 1, powder: level >= 200 ? 2 : 1 }
            }));
        }
    }

    const clothParts = {
        linen: { level: 1, bolt: { cloth: 2 }, thread: { cloth: 1 } },
        silk: { level: 40, bolt: { silk: 2, cloth: 1 }, thread: { silk: 1 } },
        rune: { level: 140, bolt: { silk: 4, cloth: 2 }, thread: { silk: 2 } },
        arcane: { level: 220, bolt: { silk: 6, sapphire: 1 }, thread: { silk: 3, sapphire: 1 } }
    };
    const clothLabel = { linen: 'Linen', silk: 'Silk', rune: 'Rune', arcane: 'Arcane' };
    for (const [grade, spec] of Object.entries(clothParts)) {
        track(definePart('part-cloth-bolt-' + grade, {
            name: clothLabel[grade] + ' Bolt', set: 'cloth', icon: 'cloth', craftLevel: spec.level, cost: spec.bolt
        }));
        track(definePart('part-cloth-thread-' + grade, {
            name: clothLabel[grade] + ' Thread', set: 'cloth', icon: 'cloth', craftLevel: spec.level, cost: spec.thread
        }));
        track(definePart('part-weapon-string-' + grade, {
            name: clothLabel[grade] + ' String', set: 'weapon', icon: 'cloth', craftLevel: spec.level, cost: spec.thread
        }));
        track(definePart('part-magic-binding-' + grade, {
            name: clothLabel[grade] + ' Binding', set: 'magic', icon: 'cloth', craftLevel: spec.level, cost: spec.thread
        }));
    }

    const hides = {
        raw: { level: 1, cost: { leather: 2 } },
        cured: { level: 50, cost: { leather: 3 } },
        thick: { level: 140, cost: { leather: 5 } },
        hardened: { level: 200, cost: { leather: 6, ruby: 1 } }
    };
    const hideLabel = { raw: 'Raw', cured: 'Cured', thick: 'Thick', hardened: 'Hardened' };
    for (const [grade, spec] of Object.entries(hides)) {
        track(definePart('part-leather-strip-' + grade, {
            name: hideLabel[grade] + ' Strip', set: 'leather', icon: 'leather', craftLevel: spec.level, cost: spec.cost
        }));
    }
    track(definePart('part-leather-laces-raw', { name: 'Raw Laces', set: 'leather', icon: 'leather', craftLevel: 1, cost: { leather: 1 } }));
    track(definePart('part-leather-laces-silk', { name: 'Silk Laces', set: 'leather', icon: 'leather', craftLevel: 75, cost: { leather: 1, silk: 1 } }));
    track(definePart('part-leather-laces-rune', { name: 'Rune Laces', set: 'leather', icon: 'leather', craftLevel: 160, cost: { silk: 2, ruby: 1 } }));
    track(definePart('part-plate-straps-leather', { name: 'Leather Straps', set: 'plate', icon: 'leather', craftLevel: 1, cost: { leather: 1 } }));
    track(definePart('part-plate-straps-silk', { name: 'Silk Straps', set: 'plate', icon: 'leather', craftLevel: 140, cost: { leather: 2, silk: 1 } }));
    track(definePart('part-plate-straps-rune', { name: 'Rune Straps', set: 'plate', icon: 'leather', craftLevel: 220, cost: { leather: 2, silk: 2, ruby: 1 } }));

    const woods = {
        ash: { level: 1, haft: { wood: 1 }, stave: { wood: 2 }, shaft: { wood: 2 } },
        yew: { level: 40, haft: { wood: 2 }, stave: { wood: 4 }, shaft: { wood: 3, silk: 1 } },
        ironwood: { level: 160, haft: { wood: 4, silk: 1 }, stave: { wood: 6, silk: 2 }, shaft: { wood: 5, silk: 2 } }
    };
    const woodLabel = { ash: 'Ash', yew: 'Yew', ironwood: 'Ironwood' };
    for (const [grade, spec] of Object.entries(woods)) {
        track(definePart('part-weapon-haft-' + grade, { name: woodLabel[grade] + ' Haft', set: 'weapon', icon: 'wood', craftLevel: spec.level, cost: spec.haft }));
        track(definePart('part-weapon-stave-' + grade, { name: woodLabel[grade] + ' Stave', set: 'weapon', icon: 'wood', craftLevel: spec.level, cost: spec.stave }));
        track(definePart('part-weapon-shaft-' + grade, { name: woodLabel[grade] + ' Shaft', set: 'weapon', icon: 'wood', craftLevel: spec.level, cost: spec.shaft }));
        track(definePart('part-magic-shaft-' + grade, { name: woodLabel[grade] + ' Shaft', set: 'magic', icon: 'wood', craftLevel: spec.level, cost: spec.shaft }));
    }

    const extracts = {
        minor: { level: 1, cost: { herb: 2 } },
        lesser: { level: 20, cost: { herb: 3 } },
        strong: { level: 75, cost: { herb: 4, powder: 1 } },
        ruby: { level: 140, cost: { herb: 6, powder: 2 } },
        sapphire: { level: 200, cost: { herb: 8, powder: 2, sapphire: 1 } },
        diamond: { level: 225, cost: { herb: 10, powder: 3, diamond: 1 } }
    };
    const extractName = { minor: 'Minor Extract', lesser: 'Lesser Extract', strong: 'Strong Extract', ruby: 'Ruby Extract', sapphire: 'Sapphire Extract', diamond: 'Diamond Extract' };
    for (const [grade, spec] of Object.entries(extracts)) {
        track(definePart('part-alchemy-extract-' + grade, {
            name: extractName[grade], set: 'alchemy', icon: 'herb', craftLevel: spec.level, cost: spec.cost
        }));
        const vialCost = { stone: spec.level >= 200 ? 2 : 1 };
        if (grade === 'ruby' || grade === 'sapphire' || grade === 'diamond') vialCost[grade] = 1;
        else if (grade === 'strong') vialCost.jade = 1;
        else if (grade === 'lesser') vialCost.quartz = 1;
        track(definePart('part-alchemy-vial-' + grade, {
            name: (grade === 'minor' ? 'Stone' : grade === 'lesser' ? 'Quartz' : grade === 'strong' ? 'Jade' : GEM_NAME[grade]) + ' Vial',
            set: 'alchemy', icon: 'stone', craftLevel: spec.level, cost: vialCost
        }));
    }

    const sumRaw = (raw, keys) => keys.reduce((sum, key) => sum + (Number(raw[key]) || 0), 0);

    for (const recipe of Object.values(RECIPES)) {
        if (!recipe || recipe.part || recipe.usesParts) continue;
        if (recipe.kind === 'gem' && recipe.yield) continue;
        const raw = recipe.rawCost || { ...(recipe.cost || {}) };
        recipe.rawCost = raw;
        const grade = gradeOf(recipe);
        const cloth = clothGrade(recipe);
        const hide = hideGrade(recipe);
        const wood = woodGrade(recipe);
        const set = recipe.set;
        let cost = null;
        if (set === 'explosive') {
            const powder = Math.max(1, Number(raw.powder) || 1);
            const gem = grade.gem === 'gem' ? 'gem' : grade.gem;
            if (recipe.kind === 'lure') {
                cost = { ['part-explosive-case-' + grade.ore]: 1, powder };
            } else if (/flask/i.test(recipe.name || '')) {
                cost = { ['part-explosive-vial-' + gem]: 1, powder, ['part-explosive-trigger-' + gem]: 1 };
            } else {
                cost = { ['part-explosive-case-' + grade.ore]: 1, powder, ['part-explosive-trigger-' + gem]: 1 };
            }
        } else if (set === 'cloth') {
            const bulk = sumRaw(raw, ['cloth', 'silk']) >= 10 ? 2 : 1;
            cost = {
                ['part-cloth-bolt-' + cloth]: bulk,
                ['part-cloth-buttons-' + grade.ore]: 1,
                ['part-cloth-thread-' + cloth]: 1
            };
        } else if (set === 'leather') {
            const bulk = (Number(raw.leather) || 0) >= 8 ? 2 : 1;
            const laces = gradeLevel(recipe) >= 160 ? 'rune' : gradeLevel(recipe) >= 75 ? 'silk' : 'raw';
            cost = {
                ['part-leather-strip-' + hide]: bulk,
                ['part-leather-buckle-' + grade.ore]: 1,
                ['part-leather-laces-' + laces]: 1
            };
        } else if (set === 'plate') {
            const bulk = sumRaw(raw, ['copper', 'tin', 'iron', 'silver', 'mithril', 'thorium', 'ore']) >= 8 ? 2 : 1;
            const straps = gradeLevel(recipe) >= 220 ? 'rune' : gradeLevel(recipe) >= 140 ? 'silk' : 'leather';
            cost = {
                ['part-plate-sheet-' + grade.ore]: bulk,
                ['part-plate-rivets-' + grade.ore]: 1,
                ['part-plate-straps-' + straps]: 1
            };
        } else if (set === 'weapon' || set === 'magic') {
            const family = weaponFamily(recipe.weapon);
            const shield = recipe.slot === 'offhand' && recipe.style === 'plate';
            const caster = !shield && (family === 'staff' || family === 'wand' || recipe.slot === 'offhand' || recipe.slot === 'neck' || !recipe.weapon);
            const bow = family === 'bow';
            const gem = grade.gem === 'gem' ? 'gem' : grade.gem;
            if (set === 'magic') {
                const gemCount = gradeLevel(recipe) >= 200 ? 2 : 1;
                if (bow || caster) {
                    cost = {
                        ['part-magic-shaft-' + wood]: 1,
                        ['part-magic-focus-' + gem]: gemCount,
                        ['part-magic-binding-' + cloth]: 1
                    };
                } else {
                    cost = {
                        ['part-magic-core-' + grade.ore]: 1,
                        ['part-magic-focus-' + gem]: 1,
                        ['part-magic-binding-' + cloth]: 1
                    };
                }
            } else if (bow) {
                cost = {
                    ['part-weapon-stave-' + wood]: 1,
                    ['part-weapon-string-' + cloth]: 1,
                    ['part-weapon-fitting-' + grade.ore]: 1
                };
            } else if (caster) {
                cost = {
                    ['part-weapon-shaft-' + wood]: 1,
                    ['part-magic-focus-' + gem]: 1,
                    ['part-weapon-fitting-' + grade.ore]: 1
                };
                const focus = definePart('part-weapon-focus-' + gem, {
                    name: GEM_NAME[gem] + ' Focus', set: 'weapon', icon: 'gem', craftLevel: triggerLevel[gem] || 1,
                    cost: { [gem]: GEM_QTY[gem] || 1 }
                });
                track(focus);
                delete cost['part-magic-focus-' + gem];
                cost[focus] = gradeLevel(recipe) >= 200 ? 2 : 1;
            } else {
                cost = {
                    ['part-weapon-blade-' + grade.ore]: 1,
                    ['part-weapon-haft-' + wood]: 1,
                    ['part-weapon-fitting-' + grade.ore]: 1
                };
            }
        } else if (set === 'alchemy') {
            const level = gradeLevel(recipe);
            const extract = level >= 225 ? 'diamond' : level >= 200 ? 'sapphire' : level >= 140 ? 'ruby' : level >= 75 ? 'strong' : level >= 20 ? 'lesser' : 'minor';
            cost = {
                ['part-alchemy-vial-' + extract]: 1,
                ['part-alchemy-extract-' + extract]: (Number(raw.herb) || 0) >= 10 ? 2 : 1
            };
            if (level >= 140) cost['part-alchemy-catalyst-' + (extract === 'strong' ? 'jade' : extract)] = 1;
        }
        if (!cost) continue;
        recipe.cost = cost;
        recipe.usesParts = true;
    }

    for (const id of partIds) {
        const recipe = RECIPES[id];
        if (!recipe) continue;
        MATERIAL_NAMES[id] = recipe.name;
        if (!MATERIAL_KINDS.includes(id)) MATERIAL_KINDS.push(id);
    }
}

installCraftParts();

function coinCount(player) {
    return player.coins || 0;
}

function spendCoins(player, amount) {
    if (amount <= 0) return true;
    if (coinCount(player) < amount) return false;
    player.coins -= amount;
    return true;
}

const HORSE_COST = 120;

function buyHorse(player) {
    if (player.horse) return 'You already have a horse';
    if (!spendCoins(player, HORSE_COST)) return 'Not enough coins';
    player.horse = true;
    savePlayer(player);
    return null;
}

function acceptMount(player, want) {
    player.mounted = !!want && !!player.horse && !player.ghost && !player.dungeonId && !waterAt(player.x, player.z);
}

function knockRider(player) {
    if (!player || !player.mounted) return;
    player.mounted = false;
    broadcastSeen(player, { type: 'update', ...publicPlayer(player.persistentId, player) });
}

function countKind(player, kind) {
    if (kind === 'coins') return player.coins || 0;
    if (MATERIAL_KINDS.includes(kind)) return (player.materials && player.materials[kind]) || 0;
    return player.slots.reduce((sum, slot) => sum + (slot && slot.kind === kind ? slot.qty : 0), 0);
}

function takeKind(player, kind, amount) {
    if (countKind(player, kind) < amount) return false;
    if (kind === 'coins') return spendCoins(player, amount);
    if (MATERIAL_KINDS.includes(kind)) {
        player.materials[kind] -= amount;
        return true;
    }
    let left = amount;
    for (let i = 0; i < player.slots.length && left > 0; i++) {
        const slot = player.slots[i];
        if (!slot || slot.kind !== kind) continue;
        const take = Math.min(slot.qty, left);
        slot.qty -= take;
        left -= take;
        if (slot.qty <= 0) player.slots[i] = null;
    }
    return true;
}

function learnedCraftSets(player) {
    const sets = new Set();
    for (const id of player.recipes || []) {
        const recipe = RECIPES[id];
        if (recipe) sets.add(recipe.set);
    }
    return sets;
}

function craftRoom(player, setId) {
    const sets = learnedCraftSets(player);
    if (sets.has(setId)) return null;
    if (sets.size >= MAX_CRAFT_SKILLS) return 'You can only learn 2 crafting skills';
    return null;
}

function learnSet(player, setId) {
    const set = CRAFT_SETS[setId];
    if (!set) return 'Unknown set';
    const blocked = craftRoom(player, setId);
    if (blocked) return blocked;
    const ids = Object.keys(RECIPES).filter(id => RECIPES[id].set === setId && !RECIPES[id].loot && !RECIPES[id].buy && !(RECIPES[id].tier > 0));
    if (ids.every(id => player.recipes.includes(id))) return 'Already learned';
    if (!spendCoins(player, set.cost)) return 'Not enough coins';
    for (const id of ids) if (!player.recipes.includes(id)) player.recipes.push(id);
    if (!player.craftSkill) player.craftSkill = {};
    if (!player.craftSkill[setId]) player.craftSkill[setId] = { level: 1, xp: 0, tiers: [0] };
    savePlayer(player);
    return null;
}

function buyPattern(player, id) {
    const recipe = RECIPES[id];
    if (!recipe || !recipe.buy) return 'Not for sale';
    if (player.recipes.includes(id)) return 'Already known';
    const skill = player.craftSkill && player.craftSkill[recipe.set];
    if (!skill) return 'Learn ' + ((CRAFT_SETS[recipe.set] && CRAFT_SETS[recipe.set].name) || 'that skill') + ' first';
    if (skill.level < (recipe.craftLevel || 1)) return 'Requires crafting level ' + recipe.craftLevel;
    if ((player.level || 1) < (recipe.buyLevel || 1)) return 'Requires level ' + (recipe.buyLevel || 1);
    if (!spendCoins(player, recipe.price || 0)) return 'Not enough coins';
    player.recipes.push(id);
    savePlayer(player);
    return null;
}

function buySupply(player, id) {
    const good = SHOP_GOODS.find(row => row.id === id);
    if (!good) return 'Not for sale';
    if (!spendCoins(player, good.cost)) return 'Not enough coins';
    const item = good.kind === 'bag'
        ? makeBag(good.bag || 'linen-sack')
        : { kind: good.kind, name: good.itemName, qty: good.qty, amount: good.amount };
    const leftover = addToSlots(player, item);
    const left = leftover ? leftover.qty : 0;
    const want = good.qty || 1;
    if (left >= want) {
        player.coins += good.cost;
        return 'Bag full';
    }
    if (left > 0) player.coins += Math.round(good.cost * left / want);
    savePlayer(player);
    return null;
}

function learnPattern(player, index) {
    player.craftNote = '';
    const slot = player.slots[index];
    if (!slot || slot.kind !== 'recipe') return 'Not a pattern';
    const recipe = RECIPES[slot.recipe];
    if (!recipe) return 'Unknown pattern';
    const blocked = craftRoom(player, recipe.set);
    if (blocked) return blocked;
    if (!learnedCraftSets(player).has(recipe.set) && !nearRole(player, 'shop')) return 'Learn new skills from a shop assistant';
    if (player.recipes.includes(slot.recipe)) return 'Already known';
    player.recipes.push(slot.recipe);
    slot.qty -= 1;
    if (slot.qty <= 0) player.slots[index] = null;
    const tier = recipe.tier || 0;
    const skill = player.craftSkill && player.craftSkill[recipe.set];
    if (tier > 0 && (!skill || !(skill.tiers || []).includes(tier))) {
        player.craftNote = 'Pattern learned. A trainer teaches tier ' + tier;
    }
    savePlayer(player);
    return null;
}

function craftedStats(recipe) {
    if (!recipe || (recipe.kind !== 'armor' && recipe.kind !== 'weapon')) return { stats: {}, reqLevel: 1 };
    const intellect = recipe.style === 'cloth' || recipe.weapon === 'staff' || recipe.weapon === 'wand';
    let amount = recipe.kind === 'weapon' ? 2 : Math.max(1, recipe.armor || 1);
    if (recipe.magic) amount += 2;
    if (recipe.loot) amount += 1;
    if (recipe.tier === 75) amount += 2;
    if (recipe.tier === 150) amount += 4;
    if (recipe.tier === 225) amount += 6;
    const stats = { [intellect ? 'intellect' : 'strength']: amount };
    if (recipe.style === 'plate' || recipe.set === 'plate') stats.stamina = Math.max(1, Math.ceil(amount / 2));
    else if (recipe.loot || (recipe.armor || 0) >= 3) stats.stamina = 1;
    let reqLevel = 1;
    if (recipe.style === 'plate' || recipe.set === 'plate') reqLevel = 6;
    if (recipe.loot) reqLevel = 8;
    if (recipe.tier === 75) reqLevel = Math.max(reqLevel, 8);
    if (recipe.tier === 150) reqLevel = Math.max(reqLevel, 14);
    if (recipe.tier === 225) reqLevel = Math.max(reqLevel, 20);
    return { stats, reqLevel };
}

function learnTier(player, setId) {
    const set = CRAFT_SETS[setId];
    const skill = player.craftSkill && player.craftSkill[setId];
    if (!set || !skill) return 'Learn the skill from a shop assistant first';
    const have = new Set(skill.tiers || [0]);
    const next = CRAFT_TIERS.find(tier => !have.has(tier));
    if (!next) return 'All tiers trained';
    if (skill.level < next) return 'Requires crafting level ' + next;
    const ids = Object.keys(RECIPES).filter(id => RECIPES[id].set === setId && RECIPES[id].tier === next && !RECIPES[id].loot && !RECIPES[id].buy);
    if (!ids.length) return 'Nothing to teach';
    for (const id of ids) if (!player.recipes.includes(id)) player.recipes.push(id);
    skill.tiers.push(next);
    savePlayer(player);
    return null;
}

function ensureCraftSkill(player, setId) {
    if (!CRAFT_SETS[setId]) return null;
    if (!player.craftSkill || typeof player.craftSkill !== 'object') player.craftSkill = {};
    if (!player.craftSkill[setId]) player.craftSkill[setId] = { level: 1, xp: 0, tiers: [0] };
    return player.craftSkill[setId];
}

function grantCraftXp(player, recipe) {
    const skill = ensureCraftSkill(player, recipe.set);
    if (!skill) return '';
    const gain = craftXpGain(recipe.craftLevel || 1, skill.level);
    if (!gain) return 'No skill gain';
    skill.xp += gain;
    let raised = 0;
    while (skill.level < CRAFT_CAP && skill.xp >= xpToNextCraft(skill.level)) {
        skill.xp -= xpToNextCraft(skill.level);
        skill.level += 1;
        raised += 1;
    }
    if (skill.level >= CRAFT_CAP) skill.xp = 0;
    const name = (CRAFT_SETS[recipe.set] && CRAFT_SETS[recipe.set].name) || 'Craft';
    if (raised) return name + ' is now level ' + skill.level;
    return name + ' +' + gain;
}

function craftCount(player, recipe) {
    let count = Infinity;
    for (const [kind, qty] of Object.entries(recipe.cost || {})) {
        if (qty <= 0) continue;
        count = Math.min(count, Math.floor(countKind(player, kind) / qty));
    }
    return Number.isFinite(count) ? Math.max(0, count) : 0;
}

function craftStatus(player) {
    const job = player.crafting;
    if (!job) return null;
    const recipe = RECIPES[job.recipe];
    return {
        recipe: job.recipe,
        name: recipe ? recipe.name : 'Item',
        made: job.made,
        total: job.total,
        set: recipe ? recipe.set : '',
        ms: 3000,
        until: job.nextAt
    };
}

function startCraft(player, id, count) {
    if (player.crafting) return 'Already crafting';
    const recipe = RECIPES[id];
    if (!recipe) return 'Unknown recipe';
    if (!player.recipes.includes(id)) return 'Recipe not learned';
    const skill = ensureCraftSkill(player, recipe.set) || { level: 1, xp: 0, tiers: [0] };
    const tier = recipe.tier || 0;
    if (!(skill.tiers || [0]).includes(tier)) return 'Train tier ' + tier + ' at a trainer';
    if (skill.level < Math.max(tier, (recipe.buy || recipe.part) ? (recipe.craftLevel || 1) : 0)) return 'Requires crafting level ' + Math.max(tier, (recipe.buy || recipe.part) ? (recipe.craftLevel || 1) : tier);
    const can = craftCount(player, recipe);
    if (can < 1) {
        const [kind, qty] = Object.entries(recipe.cost || {})[0] || ['materials', 1];
        return 'Need ' + qty + ' ' + (MATERIAL_NAMES[kind] || kind);
    }
    const asked = count === 'all' ? can : Math.max(1, Math.min(200, Math.round(Number(count) || 1)));
    const total = Math.min(can, asked);
    player.crafting = { recipe: id, left: total, made: 0, total, nextAt: Date.now() + 3000 };
    return null;
}

function tickCrafting(now) {
    for (const player of players.values()) {
        const job = player.crafting;
        if (!job || now < job.nextAt) continue;
        const recipe = RECIPES[job.recipe];
        const error = craftItem(player, job.recipe);
        if (error) {
            const made = job.made;
            const name = recipe ? recipe.name : 'item';
            player.crafting = null;
            player.craftNote = '';
            send(player.ws, {
                type: 'character',
                ok: false,
                reason: made ? 'Crafted ' + made + ' ' + name + '. ' + error : error,
                craft: null,
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            continue;
        }
        job.made += 1;
        job.left -= 1;
        if (job.left <= 0) {
            const name = recipe ? recipe.name : 'item';
            const note = 'Crafted ' + job.made + ' ' + name + (player.craftNote ? ' · ' + player.craftNote : '');
            player.craftNote = '';
            player.crafting = null;
            send(player.ws, {
                type: 'character',
                ok: true,
                note,
                craft: null,
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
        } else {
            job.nextAt = now + 3000;
            player.craftNote = '';
            send(player.ws, {
                type: 'character',
                ok: true,
                quiet: true,
                craft: craftStatus(player),
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
        }
    }
}

function craftItem(player, id) {
    const recipe = RECIPES[id];
    if (!recipe) return 'Unknown recipe';
    if (!player.recipes.includes(id)) return 'Recipe not learned';
    const skill = ensureCraftSkill(player, recipe.set) || { level: 1, xp: 0, tiers: [0] };
    const tier = recipe.tier || 0;
    if (!(skill.tiers || [0]).includes(tier)) return 'Train tier ' + tier + ' at a trainer';
    if (skill.level < Math.max(tier, (recipe.buy || recipe.part) ? (recipe.craftLevel || 1) : 0)) return 'Requires crafting level ' + Math.max(tier, (recipe.buy || recipe.part) ? (recipe.craftLevel || 1) : tier);
    for (const [kind, qty] of Object.entries(recipe.cost)) {
        if (countKind(player, kind) < qty) return 'Need ' + qty + ' ' + (MATERIAL_NAMES[kind] || kind);
    }
    for (const [kind, qty] of Object.entries(recipe.cost)) takeKind(player, kind, qty);
    if (recipe.kind === 'bag') {
        const bag = makeBag(recipe.bag || id);
        const rest = addToSlots(player, bag);
        if (rest) {
            for (const [kind, qty] of Object.entries(recipe.cost)) {
                addToSlots(player, { kind, name: MATERIAL_NAMES[kind] || kind, qty });
            }
            return 'Inventory full';
        }
        player.craftNote = grantCraftXp(player, recipe);
        savePlayer(player);
        return null;
    }
    if (recipe.yield) {
        for (const [kind, qty] of Object.entries(recipe.yield)) {
            addToSlots(player, { kind, name: MATERIAL_NAMES[kind] || kind, qty });
        }
        player.craftNote = grantCraftXp(player, recipe);
        savePlayer(player);
        return null;
    }
    const made = statsForRecipe(recipe);
    const rest = addToSlots(player, {
        kind: recipe.kind,
        name: recipe.name,
        qty: 1,
        armor: recipe.armor || 0,
        weapon: recipe.weapon || '',
        slot: recipe.slot || '',
        style: recipe.style || '',
        magic: !!recipe.magic,
        amount: recipe.amount || 0,
        icon: recipe.icon || defaultIconName(recipe),
        stats: made.stats,
        reqLevel: made.reqLevel
    });
    if (rest) {
        for (const [kind, qty] of Object.entries(recipe.cost)) {
            addToSlots(player, { kind, name: MATERIAL_NAMES[kind] || kind, qty });
        }
        return 'Inventory full';
    }
    player.craftNote = grantCraftXp(player, recipe);
    savePlayer(player);
    return null;
}

function chooseClass(player, className) {
    if (player.class) return 'Class already chosen';
    const kit = CLASS_KITS[className];
    if (!kit) return 'Unknown class';
    player.class = className;
    player.look = player.look || className;
    player.trained = kit.trained.slice();
    player.talents = {};
    player.spellRanks = {};
    for (const id of player.trained) player.spellRanks[id] = 1;
    player.actionbar = defaultActionBar(className);
    player.equipment.weapon = copySlot(kit.weapon);
    refreshDerived(player);
    savePlayer(player);
    return null;
}

function trainSpell(player, id) {
    return spendNode(player, id);
}

function spendNode(player, id) {
    const node = TREE[id];
    if (!player.class) return 'Choose a class first';
    if (!node || node.class !== player.class) return 'Not for your class';
    const rank = nodeRank(player, id);
    const max = nodeMax(id);
    if (rank >= max) return 'Max rank';
    if (talentPoints(player) < 1) return 'No talent points';
    if (node.requires) {
        const parent = TREE[node.requires];
        if (!parent || nodeRank(player, node.requires) < 1) {
            const name = parent && parent.spell ? SPELLS[parent.spell].name : (parent && parent.name) || 'the previous talent';
            return 'Requires 1 point in ' + name;
        }
    }
    const before = talentPoints(player);
    if (node.spell) {
        if (!player.spellRanks) player.spellRanks = {};
        if (!player.trained.includes(node.spell)) player.trained.push(node.spell);
        player.spellRanks[node.spell] = rank + 1;
        if (player.talents) delete player.talents[id];
    } else {
        player.talents[id] = rank + 1;
    }
    if (before - talentPoints(player) !== 1) {
        if (node.spell) {
            if (rank <= 0) {
                player.trained = player.trained.filter(spell => spell !== node.spell);
                delete player.spellRanks[node.spell];
            } else player.spellRanks[node.spell] = rank;
        } else if (rank <= 0) delete player.talents[id];
        else player.talents[id] = rank;
        return 'Could not spend that point';
    }
    refreshDerived(player);
    savePlayer(player);
    return null;
}

function resetTalents(player) {
    if (!player.class || !CLASS_KITS[player.class]) return 'Choose a class first';
    if (ranksSpent(player) <= 0) return 'Nothing to reset';
    const cost = talentResetCost(player.level || 1);
    if (!spendCoins(player, cost)) return 'Not enough coins (' + cost + ')';
    const kit = CLASS_KITS[player.class];
    player.trained = kit.trained.slice();
    player.talents = {};
    player.spellRanks = {};
    for (const id of player.trained) player.spellRanks[id] = 1;
    player.actionbar = sanitizeActionBar(player.actionbar, player);
    refreshDerived(player);
    savePlayer(player);
    return null;
}

function buyInnMeal(player) {
    if (player.ghost) return 'You are a ghost';
    if (!nearRole(player, 'inn')) return 'See an innkeeper';
    const cost = innMealCost(player.level || 1);
    if (!spendCoins(player, cost)) return 'Not enough coins (' + cost + ')';
    player.hp = player.maxHp;
    player.mana = player.maxMana;
    player.absorb = 0;
    player.absorbUntil = 0;
    savePlayer(player);
    return null;
}

function hurtPlayer(victim, amount, attackerId, now) {
    let damage = Math.max(0, Math.round(amount));
    let absorbed = 0;
    if ((victim.absorbUntil || 0) > now && victim.absorb > 0) {
        absorbed = Math.min(victim.absorb, damage);
        victim.absorb -= absorbed;
        damage -= absorbed;
    }
    if (damage > 0) {
        victim.hp = Math.max(0, victim.hp - damage);
        knockRider(victim);
    }
    dropStealth(victim, 'You are seen');
    enterCombat(victim, now);
    send(victim.ws, { type: 'hurt', damage, absorbed, attackerId: attackerId || '', attacker: 0, ...statsOf(victim) });
    broadcastSeen(victim, { type: 'update', ...publicPlayer(victim.persistentId, victim) });
    if (victim.hp <= 0) becomeGhost(victim, now);
    return { damage, absorbed };
}

function spendTalent(player, id) {
    return spendNode(player, id);
}

function openBagSlots(player, alsoFree) {
    normalizeSlots(player);
    let open = 0;
    player.slots.forEach((slot, index) => {
        if (!slot || index === alsoFree) open += 1;
    });
    return open;
}

function equipItem(player, equipSlot, bagIndex) {
    if (!EQUIP_SLOTS.includes(equipSlot)) return 'Bad slot';
    const item = player.slots[bagIndex];
    if (!item) return 'Empty slot';
    const fits = item.kind === 'weapon' ? 'weapon' : (item.slot || 'chest');
    if (item.kind !== 'weapon' && item.kind !== 'armor') return 'Cannot equip that';
    if ((item.reqLevel || 1) > (player.level || 1)) return 'Requires level ' + (item.reqLevel || 1);
    if (!player.class) return 'Choose a class first';
    const twoHand = isTwoHandSword(item);
    const plateFighter = player.class === 'warrior' || player.class === 'paladin';
    const rogueBlade = player.class === 'rogue' && !twoHand && (item.weapon === 'dagger' || item.weapon === 'sword');
    const fighterSword = plateFighter && item.kind === 'weapon' && (item.weapon === 'sword' || item.weapon === 'greatsword');
    if (twoHand && !plateFighter) return 'Only a warrior or paladin can wield a two-handed sword';
    if (twoHand && equipSlot !== 'weapon') return 'A two-handed sword needs both hands';
    if (item.kind === 'weapon' && rogueBlade && (equipSlot === 'weapon' || equipSlot === 'offhand')) {
        /* a rogue may wear a one-handed sword or a dagger in either hand */
    } else if (fighterSword && equipSlot === 'weapon') {
        /* a warrior or paladin may wear a one-handed sword, or a two-handed sword */
    } else {
        if (fits !== equipSlot) return 'Does not fit';
        if (item.kind === 'weapon' && item.weapon !== CLASS_KITS[player.class].weapon.weapon) return 'Wrong class';
    }
    if (item.kind === 'armor' && item.slot !== 'neck' && item.slot !== 'cloak') {
        const need = classArmor(player.class);
        if (item.style && need && item.style !== need) {
            const who = player.class.charAt(0).toUpperCase() + player.class.slice(1);
            return who + 's wear ' + need;
        }
    }
    if (item.slot === 'offhand' && item.style === 'plate' && isTwoHandSword(player.equipment.weapon)) return 'A two-handed sword needs both hands';
    const worn = player.equipment[equipSlot];
    const off = twoHand ? player.equipment.offhand : null;
    const stow = (worn ? 1 : 0) + (off ? 1 : 0);
    const freeing = (item.qty || 1) <= 1 ? bagIndex : -1;
    if (stow > openBagSlots(player, freeing)) return 'Inventory full';
    const piece = copySlot(item);
    piece.qty = 1;
    piece.worn = true;
    item.qty -= 1;
    if (item.qty <= 0) player.slots[bagIndex] = null;
    const restoreBag = () => {
        if (player.slots[bagIndex]) player.slots[bagIndex].qty += 1;
        else player.slots[bagIndex] = copySlot(piece);
    };
    if (off) {
        const rest = addToSlots(player, off);
        if (rest) {
            restoreBag();
            return 'Inventory full';
        }
    }
    if (worn) {
        const rest = addToSlots(player, worn);
        if (rest) {
            if (off) {
                const index = player.slots.findIndex(slot => slot && slot.name === off.name && slot.kind === off.kind && (slot.weapon || '') === (off.weapon || '') && (slot.slot || '') === (off.slot || ''));
                if (index >= 0) player.slots[index] = null;
            }
            restoreBag();
            return 'Inventory full';
        }
    }
    if (off) player.equipment.offhand = null;
    player.equipment[equipSlot] = piece;
    refreshDerived(player);
    savePlayer(player);
    return null;
}

function unequipItem(player, equipSlot) {
    if (!EQUIP_SLOTS.includes(equipSlot)) return 'Bad slot';
    const worn = player.equipment[equipSlot];
    if (!worn) return 'Nothing equipped';
    const rest = addToSlots(player, worn);
    if (rest) return 'Inventory full';
    player.equipment[equipSlot] = null;
    refreshDerived(player);
    savePlayer(player);
    return null;
}

function equipBag(player, index) {
    normalizeBags(player);
    normalizeSlots(player);
    const item = player.slots[index];
    if (!item || item.kind !== 'bag') return 'That is not a bag';
    const pocket = player.bags.findIndex(bag => !bag);
    if (pocket < 0) return 'Bag slots are full';
    player.bags[pocket] = { kind: 'bag', name: item.name, qty: 1, slots: item.slots || 4, bag: item.bag || '', worn: true, named: !!item.named };
    item.qty -= 1;
    if (item.qty <= 0) player.slots[index] = null;
    normalizeSlots(player);
    savePlayer(player);
    return null;
}

function unequipBag(player, pocket) {
    normalizeBags(player);
    const bag = player.bags[pocket];
    if (!bag) return 'Empty bag slot';
    const nextCap = slotCapacity(player) - bag.slots;
    let occupied = 0;
    let high = -1;
    player.slots.forEach((slot, index) => {
        if (!slot) return;
        occupied += 1;
        high = index;
    });
    if (occupied + 1 > nextCap || high >= nextCap) return 'Empty some slots first';
    const leftover = addToSlots(player, bag);
    if (leftover) return 'Inventory full';
    player.bags[pocket] = null;
    while (player.slots.length > slotCapacity(player) && !player.slots[player.slots.length - 1]) player.slots.pop();
    savePlayer(player);
    return null;
}

function moveItem(player, from, to) {
    normalizeSlots(player);
    from = Math.round(Number(from));
    to = Math.round(Number(to));
    if (!Number.isInteger(from) || !Number.isInteger(to)) return 'Bad slot';
    if (from < 0 || to < 0 || from >= player.slots.length || to >= player.slots.length || from === to) return null;
    const source = player.slots[from];
    if (!source) return null;
    const target = player.slots[to];
    if (target && sameStack(source, target)) {
        const room = stackLimit(target) - (target.qty || 0);
        if (room > 0) {
            const take = Math.min(room, source.qty || 1);
            target.qty += take;
            source.qty -= take;
            if (source.qty <= 0) player.slots[from] = null;
            savePlayer(player);
            return null;
        }
    }
    player.slots[from] = target || null;
    player.slots[to] = source;
    savePlayer(player);
    return null;
}

function nearBanker(player) {
    return CIVILIANS.find(civ => civ.role === 'bank' && Math.hypot(civ.x - player.x, civ.z - player.z) <= 3.6) || null;
}

function bankStore(player, index) {
    if (!nearBanker(player)) return 'The bank is only in the main settlement';
    normalizeSlots(player);
    normalizeBank(player);
    const item = player.slots[index];
    if (!item) return 'Empty slot';
    if (item.kind === 'quest') return 'Quest items stay with you';
    const hole = player.bank.findIndex(slot => !slot);
    if (hole < 0) return 'The vault is full';
    player.bank[hole] = copySlot(item);
    player.slots[index] = null;
    savePlayer(player);
    return null;
}

function bankTake(player, index) {
    if (!nearBanker(player)) return 'The bank is only in the main settlement';
    normalizeBank(player);
    const item = player.bank[index];
    if (!item) return 'Empty vault slot';
    const leftover = addToSlots(player, item);
    if (leftover) return 'Inventory full';
    player.bank[index] = null;
    savePlayer(player);
    return null;
}

const BAG_POCKETS = 4;
const BANK_SLOTS = 24;
const BAGS = {
    'linen-sack': { name: 'Linen Sack', slots: 4 },
    'traveler-pack': { name: 'Traveler Pack', slots: 6 },
    'deep-pack': { name: 'Deep Pack', slots: 8 },
    'grand-pack': { name: 'Grand Pack', slots: 10 }
};

function makeBag(id) {
    const key = BAGS[id] ? id : 'linen-sack';
    const def = BAGS[key];
    return { kind: 'bag', name: def.name, qty: 1, slots: def.slots, bag: key };
}

function normalizeBags(player) {
    const raw = Array.isArray(player.bags) ? player.bags : [];
    player.bags = raw.slice(0, BAG_POCKETS).map(bag => {
        if (!bag || bag.kind !== 'bag') return null;
        const slots = Math.max(1, Math.min(12, Math.round(Number(bag.slots) || 4)));
        return { kind: 'bag', name: String(bag.name || 'Bag').slice(0, 24), qty: 1, slots, bag: String(bag.bag || '').slice(0, 24) };
    });
    while (player.bags.length < BAG_POCKETS) player.bags.push(null);
}

function normalizeBank(player) {
    const raw = Array.isArray(player.bank) ? player.bank : [];
    player.bank = raw.slice(0, BANK_SLOTS).map(slot => copySlot(slot));
    while (player.bank.length < BANK_SLOTS) player.bank.push(null);
}

function bagBonus(player) {
    normalizeBags(player);
    return player.bags.reduce((sum, bag) => sum + (bag ? bag.slots : 0), 0);
}

const BASE_SLOTS = 16;

function stackLimit(item) {
    if (item.kind === 'coins') return 99;
    if (item.kind === 'bag') return 1;
    if (item.kind === 'wood' || item.kind === 'stone' || item.kind === 'cloth' || item.kind === 'leather' || item.kind === 'ore') return 20;
    if (item.kind === 'junk' || item.kind === 'gem' || item.kind === 'recipe' || item.kind === 'quest') return 10;
    if (item.kind === 'health' || item.kind === 'mana' || item.kind === 'armor' || item.kind === 'bomb' || item.kind === 'lure') return 5;
    return 1;
}

function sameStack(a, b) {
    if (!a || !b || a.kind !== b.kind || a.name !== b.name) return false;
    if ((a.amount || 0) !== (b.amount || 0) || (a.armor || 0) !== (b.armor || 0)) return false;
    if ((a.slot || '') !== (b.slot || '') || (a.weapon || '') !== (b.weapon || '')) return false;
    if ((a.reqLevel || 1) !== (b.reqLevel || 1)) return false;
    if (String(a.icon || '') !== String(b.icon || '')) return false;
    if (!!a.worn !== !!b.worn || !!a.named !== !!b.named) return false;
    const as = a.stats || {};
    const bs = b.stats || {};
    return (as.strength || 0) === (bs.strength || 0) && (as.stamina || 0) === (bs.stamina || 0) && (as.intellect || 0) === (bs.intellect || 0);
}

function slotCapacity(player) {
    return BASE_SLOTS + (player.bagSlots || 0) + bagBonus(player);
}

function normalizeSlots(player) {
    if (!Array.isArray(player.slots)) player.slots = [];
    const cap = slotCapacity(player);
    while (player.slots.length < cap) player.slots.push(null);
    while (player.slots.length > cap && !player.slots[player.slots.length - 1]) player.slots.pop();
}

function expandBag(player, extra) {
    player.bagSlots = (player.bagSlots || 0) + extra;
    normalizeSlots(player);
}

function addToSlots(player, source) {
    if (!player.materials) player.materials = blankMaterials();
    if (source.kind === 'ore') source = Object.assign({}, source, { kind: 'copper', name: MATERIAL_NAMES.copper });
    if (source.kind === 'coins') {
        player.coins = (player.coins || 0) + (source.qty || 1);
        return null;
    }
    if (MATERIAL_KINDS.includes(source.kind)) {
        player.materials[source.kind] = (player.materials[source.kind] || 0) + (source.qty || 1);
        return null;
    }
    normalizeSlots(player);
    let qty = source.qty || 1;
    const limit = stackLimit(source);
    for (const slot of player.slots) {
        if (!sameStack(slot, source) || slot.qty >= limit) continue;
        const take = Math.min(limit - slot.qty, qty);
        slot.qty += take;
        qty -= take;
        if (qty <= 0) return null;
    }
    for (let i = 0; i < player.slots.length; i++) {
        if (player.slots[i]) continue;
        const take = Math.min(limit, qty);
        player.slots[i] = {
            kind: source.kind,
            name: source.name,
            qty: take,
            amount: source.amount || 0,
            armor: source.armor || 0,
            weapon: source.weapon || '',
            slot: source.slot || '',
            style: source.style || '',
            magic: !!source.magic,
            recipe: source.recipe || '',
            epic: !!source.epic,
            icon: source.icon ? String(source.icon).slice(0, 32) : '',
            stats: cleanStats(source.stats),
            reqLevel: Math.max(1, Math.round(Number(source.reqLevel) || 1)),
            slots: Math.max(0, Math.round(Number(source.slots) || 0)),
            bag: source.bag ? String(source.bag).slice(0, 24) : '',
            worn: !!source.worn,
            named: !!source.named
        };
        qty -= take;
        if (qty <= 0) return null;
    }
    return { kind: source.kind, name: source.name, qty, amount: source.amount || 0, armor: source.armor || 0, weapon: source.weapon || '', slot: source.slot || '', style: source.style || '', magic: !!source.magic, recipe: source.recipe || '', epic: !!source.epic, icon: source.icon ? String(source.icon).slice(0, 32) : '', stats: cleanStats(source.stats), reqLevel: Math.max(1, Math.round(Number(source.reqLevel) || 1)), slots: Math.max(0, Math.round(Number(source.slots) || 0)), bag: source.bag ? String(source.bag).slice(0, 24) : '', worn: !!source.worn, named: !!source.named };
}

function copySlot(slot) {
    if (!slot) return null;
    return { kind: slot.kind, name: slot.name, qty: slot.qty || 1, amount: slot.amount || 0, armor: slot.armor || 0, weapon: slot.weapon || '', slot: slot.slot || '', style: slot.style || '', magic: !!slot.magic, recipe: slot.recipe || '', epic: !!slot.epic, icon: slot.icon ? String(slot.icon).slice(0, 32) : '', stats: cleanStats(slot.stats), reqLevel: Math.max(1, Math.round(Number(slot.reqLevel) || 1)), slots: Math.max(0, Math.round(Number(slot.slots) || 0)), bag: slot.bag ? String(slot.bag).slice(0, 24) : '', worn: !!slot.worn, named: !!slot.named };
}

function absorbWallet(player) {
    player.coins = Math.max(0, Number(player.coins) || 0);
    const materials = blankMaterials();
    const raw = player.materials || {};
    for (const kind of MATERIAL_KINDS) materials[kind] = Math.max(0, Number(raw[kind]) || 0);
    materials.copper += Math.max(0, Number(raw.ore) || 0);
    materials.ore = 0;
    player.materials = materials;
    if (!Array.isArray(player.slots)) player.slots = [];
    for (let i = 0; i < player.slots.length; i++) {
        const slot = player.slots[i];
        if (!slot) continue;
        if (slot.kind === 'coins') player.coins += slot.qty || 0;
        else if (slot.kind === 'ore') materials.copper += slot.qty || 0;
        else if (MATERIAL_KINDS.includes(slot.kind)) materials[slot.kind] += slot.qty || 0;
        else continue;
        player.slots[i] = null;
    }
    player.slots = player.slots.filter(Boolean);
    while (player.slots.length > slotCapacity(player)) expandBag(player, 4);
    normalizeSlots(player);
    normalizeBags(player);
    normalizeBank(player);
}

function loadInventory(prof) {
    const player = {
        bagSlots: prof.bagSlots || 0,
        bags: Array.isArray(prof.bags) ? prof.bags.map(copySlot) : [],
        bank: Array.isArray(prof.bank) ? prof.bank.map(copySlot) : [],
        slots: Array.isArray(prof.slots) ? prof.slots.map(copySlot) : [],
        coins: prof.coins || 0,
        materials: prof.materials || blankMaterials()
    };
    if (!Array.isArray(prof.slots)) {
        player.materials.wood += prof.wood || 0;
        player.materials.stone += prof.stone || 0;
        if (prof.junk) player.slots.push({ kind: 'junk', name: 'Junk', qty: prof.junk });
        for (const amount of prof.healthPotions || []) player.slots.push({ kind: 'health', name: 'Health potion', qty: 1, amount });
        for (const amount of prof.manaPotions || []) player.slots.push({ kind: 'mana', name: 'Mana potion', qty: 1, amount });
    }
    absorbWallet(player);
    prof.slots = player.slots;
    prof.bagSlots = player.bagSlots;
    prof.bags = player.bags;
    prof.bank = player.bank;
    prof.coins = player.coins;
    prof.materials = player.materials;
    prof.wood = 0;
    prof.stone = 0;
    prof.junk = 0;
    prof.healthPotions = [];
    prof.manaPotions = [];
}

function inventoryOf(player) {
    normalizeBank(player);
    return {
        slots: player.slots,
        capacity: slotCapacity(player),
        bagSlots: player.bagSlots || 0,
        bags: player.bags,
        bank: player.bank,
        baseSlots: BASE_SLOTS,
        coins: player.coins || 0,
        materials: player.materials || blankMaterials()
    };
}

function placeLabel(player) {
    if (player.dungeonId) {
        const cave = dungeonById(player.dungeonId);
        return (cave && cave.name) || 'Dungeon';
    }
    return zoneNameOnMap(player.mapId || '', player.x, player.z);
}

function notePlace(player) {
    const prof = player && save.players[player.persistentId];
    if (!prof) return false;
    const zone = placeLabel(player).slice(0, 32);
    if (prof.zone === zone) return false;
    prof.zone = zone;
    if (player.friendAnnounced) tellFriendPresence(player.persistentId, true, true);
    return true;
}

function knownPlace(prof) {
    if (!prof) return '';
    if (prof.zone) return String(prof.zone).slice(0, 32);
    if (prof.dungeonId) {
        const cave = dungeonById(prof.dungeonId);
        if (cave && cave.name) return String(cave.name).slice(0, 32);
    }
    const spawn = prof.spawn || {};
    return zoneNameOnMap(prof.mapId || spawn.mapId || '', Number(spawn.x) || 0, Number(spawn.z) || 0).slice(0, 32);
}

const FRIEND_CAP = 20;

function cleanFriendIds(list, selfId) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const raw of list) {
        const id = String(raw || '');
        if (!/^[a-zA-Z0-9_-]{6,64}$/.test(id) || id === selfId || !save.players[id]) continue;
        if (out.includes(id)) continue;
        out.push(id);
        if (out.length >= FRIEND_CAP) break;
    }
    return out;
}

function sameIdList(left, right) {
    if (!Array.isArray(left) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
    return true;
}

function ensureFriendLists(id) {
    const prof = save.players[id];
    if (!prof) return null;
    const friends = cleanFriendIds(prof.friends, id);
    const incoming = cleanFriendIds(prof.friendIn, id).filter(other => !friends.includes(other));
    const outgoing = cleanFriendIds(prof.friendOut, id).filter(other => !friends.includes(other));
    if (!sameIdList(prof.friends, friends) || !sameIdList(prof.friendIn, incoming) || !sameIdList(prof.friendOut, outgoing)) {
        prof.friends = friends;
        prof.friendIn = incoming;
        prof.friendOut = outgoing;
        scheduleSave();
    } else {
        prof.friends = friends;
        prof.friendIn = incoming;
        prof.friendOut = outgoing;
    }
    return prof;
}

function ensureFriendKey(prof) {
    if (!prof) return '';
    if (typeof prof.friendKey === 'string' && /^[a-f0-9]{32}$/.test(prof.friendKey)) return prof.friendKey;
    prof.friendKey = crypto.randomBytes(16).toString('hex');
    scheduleSave();
    return prof.friendKey;
}

function describeCharacter(id, withPlace) {
    const prof = save.players[id];
    if (!prof) return null;
    const online = players.get(id);
    const row = {
        id,
        name: sanitizeName(prof.name),
        class: prof.class || '',
        level: Math.max(1, Math.round((online && online.level) || prof.level || 1))
    };
    if (withPlace) {
        row.online = !!online;
        row.zone = online ? String(prof.zone || knownPlace(prof) || '').slice(0, 32) : '';
    }
    return row;
}

function publicFriends(id) {
    const prof = ensureFriendLists(id);
    if (!prof) return { friends: [], requests: [], pending: [] };
    const rows = (ids, withPlace) => ids.map(fid => describeCharacter(fid, withPlace)).filter(Boolean);
    const friends = rows(prof.friends, true).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    return { friends, requests: rows(prof.friendIn, false), pending: rows(prof.friendOut, false) };
}

function pushFriends(id, note) {
    const online = players.get(id);
    if (!online) return;
    send(online.ws, { type: 'friends', ok: true, note: note || '', ...publicFriends(id) });
}

function tellFriendPresence(id, online, quiet) {
    const prof = save.players[id];
    if (!prof || !Array.isArray(prof.friends)) return;
    const live = players.get(id);
    const packet = {
        type: 'friendPresence',
        id,
        name: sanitizeName(prof.name),
        online: !!online,
        quiet: !!quiet,
        level: Math.max(1, Math.round((live && live.level) || prof.level || 1)),
        zone: online ? String(prof.zone || '').slice(0, 32) : '',
        class: prof.class || ''
    };
    for (const fid of prof.friends) {
        const other = players.get(fid);
        if (other) send(other.ws, packet);
    }
}

function matchCharacters(name, exceptId) {
    const want = String(name || '').trim().toLowerCase();
    if (!want) return [];
    return Object.keys(save.players).filter(id => id !== exceptId && String(save.players[id].name || '').trim().toLowerCase() === want);
}

function friendAdd(selfId, name) {
    const prof = ensureFriendLists(selfId);
    if (!prof) return { error: 'That character is not in the world yet' };
    const matches = matchCharacters(name, selfId);
    if (!matches.length) {
        if (String(prof.name || '').trim().toLowerCase() === String(name || '').trim().toLowerCase()) return { error: 'That is you' };
        return { error: 'No character by that name' };
    }
    if (matches.length > 1) return { error: 'More than one character has that name' };
    const otherId = matches[0];
    const other = ensureFriendLists(otherId);
    if (prof.friends.includes(otherId)) return { error: 'Already a friend' };
    if (prof.friendOut.includes(otherId)) return { error: 'Request already sent' };
    if (prof.friendIn.includes(otherId)) return friendAccept(selfId, otherId);
    if (prof.friends.length >= FRIEND_CAP || prof.friendOut.length >= FRIEND_CAP) return { error: 'Your friend list is full' };
    if (other.friendIn.length >= FRIEND_CAP) return { error: 'They have too many requests' };
    prof.friendOut.push(otherId);
    other.friendIn.push(selfId);
    scheduleSave();
    pushFriends(otherId, prof.name + ' wants to be friends');
    return { error: '', note: 'Request sent to ' + other.name };
}

function friendAccept(selfId, otherId) {
    const prof = ensureFriendLists(selfId);
    const other = ensureFriendLists(otherId);
    if (!prof || !other) return { error: 'That character is gone' };
    if (prof.friends.includes(otherId)) return { error: '', note: 'Already friends' };
    if (!prof.friendIn.includes(otherId)) return { error: 'No request from them' };
    if (prof.friends.length >= FRIEND_CAP || other.friends.length >= FRIEND_CAP) return { error: 'A friend list is full' };
    prof.friendIn = prof.friendIn.filter(id => id !== otherId);
    other.friendOut = other.friendOut.filter(id => id !== selfId);
    prof.friendOut = prof.friendOut.filter(id => id !== otherId);
    other.friendIn = other.friendIn.filter(id => id !== selfId);
    prof.friends.push(otherId);
    other.friends.push(selfId);
    scheduleSave();
    pushFriends(otherId, prof.name + ' is now a friend');
    return { error: '', note: other.name + ' is now a friend' };
}

function friendDecline(selfId, otherId) {
    const prof = ensureFriendLists(selfId);
    const other = otherId && save.players[otherId] ? ensureFriendLists(otherId) : null;
    if (!prof) return { error: 'That character is gone' };
    prof.friendIn = prof.friendIn.filter(id => id !== otherId);
    if (other) {
        other.friendOut = other.friendOut.filter(id => id !== selfId);
        pushFriends(otherId, '');
    }
    scheduleSave();
    return { error: '', note: 'Request declined' };
}

function friendRemove(selfId, otherId) {
    const prof = ensureFriendLists(selfId);
    const other = otherId && save.players[otherId] ? ensureFriendLists(otherId) : null;
    if (!prof) return { error: 'That character is gone' };
    const was = prof.friends.includes(otherId);
    prof.friends = prof.friends.filter(id => id !== otherId);
    prof.friendIn = prof.friendIn.filter(id => id !== otherId);
    prof.friendOut = prof.friendOut.filter(id => id !== otherId);
    if (other) {
        other.friends = other.friends.filter(id => id !== selfId);
        other.friendIn = other.friendIn.filter(id => id !== selfId);
        other.friendOut = other.friendOut.filter(id => id !== selfId);
        pushFriends(otherId, was ? prof.name + ' is no longer a friend' : '');
    }
    scheduleSave();
    return { error: '', note: 'Removed' };
}

function ownsCharacter(req, id) {
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(id)) return false;
    const prof = save.players[id];
    if (!prof) return false;
    const account = accountFromToken(req);
    if (account && Array.isArray(account.characters) && account.characters.some(row => row.id === id)) return true;
    const body = req.body || {};
    const fromMap = body.keys && typeof body.keys === 'object' ? body.keys[id] : '';
    const key = String(fromMap || body.key || '');
    return !!(prof.friendKey && /^[a-f0-9]{32}$/.test(key) && key === prof.friendKey);
}

function savePlayer(player) {
    const prof = save.players[player.persistentId];
    prof.slots = player.slots;
    prof.bagSlots = player.bagSlots || 0;
    prof.bags = player.bags;
    prof.bank = player.bank;
    prof.armor = player.armor;
    prof.legacyArmor = player.legacyArmor || 0;
    prof.class = player.class || null;
    prof.look = player.look || player.class || '';
    prof.equipment = player.equipment;
    prof.trained = player.trained;
    prof.talents = player.talents;
    prof.spellRanks = player.spellRanks || {};
    prof.specials = player.specials || [];
    prof.pet = player.pet ? { hp: player.pet.hp, maxHp: player.pet.maxHp, alive: !!player.pet.alive } : null;
    prof.recipes = player.recipes || [];
    prof.craftSkill = JSON.parse(JSON.stringify(player.craftSkill || {}));
    prof.quests = player.quests || {};
    prof.spawn = player.spawn || mapSpawn();
    prof.mapId = player.mapId || '';
    prof.level = player.level;
    prof.xp = player.xp;
    prof.coins = player.coins || 0;
    prof.horse = !!player.horse;
    prof.pvp = !!player.pvp;
    prof.materials = player.materials || blankMaterials();
    prof.dungeonId = player.dungeonId || '';
    prof.dungeonX = player.dungeonId ? player.x : 0;
    prof.dungeonZ = player.dungeonId ? player.z : 0;
    notePlace(player);
    prof.junk = 0;
    prof.healthPotions = [];
    prof.manaPotions = [];
    scheduleSave();
}


function lootItem(row, level, tableId) {
    const kind = row.kind;
    if (kind === 'junk') {
        const names = row.names || ['Bent nail', 'Torn cloth', 'Cracked bead'];
        return { kind, name: names[Math.floor(Math.random() * names.length)], qty: 1 };
    }
    if (kind === 'coins') {
        return { kind, name: 'Coins', qty: level * 4 + Math.floor(Math.random() * (level * 2 + 1)) };
    }
    if (kind === 'health') return { kind, name: 'Health potion', qty: 1, amount: 8 + level * 3 };
    if (kind === 'mana') return { kind, name: 'Mana potion', qty: 1, amount: 6 + level * 2 };
    if (kind === 'stone' || kind === 'herb' || kind === 'powder' || kind === 'silk') return { kind, name: MATERIAL_NAMES[kind], qty: 1 + Math.floor(level / 3) };
    if (kind === 'cloth' || kind === 'leather' || kind === 'gem') {
        return { kind, name: MATERIAL_NAMES[kind], qty: kind === 'gem' ? 1 : 1 + Math.floor(level / 2) };
    }
    if (kind === 'ore') {
        const lv = level || 1;
        const typed = lv >= 40 ? 'thorium' : lv >= 28 ? 'mithril' : lv >= 18 ? 'silver' : lv >= 10 ? 'iron' : (Math.random() < 0.5 ? 'tin' : 'copper');
        return { kind: typed, name: MATERIAL_NAMES[typed], qty: 1 + Math.floor(lv / 2) };
    }
    if (kind === 'recipe') {
        let ids = lootRecipeIds();
        if (row.sets) ids = ids.filter(id => row.sets.includes(RECIPES[id].set));
        if (!ids.length) ids = lootRecipeIds();
        const id = ids[Math.floor(Math.random() * ids.length)];
        return { kind: 'recipe', name: 'Pattern: ' + RECIPES[id].name, qty: 1, recipe: id };
    }
    if (kind === 'bag') {
        const ids = Array.isArray(row.bags) && row.bags.length ? row.bags : ['linen-sack'];
        return makeBag(ids[Math.floor(Math.random() * ids.length)]);
    }
    return makeGear(level, tableId || 'plate');
}

const GEAR_SLOTS = ['head', 'shoulders', 'chest', 'hands', 'waist', 'legs', 'feet', 'neck', 'cloak', 'weapon', 'offhand'];

function makeGear(level, tableId) {
    const lv = Math.max(1, Math.round(level) || 1);
    const amount = gearAmount(lv);
    const focus = gearFocus(tableId);
    const style = focus === 'intellect' ? 'cloth' : (tableId === 'ore' || tableId === 'plate' ? 'plate' : 'leather');
    const slot = GEAR_SLOTS[Math.floor(Math.random() * GEAR_SLOTS.length)];
    const stats = { [focus]: amount };
    if (lv >= 6) stats.stamina = amount;
    let armor = 0;
    if (style === 'plate') armor = 1 + Math.floor(lv / 6);
    else if (style === 'leather') armor = Math.floor(lv / 8);
    const piece = {
        kind: slot === 'weapon' ? 'weapon' : 'armor',
        name: 'Gear',
        qty: 1,
        armor,
        weapon: '',
        slot,
        style: slot === 'weapon' ? '' : style,
        magic: false,
        amount: 0,
        stats,
        reqLevel: gearReq(lv)
    };
    if (slot === 'weapon') {
        if (focus === 'intellect') {
            piece.weapon = 'staff';
            piece.name = amount >= 6 ? 'Arcane Staff' : 'Carved Staff';
            piece.magic = false;
        } else {
            const two = Math.random() < 0.45;
            piece.weapon = two ? 'greatsword' : 'sword';
            piece.name = two ? (amount >= 6 ? 'Rune Greatsword' : 'Iron Greatsword') : (amount >= 6 ? 'Rune Blade' : 'Iron Sword');
            piece.magic = false;
        }
    } else if (slot === 'offhand') {
        if (focus === 'intellect') {
            piece.name = 'Spell Focus';
            piece.style = 'cloth';
            piece.magic = false;
            piece.armor = Math.max(1, armor);
        } else {
            piece.name = amount >= 6 ? 'Tower Shield' : 'Iron Shield';
            piece.style = 'plate';
            piece.armor = Math.max(2, 2 + Math.floor(lv / 5));
        }
    } else if (slot === 'neck') {
        piece.name = focus === 'intellect' ? 'Gem Pendant' : (style === 'plate' ? 'Iron Pendant' : 'Hide Pendant');
        piece.style = focus === 'intellect' ? 'cloth' : style;
    } else {
        const prefix = style === 'plate' ? 'Plate' : style === 'leather' ? 'Leather' : 'Cloth';
        const part = {
            head: style === 'plate' ? 'Helm' : style === 'leather' ? 'Cap' : 'Hood',
            shoulders: style === 'plate' ? 'Pauldrons' : 'Shoulders',
            chest: style === 'plate' ? 'Breastplate' : style === 'leather' ? 'Jerkin' : 'Robe',
            hands: 'Gloves',
            waist: style === 'cloth' ? 'Sash' : 'Belt',
            legs: style === 'plate' ? 'Greaves' : 'Pants',
            feet: style === 'plate' ? 'Sabatons' : style === 'leather' ? 'Boots' : 'Shoes',
            cloak: 'Cloak'
        };
        if (style === 'plate' && slot === 'hands') part.hands = 'Gauntlets';
        piece.name = prefix + ' ' + part[slot];
    }
    if (style === 'cloth' && slot === 'chest') piece.armor = Math.max(piece.armor, 1);
    return piece;
}

function rollLoot(level, tableId) {
    const tables = lootTables || LOOT_TABLES;
    const table = tables[tableId] || tables.hide || LOOT_TABLES.hide;
    const coins = table.filter(row => row.kind === 'coins');
    const junk = table.filter(row => row.kind === 'junk');
    const goods = table.filter(row => row.kind !== 'coins' && row.kind !== 'junk' && row.kind !== 'recipe' && row.kind !== 'bag');
    const patterns = table.filter(row => row.kind === 'recipe');
    const items = [];
    if (coins.length && Math.random() < 0.7) items.push(lootItem(rollRow(coins), level, tableId));
    if (patterns.length && Math.random() < 0.04) items.push(lootItem(rollRow(patterns), level, tableId));
    else if (Math.random() < 0.55 || !goods.length) items.push(makeGear(level, tableId));
    else if (goods.length) items.push(lootItem(rollRow(goods), level, tableId));
    if (junk.length && Math.random() < 0.6) items.push(lootItem(rollRow(junk), level, tableId));
    if ((tableId === 'hide') && Math.random() < 0.55) items.push({ kind: 'leather', name: 'Leather', qty: 1 });
    if ((tableId === 'silk') && Math.random() < 0.5) items.push({ kind: 'silk', name: 'Silk', qty: 1 });
    const bags = table.filter(row => row.kind === 'bag');
    if (bags.length) {
        const bagWeight = bags.reduce((sum, row) => sum + row.weight, 0);
        const total = table.reduce((sum, row) => sum + row.weight, 0);
        if (total > 0 && Math.random() < bagWeight / total) items.push(lootItem(rollRow(bags), level, tableId));
    }
    if (!items.length) items.push(makeGear(level, tableId));
    if (Math.random() < 0.001) {
        const gear = items.find(item => item.kind === 'armor' || item.kind === 'weapon');
        if (Math.random() < 0.25 && RECIPES['grand-pack']) {
            items.push({ kind: 'recipe', name: 'Pattern: Grand Pack', qty: 1, recipe: 'grand-pack', epic: true });
        } else if (gear) gear.magic = true;
    }
    return items;
}

const chests = new Map();
let chestSeq = 1;

function publicChest(chest) {
    return { id: chest.id, x: chest.x, z: chest.z, level: chest.level, items: chest.items, mark: !!chest.mark };
}

function spawnChest(npc, owners, drop) {
    if (npc.chapel) return spawnChapelChests(npc, owners);
    const items = rollLoot(npc.level, npc.loot);
    const list = (Array.isArray(owners) ? owners : [owners]).filter(Boolean);
    const seen = new Set();
    for (const owner of list) {
        for (const dropItem of questChestDrops(owner, npc)) {
            const key = (dropItem.questId || '') + '\n' + dropItem.name;
            if (seen.has(key)) continue;
            seen.add(key);
            items.push(dropItem);
        }
    }
    if (mobIsNamed(npc)) stampNamed(items);
    const mapId = npc.mapId || (list[0] && list[0].mapId) || currentMapId();
    const chest = {
        id: 'c' + (chestSeq++),
        x: drop && Number.isFinite(drop.x) ? drop.x : npc.x,
        z: drop && Number.isFinite(drop.z) ? drop.z : npc.z,
        level: npc.level,
        items,
        mapId,
        spawnedAt: Date.now()
    };
    chests.set(chest.id, chest);
    const packet = { type: 'chest', chest: publicChest(chest) };
    broadcastMap(mapId, packet);
    for (const owner of list) {
        if (owner.ws) send(owner.ws, packet);
    }
    return chest;
}

function classArmor(className) {
    if (className === 'warrior' || className === 'paladin') return 'plate';
    if (className === 'mage' || className === 'warlock') return 'cloth';
    return 'leather';
}

function chapelPiece(player) {
    const style = classArmor(player.class);
    const slot = ['head', 'chest', 'legs'][(player.level + (player.persistentId || '').length) % 3];
    const names = {
        plate: { head: 'Chapel Helm', chest: 'Chapel Breastplate', legs: 'Chapel Greaves' },
        leather: { head: 'Chapel Cap', chest: 'Chapel Jerkin', legs: 'Chapel Leggings' },
        cloth: { head: 'Chapel Hood', chest: 'Chapel Robe', legs: 'Chapel Pants' }
    };
    const magic = player.class === 'warlock' || player.class === 'mage';
    const focus = style === 'cloth' ? 'intellect' : 'strength';
    return {
        kind: 'armor',
        name: names[style][slot],
        qty: 1,
        armor: style === 'plate' ? 3 : style === 'leather' ? 2 : 1,
        weapon: '',
        slot,
        style,
        magic: magic && style === 'cloth',
        amount: 0,
        stats: { [focus]: 3, stamina: 2 },
        reqLevel: 4
    };
}

function spawnChapelChests(npc, owners) {
    const list = (Array.isArray(owners) ? owners : [owners]).filter(Boolean);
    let first = null;
    list.forEach((owner, index) => {
        const items = [chapelPiece(owner), { kind: 'health', name: 'Health potion', qty: 1, amount: 30 }];
        if (Math.random() < 0.45) items.push(makeBag(Math.random() < 0.3 ? 'deep-pack' : 'traveler-pack'));
        stampNamed(items);
        const chest = {
            id: 'c' + (chestSeq++),
            x: npc.x + (index - (list.length - 1) / 2) * 0.8,
            z: npc.z,
            level: npc.level,
            items,
            ownerId: owner.persistentId,
            mapId: npc.mapId || owner.mapId || currentMapId(),
            spawnedAt: Date.now()
        };
        chests.set(chest.id, chest);
        send(owner.ws, { type: 'chest', chest: publicChest(chest) });
        if (owner === list[0]) first = chest;
    });
    return first;
}

function questMatchesMob(quest, npc) {
    const namedHit = quest.named && npc.name === quest.named;
    const kindHit = quest.mob && npc.kind === quest.mob;
    return namedHit || (!quest.named && kindHit);
}

function questChestDrops(player, npc) {
    if (!player || !player.quests) return [];
    const drops = [];
    for (const [id, quest] of Object.entries(QUESTS)) {
        if (quest.type !== 'gather' || !quest.item) continue;
        const row = player.quests[id];
        if (!row || row.state !== 'active' || row.failed || row.count >= quest.count) continue;
        if (!questMatchesMob(quest, npc)) continue;
        if (Math.random() > 0.6) continue;
        drops.push({ kind: 'quest', name: quest.item, qty: 1, questId: id });
    }
    return drops;
}

function needsQuestItem(player, item) {
    if (!item || item.kind !== 'quest') return true;
    for (const [id, quest] of Object.entries(QUESTS)) {
        if (quest.type !== 'gather' || quest.item !== item.name) continue;
        if (item.questId && item.questId !== id) continue;
        const row = player.quests && player.quests[id];
        if (row && row.state === 'active' && !row.failed && row.count < quest.count) return true;
    }
    return false;
}

function clearUnusedQuestItems(player) {
    if (!player.slots) return;
    for (let i = 0; i < player.slots.length; i++) {
        const slot = player.slots[i];
        if (slot && slot.kind === 'quest' && !needsQuestItem(player, slot)) player.slots[i] = null;
    }
}

function creditQuestItem(player, item, qty) {
    const quest = (item.questId && QUESTS[item.questId]) || Object.values(QUESTS).find(entry => entry.type === 'gather' && entry.item === item.name);
    if (!quest || quest.type !== 'gather') return false;
    const row = player.quests && player.quests[quest.id];
    if (!row || row.state !== 'active' || row.failed || row.count >= quest.count) return false;
    row.count = Math.min(quest.count, row.count + qty);
    player.questDirty = true;
    return true;
}

function giveLoot(player, items) {
    const taken = [];
    const leftover = [];
    let quested = false;
    for (const item of items) {
        if (item.kind === 'quest' && !needsQuestItem(player, item)) {
            leftover.push(item);
            continue;
        }
        const qty = item.qty || 1;
        const rest = addToSlots(player, item);
        const left = rest ? rest.qty : 0;
        const got = qty - left;
        if (got > 0) {
            taken.push({ ...item, qty: got });
            if (item.kind === 'quest' && creditQuestItem(player, item, got)) quested = true;
        }
        if (rest) {
            if (item.questId) rest.questId = item.questId;
            leftover.push(rest);
        }
    }
    if (taken.length) savePlayer(player);
    if (quested) savePlayer(player);
    return { taken, leftover, quested };
}

const TRADE_RANGE = 8;
let tradeSeq = Date.now() % 100000000;

function nextTradeId(prefix) {
    tradeSeq += 1;
    return prefix + tradeSeq.toString(36);
}

function mobIsNamed(npc) {
    if (!npc) return false;
    if (npc.boss) return true;
    const quest = npc.questId && QUESTS[npc.questId];
    if (quest && quest.type === 'named') return true;
    const kind = NPC_KINDS[npc.kind];
    return !!(kind && npc.name && npc.name !== kind.name);
}

function stampNamed(items) {
    for (const item of items || []) {
        if (item && item.kind !== 'coins') item.named = true;
    }
}

function tradeBlock(item) {
    if (!item) return 'Empty slot';
    if (item.kind === 'quest') return 'Quest items cannot be traded';
    if (item.worn) return 'Worn items cannot be traded';
    if (item.named) return 'Named drops cannot be traded';
    return '';
}

function cleanPrice(value) {
    const price = Math.round(Number(value) || 0);
    if (!Number.isFinite(price) || price < 0) return 0;
    return Math.min(price, 100000000);
}

function tradeSave() {
    if (!save.mail || typeof save.mail !== 'object') save.mail = {};
    if (!Array.isArray(save.market)) save.market = [];
    if (!Array.isArray(save.hands)) save.hands = [];
}

function mailbox(id) {
    tradeSave();
    if (!Array.isArray(save.mail[id])) save.mail[id] = [];
    return save.mail[id];
}

function tradeNear(a, b) {
    if (!a || !b || a === b || a.ghost || b.ghost) return false;
    if ((a.mapId || '') !== (b.mapId || '')) return false;
    if ((a.dungeonId || '') !== (b.dungeonId || '')) return false;
    if ((a.instanceId || '') !== (b.instanceId || '')) return false;
    return Math.hypot(a.x - b.x, a.z - b.z) <= TRADE_RANGE;
}

function takeBagItem(player, index, qty) {
    normalizeSlots(player);
    const slot = Math.round(Number(index));
    const item = player.slots[slot];
    const block = tradeBlock(item);
    if (block) return { error: block };
    const have = item.qty || 1;
    const take = Math.max(1, Math.min(have, Math.round(Number(qty) || have)));
    const piece = copySlot(item);
    piece.qty = take;
    item.qty = have - take;
    if (item.qty <= 0) player.slots[slot] = null;
    return { item: piece };
}

function takePurse(player, amount) {
    const coins = cleanPrice(amount);
    if (coins <= 0) return { error: 'Enter an amount' };
    if ((player.coins || 0) < coins) return { error: 'Not enough coins' };
    player.coins -= coins;
    return { coins };
}

function offerLabel(offer) {
    if (offer && offer.item) return offer.item.name + ((offer.item.qty || 1) > 1 ? ' x' + offer.item.qty : '');
    if (offer && offer.coins) return offer.coins + ' coins';
    return 'nothing';
}

function giveBack(ownerId, offer) {
    if (!offer) return;
    if (offer.coins && !offer.item) {
        grantCoins(ownerId, offer.coins);
        return;
    }
    if (!offer.item) return;
    const owner = players.get(ownerId);
    if (owner) {
        const rest = addToSlots(owner, offer.item);
        if (rest) parkLetter(ownerId, rest, 'Returned');
        else savePlayer(owner);
    } else parkLetter(ownerId, offer.item, 'Returned');
}

function nearBroker(player) {
    return CIVILIANS.find(civ => civ.role === 'broker' && (civ.mapId || '') === (player.mapId || '') && !civ.dungeonId && Math.hypot(civ.x - player.x, civ.z - player.z) <= 3.6) || null;
}

function grantCoins(persistentId, amount) {
    if (!amount) return null;
    const online = players.get(persistentId);
    if (online) {
        online.coins = (online.coins || 0) + amount;
        savePlayer(online);
        return online;
    }
    const prof = save.players[persistentId];
    if (prof) {
        prof.coins = (prof.coins || 0) + amount;
        scheduleSave();
    }
    return null;
}

function publicHand(offer) {
    return {
        id: offer.id,
        fromId: offer.fromId,
        fromName: offer.fromName,
        toId: offer.toId,
        toName: offer.toName,
        item: offer.item ? copySlot(offer.item) : null,
        coins: offer.coins || 0,
        price: offer.price || 0
    };
}

function tradePayload(player) {
    tradeSave();
    const id = player.persistentId;
    return {
        trade: {
            mail: mailbox(id).map(letter => ({
                id: letter.id,
                fromName: letter.fromName || 'Trade',
                item: letter.item ? copySlot(letter.item) : null,
                coins: letter.coins || 0,
                price: letter.price || 0,
                note: letter.note || ''
            })),
            market: save.market.map(row => ({
                id: row.id,
                sellerId: row.sellerId,
                sellerName: row.sellerName,
                item: copySlot(row.item),
                price: row.price || 0,
                mine: row.sellerId === id
            })),
            incoming: save.hands.filter(row => row.toId === id).map(publicHand),
            outgoing: save.hands.filter(row => row.fromId === id).map(publicHand)
        }
    };
}

function pushTrade(player, note) {
    if (!player || !player.ws) return;
    send(player.ws, { type: 'trade', ok: true, note: note || '', inventory: inventoryOf(player), ...tradePayload(player) });
}

function parkLetter(persistentId, item, note) {
    mailbox(persistentId).push({
        id: nextTradeId('m'),
        fromId: '',
        fromName: 'Trade',
        toId: persistentId,
        item: copySlot(item),
        price: 0,
        note: note || 'Returned',
        created: Date.now()
    });
    scheduleSave();
    const online = players.get(persistentId);
    if (online) pushTrade(online, note || 'An item was returned by mail');
}

function releaseHands(player) {
    tradeSave();
    const related = save.hands.filter(row => row.fromId === player.persistentId || row.toId === player.persistentId);
    if (!related.length) return;
    save.hands = save.hands.filter(row => row.fromId !== player.persistentId && row.toId !== player.persistentId);
    for (const offer of related) {
        giveBack(offer.fromId, offer);
        const target = players.get(offer.toId);
        if (target && target !== player) pushTrade(target, 'A trade offer was cancelled');
    }
}

function offerHand(player, data) {
    const target = players.get(String(data.targetId || ''));
    if (!target) return 'Select a nearby player';
    if (!tradeNear(player, target)) return 'Too far away';
    tradeSave();
    const old = save.hands.filter(row => row.fromId === player.persistentId);
    const gift = cleanPrice(data.gift);
    const index = Number(data.index);
    const sendingItem = Number.isFinite(index) && index >= 0 && player.slots[index];
    let takenItem = null;
    let takenCoins = 0;
    if (!sendingItem) {
        if (gift <= 0) return 'Choose an item or an amount';
        const purse = takePurse(player, gift);
        if (purse.error) return purse.error;
        takenCoins = purse.coins;
    } else {
        const taken = takeBagItem(player, data.index, data.qty);
        if (taken.error) return taken.error;
        takenItem = taken.item;
    }
    save.hands = save.hands.filter(row => row.fromId !== player.persistentId);
    for (const offer of old) {
        giveBack(player.persistentId, offer);
        const previous = players.get(offer.toId);
        if (previous) pushTrade(previous, player.name + ' cancelled the offer');
    }
    save.hands.push({
        id: nextTradeId('h'),
        fromId: player.persistentId,
        fromName: player.name,
        toId: target.persistentId,
        toName: target.name,
        item: takenItem,
        coins: takenCoins,
        price: takenItem ? cleanPrice(data.price) : 0,
        created: Date.now()
    });
    scheduleSave();
    savePlayer(player);
    const label = takenItem ? takenItem.name : (takenCoins + ' coins');
    const price = takenItem ? cleanPrice(data.price) : 0;
    pushTrade(player, 'Offer sent to ' + target.name);
    pushTrade(target, player.name + ' offers ' + label + (price ? ' for ' + price + ' coins' : takenItem ? ' for free' : ''));
    return '';
}

function answerHand(player, data) {
    tradeSave();
    const offer = save.hands.find(row => row.id === String(data.id || '') && row.toId === player.persistentId);
    if (!offer) return 'That offer is gone';
    if (!data.accept) {
        save.hands = save.hands.filter(row => row.id !== offer.id);
        scheduleSave();
        giveBack(offer.fromId, offer);
        const seller = players.get(offer.fromId);
        if (seller) pushTrade(seller, player.name + ' declined');
        pushTrade(player, 'Declined');
        return '';
    }
    const seller = players.get(offer.fromId);
    if (!seller || !tradeNear(player, seller)) return 'They are too far away';
    if (offer.coins && !offer.item) {
        save.hands = save.hands.filter(row => row.id !== offer.id);
        scheduleSave();
        grantCoins(player.persistentId, offer.coins);
        pushTrade(player, 'You took ' + offer.coins + ' coins');
        pushTrade(seller, player.name + ' accepted ' + offer.coins + ' coins');
        return '';
    }
    const price = offer.price || 0;
    if ((player.coins || 0) < price) return 'Not enough coins';
    const rest = addToSlots(player, offer.item);
    if (rest) return 'Inventory full';
    if (price) player.coins -= price;
    save.hands = save.hands.filter(row => row.id !== offer.id);
    scheduleSave();
    savePlayer(player);
    if (price) grantCoins(seller.persistentId, price);
    pushTrade(player, 'You took ' + offer.item.name);
    pushTrade(seller, player.name + ' accepted' + (price ? ' and paid ' + price + ' coins' : ''));
    return '';
}

function cancelHand(player, id) {
    tradeSave();
    const offer = save.hands.find(row => row.id === String(id || '') && row.fromId === player.persistentId);
    if (!offer) return 'That offer is gone';
    save.hands = save.hands.filter(row => row.id !== offer.id);
    giveBack(player.persistentId, offer);
    scheduleSave();
    pushTrade(player, 'Offer cancelled');
    const target = players.get(offer.toId);
    if (target) pushTrade(target, player.name + ' cancelled the offer');
    return '';
}

function findPlayerId(name) {
    const want = String(name || '').trim().toLowerCase();
    if (!want) return '';
    return Object.keys(save.players).find(id => String(save.players[id].name || '').trim().toLowerCase() === want) || '';
}

function sendMail(player, data) {
    const toId = findPlayerId(data.to);
    if (!toId) return 'No one by that name';
    if (toId === player.persistentId) return 'You cannot mail yourself';
    const box = mailbox(toId);
    if (box.length >= 20) return 'Their mailbox is full';
    const gift = cleanPrice(data.gift);
    const index = Number(data.index);
    const sendingItem = Number.isFinite(index) && index >= 0 && player.slots[index];
    if (!sendingItem) {
        if (gift <= 0) return 'Choose an item or an amount';
        const purse = takePurse(player, gift);
        if (purse.error) return purse.error;
        box.push({
            id: nextTradeId('m'),
            fromId: player.persistentId,
            fromName: player.name,
            toId,
            item: null,
            coins: purse.coins,
            price: 0,
            note: '',
            created: Date.now()
        });
        scheduleSave();
        savePlayer(player);
        pushTrade(player, 'Mailed ' + purse.coins + ' coins to ' + save.players[toId].name);
        const dest = players.get(toId);
        if (dest) pushTrade(dest, player.name + ' sent you coins');
        return '';
    }
    const taken = takeBagItem(player, data.index, data.qty);
    if (taken.error) return taken.error;
    const price = cleanPrice(data.price);
    box.push({
        id: nextTradeId('m'),
        fromId: player.persistentId,
        fromName: player.name,
        toId,
        item: taken.item,
        price,
        note: '',
        created: Date.now()
    });
    scheduleSave();
    savePlayer(player);
    pushTrade(player, 'Mailed ' + taken.item.name + ' to ' + save.players[toId].name);
    const dest = players.get(toId);
    if (dest) pushTrade(dest, player.name + ' sent you mail');
    return '';
}

function takeMail(player, id) {
    const box = mailbox(player.persistentId);
    const letter = box.find(row => row.id === String(id || ''));
    if (!letter) return 'That letter is gone';
    if (!letter.item) {
        const coins = letter.coins || 0;
        if (!coins) return 'That letter is empty';
        save.mail[player.persistentId] = box.filter(row => row.id !== letter.id);
        scheduleSave();
        grantCoins(player.persistentId, coins);
        pushTrade(player, 'Took ' + coins + ' coins');
        return '';
    }
    const price = letter.price || 0;
    if ((player.coins || 0) < price) return 'Not enough coins';
    const rest = addToSlots(player, letter.item);
    if (rest) return 'Inventory full';
    if (price) player.coins -= price;
    save.mail[player.persistentId] = box.filter(row => row.id !== letter.id);
    scheduleSave();
    savePlayer(player);
    if (price && letter.fromId) grantCoins(letter.fromId, price);
    pushTrade(player, 'Took ' + letter.item.name);
    const sender = letter.fromId && players.get(letter.fromId);
    if (sender && price) pushTrade(sender, player.name + ' paid ' + price + ' coins for ' + letter.item.name);
    return '';
}

function returnMail(player, id) {
    const box = mailbox(player.persistentId);
    const letter = box.find(row => row.id === String(id || ''));
    if (!letter) return 'That letter is gone';
    if (!letter.item) {
        const coins = letter.coins || 0;
        save.mail[player.persistentId] = box.filter(row => row.id !== letter.id);
        scheduleSave();
        if (letter.fromId) {
            grantCoins(letter.fromId, coins);
            const dest = players.get(letter.fromId);
            if (dest) pushTrade(dest, player.name + ' returned ' + coins + ' coins');
        } else grantCoins(player.persistentId, coins);
        pushTrade(player, 'Returned');
        return '';
    }
    if (letter.fromId) {
        const back = mailbox(letter.fromId);
        if (back.length >= 20) return 'Their mailbox is full';
        save.mail[player.persistentId] = box.filter(row => row.id !== letter.id);
        back.push({
            id: nextTradeId('m'),
            fromId: player.persistentId,
            fromName: player.name,
            toId: letter.fromId,
            item: letter.item,
            price: 0,
            note: 'Returned',
            created: Date.now()
        });
        scheduleSave();
        pushTrade(player, 'Returned');
        const dest = players.get(letter.fromId);
        if (dest) pushTrade(dest, player.name + ' returned ' + letter.item.name);
        return '';
    }
    save.mail[player.persistentId] = box.filter(row => row.id !== letter.id);
    const rest = addToSlots(player, letter.item);
    if (rest) {
        save.mail[player.persistentId].push(letter);
        scheduleSave();
        return 'Inventory full';
    }
    scheduleSave();
    savePlayer(player);
    pushTrade(player, 'Took ' + letter.item.name);
    return '';
}

function listMarket(player, data) {
    tradeSave();
    if (!nearBroker(player)) return 'Speak to a market broker';
    if (save.market.filter(row => row.sellerId === player.persistentId).length >= 8) return 'You already have 8 listings';
    const taken = takeBagItem(player, data.index, data.qty);
    if (taken.error) return taken.error;
    const price = cleanPrice(data.price);
    save.market.push({
        id: nextTradeId('a'),
        sellerId: player.persistentId,
        sellerName: player.name,
        item: taken.item,
        price,
        created: Date.now()
    });
    scheduleSave();
    savePlayer(player);
    pushTrade(player, 'Listed ' + taken.item.name + (price ? ' for ' + price + ' coins' : ' for free'));
    return '';
}

function buyMarket(player, id) {
    tradeSave();
    if (!nearBroker(player)) return 'Speak to a market broker';
    const row = save.market.find(entry => entry.id === String(id || ''));
    if (!row) return 'That listing is gone';
    if (row.sellerId === player.persistentId) return 'That is your listing';
    const price = row.price || 0;
    if ((player.coins || 0) < price) return 'Not enough coins';
    const rest = addToSlots(player, row.item);
    if (rest) return 'Inventory full';
    if (price) player.coins -= price;
    save.market = save.market.filter(entry => entry.id !== row.id);
    scheduleSave();
    savePlayer(player);
    if (price) grantCoins(row.sellerId, price);
    pushTrade(player, 'Bought ' + row.item.name);
    const seller = players.get(row.sellerId);
    if (seller) pushTrade(seller, player.name + (price ? ' bought ' + row.item.name + ' for ' + price + ' coins' : ' took ' + row.item.name));
    return '';
}

function cancelMarket(player, id) {
    tradeSave();
    if (!nearBroker(player)) return 'Speak to a market broker';
    const row = save.market.find(entry => entry.id === String(id || '') && entry.sellerId === player.persistentId);
    if (!row) return 'That listing is gone';
    const rest = addToSlots(player, row.item);
    if (rest) return 'Inventory full';
    save.market = save.market.filter(entry => entry.id !== row.id);
    scheduleSave();
    savePlayer(player);
    pushTrade(player, 'Listing cancelled');
    return '';
}

function handleTrade(player, data) {
    const kind = String(data.action || '');
    let error = '';
    if (kind === 'sync') pushTrade(player, '');
    else if (kind === 'offer') error = offerHand(player, data);
    else if (kind === 'answer') error = answerHand(player, data);
    else if (kind === 'cancel') error = cancelHand(player, data.id);
    else if (kind === 'mail') error = sendMail(player, data);
    else if (kind === 'take') error = takeMail(player, data.id);
    else if (kind === 'return') error = returnMail(player, data.id);
    else if (kind === 'list') error = listMarket(player, data);
    else if (kind === 'buy') error = buyMarket(player, data.id);
    else if (kind === 'unlist') error = cancelMarket(player, data.id);
    else error = 'Unknown trade';
    if (error) send(player.ws, { type: 'trade', ok: false, reason: error, inventory: inventoryOf(player), ...tradePayload(player) });
}

let lastNpcTick = Date.now();
let lastNpcBroadcast = 0;


function hasSpecial(player, id) {
    return !!(player && player.specials && player.specials.includes(id));
}

function ensurePet(player, saved) {
    if (!hasSpecial(player, 'call-pet')) {
        player.pet = null;
        return;
    }
    if (!player.pet) {
        player.pet = { name: 'Wolf', hp: 1, maxHp: 1, x: player.x + 1.2, z: player.z + 0.4, rotY: player.rotY || 0, mode: 'follow', alive: true, attackAt: 0 };
    }
    const next = petDerived(player);
    player.pet.level = next.level;
    player.pet.armor = next.armor;
    player.pet.stamina = next.stamina;
    player.pet.strength = next.strength;
    player.pet.maxHp = next.maxHp;
    if (saved && saved.alive === false) {
        player.pet.alive = false;
        player.pet.hp = 0;
    } else if (saved && saved.hp != null) player.pet.hp = Math.max(0, Math.min(next.maxHp, Number(saved.hp) || 0));
    else if (player.pet.hp == null || player.pet.hp > next.maxHp) player.pet.hp = player.pet.alive ? next.maxHp : 0;
}

function petDerived(player) {
    const level = Math.max(1, player.level || 1);
    const stats = player.stats || classBaseStats(player);
    const stamina = Math.max(0, Math.round(stats.stamina || 0));
    const strength = Math.max(0, Math.round(stats.strength || 0));
    const armor = Math.max(0, Math.round((player.armor || 0) * 0.75 + stamina * 0.4));
    const maxHp = Math.max(8, Math.round((player.maxHp || maxHpFor(level)) * 0.7));
    return { level, armor, maxHp, stamina, strength };
}

function petResist(pet) {
    const armor = Math.max(0, pet.armor || 0);
    const level = Math.max(1, pet.level || 1);
    return armor / (armor + level);
}

function petEliteHit(npc, pet) {
    const resist = petResist(pet);
    const gap = (npc.level || 1) - Math.max(1, pet.level || 1);
    let portion = 0.3;
    if (gap >= 5) portion = 0.62;
    else if (gap >= 3) portion = 0.48;
    else if (gap > 0) portion = 0.3 + gap * 0.06;
    else portion = Math.max(0.16, 0.3 * (1 + gap * 0.05));
    portion *= 1 - resist * 0.65;
    return Math.max(1, Math.round((pet.maxHp || 1) * portion));
}

function learnSpecial(player, id) {
    const spec = SPECIALS[id];
    if (!player.class) return 'Choose a class first';
    if (!spec || spec.class !== player.class) return 'Not for your class';
    if (hasSpecial(player, id)) return 'Already learned';
    if ((player.level || 1) < spec.level) return 'Requires level ' + spec.level;
    if ((player.coins || 0) < spec.cost) return 'Need ' + spec.cost + ' coins';
    player.coins -= spec.cost;
    if (!player.specials) player.specials = [];
    player.specials.push(id);
    if (id === 'call-pet') ensurePet(player);
    refreshDerived(player);
    savePlayer(player);
    return null;
}

function playerFocus(player) {
    const npc = player.focusId ? npcs.get(player.focusId) : null;
    if (!npc || !npc.alive) return null;
    if ((npc.instanceId || '') !== (player.instanceId || '')) return null;
    if ((npc.dungeonId || '') !== (player.dungeonId || '')) return null;
    if ((npc.mapId || '') && (player.mapId || '') && npc.mapId !== player.mapId) return null;
    return npc;
}

function fightingPlayer(npc, player) {
    if (!npc || !player) return false;
    if (npc.aggroId === player.persistentId) return true;
    if (!npc.threat) return false;
    const id = player.persistentId;
    return npc.threat.has(id) || npc.threat.has(id + ':pet') || npc.threat.has(id + ':minion');
}

function dropThreat(id) {
    if (!id) return;
    for (const npc of npcs.values()) {
        if (npc.threat) npc.threat.delete(id);
    }
}

function sameFight(npc, player) {
    if (!player || player.hp <= 0 || player.ghost) return false;
    if ((player.mapId || '') !== (npc.mapId || '')) return false;
    if ((player.instanceId || '') !== (npc.instanceId || '')) return false;
    if ((player.dungeonId || '') !== (npc.dungeonId || '')) return false;
    return true;
}

function plateFactor(player) {
    if (!player || (player.class !== 'warrior' && player.class !== 'paladin') || !player.equipment) return 1;
    const slots = ['head', 'shoulders', 'chest', 'hands', 'waist', 'legs', 'feet'];
    let plate = 0;
    for (const slot of slots) {
        const piece = player.equipment[slot];
        if (piece && piece.style === 'plate') plate += 1;
    }
    if (!plate) return 1;
    return 1 + plate / slots.length;
}

function noteThreat(npc, actor, damage) {
    if (!npc || !actor || !(damage > 0)) return;
    if (!npc.alive && !npc.dummy) return;
    if (!npc.threat) npc.threat = new Map();
    let row = npc.threat.get(actor.id);
    if (!row) {
        row = { id: actor.id, name: actor.name || 'Fighter', kind: actor.kind || 'player', ownerId: actor.ownerId || '', threat: 0, damage: 0 };
        npc.threat.set(actor.id, row);
    }
    row.name = actor.name || row.name;
    row.kind = actor.kind || row.kind;
    row.ownerId = actor.ownerId || row.ownerId;
    row.damage += damage;
    row.threat += damage * (actor.factor || 1);
    const who = actor.player || (actor.kind === 'player' ? players.get(actor.id) : players.get(actor.ownerId));
    noteOutput(who, 'damage', damage);
}

const METER_MS = 5000;

function noteOutput(player, kind, amount) {
    const n = Math.round(Number(amount) || 0);
    if (!player || n <= 0) return;
    if (!player.meter) player.meter = { damage: [], heal: [] };
    const list = player.meter[kind === 'heal' ? 'heal' : 'damage'];
    const now = Date.now();
    list.push({ t: now, n });
    const cut = now - METER_MS;
    while (list.length && list[0].t < cut) list.shift();
}

function outputRate(player, kind) {
    if (!player || !player.meter) return 0;
    const list = player.meter[kind === 'heal' ? 'heal' : 'damage'];
    if (!list) return 0;
    const now = Date.now();
    const cut = now - METER_MS;
    while (list.length && list[0].t < cut) list.shift();
    let sum = 0;
    for (const row of list) sum += row.n;
    return Math.round((sum / (METER_MS / 1000)) * 10) / 10;
}

function playerThreat(player) {
    return { id: player.persistentId, name: player.name || 'Player', kind: 'player', ownerId: '', factor: plateFactor(player), player };
}

function practiceHit(npc, player, damage, label) {
    if (!npc || !npc.dummy) return false;
    const dealt = Math.max(0, Math.round(damage));
    if (!(dealt > 0)) return true;
    noteThreat(npc, playerThreat(player), dealt);
    const name = npc.name || 'Training dummy';
    tellCombat(player, (label || 'Hit') + ' ' + name + ' for ' + dealt);
    tellParty(player, (player.name || 'Ally') + ' hits ' + name + ' for ' + dealt);
    broadcast({
        type: 'npcHit',
        id: npc.id,
        hp: npc.hp,
        maxHp: npc.maxHp,
        alive: true,
        x: npc.x,
        z: npc.z,
        level: npc.level,
        name: npc.name,
        tint: npc.tint,
        dummy: true,
        wounded: !!npc.wounded,
        damage: dealt
    });
    return true;
}

function threatLiving(npc, row) {
    if (!row) return null;
    if (row.kind === 'player') {
        const player = players.get(row.id);
        if (!sameFight(npc, player)) return null;
        if (!npc.dungeonId && inSettlement(player.x, player.z)) return null;
        return { id: row.id, name: player.name, kind: 'player', player, body: null, x: player.x, z: player.z };
    }
    const owner = players.get(row.ownerId);
    if (!sameFight(npc, owner)) return null;
    const body = row.kind === 'minion' ? owner.minion : owner.pet;
    if (!body || !body.alive || body.hp <= 0) return null;
    if (!npc.dungeonId && inSettlement(body.x, body.z)) return null;
    return { id: row.id, name: body.name || row.name, kind: row.kind, player: owner, body, x: body.x, z: body.z };
}

const THREAT_LEASH = 30;

function maybeJoinPack(npc) {
    if (!npc.pack || npc.elite || !npc.alive) return;
    if (npc.threat && npc.threat.size) return;
    for (const other of npcs.values()) {
        if (other === npc || other.pack !== npc.pack || !other.alive || !other.aggroId) continue;
        if ((other.mapId || '') !== (npc.mapId || '')) continue;
        if ((other.dungeonId || '') !== (npc.dungeonId || '')) continue;
        if (Math.hypot(other.x - npc.x, other.z - npc.z) > 7) continue;
        const player = players.get(other.aggroId);
        if (!sameFight(npc, player)) continue;
        if (!npc.threat) npc.threat = new Map();
        npc.threat.set(player.persistentId, {
            id: player.persistentId,
            name: player.name,
            kind: 'player',
            ownerId: '',
            threat: 1,
            damage: 0
        });
        return;
    }
}

function threatFocus(npc) {
    if (npc.threat && npc.threat.size) {
        const ranked = [...npc.threat.values()].sort((a, b) => b.threat - a.threat || b.damage - a.damage);
        for (const row of ranked) {
            const live = threatLiving(npc, row);
            if (!live) continue;
            if (Math.hypot(live.x - npc.x, live.z - npc.z) > THREAT_LEASH) continue;
            return live;
        }
    }
    const near = npc.dungeonId ? dungeonThreat(npc) : nearestPlayer(npc, AGGRO_RANGE);
    if (!near || (!npc.dungeonId && inSettlement(near.x, near.z))) return null;
    return { id: near.persistentId, name: near.name, kind: 'player', player: near, body: null, x: near.x, z: near.z };
}

let lastThreatSend = 0;
function publishThreat(now) {
    if (now - lastThreatSend < 300) return;
    lastThreatSend = now;
    for (const player of players.values()) {
        if (!player.threatWatch || !player.ws) continue;
        const people = [];
        for (const other of players.values()) {
            if (other.ghost || other.hp <= 0) continue;
            if ((other.mapId || '') !== (player.mapId || '')) continue;
            if ((other.instanceId || '') !== (player.instanceId || '')) continue;
            if (Math.hypot(other.x - player.x, other.z - player.z) > 48) continue;
            people.push({
                name: other.name || 'Player',
                class: other.class || '',
                level: other.level || 1,
                dps: outputRate(other, 'damage'),
                hps: outputRate(other, 'heal')
            });
        }
        const mobs = [];
        for (const npc of npcs.values()) {
            if ((!npc.alive && !npc.dummy) || !npc.threat || !npc.threat.size) continue;
            if ((npc.instanceId || '') !== (player.instanceId || '')) continue;
            if ((npc.dungeonId || '') !== (player.dungeonId || '')) continue;
            const mine = npc.threat.has(player.persistentId) || npc.threat.has(player.persistentId + ':pet') || npc.threat.has(player.persistentId + ':minion');
            const npcMap = npc.mapId || '';
            const playerMap = player.mapId || '';
            if (npcMap && playerMap && npcMap !== playerMap && !mine) continue;
            const dist = Math.hypot(npc.x - player.x, npc.z - player.z);
            if (dist > (mine || npc.dummy ? 80 : 48)) continue;
            let total = 0;
            for (const row of npc.threat.values()) total += row.damage;
            const focus = threatFocus(npc);
            const rows = [...npc.threat.values()].sort((a, b) => b.threat - a.threat).map(row => ({
                name: row.name,
                kind: row.kind,
                threat: Math.round(row.threat),
                damage: Math.round(row.damage),
                pct: total > 0 ? Math.round((row.damage / total) * 100) : 0,
                top: !!(focus && focus.id === row.id)
            }));
            mobs.push({ name: npc.name || 'Mob', level: npc.level || 1, elite: !!npc.elite, rows });
            if (mobs.length >= 6) break;
        }
        send(player.ws, { type: 'threat', people, mobs });
    }
}

function companionStrike(owner, victim, amount, kind) {
    if (!victim || !victim.alive) return;
    const dealt = Math.max(1, Math.round(amount * damageScale(owner.level, victim.level)));
    const body = kind === 'minion' ? owner.minion : owner.pet;
    const petLabel = (body && body.name) || (kind === 'minion' ? 'Minion' : 'Pet');
    if (victim.dummy) {
        noteThreat(victim, {
            id: owner.persistentId + ':' + (kind || 'pet'),
            name: petLabel,
            kind: kind || 'pet',
            ownerId: owner.persistentId,
            factor: 1
        }, dealt);
        enterCombat(owner, Date.now());
        tellCombat(owner, petLabel + ' hits ' + mobTag(victim) + ' for ' + dealt);
        tellParty(owner, (owner.name || 'Ally') + "'s " + petLabel + ' hits ' + mobTag(victim) + ' for ' + dealt);
        broadcast({
            type: 'npcHit',
            id: victim.id,
            hp: victim.hp,
            maxHp: victim.maxHp,
            alive: true,
            x: victim.x,
            z: victim.z,
            level: victim.level,
            name: victim.name,
            tint: victim.tint,
            dummy: true,
            wounded: !!victim.wounded,
            damage: dealt
        });
        return;
    }
    victim.hp -= dealt;
    noteThreat(victim, {
        id: owner.persistentId + ':' + (kind || 'pet'),
        name: (body && body.name) || (kind === 'minion' ? 'Minion' : 'Pet'),
        kind: kind || 'pet',
        ownerId: owner.persistentId,
        factor: 1
    }, dealt);
    enterCombat(owner, Date.now());
    const verb = victim.hp <= 0 ? ' kills ' : ' hits ';
    tellCombat(owner, petLabel + verb + mobTag(victim) + ' for ' + dealt);
    tellParty(owner, (owner.name || 'Ally') + "'s " + petLabel + verb + mobTag(victim) + ' for ' + dealt);
    if (victim.hp <= 0) {
        downNpc(victim);
        const award = awardKill(owner, victim);
        const yaw = owner.rotY || 0;
        const drop = { x: owner.x + Math.sin(yaw) * 1.4, z: owner.z + Math.cos(yaw) * 1.4 };
        let chest = null;
        try {
            chest = spawnChest(victim, award.members, drop);
        } catch (err) {
            chest = null;
        }
        if (!chest) {
            chest = {
                id: 'c' + (chestSeq++),
                x: drop.x,
                z: drop.z,
                level: victim.level || 1,
                items: [{ kind: 'coins', name: 'Coins', qty: Math.max(1, victim.level || 1) }],
                mapId: owner.mapId || currentMapId(),
                spawnedAt: Date.now()
            };
            chests.set(chest.id, chest);
        }
        chest.mark = true;
        const credit = publicChest(chest);
        send(owner.ws, { type: 'chest', chest: credit });
        send(owner.ws, {
            type: 'killCredit',
            name: victim.name || 'it',
            gained: award.gained,
            leveled: award.leveled,
            progress: award.progress || [],
            quests: owner.quests,
            inventory: owner.questDirty ? inventoryOf(owner) : undefined,
            questNote: owner.questNote || '',
            dropAt: 'player',
            chest: credit,
            ...statsOf(owner)
        });
        owner.questDirty = false;
        owner.questNote = '';
    }
    broadcast({
        type: 'npcHit',
        id: victim.id,
        hp: Math.max(0, victim.hp),
        maxHp: victim.maxHp,
        alive: victim.alive,
        x: victim.x,
        z: victim.z,
        level: victim.level,
        name: victim.name,
        tint: victim.tint
    });
    if (victim.ambientGone) npcs.delete(victim.id);
}

function companionPower(owner, heavy) {
    const level = owner.level || 1;
    const stat = ((owner.stats && owner.stats.strength) || 0) + ((owner.stats && owner.stats.intellect) || 0) * 0.5;
    let amount = 2 + level * 0.45 + stat * 0.25;
    if (heavy) amount *= 2.2;
    if ((owner.shoutUntil || 0) > Date.now()) amount *= 1.25;
    return amount;
}

function stepCompanion(body, tx, tz, speed, dt) {
    const dx = tx - body.x;
    const dz = tz - body.z;
    const dist = Math.hypot(dx, dz) || 0;
    if (dist > 0.05) body.rotY = Math.atan2(dx, dz);
    if (dist < 0.2 || speed <= 0) return dist;
    const step = Math.min(speed * dt, dist);
    const nx = body.x + (dx / dist) * step;
    const nz = body.z + (dz / dist) * step;
    if (!blocksClimb(body.x, body.z, nx, nz)) {
        body.x = nx;
        body.z = nz;
    }
    return Math.hypot(tx - body.x, tz - body.z);
}

function companionPrey(owner, body) {
    if (!body || body.mode !== 'attack' || owner.ghost) return null;
    const marked = body.attackId ? npcs.get(body.attackId) : null;
    if (marked && marked.alive && (marked.dummy || !inSettlement(marked.x, marked.z))) return marked;
    const foe = body.attackerId ? npcs.get(body.attackerId) : null;
    const recent = foe && foe.alive && (body.attackerAt || 0) > Date.now() - 4000 && !inSettlement(foe.x, foe.z);
    if (recent && (foe.mapId || '') === (owner.mapId || '') && Math.hypot(foe.x - body.x, foe.z - body.z) < 16) return foe;
    body.mode = 'follow';
    body.attackId = '';
    return null;
}

function tickCompanionBody(owner, body, now, dt) {
    if (!body || !body.alive || owner.ghost) return;
    const prey = companionPrey(owner, body);
    const safe = inSettlement(owner.x, owner.z);
    const chase = prey && (!safe || prey.dummy);
    const fromOwner = Math.hypot(body.x - owner.x, body.z - owner.z);
    let tx = owner.x + Math.sin((owner.rotY || 0) + 2.4) * 1.6;
    let tz = owner.z + Math.cos((owner.rotY || 0) + 2.4) * 1.6;
    let speed = 6;
    if (body.mode === 'stay') {
        speed = 0;
    } else if (chase && fromOwner < 24) {
        tx = prey.x;
        tz = prey.z;
        speed = fromOwner > 12 ? 12 : 6.2;
    } else if (fromOwner > 8) {
        speed = 14;
    }
    stepCompanion(body, tx, tz, speed, dt);
    if (!chase) return;
    if (Math.hypot(prey.x - body.x, prey.z - body.z) > 2.1) return;
    if (now < (body.attackAt || 0)) return;
    const biting = body.bite && now < body.bite;
    body.attackAt = now + (biting ? 2400 : 1600);
    if (biting) body.bite = 0;
    companionStrike(owner, prey, companionPower(owner, biting) * (body.power || 1), body === owner.minion ? 'minion' : 'pet');
}

let lastCompanionSend = 0;

function publicCompanion(owner, kind) {
    const body = kind === 'pet' ? owner.pet : owner.minion;
    if (!body) return null;
    return {
        id: owner.persistentId + ':' + kind,
        ownerId: owner.persistentId,
        kind,
        model: kind === 'pet' ? 'wolf' : 'cultist',
        name: body.name,
        hp: body.hp > 0 ? Math.max(1, Math.floor(body.hp)) : 0,
        maxHp: body.maxHp || 1,
        x: body.x,
        z: body.z,
        rotY: body.rotY || 0,
        alive: !!body.alive && body.hp > 0,
        mode: body.mode || 'follow',
        mapId: owner.mapId || '',
        dungeonId: owner.dungeonId || '',
        instanceId: owner.instanceId || ''
    };
}

function tickCompanions(now, dt) {
    for (const player of players.values()) {
        if (player.pet && hasSpecial(player, 'call-pet')) {
            const next = petDerived(player);
            if (player.pet.alive && (player.pet.maxHp !== next.maxHp || player.pet.armor !== next.armor || player.pet.level !== next.level)) {
                const full = player.pet.hp >= player.pet.maxHp - 0.5;
                player.pet.maxHp = next.maxHp;
                player.pet.level = next.level;
                player.pet.armor = next.armor;
                player.pet.stamina = next.stamina;
                player.pet.strength = next.strength;
                if (full) player.pet.hp = next.maxHp;
                else if (player.pet.hp > next.maxHp) player.pet.hp = next.maxHp;
            } else {
                player.pet.level = next.level;
                player.pet.armor = next.armor;
                player.pet.stamina = next.stamina;
                player.pet.strength = next.strength;
            }
            if (player.pet.alive && !player.ghost) {
                if (!player.dungeonId && inSettlement(player.pet.x, player.pet.z)) player.pet.attackerId = '';
                tickCompanionBody(player, player.pet, now, dt);
                if (player.pet.hp > 0 && player.pet.hp < player.pet.maxHp && now >= (player.combatUntil || 0)) {
                    player.pet.hp = Math.min(player.pet.maxHp, player.pet.hp + dt * player.pet.maxHp * 0.04);
                }
                const away = Math.hypot((player.pet.x || 0) - player.x, (player.pet.z || 0) - player.z);
                if (away > 42) {
                    player.pet.alive = false;
                    player.pet.hp = 0;
                    player.pet.mode = 'follow';
                    player.pet.cause = 'far';
                    send(player.ws, { type: 'petResult', ok: false, reason: 'Your pet fell too far behind', command: 'down', alive: false, hp: 0, maxHp: player.pet.maxHp, mode: 'follow' });
                }
            }
        }
        if (player.minion) {
            if (now >= player.minion.until || !player.minion.alive || player.ghost) player.minion = null;
            else tickCompanionBody(player, player.minion, now, dt);
        }
    }
    if (now - lastCompanionSend < 150) return;
    lastCompanionSend = now;
    const rows = [];
    for (const player of players.values()) {
        if (player.pet && hasSpecial(player, 'call-pet') && player.pet.alive && !player.ghost) rows.push(publicCompanion(player, 'pet'));
        if (player.minion && player.minion.alive) rows.push(publicCompanion(player, 'minion'));
    }
    for (const player of players.values()) {
        const list = rows.filter(row => row && sameView(player, row));
        if (player.pet && hasSpecial(player, 'call-pet') && !player.ghost) {
            const mine = publicCompanion(player, 'pet');
            if (mine && !list.some(row => row.id === mine.id)) list.push(mine);
        }
        send(player.ws, { type: 'companions', list });
    }
}

function companionGuard(npc, player) {
    const near = (body) => body && body.alive && body.hp > 0 && Math.hypot((body.x || 0) - npc.x, (body.z || 0) - npc.z) < 2.6;
    if (near(player.minion)) return player.minion;
    if (player.pet && player.pet.mode === 'attack' && near(player.pet)) return player.pet;
    return null;
}

function raiseMinion(player, greater) {
    const maxHp = Math.max(10, Math.round((player.maxHp || 20) * (greater ? 0.85 : 0.5)));
    player.minion = {
        name: greater ? 'Dread Guard' : 'Risen',
        hp: maxHp,
        maxHp,
        x: player.x + Math.sin(player.rotY || 0) * 1.4,
        z: player.z + Math.cos(player.rotY || 0) * 1.4,
        rotY: player.rotY || 0,
        mode: 'attack',
        alive: true,
        attackAt: 0,
        until: Date.now() + (greater ? 25000 : 20000),
        power: greater ? 1.55 : 1
    };
}

function castSpecial(player, id) {
    if (!hasSpecial(player, id)) return 'Not trained';
    if (player.ghost) return 'You are a ghost';
    const now = Date.now();
    const cdMax = ABILITY_COOLDOWN[id] || 20000;
    const left = cooldownLeft(player, id, now);
    if (left > 0) return { error: 'Not ready', cd: left, cdMax };
    if (id === 'battle-shout') {
        player.shoutUntil = now + 15000;
        startCooldown(player, id, cdMax, now);
        return { note: 'Your attacks hit harder', cd: cdMax, cdMax };
    }
    if (id === 'rally') {
        const before = player.hp;
        const healed = Math.max(1, Math.round(player.maxHp * 0.4));
        player.hp = Math.min(player.maxHp, player.hp + healed);
        noteOutput(player, 'heal', player.hp - before);
        startCooldown(player, id, cdMax, now);
        tellParty(player, (player.name || 'Ally') + ' heals themself for ' + healed, 'heal');
        return { heal: healed, cd: cdMax, cdMax };
    }
    if (id === 'frost-armor') {
        const amount = Math.max(6, Math.round(8 + (player.level || 1) * 1.5 + ((player.stats && player.stats.intellect) || 0)));
        player.absorb = Math.max(now < (player.absorbUntil || 0) ? (player.absorb || 0) : 0, amount);
        player.absorbUntil = now + 20000;
        startCooldown(player, id, cdMax, now);
        return { shield: player.absorb, cd: cdMax, cdMax };
    }
    if (id === 'blink') {
        let landed = false;
        const yaw = player.rotY || 0;
        for (const dist of [8, 6, 4]) {
            let x = player.x + Math.sin(yaw) * dist;
            let z = player.z + Math.cos(yaw) * dist;
            if (player.dungeonId) {
                const cave = dungeonById(player.dungeonId);
                if (!cave) break;
                const held = dungeonClamp(cave, x, z);
                if (dungeonBlocked(cave, player.x, player.z, held.x, held.z)) continue;
                x = held.x;
                z = held.z;
            } else {
                const spot = clampWorld(x, z, 1.2);
                if (blocksClimb(player.x, player.z, spot.x, spot.z)) continue;
                if (waterAt(spot.x, spot.z) && !waterAt(player.x, player.z)) continue;
                x = spot.x;
                z = spot.z;
            }
            player.x = x;
            player.z = z;
            landed = true;
            break;
        }
        if (!landed) return 'The way is blocked';
        startCooldown(player, id, cdMax, now);
        return { moved: true, x: player.x, z: player.z, cd: cdMax, cdMax, note: 'Blink' };
    }
    if (id === 'raise-dead' || id === 'dread-guard') {
        if (inSettlement(player.x, player.z)) return 'This camp is safe';
        raiseMinion(player, id === 'dread-guard');
        startCooldown(player, id, cdMax, now);
        return { note: id === 'dread-guard' ? 'A dread guard rises' : 'A corpse rises', cd: cdMax, cdMax };
    }
    if (id === 'evasion' || id === 'divine-shield') {
        const amount = Math.max(6, Math.round(8 + (player.level || 1) * (id === 'divine-shield' ? 1.6 : 1.2) + ((player.stats && player.stats.stamina) || 0)));
        player.absorb = Math.max(now < (player.absorbUntil || 0) ? (player.absorb || 0) : 0, amount);
        player.absorbUntil = now + 12000;
        startCooldown(player, id, cdMax, now);
        return { shield: player.absorb, cd: cdMax, cdMax };
    }
    if (id === 'adrenaline') {
        player.shoutUntil = now + 15000;
        startCooldown(player, id, cdMax, now);
        return { note: 'Your attacks hit harder', cd: cdMax, cdMax };
    }
    if (id === 'blessing') {
        const before = player.hp;
        const healed = Math.max(1, Math.round(player.maxHp * 0.35));
        player.hp = Math.min(player.maxHp, player.hp + healed);
        noteOutput(player, 'heal', player.hp - before);
        startCooldown(player, id, cdMax, now);
        tellParty(player, (player.name || 'Ally') + ' heals themself for ' + healed, 'heal');
        return { heal: healed, cd: cdMax, cdMax };
    }
    return 'Nothing happened';
}

function commandPet(player, command) {
    if (!hasSpecial(player, 'call-pet') || !player.pet) return 'You have no pet';
    const now = Date.now();
    if (command === 'call') {
        if (player.pet.alive && player.pet.hp > 0) {
            player.pet.mode = 'follow';
            return null;
        }
        const fromDeath = player.pet.cause !== 'far';
        if (fromDeath) {
            const left = cooldownLeft(player, 'pet-call', now);
            if (left > 0) return 'Not ready';
        }
        if ((player.mana || 0) < 15) return 'Not enough mana';
        player.mana -= 15;
        noteMana(player);
        const yaw = player.rotY || 0;
        player.pet.alive = true;
        player.pet.hp = player.pet.maxHp;
        player.pet.x = player.x + Math.sin(yaw) * 1.4;
        player.pet.z = player.z + Math.cos(yaw) * 1.4;
        player.pet.rotY = yaw;
        player.pet.mode = 'follow';
        player.pet.cause = '';
        if (fromDeath) startCooldown(player, 'pet-call', 8000, now);
        return null;
    }
    if (!player.pet.alive || player.pet.hp <= 0) return 'Summon your pet first';
    if (command === 'follow') {
        player.pet.mode = 'follow';
        player.pet.attackId = '';
    } else if (command === 'stay') {
        player.pet.mode = 'stay';
        player.pet.attackId = '';
    } else if (command === 'attack') {
        const focus = playerFocus(player);
        if (!focus) return 'Select a target';
        player.pet.mode = 'attack';
        player.pet.attackId = focus.id;
    } else if (command === 'heal') {
        if (player.pet.hp >= player.pet.maxHp - 0.5) return 'Your pet is fine';
        if ((player.mana || 0) < 10) return 'Not enough mana';
        player.mana -= 10;
        noteMana(player);
        const amount = Math.max(6, Math.round(player.pet.maxHp * 0.45));
        const before = player.pet.hp;
        player.pet.hp = Math.min(player.pet.maxHp, before + amount);
        player.pet.healed = Math.round(player.pet.hp - before);
        noteOutput(player, 'heal', player.pet.healed);
        tellParty(player, (player.name || 'Ally') + ' heals ' + (player.pet.name || 'Wolf') + ' for ' + player.pet.healed, 'heal');
    } else if (command === 'bite') {
        if (!hasSpecial(player, 'pet-bite')) return 'A trainer teaches Bite at level 40';
        if (!playerFocus(player)) return 'Select a target';
        const left = cooldownLeft(player, 'pet-bite', now);
        if (left > 0) return 'Not ready';
        player.pet.mode = 'attack';
        player.pet.attackId = playerFocus(player).id;
        player.pet.bite = now + 2500;
        startCooldown(player, 'pet-bite', 8000, now);
    } else return 'Unknown order';
    return null;
}

function tickNpcs() {
    const now = Date.now();
    const dt = Math.min(0.1, (now - lastNpcTick) / 1000);
    lastNpcTick = now;
    tickEscorts(dt, now);
    tickFolk(dt, now);
    tickCrafting(now);
    tickResourceRespawn(now);
    refreshNpcZones();
    for (const area of activeAreas.values()) tickAreaSpawns(area, now);

    for (const npc of npcs.values()) {
        if (npc.dummy) {
            npc.alive = true;
            npc.aggroId = null;
            npc.x = npc.homeX;
            npc.z = npc.homeZ;
            npc.hp = npc.wounded ? Math.round(npc.maxHp * 0.3) : npc.maxHp;
            continue;
        }
        const popNpcMap = pushMap(npc.mapId);
        try {
        if (!npc.alive) {
            if (npc.dungeonId) continue;
            if (npc.herd) {
                const crowded = aliveKindNear(npc.homeX, npc.homeZ, npc.kind, 70, npc.mapId) >= 6;
                if (!herdStillNeeded(npc) || crowded) {
                    if (now >= (npc.respawnAt || 0)) dropQuestMob(npc);
                } else if (now >= (npc.respawnAt || 0)) respawnHerd(npc);
                continue;
            }
            if (now >= npc.respawnAt) {
                if (npc.pinned) respawnPinned(npc);
                else placeNpc(npc);
            }
            continue;
        }
        if (npc.guardId) {
            const civ = CIVILIANS.find(entry => entry.id === npc.guardId);
            const quest = QUESTS[npc.questId];
            const playerNear = civ && [...players.values()].some(entry => {
                const row = entry.quests && entry.quests[npc.questId];
                return row && row.state === 'active' && !row.failed && Math.hypot(entry.x - civ.x, entry.z - civ.z) < 42;
            });
            if (civ && quest && playerNear && !nearestPlayer(npc, AGGRO_RANGE) && !inSettlement(civ.x, civ.z)) {
                const dx = civ.x - npc.x;
                const dz = civ.z - npc.z;
                const dist = Math.hypot(dx, dz) || 0;
                npc.rotY = Math.atan2(dx, dz);
                if (dist <= 1.8) {
                    if (now >= npc.attackAt) {
                        npc.attackAt = now + (quest.attackEvery || 2800);
                        quest.guardHp = (quest.guardHp || 0) - 4;
                        if (quest.guardHp <= 0) failProtect(npc.questId);
                    }
                    continue;
                }
                const step = Math.min(3.2 * dt, dist);
                npc.x += (dx / dist) * step;
                npc.z += (dz / dist) * step;
                continue;
            }
        }
        if (!npc.dungeonId && !npc.guardId && inSettlement(npc.x, npc.z)) {
            const out = outsideSettlement(npc.x, npc.z);
            const dx = out.x - npc.x;
            const dz = out.z - npc.z;
            const dist = Math.hypot(dx, dz) || 1;
            const step = Math.min(3.6 * dt, dist);
            npc.x += (dx / dist) * step;
            npc.z += (dz / dist) * step;
            npc.rotY = Math.atan2(dx, dz);
            npc.aggroId = null;
            continue;
        }
        maybeJoinPack(npc);
        const focus = threatFocus(npc);
        if (!focus) npc.aggroId = null;
        const homeX = Number.isFinite(npc.homeX) ? npc.homeX : npc.x;
        const homeZ = Number.isFinite(npc.homeZ) ? npc.homeZ : npc.z;
        if (!Number.isFinite(npc.x) || !Number.isFinite(npc.z)) {
            npc.x = homeX;
            npc.z = homeZ;
            if (npc.threat) npc.threat.clear();
            npc.aggroId = null;
            continue;
        }
        let tx = npc.wanderX;
        let tz = npc.wanderZ;
        let speed = 1.7;
        let focusNow = focus;
        if (focusNow) {
            npc.aggroId = focusNow.kind === 'player' ? focusNow.player.persistentId : focusNow.id;
            tx = focusNow.x;
            tz = focusNow.z;
            speed = 3.8;
        } else if (now > npc.wanderUntil) {
            pickWander(npc);
            tx = npc.wanderX;
            tz = npc.wanderZ;
        }
        const lured = npc.lure && (npc.lure.until || 0) > now;
        if (lured) {
            tx = npc.lure.x;
            tz = npc.lure.z;
            speed = 3.4;
            focusNow = null;
            npc.aggroId = null;
        } else if (npc.lure) npc.lure = null;
        if ((npc.slowUntil || 0) > now) speed *= 0.4;
        const dx = tx - npc.x;
        const dz = tz - npc.z;
        const dist = Math.hypot(dx, dz);
        const pureCaster = npc.style === 'caster' || npc.kind === 'wisp';
        const cultist = npc.kind === 'cultist';
        let casting = pureCaster;
        if (cultist) {
            if (npc.cultistCast == null) npc.cultistCast = true;
            casting = !!npc.cultistCast;
        }
        const attackReach = casting ? 8.4 : NPC_HIT_RANGE;
        if (focusNow && dist <= attackReach) {
            const owner = focusNow.player;
            const victim = focusNow.kind === 'player' ? owner : focusNow.body;
            if (!npc.dungeonId && victim && inSettlement(victim.x, victim.z)) {
                npc.aggroId = null;
                if (npc.threat) npc.threat.delete(focusNow.id);
                continue;
            }
            const shielded = focusNow.kind === 'player' && now < (owner.invulnUntil || 0);
            if (victim && now >= npc.attackAt && !shielded) {
                npc.attackAt = now + (casting ? 1800 : 1400);
                if (cultist) npc.cultistCast = !casting;
                let damage = npc.elite
                    ? (focusNow.kind === 'pet' ? petEliteHit(npc, victim) : eliteStrike(npc, victim))
                    : mobHitDamage(npc, victim, casting);
                if (!npc.elite && cultist && !casting) damage = Math.max(1, Math.round(damage * 0.7));
                const bolt = npc.kind === 'wisp' ? '#7ee7ff' : npc.kind === 'cultist' ? '#d56bff' : '#b46bff';
                if (focusNow.kind !== 'player') {
                    victim.hp = Math.max(0, victim.hp - damage);
                    enterCombat(owner, now);
                    victim.combatUntil = now + COMBAT_HOLD;
                    victim.attackerId = npc.id;
                    victim.attackerAt = now;
                    if (victim.hp <= 0) {
                        victim.alive = false;
                        if (victim === owner.pet) {
                            victim.cause = 'dead';
                            send(owner.ws, { type: 'petResult', ok: false, reason: 'Your pet has fallen', command: 'down', alive: false, hp: 0, maxHp: victim.maxHp, mode: victim.mode });
                        }
                        if (victim === owner.minion) owner.minion = null;
                    }
                    const petLabel = victim.name || (focusNow.kind === 'minion' ? 'Minion' : 'Pet');
                    const gap = Math.max(0, Math.round(dist));
                    const taken = mobTag(npc) + (victim.hp <= 0 ? ' kills ' : ' hits ') + petLabel + ' for ' + damage + ' (' + gap + 'm)';
                    tellCombat(owner, taken);
                    tellParty(owner, mobTag(npc) + (victim.hp <= 0 ? ' kills ' : ' hits ') + (owner.name || 'Ally') + "'s " + petLabel + ' for ' + damage);
                    const swing = { type: 'npcAttack', id: npc.id, style: casting ? 'caster' : (npc.style || ''), color: bolt, x: npc.x, z: npc.z, tx: victim.x, tz: victim.z };
                    for (const watcher of players.values()) {
                        if ((watcher.mapId || '') !== (npc.mapId || '')) continue;
                        if ((watcher.instanceId || '') !== (npc.instanceId || '')) continue;
                        if (npc.dungeonId && watcher.dungeonId !== npc.dungeonId) continue;
                        if (Math.hypot(watcher.x - npc.x, watcher.z - npc.z) > 70) continue;
                        send(watcher.ws, swing);
                    }
                    continue;
                }
                let absorbed = 0;
                if ((owner.absorbUntil || 0) > now && owner.absorb > 0) {
                    absorbed = Math.min(owner.absorb, damage);
                    owner.absorb -= absorbed;
                    damage -= absorbed;
                }
                if (damage > 0) {
                    owner.hp = Math.max(0, owner.hp - damage);
                    knockRider(owner);
                }
                dropStealth(owner, 'You are seen');
                enterCombat(owner, now);
                if (owner.pet && owner.pet.alive) {
                    owner.pet.attackerId = npc.id;
                    owner.pet.attackerAt = now;
                }
                send(owner.ws, { type: 'hurt', damage, absorbed, attackerId: npc.id, attacker: npc.level, ...statsOf(owner) });
                const swing = { type: 'npcAttack', id: npc.id, style: casting ? 'caster' : (npc.style || ''), color: bolt, x: npc.x, z: npc.z, tx: owner.x, tz: owner.z };
                for (const watcher of players.values()) {
                    if ((watcher.mapId || '') !== (npc.mapId || '')) continue;
                    if ((watcher.instanceId || '') !== (npc.instanceId || '')) continue;
                    if (npc.dungeonId && watcher.dungeonId !== npc.dungeonId) continue;
                    if (Math.hypot(watcher.x - npc.x, watcher.z - npc.z) > 70) continue;
                    send(watcher.ws, swing);
                }
                if (owner.hp <= 0) becomeGhost(owner, now);
            }
            if (dist <= NPC_HIT_RANGE) {
                npc.rotY = Math.atan2(dx, dz);
                continue;
            }
        }
        if (dist < 0.4) {
            if (lured) continue;
            if (!focusNow) pickWander(npc);
            continue;
        }
        const step = Math.min(speed * dt, dist);
        npc.x += (dx / dist) * step;
        npc.z += (dz / dist) * step;
        if (npc.dungeonId) {
            const cave = dungeonById(npc.dungeonId);
            if (cave) {
                const held = dungeonClamp(cave, npc.x, npc.z);
                npc.x = held.x;
                npc.z = held.z;
            }
        }
        npc.rotY = Math.atan2(dx, dz);
        } finally {
            popNpcMap();
        }
    }

    tickDungeonResets(now);
    tickChapelBosses(now);
    tickHazards(now);

    for (const player of players.values()) {
        if (!player.ghost) {
            const intellect = (player.stats && player.stats.intellect) || 0;
            const stamina = (player.stats && player.stats.stamina) || 0;
            if (player.mana < player.maxMana) {
                const rate = 0.8 + intellect * 0.15 + stamina * 0.05;
                player.mana = Math.min(player.maxMana, player.mana + dt * rate);
            }
            if (now >= (player.combatUntil || 0) && player.hp > 0 && player.hp < player.maxHp) {
                player.hp = Math.min(player.maxHp, player.hp + dt * player.maxHp * 0.04);
            }
        }
        if ((player.absorbUntil || 0) <= now) player.absorb = 0;
        const shownMana = Math.floor(player.mana);
        const shownHp = Math.floor(player.hp);
        const shownAbsorb = Math.floor(player.absorb || 0);
        if ((shownMana !== player.manaShown || shownHp !== player.hpShown || shownAbsorb !== player.absorbShown) && now - player.manaSent > 800) {
            player.manaShown = shownMana;
            player.hpShown = shownHp;
            player.absorbShown = shownAbsorb;
            player.manaSent = now;
            send(player.ws, { type: 'stats', ...statsOf(player) });
        }
    }

    for (const [id, chest] of chests) {
        if (now - chest.spawnedAt > 60000) {
            chests.delete(id);
            broadcastMap(chest.mapId || '', { type: 'chestGone', id });
        }
    }

    if (now - lastNpcBroadcast > 100) {
        lastNpcBroadcast = now;
        for (const player of players.values()) publishNpcs(player);
    }
    syncPartyVitals();
    syncQuestActors(now);
    tickCompanions(now, dt);
    publishThreat(now);
}

setInterval(tickNpcs, 50);

function broadcast(data, excludeWs = null) {
    const msg = JSON.stringify(data);
    for (const client of wss.clients) {
        if (client !== excludeWs && client.readyState === 1) client.send(msg);
    }
}

function send(ws, data) {
    if (ws.readyState === 1) ws.send(JSON.stringify(data));
}

wss.on('connection', (ws) => {
    let sessionId = null;

    ws.on('message', (raw) => {
        let data;
        try {
            data = JSON.parse(raw.toString());
        } catch {
            return;
        }

        if (data.type === 'hello') {
            if (sessionId) return;
            let persistentId = String(data.persistentId || '');
            if (!/^[a-zA-Z0-9_-]{6,64}$/.test(persistentId)) {
                persistentId = Math.random().toString(36).slice(2, 12);
            }
            const name = sanitizeName(data.name);
            if (!save.players[persistentId]) {
                save.players[persistentId] = { name, wood: 0, stone: 0, color: colorFor(persistentId), level: 1, xp: 0 };
            } else if (data.name) {
                save.players[persistentId].name = name;
            }
            const prof = save.players[persistentId];
            if (!prof.color) prof.color = colorFor(persistentId);
            prof.level = Math.max(1, Math.min(MAX_LEVEL, Math.round(Number(prof.level) || 1)));
            prof.xp = prof.level >= MAX_LEVEL ? 0 : (prof.xp || 0);
            prof.armor = prof.armor || 0;
            loadInventory(prof);
            loadCharacter(prof);
            prof.actionbar = sanitizeActionBar(prof.actionbar, prof);

            const existing = players.get(persistentId);
            if (existing && existing.ws !== ws) {
                existing.ws._replaced = true;
                try { existing.ws.close(); } catch { /* already closing */ }
            }

            const spawn = readSpawn(prof);
            prof.spawn = spawn;
            const cave = dungeonById(prof.dungeonId);
            const savedMap = prof.mapId || (spawn && spawn.mapId) || '';
            let rejoin = null;
            if (cave) {
                for (const row of instances.values()) {
                    if (row.dungeonId !== cave.id || (row.mapId || '') !== savedMap) continue;
                    if ((row.members || []).includes(persistentId)) rejoin = row;
                }
            }
            const inside = !!rejoin;
            const kicked = cave && !rejoin ? { x: cave.portal.x + 3, z: cave.portal.z } : null;
            if (kicked) {
                prof.dungeonId = '';
                prof.dungeonX = 0;
                prof.dungeonZ = 0;
            }
            const player = {
                ws,
                persistentId,
                dungeonId: inside ? cave.id : '',
                instanceId: inside ? rejoin.id : '',
                x: inside ? Number(prof.dungeonX) || spawn.x : (kicked ? kicked.x : spawn.x),
                y: inside ? 0.2 : 0,
                z: inside ? Number(prof.dungeonZ) || spawn.z : (kicked ? kicked.z : spawn.z),
                rotY: 0,
                tool: 'axe',
                name: prof.name,
                color: prof.color,
                level: prof.level,
                xp: prof.xp,
                maxHp: maxHpFor(prof.level),
                hp: maxHpFor(prof.level),
                maxMana: maxManaFor({ level: prof.level, talents: prof.talents }),
                mana: maxManaFor({ level: prof.level, talents: prof.talents }),
                manaShown: -1,
                hpShown: -1,
                absorb: 0,
                absorbUntil: 0,
                absorbShown: -1,
                manaSent: 0,
                armor: 0,
                legacyArmor: prof.legacyArmor || 0,
                class: prof.class,
                look: prof.look || prof.class || '',
                equipment: Object.fromEntries(EQUIP_SLOTS.map(slot => {
                    const piece = prof.equipment[slot] ? copySlot(prof.equipment[slot]) : null;
                    if (piece) piece.worn = true;
                    return [slot, piece];
                })),
                trained: prof.trained.slice(),
                talents: { ...prof.talents },
                spellRanks: { ...prof.spellRanks },
                specials: Array.isArray(prof.specials) ? prof.specials.slice() : [],
                pet: null,
                minion: null,
                focusId: '',
                shoutUntil: 0,
                recipes: Array.isArray(prof.recipes) ? prof.recipes.slice() : [],
                craftSkill: JSON.parse(JSON.stringify(prof.craftSkill || {})),
                quests: JSON.parse(JSON.stringify(prof.quests || {})),
                bagSlots: prof.bagSlots || 0,
                bags: Array.isArray(prof.bags) ? prof.bags.map(bag => {
                    const copy = copySlot(bag);
                    if (copy) copy.worn = true;
                    return copy;
                }) : [],
                bank: Array.isArray(prof.bank) ? prof.bank.map(copySlot) : [],
                coins: prof.coins || 0,
                materials: Object.assign(blankMaterials(), prof.materials || {}),
                slots: prof.slots.map(copySlot),
                actionbar: prof.actionbar,
                invulnUntil: 0,
                combatUntil: 0,
                lastGather: 0,
                lastAttack: 0,
                lastMoveAt: Date.now(),
                actionBucket: { n: 0, start: Date.now() },
                supervise: false,
                ghost: false,
                mounted: false,
                horse: !!prof.horse,
                pvp: !!prof.pvp,
                corpse: null,
                spawn,
                mapId: spawn.mapId || currentMapId(),
                explored: new Set(Array.isArray(prof.explored) ? prof.explored.filter(key => typeof key === 'string') : []),
                persistentId,
                partyId: null
            };
            players.set(persistentId, player);
            if (!inside) {
                const clear = besideFolk(player.x, player.z, player.mapId || '');
                player.x = clear.x;
                player.z = clear.z;
            }
            if (!player.class && CLASS_KITS[data.class]) chooseClass(player, data.class);
            refreshDerived(player);
            ensurePet(player, prof.pet);
            revealFog(player);
            sessionId = persistentId;
            notePlace(player);
            scheduleSave();
            const scene = sceneFor(player);

            send(ws, {
                type: 'welcome',
                id: persistentId,
                name: player.name,
                color: player.color,
                inventory: inventoryOf(player),
                stats: statsOf(player),
                npcs: scene.npcs,
                civilians: scene.civilians,
                camps: scene.camps,
                spawn: player.spawn,
                quests: player.quests,
                questDefs: publicQuests(),
                chests: scene.chests,
                actionbar: player.actionbar,
                character: publicCharacter(player),
                resources: resourcesFor(player.mapId || currentMapId()),
                fog: scene.fog,
                world: scene.world,
                mapId: scene.mapId,
                maps: scene.maps,
                dungeons: scene.world.dungeons,
                dungeon: player.dungeonId ? { id: player.dungeonId, x: player.x, y: 0.2, z: player.z } : null,
                place: inside ? null : { x: player.x, z: player.z },
                supervise: !!player.supervise,
                trade: tradePayload(player).trade,
                players: Array.from(players.entries())
                    .filter(([pid, p]) => pid !== persistentId && inInterest(player, p))
                    .map(([pid, p]) => publicPlayer(pid, p))
            });
            seedNpcSeen(player, scene.npcs);
            broadcastSeen(player, { type: 'join', ...publicPlayer(persistentId, player) });
            send(ws, { type: 'friends', friendKey: ensureFriendKey(prof), ...publicFriends(persistentId) });
            player.friendAnnounced = true;
            tellFriendPresence(persistentId, true, false);
            return;
        }

        const player = sessionId ? players.get(sessionId) : null;
        if (!player || player.ws !== ws) return;
        const actionHit = takeActionSlot(player.actionBucket || { n: 0, start: Date.now() });
        player.actionBucket = actionHit.bucket;
        if (!actionHit.ok && data.type !== 'update') {
            send(ws, { type: 'note', text: 'Slow down' });
            return;
        }
        const popMap = pushMap(player.mapId);
        try {

        if (data.type === 'threatWatch') {
            player.threatWatch = !!data.on;
            return;
        }

        if (data.type === 'update') {
            const prevX = player.x;
            const prevZ = player.z;
            const nowMove = Date.now();
            const dtMs = Math.max(0, nowMove - (player.lastMoveAt || nowMove));
            player.lastMoveAt = nowMove;
            acceptMount(player, data.mounted);
            const wantX = typeof data.x === 'number' ? data.x : prevX;
            const wantZ = typeof data.z === 'number' ? data.z : prevZ;
            const moved = clampMove(prevX, prevZ, wantX, wantZ, dtMs, {
                mounted: !!player.mounted,
                sprint: !!data.sprint
            });
            player.x = moved.x;
            player.z = moved.z;
            if (typeof data.y === 'number') player.y = data.y;
            if (player.dungeonId) {
                const cave = dungeonById(player.dungeonId);
                if (!cave) player.dungeonId = '';
                else {
                    // A move from the overworld portal is still in flight when the entrance is set.
                    // Clamping that spot picks whichever end of the path is nearer, often the back.
                    if (Math.hypot(player.x - prevX, player.z - prevZ) > 80) {
                        player.x = prevX;
                        player.z = prevZ;
                    }
                    const held = dungeonClamp(cave, player.x, player.z);
                    if (dungeonBlocked(cave, prevX, prevZ, held.x, held.z)) {
                        const back = dungeonClamp(cave, prevX, prevZ);
                        const outside = Math.hypot(back.x - prevX, back.z - prevZ) > 0.3;
                        player.x = outside ? held.x : prevX;
                        player.z = outside ? held.z : prevZ;
                    } else {
                        player.x = held.x;
                        player.z = held.z;
                    }
                    player.y = 0.2;
                    if (typeof data.rotY === 'number') player.rotY = data.rotY;
                    if (data.tool === 'axe' || data.tool === 'pickaxe' || data.tool === 'sword' || data.tool === 'staff') player.tool = data.tool;
                    if (moved.corrected || Math.hypot(player.x - wantX, player.z - wantZ) > 0.45) {
                        send(ws, { type: 'teleport', x: player.x, y: 0.2, z: player.z, add: [], quiet: true });
                    }
                    broadcastSeen(player, { type: 'update', ...publicPlayer(sessionId, player) });
                    if (notePlace(player)) scheduleSave();
                    return;
                }
            }
            const edge = clampWorld(player.x, player.z, 2.2);
            const tooFar = swimTooFar(edge.x, edge.z);
            const leavingShore = tooFar && !swimTooFar(prevX, prevZ);
            const deeper = tooFar && boundaryInset(edge.x, edge.z) < boundaryInset(prevX, prevZ) - 0.2;
            if (blocksClimb(prevX, prevZ, edge.x, edge.z) || leavingShore || deeper) {
                player.x = prevX;
                player.z = prevZ;
            } else {
                player.x = edge.x;
                player.z = edge.z;
            }
            if (typeof data.rotY === 'number') player.rotY = data.rotY;
            if (data.tool === 'axe' || data.tool === 'pickaxe' || data.tool === 'sword' || data.tool === 'staff') player.tool = data.tool;
            if (moved.corrected || Math.hypot(player.x - wantX, player.z - wantZ) > 0.6) {
                send(ws, { type: 'teleport', x: player.x, y: terrainHeight(player.x, player.z), z: player.z, add: [], quiet: true });
            }
            const revealed = revealFog(player);
            broadcastSeen(player, { type: 'update', ...publicPlayer(sessionId, player) });
            if (revealed.length) send(ws, { type: 'fog', add: revealed });
            if (notePlace(player)) scheduleSave();
            noteTravel(player);
            return;
        }

        if (data.type === 'teleport') {
            if (player.dungeonId) {
                send(ws, { type: 'teleport', x: player.x, y: 0.2, z: player.z, add: [], quiet: true });
                send(ws, { type: 'note', text: 'The only way out is the portal' });
                return;
            }
            if (!player.supervise) {
                send(ws, { type: 'teleport', x: player.x, y: terrainHeight(player.x, player.z), z: player.z, add: [], quiet: true });
                send(ws, { type: 'note', text: 'Map teleport needs Supervisor mode' });
                return;
            }
            const edge = clampWorld(Number(data.x), Number(data.z), 2.2);
            player.x = edge.x;
            player.z = edge.z;
            player.y = terrainHeight(player.x, player.z);
            player.lastMoveAt = Date.now();
            const revealed = revealFog(player);
            broadcastSeen(player, { type: 'update', ...publicPlayer(sessionId, player) });
            send(ws, { type: 'teleport', x: player.x, y: player.y, z: player.z, add: revealed });
            return;
        }

        if (data.type === 'enterDungeon') {
            const cave = dungeonById(data.id);
            if (!cave || player.dungeonId) {
                send(ws, { type: 'dungeon', ok: false, reason: player.dungeonId ? 'Already inside' : 'No such dungeon' });
                return;
            }
            if (Math.hypot(player.x - cave.portal.x, player.z - cave.portal.z) > 4.5) {
                send(ws, { type: 'dungeon', ok: false, reason: 'Too far from the portal' });
                return;
            }
            const error = enterDungeonRun(player, cave);
            if (error) send(ws, { type: 'dungeon', ok: false, reason: error });
            return;
        }

        if (data.type === 'exitDungeon') {
            const cave = dungeonById(player.dungeonId);
            if (!cave) {
                player.dungeonId = '';
                player.instanceId = '';
                send(ws, { type: 'dungeon', ok: false, reason: 'You are not inside' });
                return;
            }
            if (player.instanceId || cave.instanced) {
                const samples = cave.samples && cave.samples.length ? cave.samples : cave.points;
                const mouth = dungeonWorld(cave, samples[0][0], samples[0][1]);
                if (Math.hypot(player.x - mouth.x, player.z - mouth.z) > 4.5) {
                    send(ws, { type: 'dungeon', ok: false, reason: 'The portal is at the entrance' });
                    return;
                }
                leaveChapel(player);
                return;
            }
            const samples = cave.samples && cave.samples.length ? cave.samples : cave.points;
            const mouth = dungeonWorld(cave, samples[0][0], samples[0][1]);
            if (Math.hypot(player.x - mouth.x, player.z - mouth.z) > 4.5) {
                send(ws, { type: 'dungeon', ok: false, reason: 'The portal is at the entrance' });
                return;
            }
            player.dungeonId = '';
            player.x = cave.portal.x + 3;
            player.z = cave.portal.z;
            player.y = terrainHeight(player.x, player.z);
            savePlayer(player);
            send(ws, { type: 'dungeon', ok: true, action: 'exit', x: player.x, y: player.y, z: player.z });
            broadcastSeen(player, { type: 'update', ...publicPlayer(sessionId, player) });
            return;
        }

        if (data.type === 'rename') {
            player.name = sanitizeName(data.name);
            save.players[player.persistentId].name = player.name;
            scheduleSave();
            broadcast({ type: 'rename', id: sessionId, name: player.name, color: player.color });
            return;
        }

        if (data.type === 'gather') {
            if (player.ghost) {
                send(ws, { type: 'gatherResult', ok: false, reason: 'You are a ghost' });
                return;
            }
            const now = Date.now();
            if (now - player.lastGather < GATHER_COOLDOWN_MS) return;
            player.lastGather = now;
            if (typeof data.x === 'number') player.x = data.x;
            if (typeof data.z === 'number') player.z = data.z;
            const tool = data.tool === 'pickaxe' ? 'pickaxe' : data.tool === 'hands' ? 'hands' : 'axe';
            player.tool = tool === 'hands' ? player.tool : tool;

            const node = resourceById(data.id);
            if (!node) {
                send(ws, { type: 'gatherResult', ok: false, reason: 'Unknown node' });
                return;
            }
            if (node.type === 'boulder' || node.type === 'plain-tree' || node.type === 'plain-rock' || ((node.type === 'tree' || node.type === 'rock') && !node.placed)) {
                send(ws, { type: 'gatherResult', ok: false, reason: 'That cannot be gathered' });
                return;
            }
            const mapId = player.mapId || currentMapId();
            const hits = hitsFor(mapId, node.id);
            if (hits <= 0) {
                send(ws, { type: 'gatherResult', ok: false, reason: 'Already gone', id: node.id, hits: 0, inventory: inventoryOf(player) });
                return;
            }
            const dx = player.x - node.x;
            const dz = player.z - node.z;
            if (dx * dx + dz * dz > GATHER_RANGE * GATHER_RANGE) {
                send(ws, { type: 'gatherResult', ok: false, reason: 'Too far' });
                return;
            }
            const needsAxe = node.type === 'tree';
            const needsPick = node.type === 'rock' || node.type === 'sulfur';
            if ((needsAxe && tool !== 'axe') || (needsPick && tool !== 'pickaxe')) {
                send(ws, { type: 'gatherResult', ok: false, reason: 'Wrong tool' });
                return;
            }

            const next = hits - 1;
            const drop = gatherDrop(node);
            let gained = null;
            let qty = 0;
            if (drop) {
                addToSlots(player, drop);
                gained = drop.kind;
                qty = drop.qty;
                savePlayer(player);
            }
            const key = resourceKey(mapId, node.id);
            if (mapId && Object.prototype.hasOwnProperty.call(save.resources, node.id)) delete save.resources[node.id];
            save.resources[key] = next;
            if (next <= 0) scheduleResourceRespawn(node, now, mapId);
            scheduleSave();
            broadcast({ type: 'resource', id: node.id, hits: next, mapId });
            send(ws, {
                type: 'gatherResult',
                ok: true,
                id: node.id,
                hits: next,
                gained,
                qty,
                inventory: inventoryOf(player)
            });
            return;
        }

        if (data.type === 'attack') {
            if (player.ghost) {
                send(ws, { type: 'attackResult', ok: false, reason: 'You are a ghost' });
                return;
            }
            if (data.targetId) player.focusId = String(data.targetId);
            const now = Date.now();
            const abilityId = ABILITIES[data.ability] ? data.ability : 'sword';
            const spec = ABILITIES[abilityId];
            const cdMax = ABILITY_COOLDOWN[abilityId] || 1200;
            const left = cooldownLeft(player, abilityId, now);
            if (left > 0) {
                send(ws, { type: 'attackResult', ok: false, reason: 'Not ready', ability: abilityId, cd: left, cdMax });
                return;
            }
            // Keep facing from the client, but never trust attack packets for position.
            if (typeof data.rotY === 'number') player.rotY = data.rotY;
            if (!spec.stealth) player.tool = spec.weapon;
            if (player.class) {
                const worn = player.equipment.weapon && player.equipment.weapon.weapon;
                if (!spec.stealth && weaponFamily(worn) !== spec.weapon) {
                    const need = player.class === 'rogue' && spec.weapon === 'sword' ? 'sword or dagger' : spec.weapon;
                    send(ws, { type: 'attackResult', ok: false, reason: 'Equip a ' + need });
                    return;
                }
                if (!knownSpells(player).includes(abilityId)) {
                    send(ws, { type: 'attackResult', ok: false, reason: 'Spell not trained' });
                    return;
                }
            }
            if (!spec.heal && !spec.stealth && inSettlement(player.x, player.z)) {
                const marked = data.targetId ? npcs.get(String(data.targetId)) : null;
                if (!marked || !marked.dummy || !marked.alive) {
                    send(ws, { type: 'attackResult', ok: false, reason: 'This camp is safe' });
                    return;
                }
            }
            const rank = abilityRank(player, abilityId);
            const cost = abilityCost(abilityId, rank);
            if (player.mana < cost) {
                send(ws, { type: 'attackResult', ok: false, reason: 'Not enough mana', ability: data.ability || 'sword', ...statsOf(player) });
                return;
            }
            player.mana -= cost;
            if (cost > 0) noteMana(player);
            if (spec.stealth) {
                player.stealthUntil = now + 18000;
                veilThreat(player);
                startCooldown(player, abilityId, cdMax, now);
                const watched = seenByStronger(player);
                const note = watched ? 'You hide, but a stronger creature can still see you' : 'You are hidden';
                broadcastSeen(player, { type: 'update', ...publicPlayer(player.persistentId, player) });
                send(ws, { type: 'stealth', on: true, until: player.stealthUntil });
                send(ws, { type: 'attackResult', ok: true, ability: abilityId, cd: cdMax, cdMax, spent: cost, note, ...statsOf(player) });
                return;
            }
            if (spec.heal) {
                let subject = player;
                if (data.targetId && data.targetId !== player.persistentId) {
                    const ally = players.get(data.targetId);
                    if (!ally) {
                        player.mana += cost;
                        noteMana(player);
                        send(ws, { type: 'attackResult', ok: false, reason: npcs.has(data.targetId) ? 'Select a player to heal' : 'No target', ...statsOf(player) });
                        return;
                    }
                    if (ally.ghost) {
                        player.mana += cost;
                        noteMana(player);
                        send(ws, { type: 'attackResult', ok: false, reason: 'Cannot heal a ghost', ...statsOf(player) });
                        return;
                    }
                    if (Math.hypot(ally.x - player.x, ally.z - player.z) > 8) {
                        player.mana += cost;
                        noteMana(player);
                        send(ws, { type: 'attackResult', ok: false, reason: 'Out of range', ...statsOf(player) });
                        return;
                    }
                    subject = ally;
                }
                const beforeHp = subject.hp;
                const healed = Math.round((spellAmount(abilityId, player.level) + ((player.stats && player.stats.intellect) || 0)) * rankPower(rank));
                subject.hp = Math.min(subject.maxHp, subject.hp + healed);
                noteOutput(player, 'heal', subject.hp - beforeHp);
                startCooldown(player, abilityId, cdMax, now);
                broadcast({
                    type: 'cast',
                    casterId: sessionId,
                    ability: abilityId,
                    bolts: 1,
                    travel: 280,
                    x: player.x,
                    z: player.z,
                    tx: subject.x,
                    tz: subject.z
                });
                if (subject !== player) send(subject.ws, { type: 'healed', amount: healed, from: player.name, ...statsOf(subject) });
                const healedName = subject === player ? 'themself' : (subject.name || 'an ally');
                tellParty(player, (player.name || 'Ally') + ' heals ' + healedName + ' for ' + healed, 'heal');
                send(ws, { type: 'attackResult', ok: true, ability: abilityId, cd: cdMax, cdMax, spent: cost, heal: healed, targetId: subject.persistentId, ...statsOf(player) });
                return;
            }
            if (spec.absorb) {
                const amount = Math.round((spellAmount(abilityId, player.level) + ((player.stats && player.stats.intellect) || 0)) * rankPower(rank));
                const current = now < (player.absorbUntil || 0) ? (player.absorb || 0) : 0;
                player.absorb = Math.max(current, amount);
                player.absorbUntil = now + 15000;
                startCooldown(player, abilityId, cdMax, now);
                noteMana(player);
                broadcast({
                    type: 'cast',
                    casterId: sessionId,
                    ability: abilityId,
                    bolts: 1,
                    travel: 280,
                    x: player.x,
                    z: player.z,
                    tx: player.x,
                    tz: player.z
                });
                send(ws, { type: 'attackResult', ok: true, ability: abilityId, cd: cdMax, cdMax, spent: cost, shield: player.absorb, ...statsOf(player) });
                return;
            }
            const foe = players.get(data.targetId);
            if (foe) {
                const blocked = pvpBlockedReason(
                    {
                        pvp: !!player.pvp,
                        safe: inSettlement(player.x, player.z),
                        partyId: player.partyId || '',
                        ghost: !!player.ghost
                    },
                    {
                        pvp: !!foe.pvp,
                        safe: inSettlement(foe.x, foe.z),
                        partyId: foe.partyId || '',
                        ghost: !!foe.ghost
                    }
                );
                if (blocked) {
                    player.mana += cost;
                    noteMana(player);
                    send(ws, { type: 'attackResult', ok: false, reason: blocked, ...statsOf(player) });
                    return;
                }
                if ((foe.mapId || '') !== (player.mapId || '') || (foe.instanceId || '') !== (player.instanceId || '')) {
                    player.mana += cost;
                    noteMana(player);
                    send(ws, { type: 'attackResult', ok: false, reason: 'No target', ...statsOf(player) });
                    return;
                }
                const dist = Math.hypot(foe.x - player.x, foe.z - player.z);
                if (dist > spec.range) {
                    player.mana += cost;
                    noteMana(player);
                    send(ws, { type: 'attackResult', ok: false, reason: 'Out of range', ...statsOf(player) });
                    return;
                }
                dropStealth(player, 'You attack');
                startCooldown(player, abilityId, cdMax, now);
                enterCombat(player, now);
                const bolts = abilityId === 'arcane-bolt' ? Math.min(3, rank) : 1;
                const statBonus = (spec.weapon === 'sword' || spec.weapon === 'bow')
                    ? ((player.stats && player.stats.strength) || 0)
                    : ((player.stats && player.stats.intellect) || 0);
                const powerTalent = player.class === 'rogue' ? ['lethal', 'murder'] : player.class === 'paladin' ? ['zeal', 'conviction'] : spec.weapon === 'sword' ? ['might', 'frenzy'] : spec.weapon === 'bow' ? ['precision', 'eagle-eye'] : spec.weapon === 'wand' ? ['affliction', 'ruin', 'siphon'] : ['arcane-power', 'focus'];
                const twoHand = (player.class === 'warrior' || player.class === 'paladin') && spec.weapon === 'sword' && spec.damage && isTwoHandSword(player.equipment && player.equipment.weapon);
                const per = (spellAmount(abilityId, player.level) + statBonus + (spec.damage || spec.leech ? ranksIn(player, powerTalent) : 0)) * rankPower(rank) * (twoHand ? 1.5 : 1);
                let scale = 1;
                let executed = false;
                if (spec.execute && foe.maxHp > 0 && foe.hp / foe.maxHp <= 0.35) {
                    scale = spec.execute;
                    executed = true;
                }
                if ((player.shoutUntil || 0) > Date.now()) scale *= 1.25;
                const dealtNow = Math.max(1, Math.round(per * scale * damageScale(player.level, foe.level || 1)));
                const projectile = !!spec.bolt;
                const travel = projectile ? Math.min(900, Math.max(220, Math.round(dist * 140))) : 0;
                broadcast({
                    type: 'cast',
                    casterId: sessionId,
                    ability: abilityId,
                    bolts,
                    travel,
                    x: player.x,
                    z: player.z,
                    tx: foe.x,
                    tz: foe.z
                });
                const land = () => {
                    if (!players.has(foe.persistentId) || foe.ghost || foe.hp <= 0) {
                        send(ws, { type: 'attackResult', ok: true, damage: 0, note: 'Miss', ability: abilityId, cd: cdMax, cdMax, spent: cost, ...statsOf(player) });
                        return;
                    }
                    const hit = hurtPlayer(foe, dealtNow, player.persistentId, Date.now());
                    let drained = 0;
                    if (spec.leech && hit.damage > 0) {
                        drained = Math.max(1, Math.round(hit.damage * spec.leech));
                        const beforeHp = player.hp;
                        player.hp = Math.min(player.maxHp, player.hp + drained);
                        noteOutput(player, 'heal', player.hp - beforeHp);
                    }
                    if (spec.slow) foe.slowUntil = Math.max(foe.slowUntil || 0, Date.now() + spec.slow);
                    tellParty(player, (player.name || 'Ally') + (foe.ghost ? ' downs ' : ' hits ') + (foe.name || 'a player') + ' for ' + hit.damage);
                    send(ws, {
                        type: 'attackResult',
                        ok: true,
                        damage: hit.damage,
                        drained,
                        bolts,
                        note: executed ? 'Execute' : spec.leech ? 'Drained' : spec.slow ? 'Slowed' : 'Hit',
                        targetId: foe.persistentId,
                        killed: !!foe.ghost,
                        ability: abilityId,
                        cd: cdMax,
                        cdMax,
                        spent: cost,
                        ...statsOf(player)
                    });
                };
                if (!projectile) land();
                else setTimeout(land, travel);
                return;
            }
            const npc = npcs.get(data.targetId);
            if (!npc || !npc.alive || (npc.instanceId || '') !== (player.instanceId || '')) {
                player.mana += cost;
                noteMana(player);
                send(ws, { type: 'attackResult', ok: false, reason: 'No target', ...statsOf(player) });
                return;
            }
            const dist = Math.hypot(npc.x - player.x, npc.z - player.z);
            if (dist > spec.range) {
                player.mana += cost;
                noteMana(player);
                send(ws, { type: 'attackResult', ok: false, reason: 'Out of range', ...statsOf(player) });
                return;
            }
            dropStealth(player, 'You attack');
            startCooldown(player, abilityId, cdMax, now);
            enterCombat(player, now);
            const bolts = abilityId === 'arcane-bolt' ? Math.min(3, rank) : 1;
            const statBonus = (spec.weapon === 'sword' || spec.weapon === 'bow')
                ? ((player.stats && player.stats.strength) || 0)
                : ((player.stats && player.stats.intellect) || 0);
            const powerTalent = player.class === 'rogue' ? ['lethal', 'murder'] : player.class === 'paladin' ? ['zeal', 'conviction'] : spec.weapon === 'sword' ? ['might', 'frenzy'] : spec.weapon === 'bow' ? ['precision', 'eagle-eye'] : spec.weapon === 'wand' ? ['affliction', 'ruin', 'siphon'] : ['arcane-power', 'focus'];
            const twoHand = (player.class === 'warrior' || player.class === 'paladin') && spec.weapon === 'sword' && spec.damage && isTwoHandSword(player.equipment && player.equipment.weapon);
            const per = (spellAmount(abilityId, player.level) + statBonus + (spec.damage || spec.leech ? ranksIn(player, powerTalent) : 0)) * rankPower(rank) * (twoHand ? 1.5 : 1);
            const projectile = !!spec.bolt;
            const travel = projectile ? Math.min(900, Math.max(220, Math.round(dist * 140))) : 0;
            const victims = [npc];
            if (spec.aoe && !projectile) {
                const areaTalent = player.class === 'rogue' ? ['scatter', 'flurry', 'storm'] : player.class === 'paladin' ? ['radiance'] : spec.weapon === 'sword' ? ['sweep'] : spec.weapon === 'bow' ? ['volley', 'barrage', 'salvo'] : spec.weapon === 'wand' ? ['immolate'] : ['blast', 'winter'];
                const reach = spec.aoe + ranksIn(player, areaTalent) * 0.6;
                const ox = spec.aoeSelf ? player.x : npc.x;
                const oz = spec.aoeSelf ? player.z : npc.z;
                for (const other of npcs.values()) {
                    if (other === npc || !other.alive) continue;
                    if ((other.dungeonId || '') !== (player.dungeonId || '')) continue;
                    if ((other.instanceId || '') !== (player.instanceId || '')) continue;
                    if (Math.hypot(other.x - ox, other.z - oz) > reach) continue;
                    victims.push(other);
                    if (victims.length >= 6) break;
                }
            }
            broadcast({
                type: 'cast',
                casterId: sessionId,
                ability: abilityId,
                npcId: npc.id,
                bolts: spec.aoe ? victims.length : bolts,
                travel,
                x: player.x,
                z: player.z,
                tx: npc.x,
                tz: npc.z
            });
            const finish = (dealt, killed, gained, leveled, chest, executed) => {
                if (ws.readyState !== 1) return;
                let drained = 0;
                if (spec.leech && dealt > 0) {
                    drained = Math.max(1, Math.round(dealt * spec.leech));
                    const beforeHp = player.hp;
                    player.hp = Math.min(player.maxHp, player.hp + drained);
                    noteOutput(player, 'heal', player.hp - beforeHp);
                }
                const note = executed ? 'Execute' : spec.leech ? 'Drained' : spec.slow ? 'Slowed' : 'Hit';
                send(ws, {
                    type: 'attackResult',
                    ok: true,
                    damage: dealt,
                    drained,
                    bolts,
                    note,
                    npcId: npc.id,
                    killed,
                    gained,
                    leveled,
                    ability: abilityId,
                    cd: cdMax,
                    cdMax,
                    spent: cost,
                    chest: chest ? publicChest(chest) : null,
                    quests: player.quests,
                    inventory: player.questDirty ? inventoryOf(player) : undefined,
                    questNote: player.questNote || '',
                    ...statsOf(player)
                });
                player.questDirty = false;
                player.questNote = '';
            };
            const hitVictim = (victim) => {
                if (!victim.alive) return { dealt: 0, killed: false, gained: 0, leveled: false, chest: null, executed: false };
                let scale = 1;
                let executed = false;
                if (spec.execute && victim.maxHp > 0 && victim.hp / victim.maxHp <= 0.35) {
                    scale = spec.execute;
                    executed = true;
                }
                if ((player.shoutUntil || 0) > Date.now()) scale *= 1.25;
                const dealtNow = Math.max(1, Math.round(per * scale * damageScale(player.level, victim.level)));
                if (victim.dummy) {
                    const label = executed ? 'Execute' : spec.leech ? 'Drain' : spec.slow ? 'Slow' : 'Hit';
                    practiceHit(victim, player, dealtNow, label);
                    return { dealt: dealtNow, killed: false, gained: 0, leveled: false, chest: null, executed };
                }
                victim.hp -= dealtNow;
                noteThreat(victim, playerThreat(player), dealtNow);
                tellParty(player, (player.name || 'Ally') + (victim.hp <= 0 ? ' kills ' : ' hits ') + (victim.name || 'Mob') + ' for ' + dealtNow);
                if (spec.slow) victim.slowUntil = Math.max(victim.slowUntil || 0, Date.now() + spec.slow);
                let gained = 0;
                let leveled = false;
                let chest = null;
                if (victim.hp <= 0) {
                    downNpc(victim);
                    const award = awardKill(player, victim);
                    gained = award.gained;
                    leveled = award.leveled;
                    chest = spawnChest(victim, award.members);
                }
                broadcast({
                    type: 'npcHit',
                    id: victim.id,
                    hp: victim.hp,
                    maxHp: victim.maxHp,
                    alive: victim.alive,
                    x: victim.x,
                    z: victim.z,
                    level: victim.level,
                    name: victim.name,
                    tint: victim.tint
                });
                if (victim.ambientGone) npcs.delete(victim.id);
                return { dealt: dealtNow, killed: !victim.alive, gained, leveled, chest, executed };
            };
            if (!projectile) {
                let dealt = 0;
                let killed = false;
                let gained = 0;
                let leveled = false;
                let chest = null;
                let executed = false;
                for (const victim of victims) {
                    const hit = hitVictim(victim);
                    dealt += hit.dealt;
                    killed = killed || hit.killed;
                    gained += hit.gained;
                    leveled = leveled || hit.leveled;
                    chest = hit.chest || chest;
                    executed = executed || hit.executed;
                }
                finish(dealt, killed, gained, leveled, chest, executed);
                return;
            }
            let landed = 0;
            let dealt = 0;
            let reported = false;
            let executed = false;
            const report = (hit) => {
                if (reported) return;
                reported = true;
                finish(dealt, hit ? hit.killed : false, hit ? hit.gained : 0, hit ? hit.leveled : false, hit ? hit.chest : null, executed);
            };
            for (let i = 0; i < bolts; i++) {
                setTimeout(() => {
                    const hit = hitVictim(npc);
                    dealt += hit.dealt;
                    executed = executed || hit.executed;
                    landed += 1;
                    if (hit.killed || landed >= bolts) report(hit);
                }, travel + i * 90);
            }
            return;
        }

        if (data.type === 'reclaim') {
            if (!player.ghost || !player.corpse) {
                send(ws, { type: 'reclaim', ok: false, reason: 'You are not a ghost' });
                return;
            }
            if (typeof data.x === 'number') player.x = data.x;
            if (typeof data.z === 'number') player.z = data.z;
            if (Math.hypot(player.x - player.corpse.x, player.z - player.corpse.z) > 3.2) {
                send(ws, { type: 'reclaim', ok: false, reason: 'Too far from your body' });
                return;
            }
            player.ghost = false;
            player.hp = player.maxHp;
            player.mana = player.maxMana;
            player.corpse = null;
            player.invulnUntil = Date.now() + 2000;
            broadcastSeen(player, { type: 'ghost', ...publicPlayer(player.persistentId, player) });
            send(ws, { type: 'reclaim', ok: true, ...statsOf(player) });
            return;
        }

        if (data.type === 'chestPlace') {
            const chest = chests.get(String(data.id || ''));
            const placedX = Number(data.x);
            const placedZ = Number(data.z);
            if (!chest || Date.now() - chest.spawnedAt > 8000) return;
            if (!Number.isFinite(placedX) || !Number.isFinite(placedZ)) return;
            if (Math.hypot(placedX - chest.x, placedZ - chest.z) > 80) return;
            chest.x = placedX;
            chest.z = placedZ;
            return;
        }

        if (data.type === 'loot') {
            const chest = chests.get(data.id);
            if (!chest || ((chest.mapId || '') && (player.mapId || '') && chest.mapId !== player.mapId)) {
                send(ws, { type: 'lootResult', ok: false, reason: 'Chest is gone' });
                return;
            }
            if (Math.hypot(player.x - chest.x, player.z - chest.z) > 6) {
                send(ws, { type: 'lootResult', ok: false, reason: 'Too far' });
                return;
            }
            if (chest.ownerId && chest.ownerId !== player.persistentId) {
                send(ws, { type: 'lootResult', ok: false, reason: 'That chest is not yours' });
                return;
            }
            const { taken, leftover, quested } = giveLoot(player, chest.items);
            if (!taken.length) {
                const onlyQuest = leftover.length > 0 && leftover.every(item => item.kind === 'quest');
                send(ws, { type: 'lootResult', ok: false, reason: onlyQuest ? 'Nothing you need' : 'Inventory full', inventory: inventoryOf(player) });
                return;
            }
            if (leftover.length) {
                chest.items = leftover;
                broadcastMap(chest.mapId || player.mapId || '', { type: 'chest', chest: publicChest(chest) });
            } else {
                chests.delete(chest.id);
                broadcastMap(chest.mapId || player.mapId || '', { type: 'chestGone', id: chest.id });
            }
            send(ws, {
                type: 'lootResult',
                ok: true,
                items: taken,
                leftover: leftover.length,
                inventory: inventoryOf(player),
                quests: quested ? player.quests : undefined,
                ...statsOf(player)
            });
            if (quested) player.questDirty = false;
            return;
        }

        if (data.type === 'setSpawn') {
            const civ = nearCivilian(player, data.id);
            if (!civ || civ.role !== 'inn') {
                send(ws, { type: 'spawn', ok: false, reason: civ ? 'Not an innkeeper' : 'Too far', spawn: player.spawn });
                return;
            }
            player.spawn = { x: civ.x, z: civ.z, name: civ.name, mapId: player.mapId || civ.mapId || currentMapId() };
            savePlayer(player);
            send(ws, { type: 'spawn', ok: true, spawn: player.spawn, note: 'Rest set to ' + civ.name + '. Press H to return here.' });
            return;
        }

        if (data.type === 'travel') {
            const dest = mapBriefs().find(brief => brief.id === String(data.map || ''));
            if (!dest) {
                send(ws, { type: 'travel', ok: false, reason: 'That land is not open' });
                return;
            }
            if (player.ghost) {
                send(ws, { type: 'travel', ok: false, reason: 'You are a ghost' });
                return;
            }
            if (Date.now() < (player.combatUntil || 0)) {
                send(ws, { type: 'travel', ok: false, reason: 'You are in combat' });
                return;
            }
            if ((player.level || 1) < (dest.minLevel || 1)) {
                send(ws, { type: 'travel', ok: false, reason: 'Requires level ' + dest.minLevel });
                return;
            }
            if (dest.maxLevel && (player.level || 1) > dest.maxLevel) {
                send(ws, { type: 'travel', ok: false, reason: 'That land is for level ' + dest.maxLevel + ' and under' });
                return;
            }
            if (!nearTravelInn(player)) {
                send(ws, { type: 'travel', ok: false, reason: 'Travel only from a dedicated inn' });
                return;
            }
            const gate = travelGate(dest.id);
            if (!gate) {
                send(ws, { type: 'travel', ok: false, reason: 'That land has no travel inn' });
                return;
            }
            if (dest.id === (player.mapId || '')) {
                send(ws, { type: 'travel', ok: false, reason: 'You are already there' });
                return;
            }
            const instId = player.instanceId || '';
            if (player.dungeonId || instId) {
                player.instanceId = '';
                player.dungeonId = '';
                for (const hz of hazards.values()) {
                    if (hz.instanceId === instId) send(ws, { type: 'hazard', id: hz.id, on: false });
                }
                if (instId) clearInstanceIfEmpty(instId);
            }
            player.mapId = dest.id;
            activateMap(dest.id);
            const arrived = besideFolk(gate.x, gate.z, player.mapId);
            player.x = arrived.x;
            player.z = arrived.z;
            player.y = terrainHeight(player.x, player.z);
            savePlayer(player);
            refreshNpcZones();
            const scene = sceneFor(player);
            send(ws, {
                type: 'travel',
                ok: true,
                mapName: dest.name,
                x: player.x,
                y: player.y,
                z: player.z,
                ...scene
            });
            refreshSight(player);
            seedNpcSeen(player, scene.npcs);
            return;
        }

        if (data.type === 'hearth') {
            if (player.ghost) {
                send(ws, { type: 'hearth', ok: false, reason: 'You are a ghost' });
                return;
            }
            if (Date.now() < (player.combatUntil || 0)) {
                send(ws, { type: 'hearth', ok: false, reason: 'You are in combat' });
                return;
            }
            const home = player.spawn;
            if (!home || !Number.isFinite(home.x) || !Number.isFinite(home.z)) {
                send(ws, { type: 'hearth', ok: false, reason: 'Set your rest with an innkeeper' });
                return;
            }
            const instId = player.instanceId || '';
            if (player.dungeonId || instId) {
                player.instanceId = '';
                player.dungeonId = '';
                for (const hz of hazards.values()) {
                    if (hz.instanceId === instId) send(ws, { type: 'hazard', id: hz.id, on: false });
                }
                if (instId) clearInstanceIfEmpty(instId);
            }
            const destId = knownMap(home.mapId) ? home.mapId : (player.mapId || firstMapId());
            const changed = !!destId && destId !== (player.mapId || '');
            if (changed) {
                player.mapId = destId;
                activateMap(destId);
            }
            const arrived = besideFolk(home.x, home.z, player.mapId || destId || '');
            player.x = arrived.x;
            player.z = arrived.z;
            player.y = terrainHeight(player.x, player.z);
            savePlayer(player);
            if (changed) refreshNpcZones();
            const revealed = revealFog(player);
            const packet = {
                type: 'hearth',
                ok: true,
                x: player.x,
                y: player.y,
                z: player.z,
                name: home.name || 'the inn',
                add: revealed,
                mapId: player.mapId || ''
            };
            if (changed) Object.assign(packet, sceneFor(player));
            send(ws, packet);
            if (!changed) {
                const list = visibleNpcs(player);
                send(ws, { type: 'npcs', npcs: list });
                seedNpcSeen(player, list);
            } else seedNpcSeen(player, packet.npcs);
            refreshSight(player);
            return;
        }

        if (data.type === 'acceptQuest') {
            const civ = nearCivilian(player, data.id);
            const questId = data.quest && offersQuest(civ, data.quest) ? data.quest : '';
            const quest = questId && QUESTS[questId];
            if (!civ || !quest) {
                send(ws, { type: 'quests', ok: false, reason: civ ? 'No quest here' : 'Too far', quests: player.quests });
                return;
            }
            const row = player.quests[questId];
            if (row && row.state === 'done') {
                send(ws, { type: 'quests', ok: false, reason: 'Already complete', quests: player.quests });
                return;
            }
            if (row && row.state === 'active' && !row.failed) {
                send(ws, { type: 'quests', ok: false, reason: 'Already taken', quests: player.quests });
                return;
            }
            if ((player.level || 1) < (quest.minLevel || 1)) {
                send(ws, { type: 'quests', ok: false, reason: 'Requires level ' + quest.minLevel, quests: player.quests });
                return;
            }
            if (!questDoneByName(player, quest.requires)) {
                send(ws, { type: 'quests', ok: false, reason: 'Requires ' + quest.requires, quests: player.quests });
                return;
            }
            if (quest.type === 'travel' && !travelSpot(quest)) {
                send(ws, { type: 'quests', ok: false, reason: 'That camp is not in the world', quests: player.quests });
                return;
            }
            if (quest.type === 'protect' && !protectTarget(quest)) {
                send(ws, { type: 'quests', ok: false, reason: 'That person is not in the world', quests: player.quests });
                return;
            }
            const already = quest.type === 'protect' && someoneNeeds(questId);
            player.quests[questId] = { state: 'active', count: 0, failed: false };
            if (quest.type === 'protect') {
                quest.guardMax = 50 + quest.count * 20;
                if (!already || !quest.guardHp) quest.guardHp = quest.guardMax;
            }
            savePlayer(player);
            lastQuestSync = 0;
            syncQuestActors(Date.now());
            send(ws, { type: 'quests', ok: true, note: 'Quest accepted', quests: player.quests, questDefs: publicQuests() });
            return;
        }

        if (data.type === 'turnIn') {
            const civ = nearCivilian(player, data.id);
            const questId = data.quest && offersQuest(civ, data.quest) ? data.quest : '';
            const quest = questId && QUESTS[questId];
            const row = questId && player.quests[questId];
            if (!civ || !quest || !row || row.state !== 'active') {
                send(ws, { type: 'quests', ok: false, reason: civ ? 'Nothing to turn in' : 'Too far', quests: player.quests });
                return;
            }
            if (row.failed) {
                const why = quest.type === 'protect' ? 'The defense failed' : 'This quest failed. Speak to the giver.';
                send(ws, { type: 'quests', ok: false, reason: why, quests: player.quests });
                return;
            }
            if (row.count < quest.count) {
                send(ws, { type: 'quests', ok: false, reason: row.count + '/' + quest.count, quests: player.quests });
                return;
            }
            if (quest.rewardKind && quest.rewardKind !== 'coins') {
                const reward = rewardFromCatalog(quest);
                const leftover = addToSlots(player, reward);
                if (leftover) {
                    send(ws, { type: 'quests', ok: false, reason: 'Inventory full', quests: player.quests });
                    return;
                }
            }
            row.state = 'done';
            row.failed = false;
            clearUnusedQuestItems(player);
            if (quest.coins) addToSlots(player, { kind: 'coins', name: 'Coins', qty: quest.coins });
            const leveled = grantXp(player, quest.xp || 0);
            savePlayer(player);
            send(ws, { type: 'quests', ok: true, note: 'Quest complete', leveled, quests: player.quests, inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'discard') {
            const index = Number.isInteger(data.slot) ? data.slot : -1;
            const slot = player.slots[index];
            if (!slot) {
                send(ws, { type: 'discardResult', ok: false, reason: 'Empty slot' });
                return;
            }
            const qty = data.all ? slot.qty : 1;
            const name = slot.name;
            slot.qty -= qty;
            if (slot.qty <= 0) player.slots[index] = null;
            savePlayer(player);
            send(ws, { type: 'discardResult', ok: true, name, qty, inventory: inventoryOf(player) });
            return;
        }

        if (data.type === 'discardMaterial') {
            const kind = data.kind;
            if (!MATERIAL_KINDS.includes(kind)) {
                send(ws, { type: 'discardResult', ok: false, reason: 'Not a supply' });
                return;
            }
            const have = player.materials[kind] || 0;
            if (!have) {
                send(ws, { type: 'discardResult', ok: false, reason: 'None left' });
                return;
            }
            const qty = data.all ? have : 1;
            player.materials[kind] = have - qty;
            savePlayer(player);
            send(ws, { type: 'discardResult', ok: true, name: MATERIAL_NAMES[kind] || kind, qty, inventory: inventoryOf(player) });
            return;
        }

        if (data.type === 'sell') {
            placePlayer(player, data);
            if (!nearRole(player, 'shop')) {
                send(ws, { type: 'sellResult', ok: false, reason: 'See a shop assistant' });
                return;
            }
            let price = 0;
            let qty = 0;
            let name = '';
            if (data.supply) {
                const kind = data.kind;
                if (!MATERIAL_KINDS.includes(kind)) {
                    send(ws, { type: 'sellResult', ok: false, reason: 'Not a supply' });
                    return;
                }
                const have = player.materials[kind] || 0;
                qty = data.all ? have : Math.min(1, have);
                if (!qty) {
                    send(ws, { type: 'sellResult', ok: false, reason: 'Nothing to sell' });
                    return;
                }
                price = sellPrice({ kind }) * qty;
                player.materials[kind] = have - qty;
                name = MATERIAL_NAMES[kind] || kind;
            } else {
                const index = Number.isInteger(data.slot) ? data.slot : -1;
                const slot = player.slots[index];
                if (!slot) {
                    send(ws, { type: 'sellResult', ok: false, reason: 'Nothing to sell' });
                    return;
                }
                if (slot.kind === 'quest') {
                    send(ws, { type: 'sellResult', ok: false, reason: 'Quest items cannot be sold' });
                    return;
                }
                qty = data.all ? slot.qty : 1;
                price = sellPrice(slot) * qty;
                name = slot.name;
                slot.qty -= qty;
                if (slot.qty <= 0) player.slots[index] = null;
            }
            player.coins += price;
            savePlayer(player);
            send(ws, { type: 'sellResult', ok: true, name, qty, price, inventory: inventoryOf(player) });
            return;
        }

        if (data.type === 'use') {
            let index = Number.isInteger(data.slot) ? data.slot : -1;
            if (index < 0 || !player.slots[index]) {
                index = player.slots.findIndex(slot => slot && (slot.kind === data.item));
            }
            const slot = player.slots[index];
            if (!slot) {
                send(ws, { type: 'useResult', ok: false, reason: 'Nothing to use' });
                return;
            }
            const now = Date.now();
            const cdKey = slot.kind === 'bomb' ? 'bomb' : slot.kind === 'lure' ? 'lure' : (slot.kind === 'health' || slot.kind === 'mana' ? 'potion' : '');
            const cdMax = cdKey === 'bomb' || cdKey === 'lure' ? BOMB_COOLDOWN : POTION_COOLDOWN;
            if (cdKey) {
                const left = cooldownLeft(player, cdKey, now);
                if (left > 0) {
                    send(ws, { type: 'useResult', ok: false, reason: 'Not ready', item: slot.kind, cd: left, cdMax, cdKey });
                    return;
                }
            }
            if (slot.kind === 'health') {
                const beforeHp = player.hp;
                player.hp = Math.min(player.maxHp, player.hp + (slot.amount || 10));
                noteOutput(player, 'heal', player.hp - beforeHp);
            } else if (slot.kind === 'mana') {
                player.mana = Math.min(player.maxMana, player.mana + (slot.amount || 8));
            } else if (slot.kind === 'bomb') {
                const npc = npcs.get(data.targetId);
                if (inSettlement(player.x, player.z) && !(npc && npc.dummy && npc.alive)) {
                    send(ws, { type: 'useResult', ok: false, reason: 'This camp is safe' });
                    return;
                }
                if (!npc || !npc.alive || (npc.instanceId || '') !== (player.instanceId || '')) {
                    send(ws, { type: 'useResult', ok: false, reason: 'Select a hostile target' });
                    return;
                }
                if (Math.hypot(npc.x - player.x, npc.z - player.z) > 8) {
                    send(ws, { type: 'useResult', ok: false, reason: 'Out of range' });
                    return;
                }
                const damage = slot.amount || 10;
                dropStealth(player, 'You attack');
                enterCombat(player, now);
                let gained = 0;
                let leveled = false;
                let chest = null;
                if (npc.dummy) {
                    practiceHit(npc, player, damage, 'Bomb');
                } else {
                    npc.hp -= damage;
                    noteThreat(npc, playerThreat(player), damage);
                    tellParty(player, (player.name || 'Ally') + (npc.hp <= 0 ? ' kills ' : ' hits ') + (npc.name || 'Mob') + ' for ' + damage + ' with a bomb');
                    if (npc.hp <= 0) {
                        downNpc(npc);
                        const award = awardKill(player, npc);
                        gained = award.gained;
                        leveled = award.leveled;
                        chest = spawnChest(npc, award.members);
                    }
                    broadcast({
                        type: 'npcHit',
                        id: npc.id,
                        hp: npc.hp,
                        maxHp: npc.maxHp,
                        alive: npc.alive,
                        x: npc.x,
                        z: npc.z,
                        level: npc.level,
                        name: npc.name,
                        tint: npc.tint
                    });
                    if (npc.ambientGone) npcs.delete(npc.id);
                }
                slot.qty -= 1;
                if (slot.qty <= 0) player.slots[index] = null;
                startCooldown(player, 'bomb', BOMB_COOLDOWN, now);
                savePlayer(player);
                send(ws, {
                    type: 'useResult',
                    ok: true,
                    item: 'bomb',
                    cd: BOMB_COOLDOWN,
                    cdMax: BOMB_COOLDOWN,
                    cdKey: 'bomb',
                    damage,
                    killed: !npc.alive,
                    gained,
                    leveled,
                    chest: chest ? publicChest(chest) : null,
                    quests: player.quests,
                    inventory: inventoryOf(player),
                    ...statsOf(player)
                });
                return;
            } else if (slot.kind === 'lure') {
                if (inSettlement(player.x, player.z)) {
                    send(ws, { type: 'useResult', ok: false, reason: 'This camp is safe' });
                    return;
                }
                const spot = distractionPoint(player, data.x, data.z);
                if (inSettlement(spot.x, spot.z)) {
                    send(ws, { type: 'useResult', ok: false, reason: 'This camp is safe' });
                    return;
                }
                dropStealth(player, 'The blast gives you away');
                const pulled = pullToBlast(player, spot.x, spot.z, now);
                const note = pulled
                    ? 'Your distraction draws ' + pulled + (pulled === 1 ? ' creature' : ' creatures')
                    : 'Your distraction draws no one';
                tellCombat(player, note);
                announceBoom(player, spot.x, spot.z);
                slot.qty -= 1;
                if (slot.qty <= 0) player.slots[index] = null;
                startCooldown(player, 'lure', BOMB_COOLDOWN, now);
                savePlayer(player);
                send(ws, {
                    type: 'useResult',
                    ok: true,
                    item: 'lure',
                    cd: BOMB_COOLDOWN,
                    cdMax: BOMB_COOLDOWN,
                    cdKey: 'lure',
                    pulled,
                    x: spot.x,
                    z: spot.z,
                    inventory: inventoryOf(player),
                    ...statsOf(player)
                });
                return;
            } else if (slot.kind === 'armor' || slot.kind === 'weapon') {
                send(ws, { type: 'useResult', ok: false, reason: 'Equip it on your character sheet' });
                return;
            } else {
                send(ws, { type: 'useResult', ok: false, reason: 'Cannot use that' });
                return;
            }
            slot.qty -= 1;
            if (slot.qty <= 0) player.slots[index] = null;
            startCooldown(player, 'potion', POTION_COOLDOWN, now);
            savePlayer(player);
            send(ws, { type: 'useResult', ok: true, item: slot.kind, cd: POTION_COOLDOWN, cdMax: POTION_COOLDOWN, cdKey: 'potion', inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'actionbar') {
            player.actionbar = sanitizeActionBar(data.pages, player);
            save.players[player.persistentId].actionbar = player.actionbar;
            scheduleSave();
            send(ws, { type: 'actionbar', pages: player.actionbar });
            return;
        }

        if (data.type === 'reset') {
            if (player.partyId) leaveParty(player);
            const instId = player.instanceId || '';
            player.instanceId = '';
            player.dungeonId = '';
            if (instId) clearInstanceIfEmpty(instId);
            const start = startMapId();
            if (start) {
                player.mapId = start;
                activateMap(start);
            }
            const home = mapSpawn();
            player.mapId = home.mapId || player.mapId || '';
            player.level = 1;
            player.xp = 0;
            player.class = null;
            player.equipment = emptyEquipment();
            player.trained = [];
            player.talents = {};
            player.spellRanks = {};
            player.specials = [];
            player.pet = null;
            player.minion = null;
            player.recipes = [];
            player.quests = {};
            player.bagSlots = 0;
            player.bags = [];
            player.bank = [];
            player.coins = 0;
            player.materials = blankMaterials();
            player.slots = [];
            normalizeBags(player);
            normalizeBank(player);
            normalizeSlots(player);
            player.actionbar = defaultActionBar(null);
            player.legacyArmor = 0;
            player.ghost = false;
            player.mounted = false;
            player.corpse = null;
            player.spawn = { x: home.x, z: home.z, name: home.name || 'Inn', mapId: player.mapId || '' };
            player.x = home.x;
            player.y = 0;
            player.z = home.z;
            player.maxHp = maxHpFor(1);
            player.hp = player.maxHp;
            player.explored = new Set();
            refreshDerived(player);
            player.mana = player.maxMana;
            player.manaShown = -1;
            savePlayer(player);
            const prof = save.players[player.persistentId];
            prof.actionbar = player.actionbar;
            prof.explored = [];
            revealFog(player);
            scheduleSave();
            refreshNpcZones();
            const scene = sceneFor(player);
            send(ws, {
                type: 'reset',
                ok: true,
                note: 'Character reset',
                x: player.x,
                y: 0,
                z: player.z,
                spawn: player.spawn,
                quests: player.quests,
                actionbar: player.actionbar,
                fog: scene.fog,
                inventory: inventoryOf(player),
                character: publicCharacter(player),
                world: scene.world,
                civilians: scene.civilians,
                camps: scene.camps,
                npcs: scene.npcs,
                mapId: scene.mapId,
                maps: scene.maps,
                ...statsOf(player)
            });
            refreshSight(player);
            seedNpcSeen(player, scene.npcs);
            return;
        }

        if (data.type === 'chooseClass') {
            const error = chooseClass(player, data.class);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), actionbar: player.actionbar, inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'train') {
            placePlayer(player, data);
            if (!nearRole(player, 'trainer')) {
                send(ws, { type: 'character', ok: false, reason: 'See a trainer', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = trainSpell(player, data.spell);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'learnSpecial') {
            placePlayer(player, data);
            if (!nearRole(player, 'trainer')) {
                send(ws, { type: 'character', ok: false, reason: 'See a trainer', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = learnSpecial(player, data.id);
            send(ws, { type: 'character', ok: !error, reason: error, note: error ? '' : 'Learned', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'focus') {
            player.focusId = data.id ? String(data.id) : '';
            return;
        }

        if (data.type === 'pet') {
            placePlayer(player, data);
            const error = commandPet(player, data.command);
            const pet = player.pet;
            const now = Date.now();
            const cdKey = data.command === 'bite' ? 'pet-bite' : data.command === 'call' ? 'pet-call' : '';
            const cd = cdKey ? cooldownLeft(player, cdKey, now) : 0;
            send(ws, {
                type: 'petResult',
                ok: !error,
                reason: error || '',
                command: data.command || '',
                mode: pet ? pet.mode : '',
                alive: !!(pet && pet.alive && pet.hp > 0),
                hp: pet ? Math.max(0, pet.hp) : 0,
                maxHp: pet ? pet.maxHp : 1,
                healed: !error && data.command === 'heal' && pet ? pet.healed : undefined,
                cd: cd || undefined,
                cdMax: cd ? 8000 : undefined,
                cdKey: cdKey || undefined
            });
            if (!error) tickCompanions(Date.now(), 0);
            return;
        }

        if (data.type === 'special') {
            placePlayer(player, data);
            if (typeof data.rotY === 'number') player.rotY = data.rotY;
            const result = castSpecial(player, data.id);
            if (typeof result === 'string') {
                send(ws, { type: 'attackResult', ok: false, reason: result, ability: data.id, ...statsOf(player) });
                return;
            }
            if (result.error) {
                send(ws, { type: 'attackResult', ok: false, reason: result.error, ability: data.id, cd: result.cd, cdMax: result.cdMax, ...statsOf(player) });
                return;
            }
            send(ws, { type: 'attackResult', ok: true, ability: data.id, ...result, ...statsOf(player) });
            return;
        }

        if (data.type === 'talent') {
            placePlayer(player, data);
            if (player.dungeonId || !nearRole(player, 'trainer')) {
                send(ws, { type: 'character', ok: false, reason: 'See a trainer', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = spendTalent(player, data.id);
            send(ws, { type: 'character', ok: !error, reason: error, note: error ? '' : 'Trained', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'resetTalents') {
            placePlayer(player, data);
            if (player.dungeonId || !nearRole(player, 'trainer')) {
                send(ws, { type: 'character', ok: false, reason: 'See a trainer', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const cost = talentResetCost(player.level || 1);
            const error = resetTalents(player);
            send(ws, {
                type: 'character',
                ok: !error,
                reason: error,
                note: error ? '' : ('Talents reset for ' + cost + ' coins. The points are yours again.'),
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'innMeal') {
            placePlayer(player, data);
            const error = buyInnMeal(player);
            send(ws, {
                type: 'character',
                ok: !error,
                reason: error || '',
                note: error ? '' : 'A hot meal restores you.',
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'pvp') {
            const want = !!data.enabled;
            if (inSettlement(player.x, player.z) && want) {
                send(ws, { type: 'pvp', ok: false, reason: 'Leave camp before enabling PvP', pvp: !!player.pvp, character: publicCharacter(player) });
                return;
            }
            if ((player.combatUntil || 0) > Date.now() && !want) {
                send(ws, { type: 'pvp', ok: false, reason: 'Leave combat before turning PvP off', pvp: !!player.pvp, character: publicCharacter(player) });
                return;
            }
            player.pvp = want;
            savePlayer(player);
            broadcastSeen(player, { type: 'update', ...publicPlayer(sessionId, player) });
            send(ws, {
                type: 'pvp',
                ok: true,
                pvp: !!player.pvp,
                note: player.pvp
                    ? 'PvP on. Other flagged players can fight you outside camps.'
                    : 'PvP off. Players cannot attack you.',
                character: publicCharacter(player)
            });
            return;
        }

        if (data.type === 'learnSet') {
            placePlayer(player, data);
            if (!nearRole(player, 'shop')) {
                send(ws, { type: 'character', ok: false, reason: 'See a shop assistant', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = learnSet(player, data.set);
            const set = CRAFT_SETS[data.set];
            send(ws, { type: 'character', ok: !error, reason: error, note: error ? '' : (set ? set.name + ' learned' : ''), character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'split') {
            const result = splitRock(player, data.count);
            send(ws, {
                type: 'character',
                ok: !result.error,
                reason: result.error || '',
                note: result.note || '',
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'buyRecipe') {
            placePlayer(player, data);
            if (!nearRole(player, 'shop')) {
                send(ws, { type: 'character', ok: false, reason: 'See a shop assistant', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = buyPattern(player, data.recipe);
            const recipe = RECIPES[data.recipe];
            send(ws, {
                type: 'character',
                ok: !error,
                reason: error || '',
                note: error ? '' : ((recipe ? recipe.name : 'Pattern') + ' learned'),
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'buyHorse') {
            placePlayer(player, data);
            if (player.ghost) {
                send(ws, { type: 'character', ok: false, reason: 'You are a ghost', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            if (!nearTravelInn(player)) {
                send(ws, { type: 'character', ok: false, reason: 'Buy a horse at a travel inn', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = buyHorse(player);
            send(ws, {
                type: 'character',
                ok: !error,
                reason: error || '',
                note: error ? '' : 'The horse is yours. Press G to mount.',
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'buy') {
            placePlayer(player, data);
            if (!nearRole(player, 'shop')) {
                send(ws, { type: 'buyResult', ok: false, reason: 'See a shop assistant' });
                return;
            }
            const error = buySupply(player, data.id);
            const good = SHOP_GOODS.find(row => row.id === data.id);
            send(ws, {
                type: 'buyResult',
                ok: !error,
                reason: error || '',
                name: good ? good.name : '',
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'learnPattern') {
            placePlayer(player, data);
            const error = learnPattern(player, data.slot);
            const extra = !error && player.craftNote ? player.craftNote : '';
            player.craftNote = '';
            send(ws, { type: 'character', ok: !error, reason: error, note: error ? '' : (extra || 'Pattern learned'), character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'learnTier') {
            placePlayer(player, data);
            if (!nearRole(player, 'trainer')) {
                send(ws, { type: 'character', ok: false, reason: 'See a trainer', character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
                return;
            }
            const error = learnTier(player, data.set);
            const set = CRAFT_SETS[data.set];
            send(ws, { type: 'character', ok: !error, reason: error, note: error ? '' : ((set ? set.name : 'Craft') + ' tier trained'), character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'craft') {
            if (data.cancel) {
                const job = player.crafting;
                const made = job ? job.made : 0;
                const name = job && RECIPES[job.recipe] ? RECIPES[job.recipe].name : 'item';
                player.crafting = null;
                player.craftNote = '';
                send(ws, {
                    type: 'character',
                    ok: true,
                    note: job ? (made ? 'Stopped. Kept ' + made + ' ' + name : 'Crafting stopped') : 'Not crafting',
                    craft: null,
                    character: publicCharacter(player),
                    inventory: inventoryOf(player),
                    ...statsOf(player)
                });
                return;
            }
            const error = startCraft(player, data.recipe, data.count);
            send(ws, {
                type: 'character',
                ok: !error,
                quiet: !error,
                reason: error || '',
                craft: error ? null : craftStatus(player),
                character: publicCharacter(player),
                inventory: inventoryOf(player),
                ...statsOf(player)
            });
            return;
        }

        if (data.type === 'equip') {
            const error = equipItem(player, data.slot, data.index);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'unequip') {
            const error = unequipItem(player, data.slot);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'equipBag') {
            const error = equipBag(player, data.index);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'unequipBag') {
            const error = unequipBag(player, data.pocket);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'moveItem') {
            const error = moveItem(player, data.from, data.to);
            send(ws, { type: 'character', ok: !error, reason: error, quiet: !error, inventory: inventoryOf(player) });
            return;
        }

        if (data.type === 'bankStore') {
            const error = bankStore(player, data.index);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'bankTake') {
            const error = bankTake(player, data.index);
            send(ws, { type: 'character', ok: !error, reason: error, character: publicCharacter(player), inventory: inventoryOf(player), ...statsOf(player) });
            return;
        }

        if (data.type === 'chat') {
            handleChat(player, data);
            return;
        }

        if (data.type === 'trade') {
            handleTrade(player, data);
            return;
        }

        if (data.type === 'partyInvite') {
            const target = players.get(data.targetId);
            if (!target || target === player) {
                send(ws, { type: 'party', ok: false, reason: 'Select another player' });
                return;
            }
            if (player.ghost || target.ghost) {
                send(ws, { type: 'party', ok: false, reason: 'A ghost cannot join a party' });
                return;
            }
            if (Math.hypot(player.x - target.x, player.z - target.z) > PARTY_RANGE) {
                send(ws, { type: 'party', ok: false, reason: 'Too far away' });
                return;
            }
            if (target.partyId) {
                send(ws, { type: 'party', ok: false, reason: 'They are already in a party' });
                return;
            }
            const party = partyOf(player);
            if (party && party.leader !== player.persistentId) {
                send(ws, { type: 'party', ok: false, reason: 'Only the leader can invite' });
                return;
            }
            if (party && party.members.length >= PARTY_MAX) {
                send(ws, { type: 'party', ok: false, reason: 'The party is full' });
                return;
            }
            partyInvites.set(target.persistentId, { fromId: player.persistentId, at: Date.now() });
            send(target.ws, { type: 'partyInvite', fromId: player.persistentId, fromName: player.name });
            send(ws, { type: 'party', ok: true, note: 'Invited ' + target.name });
            return;
        }

        if (data.type === 'partyAnswer') {
            const invite = partyInvites.get(player.persistentId);
            partyInvites.delete(player.persistentId);
            if (!data.accept) {
                send(ws, { type: 'party', ok: true, note: 'Invite declined' });
                return;
            }
            if (!invite || Date.now() - invite.at > 30000) {
                send(ws, { type: 'party', ok: false, reason: 'That invite expired' });
                return;
            }
            const leader = players.get(invite.fromId);
            if (!leader) {
                send(ws, { type: 'party', ok: false, reason: 'They have gone' });
                return;
            }
            if (player.partyId) {
                send(ws, { type: 'party', ok: false, reason: 'You are already in a party' });
                return;
            }
            if (player.ghost || leader.ghost) {
                send(ws, { type: 'party', ok: false, reason: 'A ghost cannot join a party' });
                return;
            }
            let group = partyOf(leader);
            if (group && group.leader !== leader.persistentId) {
                send(ws, { type: 'party', ok: false, reason: 'They cannot invite' });
                return;
            }
            if (group && group.members.length >= PARTY_MAX) {
                send(ws, { type: 'party', ok: false, reason: 'The party is full' });
                return;
            }
            if (!group) {
                group = { id: 'p' + partySeq, leader: leader.persistentId, members: [leader.persistentId], sig: '' };
                partySeq += 1;
                parties.set(group.id, group);
                leader.partyId = group.id;
            }
            group.members.push(player.persistentId);
            player.partyId = group.id;
            group.sig = '';
            sendParty(group);
            return;
        }

        if (data.type === 'partyLeave') {
            leaveParty(player);
            return;
        }

        if (data.type === 'friendAdd' || data.type === 'friendAccept' || data.type === 'friendDecline' || data.type === 'friendRemove') {
            const otherId = String(data.id || '');
            let result = { error: 'Unknown' };
            if (data.type === 'friendAdd') result = friendAdd(player.persistentId, data.name);
            else if (data.type === 'friendAccept') result = friendAccept(player.persistentId, otherId);
            else if (data.type === 'friendDecline') result = friendDecline(player.persistentId, otherId);
            else result = friendRemove(player.persistentId, otherId);
            send(ws, { type: 'friends', ok: !result.error, note: result.error || result.note || '', ...publicFriends(player.persistentId) });
            return;
        }

        if (data.type === 'partyKick') {
            const group = partyOf(player);
            if (!group || group.leader !== player.persistentId) {
                send(ws, { type: 'party', ok: false, reason: 'Only the leader can remove a member' });
                return;
            }
            const member = players.get(data.targetId);
            if (!member || !group.members.includes(data.targetId) || data.targetId === player.persistentId) return;
            leaveParty(member);
            return;
        }
        } finally {
            popMap();
        }
    });

    ws.on('close', () => {
        if (ws._replaced || !sessionId) return;
        const current = players.get(sessionId);
        if (current && current.ws === ws) {
            if (notePlace(current)) scheduleSave();
            releaseHands(current);
            leaveParty(current);
            players.delete(sessionId);
            for (const other of players.values()) {
                if (other.seeing) other.seeing.delete(sessionId);
            }
            tellFriendPresence(sessionId, false, false);
            broadcast({ type: 'leave', id: sessionId });
        }
    });
});

let worldConfig = null;
const adminTokens = new Set();
const LOOT_KINDS = ['junk', 'coins', 'health', 'mana', 'cloth', 'leather', 'ore', 'gem', 'stone', 'herb', 'powder', 'silk', 'recipe', 'armor', 'bag'];

function defaultWorldConfig() {
    return {
        hpBase: 6,
        hpPerLevel: 4,
        grayLevels: 5,
        xpPerMobLevel: 20,
        xpLevelScale: 250,
        spawnPerMin: 4,
        spawnCap: 8,
        dungeonResetMin: 5,
        adminPassword: '',
        loot: cloneLootTables(),
        zones: [],
        roads: [],
        quests: []
    };
}

function sanitizeLoot(input) {
    const out = {};
    const source = input && typeof input === 'object' ? input : {};
    const names = new Set([...Object.keys(LOOT_TABLES), ...Object.keys(source)]);
    for (const name of names) {
        if (!/^[a-z0-9-]{1,24}$/i.test(name)) continue;
        const rows = Array.isArray(source[name]) ? source[name] : LOOT_TABLES[name];
        if (!Array.isArray(rows)) continue;
        const clean = [];
        for (const row of rows.slice(0, 24)) {
            if (!row || !LOOT_KINDS.includes(row.kind)) continue;
            const weight = Math.max(1, Math.min(100, Math.round(Number(row.weight) || 0)));
            const entry = { kind: row.kind, weight };
            if (row.kind === 'junk') {
                const names = String(row.names || '').split(',').map(part => part.trim()).filter(Boolean).slice(0, 8);
                if (Array.isArray(row.names)) entry.names = row.names.map(part => String(part).slice(0, 24)).filter(Boolean).slice(0, 8);
                else if (names.length) entry.names = names.map(part => part.slice(0, 24));
            }
            if (row.kind === 'recipe') {
                const sets = Array.isArray(row.sets) ? row.sets : String(row.sets || '').split(',').map(part => part.trim()).filter(Boolean);
                entry.sets = sets.filter(id => CRAFT_SETS[id]).slice(0, 8);
            }
            if (row.kind === 'bag') {
                const bags = Array.isArray(row.bags) ? row.bags : String(row.bags || '').split(',').map(part => part.trim()).filter(Boolean);
                entry.bags = bags.filter(id => BAGS[id]).slice(0, 4);
                if (!entry.bags.length) entry.bags = ['linen-sack'];
            }
            clean.push(entry);
        }
        if (clean.length) out[name.slice(0, 24)] = clean;
    }
    if (!Object.keys(out).length) return cloneLootTables();
    return out;
}

function clampNum(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n * 100) / 100));
}

function sanitizeBounds(input) {
    const src = input && typeof input === 'object' ? input : {};
    const points = Array.isArray(src.points) ? src.points.slice(0, 80).map(point => [Number(point[0]), Number(point[1])]).filter(point => Number.isFinite(point[0]) && Number.isFinite(point[1])) : [];
    const closed = points.length >= 3;
    return {
        half: clampNum(src.half, 900, 200, 2000),
        edge: src.edge === 'sea' ? 'sea' : 'hills',
        swim: clampNum(src.swim, 14, 4, 40),
        maxSlope: clampFloat(src.maxSlope, 0.7, 0.3, 1.4),
        points: closed ? points : [],
        edges: closed ? points.map((_, index) => cleanEdge(src.edges && src.edges[index])) : []
    };
}

function sanitizeQuests(input) {
    const list = Array.isArray(input) ? input : [];
    const out = [];
    const seen = new Set();
    for (const raw of list.slice(0, 600)) {
        if (!raw || typeof raw !== 'object') continue;
        let id = String(raw.id || '').slice(0, 24);
        if (!/^[a-z0-9-]{2,24}$/i.test(id)) id = 'q' + Math.random().toString(36).slice(2, 8);
        if (seen.has(id)) continue;
        seen.add(id);
        const type = QUEST_TYPES.includes(raw.type) ? raw.type : 'kill';
        out.push({
            id,
            name: String(raw.name || 'Quest').slice(0, 32),
            minLevel: clampNum(raw.minLevel, 1, 1, 60),
            giver: String(raw.giver || '').trim().slice(0, 24),
            giverRole: ['inn', 'shop', 'trainer', 'quest'].includes(raw.giverRole) ? raw.giverRole : '',
            giverCamp: clampNum(raw.giverCamp, 0, 0, 5),
            zoneId: String(raw.zoneId || '').slice(0, 24),
            dungeonId: String(raw.dungeonId || '').slice(0, 24),
            protectRole: ['inn', 'shop', 'trainer', 'quest'].includes(raw.protectRole) ? raw.protectRole : '',
            protectCamp: clampNum(raw.protectCamp, 0, 0, 5),
            requires: String(raw.requires || '').trim().slice(0, 32),
            type,
            mob: MOB_IDS.includes(raw.mob) ? raw.mob : 'boar',
            count: type === 'named' || type === 'travel' ? 1 : clampNum(raw.count, 3, 1, 40),
            item: String(raw.item || '').trim().slice(0, 24),
            named: String(raw.named || '').trim().slice(0, 24),
            elite: type === 'named' && sheetFlag(raw.elite),
            travelZone: String(raw.travelZone || '').slice(0, 24),
            travelRole: ['inn', 'shop', 'trainer', 'quest'].includes(raw.travelRole) ? raw.travelRole : (type === 'travel' ? 'inn' : ''),
            travelCamp: clampNum(raw.travelCamp, 0, 0, 5),
            custom: sheetFlag(raw.custom),
            text: String(raw.text || '').slice(0, 180),
            coins: clampNum(raw.coins, 10, 0, 5000),
            xp: clampNum(raw.xp, 40, 0, 20000),
            rewardKind: LOOT_KINDS.includes(raw.rewardKind) ? raw.rewardKind : '',
            rewardName: String(raw.rewardName || '').trim().slice(0, 24),
            rewardQty: clampNum(raw.rewardQty, 1, 1, 10)
        });
    }
    return out;
}

function sanitizeRoads(input) {
    const list = Array.isArray(input) ? input : [];
    const out = [];
    const seen = new Set();
    for (const raw of list.slice(0, 40)) {
        if (!raw || typeof raw !== 'object') continue;
        let id = String(raw.id || '').slice(0, 24);
        if (!/^[a-z0-9-]{2,24}$/i.test(id)) id = 'r' + Math.random().toString(36).slice(2, 8);
        if (seen.has(id)) continue;
        seen.add(id);
        const points = (Array.isArray(raw.points) ? raw.points : []).slice(0, 24).map(point => [Math.round(Number(point[0])), Math.round(Number(point[1]))]).filter(point => Number.isFinite(point[0]) && Number.isFinite(point[1]));
        if (points.length < 2) continue;
        const edges = [];
        for (let i = 0; i < points.length - 1; i++) edges.push(cleanEdge(raw.edges && raw.edges[i]));
        out.push({ id, points, edges });
    }
    return out;
}

function sanitizeDungeons(input) {
    const list = Array.isArray(input) ? input : [];
    const out = [];
    const seen = new Set();
    for (const raw of list.slice(0, 12)) {
        if (!raw || typeof raw !== 'object') continue;
        let id = String(raw.id || '').slice(0, 24);
        if (!/^[a-z0-9-]{2,24}$/i.test(id)) id = 'dg' + Math.random().toString(36).slice(2, 8);
        if (seen.has(id)) continue;
        seen.add(id);
        const points = (Array.isArray(raw.points) ? raw.points : []).slice(0, 18).map(point => [Math.round(Number(point[0])), Math.round(Number(point[1]))]).filter(point => Number.isFinite(point[0]) && Number.isFinite(point[1]));
        if (points.length < 2) continue;
        const px = Number(raw.portal && raw.portal.x);
        const pz = Number(raw.portal && raw.portal.z);
        if (!Number.isFinite(px) || !Number.isFinite(pz)) continue;
        const edges = [];
        for (let i = 0; i < points.length - 1; i++) edges.push(cleanEdge(raw.edges && raw.edges[i]));
        const props = [];
        for (const prop of (Array.isArray(raw.props) ? raw.props : []).slice(0, 80)) {
            const x = Number(prop.x);
            const z = Number(prop.z);
            if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
            const type = prop.type === 'root' || prop.type === 'pillar' ? prop.type : 'rock';
            props.push({ type, x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10 });
        }
        out.push({
            id,
            name: String(raw.name || 'Cavern').slice(0, 32),
            mob: MOB_IDS.includes(raw.mob) ? raw.mob : 'spider',
            level: clampNum(raw.level, 1, 1, 62),
            elite: !!raw.elite,
            endName: String(raw.endName || 'Warden').slice(0, 24),
            portal: { x: Math.round(px), z: Math.round(pz) },
            points,
            edges,
            props
        });
    }
    return out;
}

function retreatAlong(samples, back) {
    let remain = back;
    for (let i = samples.length - 1; i > 0; i--) {
        const ax = samples[i][0];
        const az = samples[i][1];
        const bx = samples[i - 1][0];
        const bz = samples[i - 1][1];
        const len = Math.hypot(ax - bx, az - bz) || 0;
        if (len >= remain) {
            const t = remain / (len || 1);
            return [ax + (bx - ax) * t, az + (bz - az) * t];
        }
        remain -= len;
    }
    return samples[0];
}

const instances = new Map();
const hazards = new Map();
let instanceSeq = 1;

function sameView(a, b) {
    if (!a || !b) return false;
    if ((a.mapId || '') !== (b.mapId || '')) return false;
    if ((a.instanceId || '') !== (b.instanceId || '')) return false;
    if (a.instanceId) return true;
    return (a.dungeonId || '') === (b.dungeonId || '');
}

const INTEREST = 140;
const INTEREST_SQ = INTEREST * INTEREST;

function nearPoint(ax, az, bx, bz) {
    const dx = (ax || 0) - (bx || 0);
    const dz = (az || 0) - (bz || 0);
    return dx * dx + dz * dz <= INTEREST_SQ;
}

function inInterest(a, b) {
    if (!sameView(a, b)) return false;
    if (nearPoint(a.x, a.z, b.x, b.z)) return true;
    if (a.corpse && nearPoint(b.x, b.z, a.corpse.x, a.corpse.z)) return true;
    if (b.corpse && nearPoint(a.x, a.z, b.corpse.x, b.corpse.z)) return true;
    return false;
}

function npcInView(player, npc) {
    if (!npc || !npc.alive || npc.hp <= 0) return false;
    const mapId = player.mapId || '';
    if (mapId && npc.mapId && npc.mapId !== mapId) return false;
    if (npc.instanceId) {
        if (npc.instanceId !== player.instanceId) return false;
    } else if (player.instanceId) return false;
    return nearPoint(player.x, player.z, npc.x, npc.z);
}

function visibleNpcs(player) {
    const list = [];
    for (const npc of npcs.values()) {
        if (npcInView(player, npc)) list.push(publicNpc(npc));
    }
    return list;
}

function npcSig(npc) {
    return Math.round(npc.x * 10) + ',' + Math.round(npc.z * 10) + ',' + Math.round((npc.rotY || 0) * 100) + ',' + Math.round(npc.hp || 0);
}

function seedNpcSeen(player, list) {
    const seen = new Map();
    for (const row of list || []) {
        if (!row || !row.id) continue;
        const npc = npcs.get(row.id);
        if (npc) seen.set(row.id, npcSig(npc));
    }
    player.npcSeen = seen;
}

function publishNpcs(player) {
    if (!player.npcSeen) player.npcSeen = new Map();
    const seen = player.npcSeen;
    const near = [];
    const still = new Set();
    for (const npc of npcs.values()) {
        if (!npcInView(player, npc)) continue;
        still.add(npc.id);
        const sig = npcSig(npc);
        if (seen.get(npc.id) === sig) continue;
        seen.set(npc.id, sig);
        near.push(publicNpc(npc));
    }
    const gone = [];
    for (const id of seen.keys()) {
        if (still.has(id)) continue;
        gone.push(id);
        seen.delete(id);
    }
    if (near.length) send(player.ws, { type: 'npcNear', npcs: near });
    if (gone.length) send(player.ws, { type: 'npcUnload', ids: gone });
}

function syncSight(player, packet) {
    const id = player.persistentId;
    if (!player.seeing) player.seeing = new Set();
    const nowNear = [];
    for (const [oid, other] of players) {
        if (other === player) continue;
        if (inInterest(player, other)) nowNear.push(oid);
    }
    const nearSet = new Set(nowNear);
    for (const oid of [...player.seeing]) {
        if (nearSet.has(oid)) continue;
        player.seeing.delete(oid);
        const other = players.get(oid);
        if (other && other.seeing) other.seeing.delete(id);
        send(player.ws, { type: 'leave', id: oid });
        if (other) send(other.ws, { type: 'leave', id });
    }
    for (const oid of nowNear) {
        const other = players.get(oid);
        if (!other) continue;
        if (!other.seeing) other.seeing = new Set();
        if (!player.seeing.has(oid)) {
            player.seeing.add(oid);
            other.seeing.add(id);
            send(player.ws, { type: 'join', ...publicPlayer(oid, other) });
            send(other.ws, { type: 'join', ...publicPlayer(id, player) });
        } else if (packet && packet.type !== 'join') {
            send(other.ws, packet);
        } else {
            send(other.ws, packet && packet.type === 'join' ? packet : { type: 'join', ...publicPlayer(id, player) });
        }
    }
}

function broadcastMap(mapId, data) {
    for (const player of players.values()) {
        if ((player.mapId || '') !== (mapId || '')) continue;
        send(player.ws, data);
    }
}

function broadcastSeen(source, data) {
    syncSight(source, data);
}

const LURE_RANGE = 16;
const LURE_TIME = 8000;

function distractionPoint(player, x, z) {
    const yaw = player.rotY || 0;
    let lx = Number(x);
    let lz = Number(z);
    if (!Number.isFinite(lx) || !Number.isFinite(lz) || Math.hypot(lx - player.x, lz - player.z) > 12) {
        lx = player.x + Math.sin(yaw) * 6;
        lz = player.z + Math.cos(yaw) * 6;
    }
    if (player.dungeonId) {
        const cave = dungeonById(player.dungeonId);
        if (cave) {
            const held = dungeonClamp(cave, lx, lz);
            lx = held.x;
            lz = held.z;
        }
    } else {
        const held = clampWorld(lx, lz, 4);
        lx = held.x;
        lz = held.z;
    }
    return { x: lx, z: lz };
}

function announceBoom(player, x, z) {
    const msg = { type: 'boom', x, z };
    for (const other of players.values()) {
        if ((other.mapId || '') !== (player.mapId || '')) continue;
        if ((other.instanceId || '') !== (player.instanceId || '')) continue;
        if ((other.dungeonId || '') !== (player.dungeonId || '')) continue;
        if (Math.hypot((other.x || 0) - x, (other.z || 0) - z) > 70) continue;
        send(other.ws, msg);
    }
}

function pullToBlast(player, x, z, now) {
    let pulled = 0;
    for (const npc of npcs.values()) {
        if (!npc.alive) continue;
        if ((npc.mapId || '') !== (player.mapId || '')) continue;
        if ((npc.instanceId || '') !== (player.instanceId || '')) continue;
        if ((npc.dungeonId || '') !== (player.dungeonId || '')) continue;
        if (inSettlement(npc.x, npc.z)) continue;
        if (Math.hypot(npc.x - x, npc.z - z) > LURE_RANGE) continue;
        npc.lure = { x, z, until: now + LURE_TIME };
        if (npc.threat) npc.threat.clear();
        npc.aggroId = null;
        pulled += 1;
    }
    return pulled;
}

function refreshSight(player) {
    syncSight(player, { type: 'join', ...publicPlayer(player.persistentId, player) });
}

function tellInstance(instanceId, data) {
    for (const player of players.values()) {
        if (player.instanceId === instanceId) send(player.ws, data);
    }
}

function clearInstanceIfEmpty() {
    // A cleared run stays until tickDungeonResets. Going back in before then keeps the same creatures.
}

function destroyInstance(instanceId) {
    if (!instanceId) return;
    for (const player of players.values()) {
        if (player.instanceId === instanceId) return;
    }
    for (const [id, npc] of npcs) {
        if (npc.instanceId === instanceId) npcs.delete(id);
    }
    for (const [id, hz] of hazards) {
        if (hz.instanceId === instanceId) hazards.delete(id);
    }
    instances.delete(instanceId);
}

function makeChapelNpc(inst, cave, local, extra) {
    const world = dungeonWorld(cave, local[0], local[1]);
    const kind = NPC_KINDS[extra.kind] || NPC_KINDS.cultist;
    const npc = {
        id: inst.id + '-' + extra.tag,
        instanceId: inst.id,
        mapId: inst.mapId || currentMapId(),
        dungeonId: cave.id,
        pinned: true,
        chapel: true,
        boss: !!extra.boss,
        questId: extra.questId || '',
        x: world.x,
        z: world.z,
        homeX: world.x,
        homeZ: world.z,
        zx: 0,
        zz: 0,
        kind: kind.id,
        name: extra.name,
        tint: extra.tint || kind.tint,
        loot: 'boss',
        level: extra.level,
        alive: true,
        aggroId: null,
        attackAt: 0
    };
    applyElite(npc, !!extra.elite, 0);
    pickWander(npc);
    npcs.set(npc.id, npc);
    return npc;
}

function spawnChapel(inst, cave) {
    const samples = cave.samples && cave.samples.length ? cave.samples : cave.points;
    const spots = [0.28, 0.46, 0.62, 0.74];
    spots.forEach((t, index) => {
        const at = Math.min(samples.length - 2, Math.max(1, Math.round(t * (samples.length - 1))));
        makeChapelNpc(inst, cave, samples[at], { tag: 'trash-' + index, kind: 'cultist', name: 'Drowned Acolyte', level: 5 });
    });
    makeChapelNpc(inst, cave, samples[samples.length - 1], {
        tag: 'prior',
        kind: 'cultist',
        name: 'Drowned Prior',
        level: 7,
        elite: true,
        boss: true,
        questId: 'prior',
        tint: '#6c3483'
    });
}

function chapelMouth(cave) {
    const samples = cave.samples && cave.samples.length ? cave.samples : cave.points;
    return dungeonWorld(cave, samples[0][0], samples[0][1]);
}

function spawnInstanceMobs(inst, cave) {
    const mapId = inst.mapId || currentMapId();
    const samples = cave.samples && cave.samples.length ? cave.samples : cave.points;
    if (!samples || !samples.length) return;
    let travel = 0;
    let since = 0;
    let spawned = 0;
    for (let i = 1; i < samples.length; i++) {
        const step = Math.hypot(samples[i][0] - samples[i - 1][0], samples[i][1] - samples[i - 1][1]);
        travel += step;
        since += step;
        if (travel < 10 || since < 9) continue;
        const remain = routeRemain(samples, i);
        if (remain < 8) break;
        since = 0;
        spawned += 1;
        const along = samples[i];
        const world = dungeonWorld(cave, along[0], along[1]);
        const kind = NPC_KINDS[cave.mob] || NPC_KINDS.spider;
        const count = cave.elite ? 1 : (1 + Math.floor(Math.random() * 5));
        const pack = count > 1 ? (inst.id + '-dp-' + spawned) : '';
        for (let n = 0; n < count; n++) {
            const at = packPoint(world, n, count);
            const npc = {
                id: inst.id + '-dm-' + cave.id + '-' + spawned + (count > 1 ? '-' + n : ''),
                instanceId: inst.id,
                mapId,
                dungeonId: cave.id,
                pinned: true,
                pack,
                x: at.x,
                z: at.z,
                homeX: at.x,
                homeZ: at.z,
                zx: 0,
                zz: 0,
                kind: kind.id,
                name: kind.name,
                tint: kind.tint,
                loot: kind.loot,
                level: cave.level,
                alive: true,
                aggroId: null,
                attackAt: 0
            };
            applyElite(npc, cave.elite, 0);
            if (npc.elite) npc.pack = '';
            pickWander(npc);
            npcs.set(npc.id, npc);
        }
    }
    const end = samples[samples.length - 1];
    const endWorld = dungeonWorld(cave, end[0], end[1]);
    for (const quest of Object.values(QUESTS)) {
        if (quest.type !== 'named' || quest.dungeonId !== cave.id) continue;
        const kind = NPC_KINDS[quest.mob] || NPC_KINDS[cave.mob] || NPC_KINDS.spider;
        const boss = {
            id: inst.id + '-db-' + quest.id,
            instanceId: inst.id,
            mapId,
            dungeonId: cave.id,
            questId: quest.id,
            pinned: true,
            x: endWorld.x,
            z: endWorld.z,
            homeX: endWorld.x,
            homeZ: endWorld.z,
            zx: 0,
            zz: 0,
            kind: kind.id,
            name: quest.named || kind.name,
            tint: kind.tint,
            loot: kind.loot,
            level: Math.max(cave.level, quest.minLevel || 1),
            alive: true,
            aggroId: null,
            attackAt: 0
        };
        applyElite(boss, !!quest.elite, 0);
        boss.boss = true;
        boss.loot = 'boss';
        pickWander(boss);
        npcs.set(boss.id, boss);
    }
    const hasBoss = [...npcs.values()].some(npc => npc.instanceId === inst.id && npc.boss);
    if (!hasBoss) {
        const kind = NPC_KINDS[cave.mob] || NPC_KINDS.knight;
        const warden = {
            id: inst.id + '-db-end-' + cave.id,
            instanceId: inst.id,
            mapId,
            dungeonId: cave.id,
            boss: true,
            pinned: true,
            x: endWorld.x,
            z: endWorld.z,
            homeX: endWorld.x,
            homeZ: endWorld.z,
            zx: 0,
            zz: 0,
            kind: kind.id,
            name: cave.endName || 'Warden',
            tint: kind.tint,
            loot: 'boss',
            level: cave.level + 1,
            alive: true,
            aggroId: null,
            attackAt: 0
        };
        applyElite(warden, true, 0);
        pickWander(warden);
        npcs.set(warden.id, warden);
    }
}

function enterDungeonRun(player, cave) {
    let partyHit = null;
    let mine = null;
    let openMate = null;
    let mateCount = 0;
    const party = player.partyId ? partyOf(player) : null;
    for (const row of instances.values()) {
        if (row.dungeonId !== cave.id || (row.mapId || '') !== (player.mapId || '')) continue;
        if (party && row.partyId === player.partyId) partyHit = row;
        const members = row.members || [];
        if (members.includes(player.persistentId) || (!row.partyId && row.ownerId === player.persistentId)) mine = row;
        if (!party) continue;
        let held = 0;
        for (const other of players.values()) {
            if (other.instanceId === row.id && party.members.includes(other.persistentId)) held += 1;
        }
        if (held > mateCount) {
            mateCount = held;
            openMate = row;
        }
    }
    const chapel = !!(cave.instanced || cave.id === 'chapel');
    let inst = partyHit || (player.partyId ? openMate : null) || mine;
    if (inst) {
        if (chapel) {
            let inside = 0;
            for (const other of players.values()) if (other.instanceId === inst.id) inside += 1;
            if (inside >= 4) return 'That run already has four players';
        }
        if (player.partyId && !inst.partyId) inst.partyId = player.partyId;
        if (!inst.members) inst.members = [];
        if (!inst.members.includes(player.persistentId)) inst.members.push(player.persistentId);
    } else {
        inst = {
            id: 'i' + (instanceSeq++),
            dungeonId: cave.id,
            partyId: player.partyId || '',
            ownerId: player.partyId ? '' : player.persistentId,
            members: [player.persistentId],
            mapId: player.mapId || currentMapId()
        };
        instances.set(inst.id, inst);
        if (chapel) spawnChapel(inst, cave);
        else spawnInstanceMobs(inst, cave);
    }
    const spot = chapelMouth(cave);
    player.dungeonId = cave.id;
    player.instanceId = inst.id;
    player.x = spot.x;
    player.z = spot.z;
    player.y = 0.2;
    savePlayer(player);
    send(player.ws, {
        type: 'dungeon',
        ok: true,
        action: 'enter',
        id: cave.id,
        x: spot.x,
        y: 0.2,
        z: spot.z,
        note: chapel ? 'The Drowned Chapel. Up to four in a party. Move out of the black water.' : ''
    });
    const arrived = visibleNpcs(player);
    send(player.ws, { type: 'npcs', npcs: arrived });
    seedNpcSeen(player, arrived);
    refreshSight(player);
    return null;
}

function leaveChapel(player) {
    const cave = dungeonById(player.dungeonId);
    const instId = player.instanceId || '';
    player.instanceId = '';
    player.dungeonId = '';
    if (cave) {
        player.x = cave.portal.x + 3;
        player.z = cave.portal.z;
        player.y = terrainHeight(player.x, player.z);
    }
    savePlayer(player);
    send(player.ws, { type: 'dungeon', ok: true, action: 'exit', x: player.x, y: player.y, z: player.z });
    const outside = visibleNpcs(player);
    send(player.ws, { type: 'npcs', npcs: outside });
    seedNpcSeen(player, outside);
    for (const hz of hazards.values()) {
        if (hz.instanceId === instId) send(player.ws, { type: 'hazard', id: hz.id, on: false });
    }
    refreshSight(player);
    clearInstanceIfEmpty(instId);
}

function tickHazards(now) {
    for (const [id, hz] of hazards) {
        if (now <= hz.until) continue;
        hazards.delete(id);
        tellInstance(hz.instanceId, { type: 'hazard', id, on: false });
    }
    for (const player of players.values()) {
        if (!player.instanceId || player.hp <= 0 || player.ghost) continue;
        for (const hz of [...hazards.values()]) {
            if (hz.instanceId !== player.instanceId || now > hz.until) continue;
            if (Math.hypot(player.x - hz.x, player.z - hz.z) > hz.r) continue;
            if (now < (player.poolUntil || 0)) continue;
            player.poolUntil = now + 800;
            player.hp = Math.max(0, player.hp - 6);
            enterCombat(player, now);
            knockRider(player);
            send(player.ws, { type: 'hurt', damage: 6, absorbed: 0, attacker: 'Black water', ...statsOf(player) });
            if (player.hp <= 0) becomeGhost(player, now);
        }
    }
}

function dungeonResetMs() {
    return Math.max(0, Number(worldRules.dungeonResetMin) || 0) * 60 * 1000;
}

function playersInDungeon(mapId, dungeonId, instanceId) {
    let count = 0;
    for (const player of players.values()) {
        if ((player.dungeonId || '') !== (dungeonId || '')) continue;
        if ((player.instanceId || '') !== (instanceId || '')) continue;
        if (!instanceId && (player.mapId || '') !== (mapId || '')) continue;
        count += 1;
    }
    return count;
}

function reviveSharedDungeon(mapId, dungeonId) {
    for (const npc of npcs.values()) {
        if (npc.instanceId || npc.alive || npc.dungeonId !== dungeonId) continue;
        if ((npc.mapId || '') !== (mapId || '')) continue;
        npc.alive = true;
        npc.hp = npc.maxHp;
        if (Number.isFinite(npc.homeX)) npc.x = npc.homeX;
        if (Number.isFinite(npc.homeZ)) npc.z = npc.homeZ;
        npc.aggroId = null;
        if (npc.threat) npc.threat.clear();
        npc.attackAt = 0;
        npc.respawnAt = 0;
        pickWander(npc);
    }
}

const dungeonEmptyAt = new Map();

function tickDungeonResets(now) {
    const wait = dungeonResetMs();
    const seen = new Set();
    for (const npc of npcs.values()) {
        if (!npc.dungeonId || npc.instanceId) continue;
        const key = (npc.mapId || '') + '|' + npc.dungeonId;
        if (seen.has(key)) continue;
        seen.add(key);
        const token = 's|' + key;
        if (playersInDungeon(npc.mapId || '', npc.dungeonId, '')) {
            dungeonEmptyAt.delete(token);
            continue;
        }
        let dead = false;
        for (const other of npcs.values()) {
            if (other.instanceId || other.alive || other.dungeonId !== npc.dungeonId) continue;
            if ((other.mapId || '') !== (npc.mapId || '')) continue;
            dead = true;
            break;
        }
        if (!dead) {
            dungeonEmptyAt.delete(token);
            continue;
        }
        if (!dungeonEmptyAt.has(token)) dungeonEmptyAt.set(token, now);
        if (now - dungeonEmptyAt.get(token) < wait) continue;
        dungeonEmptyAt.delete(token);
        reviveSharedDungeon(npc.mapId || '', npc.dungeonId);
    }
    for (const inst of [...instances.values()]) {
        const token = 'i|' + inst.id;
        if (playersInDungeon(inst.mapId || '', inst.dungeonId, inst.id)) {
            dungeonEmptyAt.delete(token);
            continue;
        }
        if (!dungeonEmptyAt.has(token)) dungeonEmptyAt.set(token, now);
        if (now - dungeonEmptyAt.get(token) < wait) continue;
        dungeonEmptyAt.delete(token);
        destroyInstance(inst.id);
    }
}

function tickChapelBosses(now) {
    for (const npc of npcs.values()) {
        if (!npc.chapel || !npc.boss || !npc.alive) continue;
        const ratio = npc.maxHp > 0 ? npc.hp / npc.maxHp : 1;
        if (!npc.puddle && ratio <= 0.7) {
            npc.puddle = true;
            const hz = { id: npc.id + '-pool', instanceId: npc.instanceId, x: npc.x, z: npc.z, r: 3.3, until: now + 16000 };
            hazards.set(hz.id, hz);
            tellInstance(npc.instanceId, { type: 'hazard', id: hz.id, x: hz.x, z: hz.z, r: hz.r, on: true });
            tellInstance(npc.instanceId, { type: 'note', text: 'Black water spreads. Move out of it.' });
        }
        if (!npc.adds && ratio <= 0.45) {
            npc.adds = true;
            const cave = dungeonById(npc.dungeonId);
            const inst = instances.get(npc.instanceId);
            if (cave && inst) {
                const end = dungeonLocal(cave, npc.x, npc.z);
                makeChapelNpc(inst, cave, [end.x + 2.2, end.z - 2], { tag: 'add-a-' + now, kind: 'cultist', name: 'Drowned Acolyte', level: 5 });
                makeChapelNpc(inst, cave, [end.x - 2.2, end.z - 2], { tag: 'add-b-' + now, kind: 'cultist', name: 'Drowned Acolyte', level: 5 });
                tellInstance(npc.instanceId, { type: 'note', text: 'The prior calls two acolytes.' });
            }
        }
    }
}

function spawnDungeonMobs() {
    const briefs = mapBriefs();
    const runs = briefs.length ? briefs : [{ id: '' }];
    for (const brief of runs) withMap(brief.id, () => spawnMobsForActiveMap());
}

const CITY_DUMMIES = [
    { lx: -5, lz: 21.2, wounded: false },
    { lx: -5, lz: 23.2, wounded: false },
    { lx: -5, lz: 25.2, wounded: true }
];

function spawnCityDummies() {
    for (const npc of [...npcs.values()]) {
        if (npc.dummy) npcs.delete(npc.id);
    }
    const briefs = mapBriefs();
    const runs = briefs.length ? briefs : [{ id: '' }];
    for (const brief of runs) {
        withMap(brief.id, () => {
        const mapId = currentMapId();
        for (const site of campSites()) {
            if (site.layout !== 'city') continue;
            CITY_DUMMIES.forEach((spot, index) => {
                const at = campOffset(site.x, site.z, spot.lx, spot.lz);
                if (!campStanding(at.x, at.z)) return;
                const npc = {
                    id: (mapId ? mapId + ':' : '') + 'dummy-' + site.id + '-' + index,
                    dummy: true,
                    wounded: !!spot.wounded,
                    pinned: true,
                    mapId,
                    x: at.x,
                    z: at.z,
                    homeX: at.x,
                    homeZ: at.z,
                    rotY: Math.atan2(site.x - at.x, site.z - at.z),
                    zx: Math.round(at.x / ZONE_SIZE),
                    zz: Math.round(at.z / ZONE_SIZE),
                    kind: 'dummy',
                    name: spot.wounded ? 'Wounded dummy' : 'Training dummy',
                    tint: spot.wounded ? '#922b21' : '#c4a574',
                    level: 1,
                    alive: true,
                    aggroId: null,
                    attackAt: 0,
                    maxHp: 100000,
                    hp: spot.wounded ? 30000 : 100000
                };
                npcs.set(npc.id, npc);
            });
        }
        });
    }
}

function spawnMobsForActiveMap() {
    // Creatures are copied into a private run when a player or party enters.
}

function routeRemain(samples, index) {
    let left = 0;
    for (let i = index + 1; i < samples.length; i++) {
        left += Math.hypot(samples[i][0] - samples[i - 1][0], samples[i][1] - samples[i - 1][1]);
    }
    return left;
}

function parseCost(value) {
    const cost = {};
    const write = (kind, qty) => {
        const name = String(kind || '').trim().toLowerCase();
        const n = Math.round(Number(qty) || 0);
        if (!/^[a-z]{2,16}$/.test(name) || n <= 0) return;
        cost[name] = Math.min(99, n);
    };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [kind, qty] of Object.entries(value)) write(kind, qty);
        return cost;
    }
    for (const part of String(value || '').split(',')) {
        const bit = part.trim();
        if (!bit) continue;
        if (bit.includes(':')) {
            const [kind, qty] = bit.split(':');
            write(kind, qty);
            continue;
        }
        const leading = bit.match(/^(\d+)\s+([a-z]+)$/i);
        const trailing = bit.match(/^([a-z]+)\s+(\d+)$/i);
        if (leading) write(leading[2], leading[1]);
        else if (trailing) write(trailing[1], trailing[2]);
    }
    return cost;
}

function sheetFlag(value) {
    if (value === true || value === 1) return true;
    const text = String(value || '').trim().toLowerCase();
    return text === 'yes' || text === 'true' || text === '1' || text === 'y';
}

const ITEM_KINDS = ['armor', 'weapon', 'health', 'mana', 'bomb', 'lure', 'junk'];
const ITEM_SLOTS = ['', 'head', 'neck', 'shoulders', 'cloak', 'chest', 'hands', 'waist', 'legs', 'feet', 'weapon', 'offhand'];
const ITEM_STYLES = ['', 'cloth', 'leather', 'plate'];

function sanitizeItems(input) {
    if (!Array.isArray(input)) return null;
    const out = [];
    const seen = new Set();
    for (const raw of input.slice(0, 200)) {
        if (!raw || typeof raw !== 'object') continue;
        let id = String(raw.id || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
        if (!/^[a-z0-9-]{2,32}$/.test(id)) {
            id = String(raw.name || 'item').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'item';
        }
        if (seen.has(id)) continue;
        seen.add(id);
        const kind = ITEM_KINDS.includes(raw.kind) ? raw.kind : 'armor';
        let slot = ITEM_SLOTS.includes(raw.slot) ? raw.slot : '';
        if (!slot && kind === 'weapon') slot = 'weapon';
        const style = ITEM_STYLES.includes(raw.style) ? raw.style : '';
        const weapon = raw.weapon === 'staff' || raw.weapon === 'sword' || raw.weapon === 'bow' || raw.weapon === 'wand' ? raw.weapon : (kind === 'weapon' ? 'sword' : '');
        let set = String(raw.set || '').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '').slice(0, 24);
        if (!set) set = kind === 'health' || kind === 'mana' ? 'alchemy' : kind === 'bomb' || kind === 'lure' ? 'explosive' : kind === 'weapon' ? 'weapon' : 'cloth';
        out.push({
            id,
            name: String(raw.name || id).slice(0, 32),
            set,
            kind,
            slot,
            style,
            weapon,
            armor: clampNum(raw.armor, 0, 0, 40),
            amount: clampNum(raw.amount, 0, 0, 200),
            magic: sheetFlag(raw.magic),
            loot: sheetFlag(raw.loot),
            cost: parseCost(raw.cost),
            icon: iconKeyFromChoice(raw.icon).slice(0, 32),
            stats: cleanStats({
                strength: raw.strength != null && raw.strength !== '' ? raw.strength : (raw.stats && raw.stats.strength),
                stamina: raw.stamina != null && raw.stamina !== '' ? raw.stamina : (raw.stats && raw.stats.stamina),
                intellect: raw.intellect != null && raw.intellect !== '' ? raw.intellect : (raw.stats && raw.stats.intellect)
            }),
            reqLevel: clampNum(raw.reqLevel, 1, 1, 30),
            statsSet: true
        });
    }
    return out;
}

function installItems(list) {
    for (const key of Object.keys(RECIPES)) delete RECIPES[key];
    for (const row of list) {
        RECIPES[row.id] = {
            name: row.name,
            set: row.set,
            slot: row.slot,
            kind: row.kind,
            style: row.style,
            armor: row.armor,
            weapon: row.weapon,
            magic: row.magic,
            loot: row.loot,
            amount: row.amount,
            cost: row.cost,
            icon: row.icon,
            stats: row.stats,
            reqLevel: row.reqLevel,
            statsSet: true
        };
        if (!CRAFT_SETS[row.set]) {
            CRAFT_SETS[row.set] = {
                name: row.set.charAt(0).toUpperCase() + row.set.slice(1),
                cost: 20,
                rarity: 2,
                text: 'Added from the item sheet.'
            };
        }
    }
    installCraftParts();
    ensureBagRecipes();
}

function ensureBagRecipes() {
    BAGS['grand-pack'] = { name: 'Grand Pack', slots: 10 };
    RECIPES['traveler-pack'] = {
        name: 'Traveler Pack',
        set: 'cloth',
        kind: 'bag',
        bag: 'traveler-pack',
        slots: 6,
        cost: { cloth: 8, leather: 4 },
        buy: true,
        price: 48,
        craftLevel: 20,
        buyLevel: 6,
        tier: 0,
        loot: false,
        icon: 'bag'
    };
    RECIPES['grand-pack'] = {
        name: 'Grand Pack',
        set: 'cloth',
        kind: 'bag',
        bag: 'grand-pack',
        slots: 10,
        cost: { cloth: 12, silk: 8, leather: 6 },
        buy: false,
        loot: true,
        epic: true,
        craftLevel: 120,
        tier: 75,
        icon: 'bag'
    };
}

function costText(cost) {
    if (!cost || typeof cost !== 'object') return '';
    return Object.entries(cost).filter(([, qty]) => qty > 0).map(([kind, qty]) => kind + ':' + qty).join(', ');
}

function itemRecords() {
    return Object.entries(RECIPES).filter(([, recipe]) => recipe && !recipe.part).map(([id, recipe]) => {
        const made = statsForRecipe(recipe);
        return {
            id,
            name: recipe.name,
            set: recipe.set,
            kind: recipe.kind,
            slot: recipe.slot || '',
            style: recipe.style || '',
            weapon: recipe.weapon || '',
            armor: recipe.armor || 0,
            amount: recipe.amount || 0,
            magic: !!recipe.magic,
            loot: !!recipe.loot,
            cost: costText(recipe.cost),
            strength: made.stats.strength || 0,
            stamina: made.stats.stamina || 0,
            intellect: made.stats.intellect || 0,
            reqLevel: made.reqLevel || 1,
            icon: recipe.icon || defaultIconName(recipe)
        };
    });
}

function sanitizeMap(raw, index, used) {
    const src = raw && typeof raw === 'object' ? raw : {};
    let id = String(src.id || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16);
    if (id.length < 2 || used.has(id)) id = '';
    while (!id || used.has(id)) id = 'm' + Math.random().toString(36).slice(2, 8);
    used.add(id);
    const minLevel = clampNum(src.minLevel, index === 0 ? 1 : 10, 1, 60);
    let maxLevel = clampNum(src.maxLevel, 0, 0, 60);
    if (maxLevel && maxLevel < minLevel) maxLevel = minLevel;
    return {
        id,
        name: String(src.name || (index === 0 ? 'Starting lands' : 'New lands')).slice(0, 32),
        minLevel,
        maxLevel,
        zones: Array.isArray(src.zones) ? src.zones : [],
        roads: sanitizeRoads(src.roads),
        bounds: sanitizeBounds(src.bounds),
        dungeons: sanitizeDungeons(src.dungeons)
    };
}

function sanitizeWorld(input) {
    const src = input && typeof input === 'object' ? input : {};
    const used = new Set();
    let maps;
    if (Array.isArray(src.maps) && src.maps.length) maps = src.maps.slice(0, 8).map((raw, index) => sanitizeMap(raw, index, used));
    else {
        maps = [sanitizeMap({
            id: 'mstart',
            name: 'Starting lands',
            minLevel: 1,
            zones: src.zones,
            roads: src.roads,
            bounds: src.bounds,
            dungeons: src.dungeons
        }, 0, used)];
    }
    const first = maps[0];
    return {
        hpBase: clampNum(src.hpBase, 6, 1, 80),
        hpPerLevel: clampNum(src.hpPerLevel, 4, 0, 40),
        grayLevels: clampNum(src.grayLevels, 5, 1, 20),
        xpPerMobLevel: clampNum(src.xpPerMobLevel, 20, 0, 100),
        xpLevelScale: clampNum(src.xpLevelScale, 250, 50, 1000),
        spawnPerMin: clampNum(src.spawnPerMin, 4, 0, 30),
        spawnCap: clampNum(src.spawnCap, 8, 0, 40),
        dungeonResetMin: clampNum(src.dungeonResetMin, 5, 0, 180),
        adminPassword: typeof src.adminPassword === 'string' ? src.adminPassword.slice(0, 64) : '',
        loot: sanitizeLoot(src.loot),
        zones: first.zones,
        roads: first.roads,
        bounds: first.bounds,
        dungeons: first.dungeons,
        maps,
        quests: sanitizeQuests(src.quests),
        items: sanitizeItems(src.items),
        sheetUrl: cleanSheetUrl(src.sheetUrl),
        grips: sanitizeGrips(src.grips),
        mobThemes: sanitizeMobThemes(src.mobThemes),
        revision: clampNum(src.revision, 0, 0, 1000000)
    };
}

function sanitizeGrips(raw) {
    const models = new Set(['player', 'bandit', 'knight', 'cultist', 'ogre', 'ogre-caster', 'shop', 'inn', 'bank', 'trainer', 'broker', 'quest']);
    const items = new Set(['sword', 'offSword', 'dagger', 'offDagger', 'staff', 'wand', 'bow', 'axe', 'pickaxe', 'shield']);
    const gripNum = (value, fallback, min, max) => {
        const n = Number(value);
        if (!Number.isFinite(n)) return fallback;
        return Math.round(Math.max(min, Math.min(max, n)) * 1000) / 1000;
    };
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const modelId of Object.keys(raw)) {
        if (!models.has(modelId)) continue;
        const holds = raw[modelId];
        if (!holds || typeof holds !== 'object') continue;
        const next = {};
        if (modelId !== 'player' && items.has(holds.show)) next.show = holds.show;
        for (const itemId of Object.keys(holds)) {
            if (!items.has(itemId)) continue;
            const grip = holds[itemId];
            if (!grip || typeof grip !== 'object') continue;
            next[itemId] = {
                hand: grip.hand === 'R' ? 'R' : 'L',
                x: gripNum(grip.x, 0, -2, 2),
                y: gripNum(grip.y, -0.04, -2, 2),
                z: gripNum(grip.z, 0.1, -2, 2),
                rx: gripNum(grip.rx, 0.2, -6.3, 6.3),
                ry: gripNum(grip.ry, 0, -6.3, 6.3),
                rz: gripNum(grip.rz, 0, -6.3, 6.3),
                scale: gripNum(grip.scale, 0.85, 0.05, 3)
            };
        }
        if (Object.keys(next).length) out[modelId] = next;
    }
    return out;
}

function adminPassword() {
    if (process.env.ADMIN_PASSWORD) return String(process.env.ADMIN_PASSWORD);
    if (worldConfig && worldConfig.adminPassword) return worldConfig.adminPassword;
    return 'admin';
}

function civsOn(mapId) {
    return CIVILIANS.filter(civ => (civ.mapId || '') === (mapId || '')).map(publicCivilian);
}

function chestsOn(player) {
    return Array.from(chests.values()).filter(chest => {
        if (chest.ownerId && chest.ownerId !== player.persistentId) return false;
        return (chest.mapId || '') === (player.mapId || '');
    }).map(publicChest);
}

function resourcesFor(mapId) {
    const out = {};
    const legacy = {};
    for (const [key, hits] of Object.entries(save.resources || {})) {
        const split = splitResourceKey(key);
        if (split.mapId) {
            if (split.mapId === (mapId || '')) out[split.id] = hits;
        } else legacy[split.id] = hits;
    }
    for (const [id, hits] of Object.entries(legacy)) if (out[id] == null) out[id] = hits;
    return out;
}

function sceneFor(player) {
    return withMap(player.mapId, () => {
        const mapId = player.mapId || currentMapId();
        return {
            mapId,
            maps: mapBriefs(),
            world: publicWorld(),
            civilians: civsOn(mapId),
            camps: campSites(),
            npcs: visibleNpcs(player),
            chests: chestsOn(player),
            fog: fogOn(player),
            resources: resourcesFor(mapId)
        };
    });
}

function publicWorld() {
    const brief = mapBriefs().find(entry => entry.id === currentMapId()) || null;
    return {
        hpBase: worldRules.hpBase,
        hpPerLevel: worldRules.hpPerLevel,
        grayLevels: worldRules.grayLevels,
        xpPerMobLevel: worldRules.xpPerMobLevel,
        xpLevelScale: worldRules.xpLevelScale,
        spawnPerMin: worldRules.spawnPerMin,
        spawnCap: worldRules.spawnCap,
        dungeonResetMin: worldRules.dungeonResetMin,
        bounds: worldShape(),
        zones: listDesignedZones(),
        roads: listRoads(),
        dungeons: listDungeons(),
        quests: (worldConfig && worldConfig.quests) || [],
        items: itemRecords(),
        mapId: currentMapId(),
        mapName: brief ? brief.name : '',
        minLevel: brief ? brief.minLevel : 1,
        maps: mapBriefs(),
        grips: (worldConfig && worldConfig.grips) || {},
        mobThemes: (worldConfig && worldConfig.mobThemes) || sanitizeMobThemes(null)
    };
}

function applyLoaded(config) {
    worldRules.hpBase = config.hpBase;
    worldRules.hpPerLevel = config.hpPerLevel;
    worldRules.grayLevels = config.grayLevels;
    worldRules.xpPerMobLevel = config.xpPerMobLevel;
    worldRules.xpLevelScale = config.xpLevelScale;
    worldRules.spawnPerMin = config.spawnPerMin;
    worldRules.spawnCap = config.spawnCap;
    worldRules.dungeonResetMin = config.dungeonResetMin;
    const maps = config.maps && config.maps.length ? config.maps : [{
        id: 'mstart',
        name: 'Starting lands',
        minLevel: 1,
        maxLevel: 0,
        zones: config.zones || [],
        roads: config.roads || [],
        bounds: config.bounds,
        dungeons: config.dungeons || []
    }];
    installMaps(maps);
    const stored = [];
    for (const brief of mapBriefs()) {
        withMap(brief.id, () => {
            stored.push({
                id: brief.id,
                name: brief.name,
                minLevel: brief.minLevel,
                maxLevel: brief.maxLevel,
                zones: listDesignedZones(),
                bounds: worldShape(),
                roads: listRoads(),
                dungeons: listDungeons()
            });
        });
    }
    if (stored[0]) activateMap(stored[0].id);
    lootTables = config.loot;
    if (Array.isArray(config.items) && config.items.length) installItems(config.items);
    const first = stored[0] || { zones: [], bounds: worldShape(), roads: [], dungeons: [] };
    worldConfig = {
        ...config,
        maps: stored,
        zones: first.zones,
        bounds: first.bounds,
        roads: first.roads,
        dungeons: first.dungeons,
        loot: lootTables,
        quests: config.quests || [],
        items: itemRecords()
    };
    rebuildCivilians();
    installQuests(config.quests || []);
    npcs.clear();
    zoneSpawns.clear();
    chests.clear();
    refreshNpcZones();
    spawnDungeonMobs();
    spawnCityDummies();
    failMissingNamedQuests();
    armDepletedResources();
}

function loadWorldFile() {
    let parsed = null;
    try {
        parsed = JSON.parse(fs.readFileSync(worldPath, 'utf8'));
    } catch { /* first run */ }
    let seed = null;
    try {
        seed = JSON.parse(fs.readFileSync(worldSeedPath, 'utf8'));
    } catch { /* no bundled world */ }
    const seedRev = seed && Number(seed.revision) || 0;
    const haveRev = parsed && Number(parsed.revision) || 0;
    if (seed && seedRev > haveRev) {
        if (parsed && typeof parsed.adminPassword === 'string') seed.adminPassword = parsed.adminPassword;
        if (parsed && typeof parsed.sheetToken === 'string') seed.sheetToken = parsed.sheetToken;
        if (parsed && typeof parsed.sheetUrl === 'string' && !seed.sheetUrl) seed.sheetUrl = parsed.sheetUrl;
        parsed = seed;
        try {
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(worldPath, JSON.stringify(parsed));
        } catch (err) {
            console.error('World seed install failed', err);
        }
    }
    const next = sanitizeWorld(parsed || {});
    if (parsed && typeof parsed.adminPassword === 'string') next.adminPassword = parsed.adminPassword.slice(0, 64);
    if (parsed && typeof parsed.sheetToken === 'string' && /^[a-f0-9]{32}$/.test(parsed.sheetToken)) next.sheetToken = parsed.sheetToken;
    applyLoaded(next);
}

function saveWorldFile() {
    try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(worldPath, JSON.stringify(worldConfig));
    } catch (err) {
        console.error('World save failed', err);
    }
}

const { resetBlocked, resetMiss, resetClear } = createResetGuard();

function accountFromToken(req) {
    return findAccountByToken(save.accounts, bearerToken(req));
}

function characterOwnedBy(id) {
    for (const [key, account] of Object.entries(save.accounts)) {
        if (account.characters && account.characters.some(row => row.id === id)) return key;
    }
    return '';
}

function cleanAccountRoster(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    const classes = new Set(['warrior', 'paladin', 'rogue', 'hunter', 'mage', 'warlock']);
    for (const row of list) {
        if (!row || typeof row.id !== 'string' || !/^[a-zA-Z0-9_-]{6,64}$/.test(row.id)) continue;
        if (out.some(item => item.id === row.id)) continue;
        const prof = save.players[row.id];
        const job = classes.has(row.class) ? row.class : (prof && classes.has(prof.class) ? prof.class : '');
        const look = classes.has(row.look) ? row.look : job;
        out.push({
            id: row.id,
            name: sanitizeName((prof && prof.name) || row.name),
            class: job,
            look,
            level: Math.max(1, Math.round((prof && prof.level) || row.level) || 1),
            zone: String((prof && prof.zone) || knownPlace(prof) || row.zone || '').slice(0, 32)
        });
        if (out.length >= 8) break;
    }
    return out;
}

function claimRoster(account, key, list, replace) {
    const incoming = cleanAccountRoster(list);
    const next = [];
    const seen = new Set();
    const take = (row) => {
        if (!row || seen.has(row.id) || next.length >= 8) return;
        const owner = characterOwnedBy(row.id);
        if (owner && owner !== key) return;
        seen.add(row.id);
        next.push(row);
    };
    if (!replace) {
        for (const row of account.characters || []) take(row);
    }
    for (const row of incoming) take(row);
    account.characters = cleanAccountRoster(next);
}

app.post('/api/characters/places', (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.slice(0, 8) : [];
    const places = {};
    for (const raw of ids) {
        const id = String(raw || '');
        if (!/^[a-zA-Z0-9_-]{6,64}$/.test(id)) continue;
        const zone = knownPlace(save.players[id]);
        if (zone) places[id] = zone;
    }
    res.json({ places });
});

app.post('/api/characters/friends', (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.slice(0, 8) : [];
    const characters = [];
    for (const raw of ids) {
        const id = String(raw || '');
        if (!ownsCharacter(req, id)) continue;
        const prof = save.players[id];
        characters.push({ id, name: sanitizeName(prof.name), ...publicFriends(id) });
    }
    res.json({ characters });
});

app.post('/api/characters/friends/act', (req, res) => {
    const id = String((req.body && req.body.id) || '');
    if (!ownsCharacter(req, id)) {
        res.status(401).json({ error: 'Log in with the account that owns this character, or enter the world with them once' });
        return;
    }
    const action = String((req.body && req.body.action) || '');
    const otherId = String((req.body && req.body.otherId) || '');
    let result = { error: 'Unknown' };
    if (action === 'add') result = friendAdd(id, req.body && req.body.name);
    else if (action === 'accept') result = friendAccept(id, otherId);
    else if (action === 'decline') result = friendDecline(id, otherId);
    else if (action === 'remove') result = friendRemove(id, otherId);
    if (result.error) {
        res.status(400).json({ error: result.error });
        return;
    }
    const prof = save.players[id];
    res.json({ ok: true, id, name: sanitizeName(prof.name), note: result.note || '', ...publicFriends(id) });
});

app.post('/api/account', (req, res) => {
    const name = String((req.body && req.body.name) || '').trim();
    const key = accountKey(name);
    const password = String((req.body && req.body.password) || '');
    if (!/^[a-z0-9]{3,16}$/.test(key)) {
        res.status(400).json({ error: 'Use 3 to 16 letters or numbers' });
        return;
    }
    if (password.length < 4 || password.length > 64) {
        res.status(400).json({ error: 'Password needs at least 4 characters' });
        return;
    }
    let account = save.accounts[key];
    let recovery = '';
    if (req.body && req.body.create) {
        if (account) {
            res.status(409).json({ error: 'That account already exists. Log in instead.' });
            return;
        }
        const salt = crypto.randomBytes(16).toString('hex');
        account = { name: key, salt, hash: hashPassword(password, salt), tokens: [], characters: [] };
        recovery = setRecovery(account);
        save.accounts[key] = account;
    } else if (!account || !sameSecret(hashPassword(password, account.salt), account.hash)) {
        res.status(401).json({ error: 'Wrong account or password' });
        return;
    }
    const token = crypto.randomBytes(18).toString('hex');
    account.tokens = [token, ...(account.tokens || []).filter(item => item !== token)].slice(0, 6);
    claimRoster(account, key, req.body && req.body.characters, false);
    scheduleSave();
    res.json({
        ok: true,
        token,
        name: account.name,
        characters: account.characters,
        recovery: recovery || undefined,
        recoverySet: !!account.recoveryHash
    });
});

app.post('/api/account/reset', (req, res) => {
    const name = String((req.body && req.body.name) || '').trim();
    const key = accountKey(name);
    const password = String((req.body && req.body.password) || '');
    if (!/^[a-z0-9]{3,16}$/.test(key)) {
        res.status(400).json({ error: 'Use 3 to 16 letters or numbers' });
        return;
    }
    if (password.length < 4 || password.length > 64) {
        res.status(400).json({ error: 'Password needs at least 4 characters' });
        return;
    }
    if (resetBlocked(key)) {
        res.status(429).json({ error: 'Too many tries. Wait a few minutes.' });
        return;
    }
    const code = normalizeRecovery(req.body && req.body.code);
    const account = save.accounts[key];
    const hash = account && code && account.recoveryHash && account.recoverySalt ? hashPassword(code, account.recoverySalt) : '';
    if (!account || !hash || !sameSecret(hash, account.recoveryHash)) {
        resetMiss(key);
        res.status(401).json({ error: 'Wrong account or recovery code' });
        return;
    }
    resetClear(key);
    account.salt = crypto.randomBytes(16).toString('hex');
    account.hash = hashPassword(password, account.salt);
    account.tokens = [];
    const recovery = setRecovery(account);
    const token = crypto.randomBytes(18).toString('hex');
    account.tokens = [token];
    scheduleSave();
    res.json({ ok: true, token, name: account.name, characters: account.characters || [], recovery, recoverySet: true });
});

app.post('/api/account/recovery', (req, res) => {
    const account = accountFromToken(req);
    if (!account) {
        res.status(401).json({ error: 'Log in again' });
        return;
    }
    const recovery = setRecovery(account);
    scheduleSave();
    res.json({ ok: true, recovery, recoverySet: true });
});

app.get('/api/account', (req, res) => {
    const account = accountFromToken(req);
    if (!account) {
        res.status(401).json({ error: 'Log in again' });
        return;
    }
    account.characters = cleanAccountRoster(account.characters);
    res.json({ ok: true, name: account.name, characters: account.characters, recoverySet: !!account.recoveryHash });
});

app.post('/api/account/roster', (req, res) => {
    const account = accountFromToken(req);
    if (!account) {
        res.status(401).json({ error: 'Log in again' });
        return;
    }
    claimRoster(account, accountKey(account.name), req.body && req.body.characters, true);
    scheduleSave();
    res.json({ ok: true, characters: account.characters });
});

function requireAdmin(req, res, next) {
    const header = req.get('authorization') || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!adminTokens.has(token)) {
        res.status(401).json({ error: 'Login required' });
        return;
    }
    next();
}

app.post('/api/setup/login', (req, res) => {
    if (String((req.body && req.body.password) || '') !== adminPassword()) {
        res.status(401).json({ error: 'Wrong password' });
        return;
    }
    const token = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    adminTokens.add(token);
    res.json({ token, locked: !!process.env.ADMIN_PASSWORD });
});

app.get('/api/world', (req, res) => {
    res.json(publicWorld());
});

function cleanSheetUrl(value) {
    const text = String(value || '').trim();
    if (!text || text.length > 400) return '';
    let url;
    try { url = new URL(text); } catch { return ''; }
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'docs.google.com') return '';
    const id = url.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/);
    if (!id) return '';
    return 'https://docs.google.com/spreadsheets/d/' + id[1] + '/edit';
}

function setupPayload() {
    return {
        ...publicWorld(),
        maps: (worldConfig && worldConfig.maps) || [],
        zones: (worldConfig && worldConfig.zones) || listDesignedZones(),
        roads: (worldConfig && worldConfig.roads) || listRoads(),
        bounds: (worldConfig && worldConfig.bounds) || worldShape(),
        dungeons: (worldConfig && worldConfig.dungeons) || listDungeons(),
        loot: lootTables,
        locked: !!process.env.ADMIN_PASSWORD,
        sheetUrl: (worldConfig && worldConfig.sheetUrl) || ''
    };
}

function ensureSheetToken() {
    const current = worldConfig && worldConfig.sheetToken;
    if (typeof current === 'string' && /^[a-f0-9]{32}$/.test(current)) return current;
    worldConfig.sheetToken = crypto.randomBytes(16).toString('hex');
    saveWorldFile();
    return worldConfig.sheetToken;
}

function workbookBytes() {
    return buildWorkbook(workbookSource());
}

function sheetPlaces() {
    const briefs = mapBriefs();
    if (!briefs.length) return { zones: listDesignedZones(), dungeons: listDungeons() };
    const zones = [];
    const dungeons = [];
    for (const brief of briefs) {
        withMap(brief.id, () => {
            for (const zone of listDesignedZones()) zones.push({ ...zone, name: (brief.name || 'Lands') + ' — ' + zone.name });
            for (const dungeon of listDungeons()) dungeons.push({ ...dungeon, name: (brief.name || 'Lands') + ' — ' + dungeon.name });
        });
    }
    return { zones, dungeons };
}

function workbookSource() {
    const items = itemRecords();
    const sets = new Set(['cloth', 'leather', 'plate', 'weapon', 'magic', 'alchemy', 'explosive']);
    for (const item of items) if (item.set) sets.add(String(item.set));
    const places = sheetPlaces();
    return {
        items,
        quests: (worldConfig && worldConfig.quests) || [],
        zones: places.zones,
        dungeons: places.dungeons,
        lists: {
            kind: ['armor', 'weapon', 'health', 'mana', 'bomb', 'lure', 'junk'],
            slot: ['head', 'neck', 'shoulders', 'cloak', 'chest', 'hands', 'waist', 'legs', 'feet', 'weapon', 'offhand'],
            style: ['cloth', 'leather', 'plate'],
            weapon: ['sword', 'staff'],
            set: [...sets],
            yes: ['yes', 'no'],
            type: ['kill', 'gather', 'named', 'protect', 'travel'],
            mob: ['boar', 'wolf', 'spider', 'bandit', 'ogre', 'wisp', 'knight', 'cultist'],
            reward: ['junk', 'health', 'mana', 'cloth', 'leather', 'ore', 'gem', 'stone', 'herb', 'powder', 'silk', 'recipe', 'armor', 'bag'],
            role: ['inn', 'shop', 'trainer', 'quest']
        }
    };
}

async function fetchSpreadsheet(start) {
    let current = start;
    for (let hop = 0; hop < 5; hop++) {
        if (current.protocol !== 'https:' || blockedHost(current.hostname)) throw new Error('That link cannot be used');
        const response = await fetch(current, {
            redirect: 'manual',
            headers: { 'user-agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000)
        });
        if (response.status >= 300 && response.status < 400) {
            if (response.body && response.body.cancel) await response.body.cancel();
            const loc = response.headers.get('location');
            if (!loc) throw new Error('The spreadsheet link did not open');
            current = new URL(loc, current);
            continue;
        }
        if (!response.ok) throw new Error('The spreadsheet link could not be opened');
        const len = Number(response.headers.get('content-length') || 0);
        if (len > 8 * 1024 * 1024) throw new Error('That spreadsheet is too large');
        const buf = new Uint8Array(await response.arrayBuffer());
        if (buf.length > 8 * 1024 * 1024) throw new Error('That spreadsheet is too large');
        if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) throw new Error('That link did not return a spreadsheet. Share the Google Sheet as anyone with the link.');
        return buf;
    }
    throw new Error('The spreadsheet link redirected too many times');
}

function blockedHost(host) {
    const name = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!name || name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local') || name === 'metadata.google.internal' || name === '::1') return true;
    const parts = name.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!parts) return false;
    const n = parts.slice(1).map(Number);
    if (n[0] === 0 || n[0] === 10 || n[0] === 127) return true;
    if (n[0] === 169 && n[1] === 254) return true;
    if (n[0] === 172 && n[1] >= 16 && n[1] <= 31) return true;
    if (n[0] === 192 && n[1] === 168) return true;
    if (n[0] === 100 && n[1] >= 64 && n[1] <= 127) return true;
    return false;
}

app.get('/api/setup/sheet.xlsx', requireAdmin, (req, res) => {
    try {
        const bytes = workbookBytes();
        res.set('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.set('content-disposition', 'attachment; filename="quests-and-items.xlsx"');
        res.set('cache-control', 'no-store');
        res.send(Buffer.from(bytes));
    } catch (err) {
        res.status(500).json({ error: 'The spreadsheet could not be built' });
    }
});

app.get('/api/setup/rows', requireAdmin, (req, res) => {
    try {
        res.set('cache-control', 'no-store');
        res.json(clipboardSheets(workbookSource()));
    } catch (err) {
        res.status(500).json({ error: 'The rows could not be built' });
    }
});

app.get('/sheet/:token', (req, res) => {
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{32}$/.test(token) || !worldConfig || token !== worldConfig.sheetToken) {
        res.status(404).type('text/plain').send('Not found');
        return;
    }
    try {
        const bytes = workbookBytes();
        res.set('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.set('content-disposition', 'attachment; filename="quests-and-items.xlsx"');
        res.set('cache-control', 'no-store');
        res.send(Buffer.from(bytes));
    } catch (err) {
        res.status(500).json({ error: 'The spreadsheet could not be built' });
    }
});

app.get('/api/setup/config', requireAdmin, (req, res) => {
    res.json(setupPayload());
});

app.put('/api/setup/config', requireAdmin, (req, res) => {
    const next = sanitizeWorld(req.body || {});
    next.adminPassword = worldConfig.adminPassword || '';
    next.sheetToken = worldConfig.sheetToken || '';
    next.revision = worldConfig.revision || next.revision || 0;
    applyLoaded(next);
    saveWorldFile();
    for (const player of players.values()) {
        let moved = false;
        if (!knownMap(player.mapId)) {
            player.mapId = startMapId() || firstMapId();
            withMap(player.mapId, () => {
                const home = mapSpawn();
                player.x = home.x;
                player.z = home.z;
                player.y = terrainHeight(player.x, player.z);
                player.dungeonId = '';
                player.instanceId = '';
                player.spawn = home;
            });
            savePlayer(player);
            moved = true;
        }
        const leveled = grantXp(player, 0);
        const scene = sceneFor(player);
        send(player.ws, {
            type: 'world',
            moved,
            x: player.x,
            z: player.z,
            world: scene.world,
            civilians: scene.civilians,
            camps: scene.camps,
            npcs: scene.npcs,
            chests: scene.chests,
            fog: scene.fog,
            mapId: scene.mapId,
            maps: scene.maps,
            questDefs: publicQuests(),
            craft: publicCraft()
        });
        send(player.ws, { type: 'stats', leveled, ...statsOf(player) });
        seedNpcSeen(player, scene.npcs);
    }
    res.json({ ok: true, config: setupPayload() });
});

app.post('/api/setup/sheet', requireAdmin, async (req, res) => {
    try {
        const raw = (req.body && req.body.url) || (worldConfig && worldConfig.sheetUrl) || '';
        const target = spreadsheetUrl(raw);
        const bytes = await fetchSpreadsheet(target);
        const parsed = await readWorkbook(bytes);
        res.json({ items: parsed.items, quests: parsed.quests });
    } catch (err) {
        const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        res.status(400).json({ error: timedOut ? 'The spreadsheet link timed out' : (err.message || 'That spreadsheet could not be read') });
    }
});

app.post('/api/setup/password', requireAdmin, (req, res) => {
    if (process.env.ADMIN_PASSWORD) {
        res.status(400).json({ error: 'Password is set by ADMIN_PASSWORD' });
        return;
    }
    const password = String((req.body && req.body.password) || '');
    if (password.length < 4) {
        res.status(400).json({ error: 'Use at least 4 characters' });
        return;
    }
    worldConfig.adminPassword = password.slice(0, 64);
    saveWorldFile();
    res.json({ ok: true });
});

function superviseSnapshot() {
    const online = [];
    for (const [id, player] of players.entries()) {
        online.push({
            id,
            name: player.name,
            class: player.class || '',
            level: player.level || 1,
            mapId: player.mapId || '',
            x: player.x,
            z: player.z,
            dungeonId: player.dungeonId || '',
            ghost: !!player.ghost,
            supervise: !!player.supervise,
            zone: knownPlace(player) || ''
        });
    }
    const maps = [];
    const briefs = mapBriefs();
    const walk = briefs.length ? briefs : [{ id: currentMapId(), name: 'World' }];
    for (const brief of walk) {
        withMap(brief.id, () => {
            const zones = listDesignedZones().map(zone => {
                const anchor = zoneAnchor(zone) || { x: 0, z: 0, label: zone.name || zone.id };
                const camps = (zone.camps || []).map((camp, index) => ({
                    index,
                    name: camp.name || ('Camp ' + (index + 1)),
                    kind: camp.kind || '',
                    x: camp.x,
                    z: camp.z
                }));
                return {
                    id: zone.id,
                    name: zone.name || zone.id,
                    x: anchor.x,
                    z: anchor.z,
                    camps
                };
            });
            const dungeons = listDungeons().map(dungeon => ({
                id: dungeon.id,
                name: dungeon.name || dungeon.id,
                x: dungeon.portal && dungeon.portal.x,
                z: dungeon.portal && dungeon.portal.z
            }));
            maps.push({
                id: brief.id || '',
                name: brief.name || 'World',
                minLevel: brief.minLevel || 1,
                zones,
                dungeons
            });
        });
    }
    return { online, maps, now: Date.now() };
}

function findOnlinePlayer(id) {
    const key = String(id || '');
    if (!key) return null;
    return players.get(key) || null;
}

function superviseMovePlayer(player, x, z, mapId) {
    const wantMap = mapId == null || mapId === '' ? (player.mapId || currentMapId()) : String(mapId);
    if (player.dungeonId) {
        player.dungeonId = '';
        player.instanceId = '';
    }
    if ((player.mapId || '') !== wantMap) {
        broadcastSeen(player, { type: 'leave', id: player.persistentId });
        player.mapId = wantMap;
    }
    return withMap(wantMap, () => {
        const edge = clampWorld(Number(x), Number(z), 2.2);
        player.x = edge.x;
        player.z = edge.z;
        player.y = terrainHeight(player.x, player.z);
        player.lastMoveAt = Date.now();
        player.ghost = false;
        player.corpse = null;
        const revealed = revealFog(player);
        notePlace(player);
        scheduleSave();
        const scene = sceneFor(player);
        if (player.ws) {
            send(player.ws, {
                type: 'supervise',
                action: 'moved',
                mapId: scene.mapId,
                maps: scene.maps,
                world: scene.world,
                civilians: scene.civilians,
                camps: scene.camps,
                npcs: scene.npcs,
                chests: scene.chests,
                fog: scene.fog,
                resources: scene.resources,
                dungeons: scene.world.dungeons,
                dungeon: null,
                place: { x: player.x, z: player.z },
                supervise: !!player.supervise
            });
            send(player.ws, { type: 'teleport', x: player.x, y: player.y, z: player.z, add: revealed });
            send(player.ws, { type: 'ghost', on: false, ...publicPlayer(player.persistentId, player) });
            seedNpcSeen(player, scene.npcs);
        }
        broadcastSeen(player, { type: 'join', ...publicPlayer(player.persistentId, player) });
        return { x: player.x, z: player.z, mapId: player.mapId || '', y: player.y };
    });
}

app.get('/api/supervise/state', requireAdmin, (req, res) => {
    res.json(superviseSnapshot());
});

app.post('/api/supervise/goto', requireAdmin, (req, res) => {
    const player = findOnlinePlayer(req.body && req.body.playerId);
    if (!player) {
        res.status(404).json({ error: 'That player is not online' });
        return;
    }
    const x = Number(req.body && req.body.x);
    const z = Number(req.body && req.body.z);
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
        res.status(400).json({ error: 'Need x and z' });
        return;
    }
    const moved = superviseMovePlayer(player, x, z, req.body && req.body.mapId);
    res.json({ ok: true, player: { id: player.persistentId, name: player.name, ...moved, supervise: !!player.supervise } });
});

app.post('/api/supervise/mode', requireAdmin, (req, res) => {
    const player = findOnlinePlayer(req.body && req.body.playerId);
    if (!player) {
        res.status(404).json({ error: 'That player is not online' });
        return;
    }
    player.supervise = !!(req.body && req.body.on);
    if (player.ws) send(player.ws, { type: 'supervise', action: 'mode', supervise: !!player.supervise });
    res.json({ ok: true, id: player.persistentId, name: player.name, supervise: !!player.supervise });
});

app.post('/api/supervise/heal', requireAdmin, (req, res) => {
    const player = findOnlinePlayer(req.body && req.body.playerId);
    if (!player) {
        res.status(404).json({ error: 'That player is not online' });
        return;
    }
    player.ghost = false;
    player.corpse = null;
    refreshDerived(player);
    player.hp = player.maxHp;
    player.mana = player.maxMana;
    if (player.ws) {
        send(player.ws, { type: 'stats', ...statsOf(player) });
        send(player.ws, { type: 'ghost', on: false, ...publicPlayer(player.persistentId, player) });
        send(player.ws, { type: 'note', text: 'Supervisor restored you' });
    }
    broadcastSeen(player, { type: 'update', ...publicPlayer(player.persistentId, player) });
    res.json({ ok: true, id: player.persistentId, ...statsOf(player) });
});

app.post('/api/supervise/level', requireAdmin, (req, res) => {
    const player = findOnlinePlayer(req.body && req.body.playerId);
    if (!player) {
        res.status(404).json({ error: 'That player is not online' });
        return;
    }
    const level = Math.max(1, Math.min(MAX_LEVEL, Math.round(Number(req.body && req.body.level) || 1)));
    player.level = level;
    player.xp = 0;
    refreshDerived(player);
    player.hp = player.maxHp;
    player.mana = player.maxMana;
    savePlayer(player);
    if (player.ws) {
        send(player.ws, { type: 'stats', leveled: true, ...statsOf(player) });
        send(player.ws, { type: 'character', ...publicCharacter(player) });
        send(player.ws, { type: 'note', text: 'Supervisor set level ' + level });
    }
    res.json({ ok: true, id: player.persistentId, ...statsOf(player) });
});

loadWorldFile();
ensureBagRecipes();

server.listen(PORT, () => {
    console.log(`Open World server running on http://0.0.0.0:${PORT}`);
    console.log('World setup page: /setup');
    console.log('Supervisor page: /supervise');
});
