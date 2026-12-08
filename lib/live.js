'use strict';

/**
 * The states that depend on what time it is.
 *
 * The API is polled every 15 to 120 minutes, but prices change with every
 * quarter hour and a window starts or ends between two polls. So these
 * states are worked out from the last response and the clock - on every poll
 * and again at every quarter hour, without another request.
 *
 * Kept free of adapter calls, like states.js, so it can be tested against a
 * saved response and a chosen time.
 */

const { toIso } = require('./time');

/**
 * @param {any[]|undefined} entries a series of {start, end, ...}
 * @param {number} nowMs
 * @returns {any|undefined} the entry whose slot contains now
 */
function entryCovering(entries, nowMs) {
    for (const entry of Array.isArray(entries) ? entries : []) {
        const start = Date.parse(entry?.start);
        const end = Date.parse(entry?.end);
        if (start <= nowMs && nowMs < end) {
            return entry;
        }
    }
    return undefined;
}

/**
 * Where a window stands at `nowMs`. The API reports this for the moment of
 * the poll; between two polls the clock says more.
 *
 * @param {any} window a window block from the summary
 * @param {number} nowMs
 * @returns {{active: boolean, remainingMinutes: number, status: string|null}|null} null without a window
 */
function windowStatus(window, nowMs) {
    const start = Date.parse(window?.start);
    const end = Date.parse(window?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
        return null;
    }
    if (nowMs < start) {
        return { active: false, remainingMinutes: 0, status: 'upcoming' };
    }
    if (nowMs >= end) {
        return { active: false, remainingMinutes: 0, status: 'passed' };
    }
    return { active: true, remainingMinutes: Math.ceil((end - nowMs) / 60_000), status: 'active' };
}

/**
 * Upcoming slots the API marks as a possible price spike, joined into
 * stretches, so the states say "from 17:00 to 20:00" instead of twelve
 * quarter hours.
 *
 * @param {any[]|undefined} entries the price series
 * @param {number} nowMs
 * @returns {{start: number, end: number}[]} sorted by start
 */
function spikeRuns(entries, nowMs) {
    const runs = [];
    const marked = (Array.isArray(entries) ? entries : [])
        .filter(entry => entry?.spike_possible === true)
        .map(entry => ({ start: Date.parse(entry.start), end: Date.parse(entry.end) }))
        .filter(slot => Number.isFinite(slot.start) && Number.isFinite(slot.end) && slot.end > nowMs)
        .sort((a, b) => a.start - b.start);
    for (const slot of marked) {
        const last = runs[runs.length - 1];
        if (last && slot.start <= last.end) {
            last.end = Math.max(last.end, slot.end);
        } else {
            runs.push({ ...slot });
        }
    }
    return runs;
}

/**
 * Whether the API offers the spike hint for this market at all. It does for
 * a handful of markets; everywhere else the response says "not_available"
 * or nothing, and the spike states are not created.
 *
 * @param {any} prices /iobroker/prices response
 * @returns {boolean}
 */
function spikeHintOffered(prices) {
    const status = prices?.source?.spike_hint?.status;
    return typeof status === 'string' && status !== 'not_available';
}

/**
 * The spike hint at `nowMs`. While the API's hint is not current - its
 * source stopped or could not be read - `possible` is empty: "no spike in
 * sight" must not be claimed when nobody looked.
 *
 * @param {any} prices /iobroker/prices response
 * @param {number} nowMs
 * @returns {{possible: boolean|null, periods: {start: string, end: string}[]}}
 */
function spikeStatus(prices, nowMs) {
    if (prices?.source?.spike_hint?.status !== 'ok') {
        return { possible: null, periods: [] };
    }
    const periods = spikeRuns(prices.entries, nowMs).map(run => ({ start: toIso(run.start), end: toIso(run.end) }));
    return { possible: periods.length > 0, periods };
}

/**
 * Every clock-dependent state at `nowMs`, from the last poll's responses.
 * A state whose source is missing is left out, so it keeps the value the
 * poll wrote.
 *
 * @param {any} summary /iobroker/summary response, with the user's formula applied if there is one
 * @param {any} [prices] /iobroker/prices response, likewise
 * @param {number} nowMs
 * @returns {Record<string, any>}
 */
function liveValues(summary, prices, nowMs) {
    const values = {};

    const slot = entryCovering(prices?.entries, nowMs);
    if (slot && typeof slot.value === 'number') {
        values['price.current'] = slot.value;
        values['price.currentSource'] = typeof slot.source === 'string' ? slot.source : null;
    }
    // The slot's own source first; the summary's is the fallback for a poll
    // that came back without the series.
    const source = slot?.source ?? summary?.price?.current?.source;
    if (typeof source === 'string' && source) {
        // Beyond the published prices the series is always a forecast - that
        // is the product. The price for now was settled at auction
        // yesterday, so a forecast here means the published price is
        // missing. An early-auction price is a traded one and does not count.
        values['price.publishedMissing'] = source === 'forecast';
    }

    const co2 = entryCovering(summary?.series?.co2, nowMs);
    if (co2 && typeof co2.value === 'number') {
        values['co2.current'] = co2.value;
    }

    for (const [prefix, window] of [
        ['price.bestWindow', summary?.price?.best_window],
        ['co2.bestWindow', summary?.co2?.best_window],
    ]) {
        const status = windowStatus(window, nowMs);
        if (status) {
            values[`${prefix}.active`] = status.active;
            values[`${prefix}.remainingMinutes`] = status.remainingMinutes;
            values[`${prefix}.status`] = status.status;
        }
    }
    values['combined.bestWindow.active'] =
        windowStatus(summary?.combined?.best_window_next_horizon, nowMs)?.active ?? false;

    if (spikeHintOffered(prices)) {
        const spike = spikeStatus(prices, nowMs);
        values['price.spikePossible'] = spike.possible;
        values['price.spikePeriods'] = JSON.stringify(spike.periods);
    }
    return values;
}

module.exports = { entryCovering, windowStatus, spikeRuns, spikeHintOffered, spikeStatus, liveValues };
