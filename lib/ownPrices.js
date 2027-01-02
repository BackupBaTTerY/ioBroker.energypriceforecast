'use strict';

/**
 * Day-ahead prices from the user's own source, mixed into the price series.
 *
 * In some markets the API may only pass on its forecast, and where it passes
 * on published prices its free source can be hours or days late. A household
 * that already has the published prices in an ioBroker state - from another
 * adapter or a script - can name that state. Its prices take the place of
 * the forecast slots they cover; every later slot stays a forecast. Nothing
 * read here leaves ioBroker.
 *
 * The source must give the *bare* exchange price. The factor and surcharge
 * of the own tariff are added by this adapter, to every slot alike. If the
 * source already contained them, only today and tomorrow would, and the
 * forecast days after would look cheaper than they are.
 *
 * Kept free of adapter calls, like states.js. The same idea as the Home
 * Assistant integration's own price source (own_prices.py there).
 */

const { HOUR_MS, toIso } = require('./time');

// What a replaced slot says it is. Anything but "forecast" counts as a known
// price everywhere: plans settle on it and price.publishedMissing turns off.
const OWN_SOURCE = 'own_source';

/** What one unit of the source is in the market's currency per kWh. */
const UNIT_FACTORS = { main: 1, cent: 0.01, mwh: 0.001 };

// Half a euro cent per kWh in the currencies the series can be in: from here
// on the same auction price, read from two places, is a real disagreement.
const TOLERANCE = {
    EUR: 0.005,
    SEK: 0.06,
    NOK: 0.06,
    DKK: 0.037,
    PLN: 0.021,
    CZK: 0.125,
    GBP: 0.0043,
    CHF: 0.0047,
    RON: 0.025,
};

// Fewer hours than this are too few to judge a level by.
const MIN_HOURS = 4;
// Times the forecast, hour after hour: another currency or unit, not a day
// the forecast got wrong. The zloty, the closest one, is about 4.3 to a euro.
const MAX_TIMES_FORECAST = 3;
// The other way round even the dearest hour has to be next to nothing; a
// sunny Sunday is cheap at noon, but not in the evening.
const MIN_SHARE_OF_FORECAST = 1 / 30;

const DIGITS = 6;

/**
 * @param {unknown} value
 * @returns {number} NaN unless it is a moment with a time zone
 */
function moment(value) {
    if (typeof value === 'number') {
        return value;
    }
    // Without a zone the same text means another hour on a host set to UTC.
    return typeof value === 'string' && /(Z|[+-]\d{2}:?\d{2})$/i.test(value.trim()) ? Date.parse(value) : NaN;
}

/**
 * @param {unknown} value
 * @returns {number} NaN unless it is a number
 */
function amount(value) {
    if (typeof value === 'number') {
        return value;
    }
    return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

/**
 * The prices in one state: a JSON list of `{start, end, value}`. Also read
 * are `startsAt` for the start and `energy` (the Tibber adapter's price
 * before tax) or `price` for the value. The end may be missing; it is then
 * the smallest step between two starts, an hour at most.
 *
 * @param {unknown} raw the state's value
 * @param {string} [unit] "main", "cent" or "mwh"
 * @returns {OwnSlot[]|null} sorted by start; null when this is not a price list
 */
function parseOwnPrices(raw, unit = 'main') {
    let list = raw;
    if (typeof raw === 'string') {
        if (!raw.trim()) {
            return [];
        }
        try {
            list = JSON.parse(raw);
        } catch {
            return null;
        }
    }
    if (list === null || list === undefined) {
        return [];
    }
    if (!Array.isArray(list)) {
        return null;
    }
    const factor = UNIT_FACTORS[unit] ?? 1;
    const byStart = new Map();
    for (const entry of list) {
        // A list that says which of its prices are guesses: those are not
        // published prices, and ours are the better documented guesses.
        if (!entry || typeof entry !== 'object' || entry.source === 'forecast') {
            continue;
        }
        const start = moment(entry.start ?? entry.startsAt);
        const end = moment(entry.end);
        const value = amount(entry.value ?? entry.energy ?? entry.price);
        if (Number.isFinite(start) && Number.isFinite(value)) {
            byStart.set(start, { start, end, value: value * factor });
        }
    }
    if (!byStart.size && list.some(entry => entry?.source !== 'forecast')) {
        return null;
    }
    const slots = [...byStart.values()].sort((a, b) => a.start - b.start);
    let step = HOUR_MS;
    for (let i = 1; i < slots.length; i++) {
        step = Math.min(step, slots[i].start - slots[i - 1].start);
    }
    for (const slot of slots) {
        if (!(slot.end > slot.start)) {
            slot.end = slot.start + step;
        }
    }
    return slots;
}

/**
 * @param {OwnSlot[]} slots
 * @param {number} start
 * @param {number} end
 * @returns {number|null} the mean over [start, end), null unless fully covered
 */
function coveredAverage(slots, start, end) {
    let covered = 0;
    let total = 0;
    for (const slot of slots) {
        const overlap = Math.min(slot.end, end) - Math.max(slot.start, start);
        if (overlap > 0) {
            covered += overlap;
            total += slot.value * overlap;
        }
    }
    return end > start && covered === end - start ? total / covered : null;
}

/**
 * The series with the source's prices in the forecast slots they cover. An
 * hourly slot takes the mean of four quarter hours, a quarter hour the price
 * of its hour. Published prices of the API stay: same auction, same price.
 *
 * @param {any} prices /iobroker/prices response, before the user's formula
 * @param {OwnSlot[]} slots
 * @returns {any} a copy, or `prices` itself when there is nothing to mix in
 */
function mergeOwnPrices(prices, slots) {
    if (!slots.length || !Array.isArray(prices?.entries)) {
        return prices;
    }
    return {
        ...prices,
        entries: prices.entries.map(entry => {
            if (entry?.source !== 'forecast') {
                return entry;
            }
            const own = coveredAverage(slots, Date.parse(entry.start), Date.parse(entry.end));
            if (own === null) {
                return entry;
            }
            const replaced = { ...entry, value: Number(own.toFixed(DIGITS)), source: OWN_SOURCE };
            // These describe the forecast that has just been replaced.
            delete replaced.spike_possible;
            delete replaced.value_low;
            delete replaced.value_high;
            return replaced;
        }),
    };
}

/** @param {number[]} values */
function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Whether the source can be what it is meant to be: the bare exchange price
 * of this market, in the market's currency and the chosen unit.
 *
 * Compared hour by hour, because one side may have hourly prices and the
 * other quarter hours. Against published prices the answer is exact. Against
 * a forecast only a multiple counts; a smaller steady offset is reported as
 * `offset`, which can be VAT - or a day the forecast got wrong.
 *
 * @param {any} prices /iobroker/prices response, before the user's formula
 * @param {OwnSlot[]} slots
 * @param {string} [currency] of the series, e.g. "EUR"
 * @returns {{problem: 'published'|'level'|null, offset: number|null}}
 */
function checkOwnPrices(prices, slots, currency = 'EUR') {
    const hours = new Map();
    for (const entry of Array.isArray(prices?.entries) ? prices.entries : []) {
        const start = Date.parse(entry?.start);
        const end = Date.parse(entry?.end);
        if (typeof entry?.value !== 'number' || !(end > start)) {
            continue;
        }
        const hour = Math.floor(start / HOUR_MS) * HOUR_MS;
        const found = hours.get(hour) || { api: [], forecast: false };
        found.api.push({ start, end, value: entry.value });
        found.forecast = found.forecast || entry.source === 'forecast';
        hours.set(hour, found);
    }
    const published = [];
    const forecast = [];
    for (const [hour, { api, forecast: guessed }] of hours) {
        const theirs = coveredAverage(api, hour, hour + HOUR_MS);
        const own = coveredAverage(slots, hour, hour + HOUR_MS);
        if (theirs !== null && own !== null) {
            (guessed ? forecast : published).push({ own, api: theirs });
        }
    }

    const limit = TOLERANCE[currency] ?? TOLERANCE.EUR;
    if (published.length >= MIN_HOURS) {
        const apart = published.filter(pair => Math.abs(pair.own - pair.api) > limit).length;
        // Agreeing with published prices settles it, whatever the forecast said.
        return { problem: apart * 2 > published.length ? 'published' : null, offset: null };
    }
    if (forecast.length < MIN_HOURS) {
        return { problem: null, offset: null };
    }
    const level = median(forecast.map(pair => Math.abs(pair.api)));
    const clear = forecast.filter(pair => pair.api > limit);
    const multiples = clear.filter(pair => pair.own > pair.api * MAX_TIMES_FORECAST).length;
    const dearest = Math.max(...forecast.map(pair => Math.abs(pair.own)));
    if (
        (clear.length >= MIN_HOURS && multiples > clear.length * 0.8) ||
        (level > limit * 2 && dearest < level * MIN_SHARE_OF_FORECAST)
    ) {
        return { problem: 'level', offset: null };
    }
    const offset = median(forecast.map(pair => pair.own - pair.api));
    return { problem: null, offset: offset > Math.max(limit * 4, level * 0.2) ? offset : null };
}

/**
 * The cheapest window in the mixed series, in the shape of the summary's
 * best_window. The API picks its window on its own data, so with an own
 * source it is picked here. A window that has begun stays until it is over;
 * the series starts at the present, so a fresh pick would move it along with
 * the clock and never let a device finish.
 *
 * @param {import('./chargeOrWait').Slots} slots the series as the states show it
 * @param {number} windowHours
 * @param {number} nowMs start of the running quarter hour
 * @param {{start?: any, end?: any, average_value?: any}|null|undefined} previous the last window shown
 * @returns {{start: string, end: string, average_value: number}|null}
 */
function bestWindow(slots, windowHours, nowMs, previous) {
    const length = windowHours * HOUR_MS;
    const start = Date.parse(previous?.start);
    const end = Date.parse(previous?.end);
    if (start <= nowMs && nowMs < end && end - start === length && typeof previous?.average_value === 'number') {
        return { start: previous.start, end: previous.end, average_value: previous.average_value };
    }
    const best = slots.end === null ? null : slots.cheapest(length, nowMs, slots.end);
    return (
        best && {
            start: toIso(best.start),
            end: toIso(best.end),
            average_value: Number(best.average.toFixed(DIGITS)),
        }
    );
}

module.exports = { OWN_SOURCE, UNIT_FACTORS, parseOwnPrices, mergeOwnPrices, checkOwnPrices, bestWindow };
