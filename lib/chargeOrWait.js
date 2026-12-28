'use strict';

/**
 * Charge soon or wait: is a later, cheaper window worth waiting for?
 *
 * Two windows of the same length are compared in the price the user pays: the
 * cheapest one that starts in the next 24 hours, and the cheapest one that
 * starts after that and ends before the forecast or the user's patience does.
 * The two ranges meet without a gap, or a window that is being waited for
 * would vanish from both on its way in. How often waiting for such a saving
 * paid off, and what it really brought, comes as a table from the API
 * (`wait_or_charge` in the summary): measured once for everybody over a year
 * of real prices, for the new forecast model only.
 *
 * The saving the forecast promises is never shown. Picking the lowest of many
 * uncertain prices picks the luckiest guess as well, so on average less
 * arrives: over 48 hours about half. The table's mean saving is shown
 * instead. Where both windows consist of published prices nothing is
 * uncertain, and the difference itself is the saving.
 *
 * Two things are remembered between updates (the state):
 *
 * - Since when the advice has been to wait. The user's patience counts from
 *   there. Without it a new, even cheaper window comes into view every day,
 *   and in the measurement one charge in eleven was put off for more than
 *   five days.
 * - An advice to charge, until its window is over. A price that moves by a
 *   tenth of a cent must not take back what a charger is already acting on.
 *
 * Nothing here knows whether the car has been charged. After the window is
 * over the comparison simply starts again.
 *
 * The same rule as the Home Assistant integration (charge_or_wait.py there),
 * with its test cases in test/unit/charge-or-wait.test.js. The rule itself is
 * written down in the API's integration guide; change it there first.
 */

const { HOUR_MS, toIso } = require('./time');

const ADVICE_CHARGE = 'charge_soon';
const ADVICE_WAIT = 'wait';

// Why it says "charge soon".
const REASON_CHEAPER_NOW = 'cheaper_now'; // no later window is cheaper
const REASON_NOT_SURE = 'not_sure_enough'; // one is, but too rarely in the end
const REASON_DEADLINE = 'deadline'; // no later window fits before the deadline
const REASON_KEPT = 'advice_kept'; // said earlier, and its window is not over yet

const SOON_MS = 24 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;

// A wait that has begun goes on down to this rate. The advice is looked at
// many times a day; ending a wait at the rate it takes to begin one ended it
// at the first bad moment, and with it half of the saving.
const KEEP_WAITING_RATE = 0.5;

const FRESH_STATE = Object.freeze({ waitingSince: null, chargeUntil: null, window: null });

/**
 * @param {unknown} value
 * @returns {number}
 */
function number(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new TypeError(`not a number: ${value}`);
    }
    return value;
}

/**
 * The price series, prepared for the average of any stretch of it.
 */
class Slots {
    /**
     * @param {any[]|undefined} entries the entries of a /prices response. For
     *   a tariff that bills by the hour the adapter already asks the API for
     *   whole hours, so the slots are what a window costs either way.
     */
    constructor(entries) {
        /** @type {{start: number, end: number, value: number, known: boolean}[]} */
        const slots = [];
        for (const entry of Array.isArray(entries) ? entries : []) {
            if (!entry || typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
                continue;
            }
            const start = Date.parse(entry.start);
            const end = Date.parse(entry.end);
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
                continue;
            }
            // An entry that does not say what it is counts as a forecast.
            const known = typeof entry.source === 'string' && entry.source !== 'forecast';
            slots.push({ start, end, value: entry.value, known });
        }
        slots.sort((a, b) => a.start - b.start);
        this.slots = slots;
        this.price = sums(slots, slot => slot.value);
        this.guess = sums(slots, slot => (slot.known ? 0 : 1));
        // Where the unbroken stretch each slot belongs to ends.
        this.reach = slots.map(slot => slot.end);
        for (let i = slots.length - 2; i >= 0; i--) {
            if (slots[i].end === slots[i + 1].start) {
                this.reach[i] = this.reach[i + 1];
            }
        }
    }

    /** @returns {number|null} end of the prices */
    get end() {
        return this.slots.length ? this.slots[this.slots.length - 1].end : null;
    }

    /**
     * The cheapest window of `length` within [firstStart, lastEnd].
     *
     * It starts with a price slot, or at firstStart itself when that lies
     * inside one. The earliest wins a tie. Windows across a gap in the
     * prices are left out.
     *
     * @param {number} length in ms
     * @param {number} firstStart
     * @param {number} lastEnd
     * @returns {Window|null}
     */
    cheapest(length, firstStart, lastEnd) {
        const { slots, price, guess, reach } = this;
        let best = null;
        let j = 0;
        for (let i = 0; i < slots.length; i++) {
            const slot = slots[i];
            if (slot.end <= firstStart) {
                continue;
            }
            const start = Math.max(slot.start, firstStart);
            const end = start + length;
            if (end > lastEnd) {
                break;
            }
            if (reach[i] < end) {
                continue;
            }
            j = Math.max(j, i);
            while (slots[j].end < end) {
                j++;
            }
            const head = start - slot.start;
            const tail = slots[j].end - end;
            const last = slots[j];
            const total = (/** @type {number[]} */ of, /** @type {number} */ first, /** @type {number} */ final) =>
                of[j + 1] - of[i] - head * first - tail * final;

            const average = total(price, slot.value, last.value) / length;
            if (best === null || average < best.average - 1e-9) {
                const guessed = total(guess, slot.known ? 0 : 1, last.known ? 0 : 1);
                best = { start, end, average, known: guessed < 1 };
            }
        }
        return best;
    }
}

/**
 * @param {{start: number, end: number}[]} slots
 * @param {(slot: any) => number} value
 * @returns {number[]} running totals of value x duration, starting with 0
 */
function sums(slots, value) {
    const totals = [0];
    for (const slot of slots) {
        totals.push(totals[totals.length - 1] + value(slot) * (slot.end - slot.start));
    }
    return totals;
}

/**
 * (hit rate, mean real saving) for a promised saving, in exchange prices.
 *
 * @param {any} table wait_or_charge of the summary
 * @param {number} hoursAhead how far the view reaches
 * @param {number} saving promised saving per kWh, in exchange prices
 * @returns {{hitRate: number, saving: number}}
 */
function lookUp(table, hoursAhead, saving) {
    const views = table.views.filter((/** @type {any} */ view) => view.from_hours <= hoursAhead);
    if (!views.length) {
        throw new RangeError('no view');
    }
    const steps = views[views.length - 1].steps.filter(
        (/** @type {any} */ step) => step.forecast_saving_from <= saving,
    );
    if (!steps.length) {
        throw new RangeError('no step');
    }
    const step = steps[steps.length - 1];
    return { hitRate: number(step.hit_rate), saving: number(step.mean_saving) };
}

/**
 * The table from the summary, or null when this API has none.
 *
 * @param {any} summary /iobroker/summary response
 * @returns {any|null}
 */
function usableTable(summary) {
    const table = summary && typeof summary === 'object' ? summary.wait_or_charge : null;
    if (!table || typeof table !== 'object' || table.available !== true) {
        return null;
    }
    try {
        number(table.minimum_hit_rate);
        for (const view of table.views) {
            lookUp({ views: [view] }, number(view.from_hours), 0);
        }
        lookUp(table, 24, 0);
    } catch {
        return null;
    }
    return table;
}

/**
 * The advice of this moment, and what to remember of it.
 *
 * `factor` is what one unit of the exchange price adds to the price in
 * `slots`: the user's VAT. The table is in exchange prices, so a saving is
 * divided by it on the way in and multiplied on the way out.
 *
 * @param {Slots} slots
 * @param {any} table a usable table, see usableTable
 * @param {number} now
 * @param {{windowHours: number, maxWaitDays: number, factor: number, state?: State}} settings
 * @returns {{advice: Advice|null, state: State}}
 */
function advise(slots, table, now, { windowHours, maxWaitDays, factor, state = FRESH_STATE }) {
    const length = windowHours * HOUR_MS;
    let kept = state.window;
    if (kept && state.chargeUntil !== null && now < kept.end) {
        if (now < kept.start) {
            // Not started yet: the auction may still move it, within the 24
            // hours it was given for.
            kept = slots.cheapest(length, now, state.chargeUntil) || kept;
        }
        return {
            advice: { advice: ADVICE_CHARGE, window: kept, reason: REASON_KEPT },
            state: { ...state, window: kept },
        };
    }

    const since = state.waitingSince ?? now;
    const deadline = since + maxWaitDays * DAY_MS;
    const soonEnd = Math.min(now + SOON_MS + length, Math.max(deadline, now + SOON_MS));
    const soon = slots.cheapest(length, now, soonEnd);
    if (soon === null || slots.end === null) {
        return { advice: null, state };
    }
    const until = Math.min(deadline, slots.end);

    /**
     * @param {string} reason
     * @param {Partial<Advice>} [details]
     */
    const charge = (reason, details = {}) => ({
        advice: { advice: ADVICE_CHARGE, window: soon, reason, ...details },
        state: { waitingSince: null, chargeUntil: soonEnd, window: soon },
    });

    const later = slots.cheapest(length, now + SOON_MS, until);
    if (later === null) {
        return charge(REASON_DEADLINE);
    }
    const promised = soon.average - later.average;
    if (promised <= 0) {
        return charge(REASON_CHEAPER_NOW);
    }
    let hitRate = 1;
    let saving = promised;
    if (!(soon.known && later.known)) {
        const found = lookUp(table, (until - now) / HOUR_MS, promised / factor);
        hitRate = found.hitRate;
        saving = found.saving * factor;
        const minimum = state.waitingSince === null ? table.minimum_hit_rate : KEEP_WAITING_RATE;
        if (hitRate < minimum) {
            return charge(REASON_NOT_SURE, { hitRate, later });
        }
    }
    return {
        advice: { advice: ADVICE_WAIT, window: later, hitRate, saving, later, deadline },
        state: { waitingSince: since, chargeUntil: null, window: null },
    };
}

/**
 * What one unit of the exchange price adds to the price the user sees: the
 * factor of the own tariff, or the VAT of the household price estimate.
 *
 * @param {{basis: string, factor?: number}} retail the price basis in use
 * @param {any} summary /iobroker/summary response
 * @returns {number|null} null when the estimate does not say its VAT
 */
function exchangePriceFactor(retail, summary) {
    if (retail.basis === 'formula') {
        return typeof retail.factor === 'number' && retail.factor > 0 ? retail.factor : null;
    }
    if (retail.basis === 'estimate') {
        const vat = summary?.assumptions?.vat_percent;
        return typeof vat === 'number' && Number.isFinite(vat) && vat > -100 ? 1 + vat / 100 : null;
    }
    return 1;
}

/**
 * @param {number} value
 * @param {number} digits
 */
function round(value, digits) {
    return Number(value.toFixed(digits));
}

/**
 * What the states show at `now`.
 *
 * @param {Advice|null} advice
 * @param {number} now
 * @param {number} energyKwh energy of one charge, 0 when not set
 * @returns {Record<string, any>} state id below the instance -> value
 */
function adviceValues(advice, now, energyKwh) {
    const wait = advice ? advice.advice === ADVICE_WAIT : null;
    const saving = advice && typeof advice.saving === 'number' ? advice.saving : null;
    return {
        'chargeOrWait.advice': advice ? advice.advice : null,
        'chargeOrWait.wait': wait,
        // True only while the window to charge in is running.
        'chargeOrWait.active': !!advice && wait === false && advice.window.start <= now && now < advice.window.end,
        'chargeOrWait.start': advice ? toIso(advice.window.start) : null,
        'chargeOrWait.end': advice ? toIso(advice.window.end) : null,
        'chargeOrWait.reason': advice ? (advice.reason ?? null) : null,
        'chargeOrWait.certaintyPercent':
            advice && typeof advice.hitRate === 'number' ? round(advice.hitRate * 100, 0) : null,
        'chargeOrWait.expectedSaving': saving === null ? null : round(saving, 6),
        'chargeOrWait.expectedSavingTotal': saving === null || !(energyKwh > 0) ? null : round(saving * energyKwh, 2),
        'chargeOrWait.waitUntilAtMost': advice && typeof advice.deadline === 'number' ? toIso(advice.deadline) : null,
    };
}

/**
 * @param {Window|null|undefined} window
 */
function windowToJson(window) {
    return window
        ? {
              start: toIso(window.start),
              end: toIso(window.end),
              average: round(window.average, 6),
              known: window.known,
          }
        : null;
}

/**
 * The advice as the JSON state carries it: readable in a script, and with
 * what has to survive a restart.
 *
 * @param {string} key the settings the state was kept for
 * @param {State} state
 * @param {Advice|null} advice
 * @returns {string}
 */
function serializeAdvice(key, state, advice) {
    return JSON.stringify({
        key,
        advice: advice
            ? {
                  advice: advice.advice,
                  reason: advice.reason ?? null,
                  window: windowToJson(advice.window),
                  later: windowToJson(advice.later),
                  hitRate: advice.hitRate ?? null,
                  saving: typeof advice.saving === 'number' ? round(advice.saving, 6) : null,
                  deadline: typeof advice.deadline === 'number' ? toIso(advice.deadline) : null,
              }
            : null,
        state: {
            waitingSince: state.waitingSince === null ? null : toIso(state.waitingSince),
            chargeUntil: state.chargeUntil === null ? null : toIso(state.chargeUntil),
            window: windowToJson(state.window),
        },
    });
}

/**
 * What was remembered, if it was kept for these settings. Anything else,
 * and anything unreadable, is a fresh state.
 *
 * @param {unknown} text the JSON state's value
 * @param {string} key the settings in use now
 * @returns {State}
 */
function parseState(text, key) {
    if (typeof text !== 'string' || !text) {
        return FRESH_STATE;
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch {
        return FRESH_STATE;
    }
    const stored = raw && raw.key === key ? raw.state : null;
    if (!stored || typeof stored !== 'object') {
        return FRESH_STATE;
    }
    /** @param {unknown} value */
    const moment = value => {
        if (value === null || value === undefined) {
            return null;
        }
        const ms = Date.parse(String(value));
        if (!Number.isFinite(ms)) {
            throw new TypeError('not a time');
        }
        return ms;
    };
    try {
        const window = stored.window
            ? {
                  start: number(moment(stored.window.start)),
                  end: number(moment(stored.window.end)),
                  average: number(stored.window.average),
                  known: stored.window.known === true,
              }
            : null;
        return {
            waitingSince: moment(stored.waitingSince),
            chargeUntil: moment(stored.chargeUntil),
            window,
        };
    } catch {
        return FRESH_STATE;
    }
}

module.exports = {
    ADVICE_CHARGE,
    ADVICE_WAIT,
    FRESH_STATE,
    KEEP_WAITING_RATE,
    Slots,
    lookUp,
    usableTable,
    advise,
    exchangePriceFactor,
    adviceValues,
    serializeAdvice,
    parseState,
};

/**
 * @typedef {{start: number, end: number, average: number, known: boolean}} Window one continuous charging window
 * @typedef {{waitingSince: number|null, chargeUntil: number|null, window: Window|null}} State
 *   what has to survive until the next update, and a restart
 * @typedef {{advice: string, window: Window, reason?: string, hitRate?: number, saving?: number, later?: Window, deadline?: number}} Advice
 *   prices and savings per kWh, in the unit of the series; hitRate is the
 *   share of similar cases in which waiting was cheaper, 0 to 1
 */
