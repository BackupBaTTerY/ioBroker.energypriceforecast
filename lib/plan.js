'use strict';

/**
 * The cheapest-hours plan: the N cheapest clock hours inside a fixed,
 * repeating block - "the 6 cheapest hours of every day" for a heat pump or a
 * water heater. Unlike the best window, the hours need not be contiguous.
 *
 * Same rules as the Home Assistant integration:
 *
 * - A plan is picked once per block and then kept. Otherwise every forecast
 *   revision could reshuffle the hours in the middle of the block, and a
 *   device that already ran three of its six hours would be sent somewhere
 *   else for the rest.
 * - The one thing that may move it is the day-ahead auction. A block that
 *   reached past the published prices was planned on a forecast; once
 *   published prices cover the rest of the block, the hours that have not
 *   started yet are picked once more, and after that nothing moves.
 * - No partial plans. If any hour that is still ahead lacks a price, there
 *   is no plan, instead of the cheapest hours of whatever happens to be in
 *   view.
 */

const { HOUR_MS, QUARTER_MS, floorHour, toIso } = require('./time');

/**
 * The price series as numbers, oldest first. An entry that does not say what
 * it is counts as a forecast, so an unfamiliar source can never make a plan
 * look settled.
 *
 * @param {any[]|undefined} entries
 * @returns {Slot[]}
 */
function parseEntries(entries) {
    const slots = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (!entry || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
            continue;
        }
        const start = Date.parse(entry.start);
        if (!Number.isFinite(start)) {
            continue;
        }
        let end = Date.parse(entry.end);
        if (!Number.isFinite(end) || end <= start) {
            end = start + QUARTER_MS;
        }
        const settled = typeof entry.source === 'string' && entry.source !== 'forecast';
        slots.push({ start, end, value: entry.value, settled });
    }
    return slots.sort((a, b) => a.start - b.start);
}

/**
 * Duration-weighted average over [start, end), or null if any part of it has
 * no price. An average across a gap would quietly misstate that stretch.
 *
 * @param {Slot[]} slots sorted by start
 * @param {number} start
 * @param {number} end
 * @returns {number|null}
 */
function integratedAverage(slots, start, end) {
    if (end <= start) {
        return null;
    }
    let cursor = start;
    let weighted = 0;
    for (const slot of slots) {
        if (slot.end <= cursor || slot.start >= end) {
            continue;
        }
        if (slot.start > cursor) {
            return null;
        }
        const until = Math.min(end, slot.end);
        weighted += slot.value * (until - cursor);
        cursor = until;
        if (cursor >= end) {
            return weighted / (end - start);
        }
    }
    return null;
}

/**
 * Whether published prices cover [start, end) end to end.
 *
 * @param {Slot[]} slots
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isSettled(slots, start, end) {
    return (
        integratedAverage(
            slots.filter(slot => slot.settled),
            start,
            end,
        ) !== null
    );
}

/**
 * @param {PlannedHour[]} hours
 * @returns {number|null} their average, each weighted by how long it lasts
 */
function weightedMean(hours) {
    let total = 0;
    let weight = 0;
    for (const hour of hours) {
        const length = hour.end - hour.start;
        if (length > 0) {
            total += hour.value * length;
            weight += length;
        }
    }
    return weight ? total / weight : null;
}

/**
 * The `count` cheapest clock hours in [blockStart, blockEnd) from
 * `availableFrom` on. The hour a block is already running through is kept,
 * cut back to the part that is still ahead: dropping it would cost a cheap
 * hour whenever a plan is first made some minutes into its block.
 *
 * @param {Slot[]} slots
 * @param {number} count
 * @param {number} blockStart
 * @param {number} blockEnd
 * @param {number} availableFrom
 * @returns {{hours: PlannedHour[], blockAverage: number|null}|null} null when a price is missing
 */
function selectCheapestHours(slots, count, blockStart, blockEnd, availableFrom) {
    if (count < 1 || blockEnd <= blockStart) {
        return null;
    }
    const hours = [];
    for (let hourStart = Math.max(blockStart, floorHour(availableFrom)); hourStart < blockEnd; hourStart += HOUR_MS) {
        const end = Math.min(hourStart + HOUR_MS, blockEnd);
        const start = Math.max(hourStart, availableFrom);
        if (end <= start) {
            continue;
        }
        const value = integratedAverage(slots, start, end);
        if (value === null) {
            return null;
        }
        hours.push({ start, end, value });
    }
    if (!hours.length) {
        return null;
    }
    const cheapest = [...hours].sort((a, b) => a.value - b.value || a.start - b.start).slice(0, count);
    return { hours: cheapest.sort((a, b) => a.start - b.start), blockAverage: weightedMean(hours) };
}

/**
 * Picks the hours of a forecast-planned block that are still ahead once
 * more. Hours that have started stay where they are and keep their place in
 * the count - a device that is running must not be pulled out from under
 * itself.
 *
 * @param {Plan} plan
 * @param {Slot[]} slots
 * @param {number} count
 * @param {number} nowMs
 * @returns {{hours: PlannedHour[], blockAverage: number|null}|null} null when nothing could be picked
 */
function resettle(plan, slots, count, nowMs) {
    const kept = plan.hours.filter(hour => hour.start <= nowMs);
    const remaining = count - kept.length;
    if (remaining < 1) {
        return { hours: plan.hours, blockAverage: plan.blockAverage };
    }
    const pickFrom = Math.max(nowMs, ...kept.map(hour => hour.end));
    const replan = selectCheapestHours(slots, remaining, plan.blockStart, plan.blockEnd, pickFrom);
    if (!replan) {
        return null;
    }
    return {
        hours: [...kept, ...replan.hours].sort((a, b) => a.start - b.start),
        blockAverage: replan.blockAverage,
    };
}

/**
 * The plan for the block that contains now: the stored one if it is for this
 * block and these settings, re-picked once when the auction settles it, or a
 * new one.
 *
 * @param {Plan|null|undefined} stored the plan kept from the last call
 * @param {{key: string, entries: any[]|undefined, count: number, blockStart: number, blockEnd: number, nowMs: number}} input
 *   key: everything that makes a stored plan stale when it changes - the
 *   plan's settings and the price basis
 * @returns {Plan|null} null while a price inside the block is missing
 */
function updatePlan(stored, { key, entries, count, blockStart, blockEnd, nowMs }) {
    const slots = parseEntries(entries);
    // Only the part of the block that is still ahead can be settled: the
    // series starts at the present.
    const settled = isSettled(slots, Math.max(blockStart, nowMs), blockEnd);

    if (stored && stored.key === key && stored.blockStart === blockStart && stored.blockEnd === blockEnd) {
        if (stored.settled || !settled) {
            return stored;
        }
        const repicked = resettle(stored, slots, count, nowMs);
        if (!repicked) {
            return stored;
        }
        return { ...stored, ...repicked, settled: true };
    }

    const picked = selectCheapestHours(slots, count, blockStart, blockEnd, nowMs);
    if (!picked) {
        return null;
    }
    return { key, blockStart, blockEnd, settled, ...picked };
}

/**
 * What the plan states show at `nowMs`.
 *
 * @param {Plan|null} plan
 * @param {number} nowMs
 * @returns {{active: boolean, nextStart: string|null, average: number|null, savingPercent: number|null, settled: boolean|null}}
 */
function planStatus(plan, nowMs) {
    if (!plan) {
        return { active: false, nextStart: null, average: null, savingPercent: null, settled: null };
    }
    const average = weightedMean(plan.hours);
    const next = plan.hours.find(hour => hour.start > nowMs);
    // A share of a zero or negative block average says nothing useful.
    const saving =
        average !== null && plan.blockAverage !== null && plan.blockAverage > 0
            ? (1 - average / plan.blockAverage) * 100
            : null;
    return {
        active: plan.hours.some(hour => hour.start <= nowMs && nowMs < hour.end),
        nextStart: next ? toIso(next.start) : null,
        average: average === null ? null : round(average, 6),
        savingPercent: saving === null ? null : round(saving, 1),
        settled: plan.settled,
    };
}

/**
 * @param {number} value
 * @param {number} digits
 */
function round(value, digits) {
    return Number(value.toFixed(digits));
}

/**
 * The plan as the JSON state carries it: readable in a script, and complete
 * enough to pick the plan up again after a restart.
 *
 * @param {Plan|null} plan
 * @returns {string|null}
 */
function serializePlan(plan) {
    if (!plan) {
        return null;
    }
    return JSON.stringify({
        key: plan.key,
        blockStart: toIso(plan.blockStart),
        blockEnd: toIso(plan.blockEnd),
        settled: plan.settled,
        blockAverage: plan.blockAverage === null ? null : round(plan.blockAverage, 6),
        hours: plan.hours.map(hour => ({
            start: toIso(hour.start),
            end: toIso(hour.end),
            value: round(hour.value, 6),
        })),
    });
}

/**
 * @param {unknown} text the JSON state's value
 * @returns {Plan|null} null for anything that is not a complete plan
 */
function parsePlan(text) {
    if (typeof text !== 'string' || !text) {
        return null;
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch {
        return null;
    }
    if (!raw || typeof raw.key !== 'string' || !Array.isArray(raw.hours)) {
        return null;
    }
    const blockStart = Date.parse(raw.blockStart);
    const blockEnd = Date.parse(raw.blockEnd);
    const hours = raw.hours.map(hour => ({
        start: Date.parse(hour?.start),
        end: Date.parse(hour?.end),
        value: hour?.value,
    }));
    const complete =
        Number.isFinite(blockStart) &&
        Number.isFinite(blockEnd) &&
        hours.every(hour => Number.isFinite(hour.start) && Number.isFinite(hour.end) && typeof hour.value === 'number');
    if (!complete) {
        return null;
    }
    return {
        key: raw.key,
        blockStart,
        blockEnd,
        settled: raw.settled === true,
        blockAverage: typeof raw.blockAverage === 'number' ? raw.blockAverage : null,
        hours,
    };
}

module.exports = {
    parseEntries,
    integratedAverage,
    isSettled,
    selectCheapestHours,
    updatePlan,
    planStatus,
    serializePlan,
    parsePlan,
};
