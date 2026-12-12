/** Server movement and action authority helpers. */

// Match client locomotion (base 10, sprint x2, horse x3.2) with a little headroom.
export const MOVE_SPEED = {
    walk: 11,
    sprint: 22,
    mount: 34
};

export const ACTION_BURST = {
    windowMs: 1000,
    max: 40
};

/** Max allowed travel for one position update, given elapsed ms and mount/sprint. */
export function maxMoveDistance(dtMs, options = {}) {
    const dt = Math.max(0, Number(dtMs) || 0) / 1000;
    if (dt <= 0) return 0;
    // Cap how far one lagged packet can jump (missed updates).
    const capped = Math.min(dt, 0.45);
    let speed = MOVE_SPEED.walk;
    if (options.mounted) speed = MOVE_SPEED.mount;
    else if (options.sprint) speed = MOVE_SPEED.sprint;
    return speed * capped * 1.35;
}

/**
 * Clamp a requested position to the previous spot using max speed.
 * Returns { x, z, corrected }.
 */
export function clampMove(prevX, prevZ, nextX, nextZ, dtMs, options = {}) {
    const dx = nextX - prevX;
    const dz = nextZ - prevZ;
    const dist = Math.hypot(dx, dz);
    const max = maxMoveDistance(dtMs, options);
    if (!Number.isFinite(dist) || dist <= max + 1e-6) {
        return { x: nextX, z: nextZ, corrected: false, dist, max };
    }
    if (dist < 1e-6 || max <= 0) {
        return { x: prevX, z: prevZ, corrected: true, dist, max };
    }
    const scale = max / dist;
    return {
        x: prevX + dx * scale,
        z: prevZ + dz * scale,
        corrected: true,
        dist,
        max
    };
}

export function withinRange(ax, az, bx, bz, range) {
    return Math.hypot(ax - bx, az - bz) <= range;
}

/** Sliding window rate limiter. Mutates `bucket` { n, start }. */
export function takeActionSlot(bucket, now = Date.now(), limits = ACTION_BURST) {
    const row = bucket || { n: 0, start: now };
    if (now - row.start >= limits.windowMs) {
        row.n = 0;
        row.start = now;
    }
    row.n += 1;
    return { ok: row.n <= limits.max, bucket: row };
}

export function zoneAnchor(zone) {
    if (!zone) return null;
    const camps = Array.isArray(zone.camps) ? zone.camps : [];
    if (camps.length) {
        let x = 0;
        let z = 0;
        for (const camp of camps) {
            x += Number(camp.x) || 0;
            z += Number(camp.z) || 0;
        }
        return { x: x / camps.length, z: z / camps.length, label: camps[0].name || zone.name || zone.id };
    }
    const points = Array.isArray(zone.points) ? zone.points : [];
    if (!points.length) return null;
    let x = 0;
    let z = 0;
    for (const pt of points) {
        x += Number(pt[0]) || 0;
        z += Number(pt[1]) || 0;
    }
    return { x: x / points.length, z: z / points.length, label: zone.name || zone.id };
}
