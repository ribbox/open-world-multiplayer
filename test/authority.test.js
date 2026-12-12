import test from 'node:test';
import assert from 'node:assert/strict';
import {
    clampMove,
    maxMoveDistance,
    takeActionSlot,
    withinRange,
    zoneAnchor,
    MOVE_SPEED
} from '../lib/authority.js';

test('maxMoveDistance scales with mount and caps lag', () => {
    assert.ok(maxMoveDistance(100, { mounted: true }) > maxMoveDistance(100, {}));
    assert.ok(maxMoveDistance(100, { sprint: true }) > maxMoveDistance(100, {}));
    assert.equal(maxMoveDistance(5000, {}), maxMoveDistance(450, {}));
    assert.ok(maxMoveDistance(1000, { mounted: true }) <= MOVE_SPEED.mount * 0.45 * 1.35 + 1e-6);
});

test('clampMove rejects teleports disguised as updates', () => {
    const ok = clampMove(0, 0, 1, 0, 200, {});
    assert.equal(ok.corrected, false);
    const far = clampMove(0, 0, 80, 0, 100, {});
    assert.equal(far.corrected, true);
    assert.ok(Math.hypot(far.x, far.z) <= far.max + 1e-6);
});

test('withinRange and zoneAnchor', () => {
    assert.equal(withinRange(0, 0, 2, 0, 2.6), true);
    assert.equal(withinRange(0, 0, 5, 0, 2.6), false);
    assert.deepEqual(
        zoneAnchor({ name: 'Glade', camps: [{ x: 2, z: 4 }, { x: 6, z: 8 }] }),
        { x: 4, z: 6, label: 'Glade' }
    );
    assert.deepEqual(
        zoneAnchor({ id: 'z1', points: [[0, 0], [10, 0], [10, 10], [0, 10]] }),
        { x: 5, z: 5, label: 'z1' }
    );
});

test('takeActionSlot rate-limits bursts', () => {
    let bucket = { n: 0, start: 1000 };
    for (let i = 0; i < 40; i++) {
        const hit = takeActionSlot(bucket, 1000);
        bucket = hit.bucket;
        assert.equal(hit.ok, true);
    }
    const blocked = takeActionSlot(bucket, 1000);
    assert.equal(blocked.ok, false);
    const nextWindow = takeActionSlot(blocked.bucket, 2100);
    assert.equal(nextWindow.ok, true);
});
