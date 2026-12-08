'use strict';

/**
 * Wall-clock arithmetic in the market's time zone.
 *
 * A plan block is "every 24 hours from midnight" as the household sees it,
 * and many ioBroker hosts - Docker above all - run on UTC. So the blocks are
 * laid out in the time zone the API names for the market, never in the
 * host's.
 */

const HOUR_MS = 3_600_000;
const QUARTER_MS = 900_000;

// 2024-01-01 was a Monday. Blocks repeat from this wall-clock instant, so a
// block starts at the same local time of day on both sides of a DST change.
const REFERENCE_NAIVE_MS = Date.UTC(2024, 0, 1);

const formatters = new Map();

/**
 * @param {string} timeZone IANA name, e.g. "Europe/Berlin"
 */
function formatterFor(timeZone) {
    let formatter = formatters.get(timeZone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-GB', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
        formatters.set(timeZone, formatter);
    }
    return formatter;
}

/**
 * Whether the runtime knows this time zone.
 *
 * @param {unknown} timeZone
 * @returns {boolean}
 */
function isTimeZone(timeZone) {
    if (typeof timeZone !== 'string' || !timeZone) {
        return false;
    }
    try {
        formatterFor(timeZone);
        return true;
    } catch {
        return false;
    }
}

/**
 * The wall-clock reading of an instant, as a "naive" timestamp: the
 * milliseconds a UTC clock would show for the same year, month, day, hour,
 * minute and second.
 *
 * @param {number} utcMs
 * @param {string} timeZone
 * @returns {number}
 */
function toNaive(utcMs, timeZone) {
    const parts = {};
    for (const part of formatterFor(timeZone).formatToParts(new Date(utcMs))) {
        if (part.type !== 'literal') {
            parts[part.type] = Number(part.value);
        }
    }
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

/**
 * The instant at which the time zone's clocks show the given wall-clock
 * reading. A reading the clocks skip in spring resolves to the instant just
 * after the gap; one they show twice in autumn to the first of the two.
 *
 * @param {number} naiveMs
 * @param {string} timeZone
 * @returns {number}
 */
function fromNaive(naiveMs, timeZone) {
    // The offset depends on the instant, which is what is being looked for.
    // Two rounds settle it everywhere outside the hour of the change itself.
    let utcMs = naiveMs;
    for (let round = 0; round < 3; round++) {
        const offset = toNaive(utcMs, timeZone) - utcMs;
        const next = naiveMs - offset;
        if (next === utcMs) {
            break;
        }
        utcMs = next;
    }
    return utcMs;
}

/**
 * The fixed, repeating block that contains `nowMs`: every `blockHours`
 * hours, counted from `startHour` o'clock local time.
 *
 * @param {number} nowMs
 * @param {number} startHour 0-23
 * @param {number} blockHours
 * @param {string} timeZone
 * @returns {{start: number, end: number}} both as UTC milliseconds
 */
function blockContaining(nowMs, startHour, blockHours, timeZone) {
    const naiveNow = toNaive(nowMs, timeZone);
    const reference = REFERENCE_NAIVE_MS + startHour * HOUR_MS;
    const length = blockHours * HOUR_MS;
    const naiveStart = reference + Math.floor((naiveNow - reference) / length) * length;
    return {
        start: fromNaive(naiveStart, timeZone),
        end: fromNaive(naiveStart + length, timeZone),
    };
}

/**
 * @param {number} ms
 * @returns {number} the start of the quarter hour `ms` lies in
 */
function floorQuarter(ms) {
    return Math.floor(ms / QUARTER_MS) * QUARTER_MS;
}

/**
 * @param {number} ms
 * @returns {number} the start of the clock hour `ms` lies in
 */
function floorHour(ms) {
    return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

/**
 * Milliseconds until the next quarter hour begins. Every market's hours
 * start on a UTC quarter, so this needs no time zone.
 *
 * @param {number} nowMs
 * @returns {number}
 */
function untilNextQuarter(nowMs) {
    return floorQuarter(nowMs) + QUARTER_MS - nowMs;
}

/**
 * An ISO timestamp the way the API writes them: UTC, whole seconds.
 *
 * @param {number} ms
 * @returns {string}
 */
function toIso(ms) {
    return new Date(ms).toISOString().replace('.000Z', 'Z');
}

module.exports = {
    HOUR_MS,
    QUARTER_MS,
    isTimeZone,
    toNaive,
    fromNaive,
    blockContaining,
    floorQuarter,
    floorHour,
    untilNextQuarter,
    toIso,
};
