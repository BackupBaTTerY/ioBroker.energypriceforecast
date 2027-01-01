'use strict';

const { expect } = require('chai');
const apiTable = require('../fixtures/wait_or_charge_de_v2.json');
const newSummary = require('../fixtures/summary_de_v2.json');
const newPrices = require('../fixtures/prices_de_v2.json');
const {
    ADVICE_CHARGE,
    ADVICE_WAIT,
    FRESH_STATE,
    Slots,
    lookUp,
    usableTable,
    advise,
    exchangePriceFactor,
    adviceValues,
    serializeAdvice,
    parseState,
} = require('../../lib/chargeOrWait');
const { STATES, appliesTo, extractValues, resolveUnit, unitsFrom } = require('../../lib/states');
const { applyFormula } = require('../../lib/retail');

// The cases of the Home Assistant integration (tests/test_charge_or_wait.py
// there), so both give the same advice for the same prices.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 22, 17);

/**
 * @param {number} fromHours
 * @param {...[number, number, number]} steps
 */
function view(fromHours, ...steps) {
    return {
        from_hours: fromHours,
        steps: steps.map(([from, hitRate, saving]) => ({
            forecast_saving_from: from,
            hit_rate: hitRate,
            mean_saving: saving,
        })),
    };
}

const TABLE = {
    available: true,
    unit: 'EUR/kWh',
    minimum_hit_rate: 0.7,
    views: [
        view(0, [0, 0.47, -0.002], [0.02, 0.67, 0.008], [0.04, 0.81, 0.026]),
        view(72, [0, 0.52, -0.001], [0.02, 0.76, 0.015], [0.04, 0.87, 0.035]),
        view(120, [0, 0.57, 0.001], [0.02, 0.8, 0.019], [0.04, 0.88, 0.04]),
    ],
};

/**
 * @param {number[]} values
 * @param {number} [published] how many of the first hours are published prices
 * @param {number} [start]
 */
function entries(values, published = 0, start = NOW) {
    return values.map((value, i) => ({
        start: new Date(start + i * HOUR).toISOString(),
        end: new Date(start + (i + 1) * HOUR).toISOString(),
        value,
        source: i < published ? 'day_ahead' : 'forecast',
    }));
}

/**
 * @param {number} [hours]
 * @param {Record<number, number>} [cheap] hour -> price
 */
function flat(hours = 120, cheap = {}) {
    const values = new Array(hours).fill(0.2);
    for (const [hour, price] of Object.entries(cheap)) {
        values[Number(hour)] = price;
    }
    return values;
}

/**
 * @param {number[]} values
 * @param {{now?: number, state?: any, published?: number, windowHours?: number, maxWaitDays?: number, factor?: number}} [options]
 */
function ask(values, { now = NOW, state = FRESH_STATE, published = 0, ...settings } = {}) {
    return advise(new Slots(entries(values, published)), TABLE, now, {
        windowHours: 2,
        maxWaitDays: 5,
        factor: 1,
        state,
        ...settings,
    });
}

/** A small seeded generator, so the random cases are the same on every run. */
function generator(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe('charge or wait: the rule', () => {
    it('finds a clearly cheaper later window worth waiting for', () => {
        const { advice, state } = ask(flat(120, { 90: 0.15, 91: 0.15 }));
        expect(advice.advice).to.equal(ADVICE_WAIT);
        expect(advice.window.start).to.equal(NOW + 90 * HOUR);
        expect([advice.hitRate, advice.saving]).to.deep.equal([0.88, 0.04]);
        expect(advice.deadline).to.equal(NOW + 5 * DAY);
        expect(state.waitingSince).to.equal(NOW);
    });

    for (const [cheap, reason, hitRate] of [
        [{ 3: 0.1, 4: 0.1 }, 'cheaper_now', undefined],
        [{}, 'cheaper_now', undefined],
        [{ 90: 0.19, 91: 0.19 }, 'not_sure_enough', 0.57],
    ]) {
        it(`otherwise says charge soon, and why: ${reason} with ${JSON.stringify(cheap)}`, () => {
            const { advice, state } = ask(flat(120, cheap));
            expect([advice.advice, advice.reason]).to.deep.equal([ADVICE_CHARGE, reason]);
            expect(advice.hitRate).to.equal(hitRate);
            expect(advice.saving).to.equal(undefined);
            expect(advice.window.start).to.be.below(NOW + 24 * HOUR);
            expect(state.waitingSince).to.equal(null);
        });
    }

    it('looks the saving up without VAT and shows it with VAT', () => {
        // 0.045 at the socket is 0.0375 on the exchange with 20 % VAT: a step lower.
        const values = flat(120, { 90: 0.155, 91: 0.155 });
        expect(ask(values).advice.saving).to.equal(0.04);
        const { advice } = ask(values, { factor: 1.2 });
        expect(advice.hitRate).to.equal(0.8);
        expect(advice.saving).to.be.closeTo(0.019 * 1.2, 1e-12);
    });

    it('takes published prices as certain, however small the difference', () => {
        const { advice } = ask(flat(30, { 26: 0.199, 27: 0.199 }), { published: 30 });
        expect([advice.advice, advice.hitRate]).to.deep.equal([ADVICE_WAIT, 1]);
        expect(advice.saving).to.be.closeTo(0.001, 1e-12);
    });

    it('takes the view of the shorter of forecast and patience', () => {
        const cheap = { 40: 0.175, 41: 0.175 };
        expect(ask(flat(48, cheap)).advice.hitRate).to.equal(0.67);
        expect(ask(flat(80, cheap)).advice.hitRate).to.equal(0.76);
        expect(ask(flat(120, cheap)).advice.hitRate).to.equal(0.8);
        expect(ask(flat(120, cheap), { maxWaitDays: 2 }).advice.hitRate).to.equal(0.67);
    });

    it('never loses a window that is waited for on its way in', () => {
        // Around the 24-hour mark it must be in one of the two ranges, every quarter hour.
        const cheap = {};
        for (let hour = 50; hour < 54; hour++) {
            cheap[hour] = 0.15;
        }
        const values = flat(120, cheap);
        let state = FRESH_STATE;
        let advice;
        for (let minutes = 0; minutes < 50 * 60; minutes += 15) {
            const now = NOW + minutes * 60_000;
            ({ advice, state } = ask(values, { now, state, windowHours: 4 }));
            expect(advice.window.start, new Date(now).toISOString()).to.equal(NOW + 50 * HOUR);
        }
        expect(advice.advice).to.equal(ADVICE_CHARGE);
    });

    it('goes on waiting at a lower rate than it takes to begin a wait', () => {
        const clear = flat(120, { 90: 0.15, 91: 0.15 });
        const faded = flat(120, { 90: 0.19, 91: 0.19 });
        const waiting = ask(clear).state;
        const later = NOW + HOUR;
        expect(ask(faded, { now: later, state: waiting }).advice.advice).to.equal(ADVICE_WAIT);
        expect(ask(faded, { now: later }).advice.advice).to.equal(ADVICE_CHARGE);
        // Below one in two it ends: 47 % with less than three days in view.
        const short = [...faded.slice(0, 70), 0.19, 0.19];
        expect(ask(short, { now: later, state: waiting }).advice.reason).to.equal('not_sure_enough');
    });

    it('does not put the charge off forever when every day brings a cheaper window', () => {
        let state = FRESH_STATE;
        let advice;
        for (let hours = 0; hours < 24 * 7; hours++) {
            const now = NOW + hours * HOUR;
            const values = Array.from({ length: hours + 120 }, (_, h) => 5 - 0.02 * h);
            ({ advice, state } = ask(values, { now, state }));
            if (advice.advice === ADVICE_CHARGE) {
                break;
            }
        }
        const deadline = NOW + 5 * DAY;
        expect(advice.advice).to.equal(ADVICE_CHARGE);
        expect(advice.window.end).to.be.within(deadline - 3 * HOUR, deadline);
    });

    it('names the cheapest window left at the end of the patience', () => {
        const now = NOW + 4 * DAY;
        const values = flat(240, { 200: 0, 201: 0, 100: 0.1, 101: 0.1 });
        const { advice } = ask(values, {
            now,
            state: { ...FRESH_STATE, waitingSince: NOW - HOUR },
        });
        expect([advice.advice, advice.reason]).to.deep.equal([ADVICE_CHARGE, 'deadline']);
        expect(advice.window.start).to.equal(NOW + 100 * HOUR);
    });

    it('keeps an advice to charge until its window is over', () => {
        let { advice, state } = ask(flat(120, { 3: 0.1, 4: 0.1 }));
        expect(advice.window.start).to.equal(NOW + 3 * HOUR);
        // A later window has become much cheaper, but the car is charging.
        const changed = flat(120, { 3: 0.1, 4: 0.1, 90: 0, 91: 0 });
        for (const hours of [1, 3, 4]) {
            ({ advice, state } = ask(changed, { now: NOW + hours * HOUR, state }));
            expect([advice.advice, advice.reason]).to.deep.equal([ADVICE_CHARGE, 'advice_kept']);
            expect(advice.window.start).to.equal(NOW + 3 * HOUR);
        }
        ({ advice } = ask(changed, { now: NOW + 5 * HOUR, state }));
        expect(advice.advice).to.equal(ADVICE_WAIT);
    });

    it('lets new prices move a window that has not begun', () => {
        const { state } = ask(flat(120, { 10: 0.1, 11: 0.1 }));
        const { advice } = ask(flat(120, { 15: 0.1, 16: 0.1 }), { now: NOW + HOUR, state });
        expect(advice.reason).to.equal('advice_kept');
        expect(advice.window.start).to.equal(NOW + 15 * HOUR);
    });

    it('finds the same windows as a plain search over uneven slots', () => {
        const random = generator(1);
        const pick = (/** @type {any[]} */ options) => options[Math.floor(random() * options.length)];
        const MINUTE = 60_000;
        for (let round = 0; round < 60; round++) {
            const series = [];
            let at = NOW;
            for (let n = 0; n < 60; n++) {
                if (random() < 0.05) {
                    at += HOUR; // a gap
                }
                const end = at + pick([15, 60]) * MINUTE;
                series.push({
                    start: new Date(at).toISOString(),
                    end: new Date(end).toISOString(),
                    value: Number((random() * 0.5 - 0.1).toFixed(4)),
                    source: pick(['day_ahead', 'forecast']),
                });
                at = end;
            }
            const length = pick([60, 105, 240]) * MINUTE;
            const first = NOW + pick([0, 7, 200]) * MINUTE;
            const last = first + pick([5, 24]) * HOUR;
            const minutes = new Map();
            for (const entry of series) {
                for (let t = Date.parse(entry.start); t < Date.parse(entry.end); t += MINUTE) {
                    minutes.set(t, [entry.value, entry.source !== 'forecast']);
                }
            }
            const starts = [...new Set([...series.map(entry => Date.parse(entry.start)), first])]
                .filter(start => first <= start && start + length <= last)
                .sort((a, b) => a - b);
            let best = null;
            for (const start of starts) {
                const span = Array.from({ length: length / MINUTE }, (_, m) => start + m * MINUTE);
                if (span.some(t => !minutes.has(t))) {
                    continue;
                }
                const mean = span.reduce((sum, t) => sum + minutes.get(t)[0], 0) / span.length;
                if (best === null || mean < best.mean - 1e-9) {
                    best = { start, mean, known: span.every(t => minutes.get(t)[1]) };
                }
            }
            const found = new Slots(series).cheapest(length, first, last);
            if (best === null) {
                expect(found, `round ${round}`).to.equal(null);
            } else {
                expect([found.start, found.known], `round ${round}`).to.deep.equal([best.start, best.known]);
                expect(found.average).to.be.closeTo(best.mean, 1e-9);
            }
        }
    });

    it('gives no advice for prices it cannot use', () => {
        expect(ask([]).advice).to.equal(null);
        expect(ask([0.2]).advice).to.equal(null);
        const broken = [{ start: null, end: 'x', value: 1 }, { value: null }, { value: true }, null];
        expect(new Slots(broken).end).to.equal(null);
        expect(new Slots(undefined).end).to.equal(null);
    });

    it('takes the last step and the last view that are reached', () => {
        expect(lookUp(TABLE, 71.9, 0.0399)).to.deep.equal({ hitRate: 0.67, saving: 0.008 });
        expect(lookUp(TABLE, 72, 0.04)).to.deep.equal({ hitRate: 0.87, saving: 0.035 });
    });

    it('treats a missing or broken table as no table', () => {
        for (const table of [
            null,
            undefined,
            {},
            { ...TABLE, available: false },
            { ...TABLE, views: [] },
            { ...TABLE, views: undefined },
            { ...TABLE, minimum_hit_rate: null },
            { ...TABLE, views: [view(0)] },
            { ...TABLE, views: [view(48, [0, 0.5, 0])] },
            { ...TABLE, views: [view(0, [0, '0.5', 0])] },
        ]) {
            expect(usableTable({ wait_or_charge: table }), JSON.stringify(table)).to.equal(null);
        }
        expect(usableTable({ wait_or_charge: TABLE })).to.equal(TABLE);
        expect(usableTable(null)).to.equal(null);
        expect(usableTable(newSummary)).to.equal(null);
    });
});

describe('charge or wait: in the adapter', () => {
    const KEY = 'DE|2|5|quarter|base|||';
    const ADVICE_STATES = Object.keys(STATES).filter(id => STATES[id].advice);

    it('reads the threshold from the table the API serves', () => {
        expect(usableTable({ wait_or_charge: apiTable })).to.equal(apiTable);
        expect(apiTable.price_basis).to.equal('exchange_price_without_taxes_and_fees');
        // 2.5 ct promised over 48 hours: 67 % in the table, below any threshold in use.
        const values = flat(48, { 40: 0.175, 41: 0.175 });
        const asked = (/** @type {any} */ table) =>
            advise(new Slots(entries(values)), table, NOW, { windowHours: 2, maxWaitDays: 5, factor: 1 });
        expect(asked(apiTable).advice.reason).to.equal('not_sure_enough');
        expect(asked({ ...apiTable, minimum_hit_rate: 0.6 }).advice.advice).to.equal(ADVICE_WAIT);
    });

    it('gives an advice for a real price series of the new model', () => {
        const slots = new Slots(newPrices.entries);
        const now = Date.parse(newPrices.entries[0].start);
        const { advice } = advise(slots, apiTable, now, { windowHours: 4, maxWaitDays: 5, factor: 1 });
        expect(advice.advice).to.be.oneOf([ADVICE_CHARGE, ADVICE_WAIT]);
        expect(advice.window.end - advice.window.start).to.equal(4 * HOUR);
        expect(advice.window.end).to.be.at.most(slots.end);
    });

    it('survives a restart, and starts afresh after other settings or a broken state', () => {
        for (const values of [flat(120, { 90: 0.15, 91: 0.15 }), flat(120, { 3: 0.1, 4: 0.1 })]) {
            const { advice, state } = ask(values);
            const stored = serializeAdvice(KEY, state, advice);
            expect(parseState(stored, KEY)).to.deep.equal(state);
            expect(parseState(stored, 'DE|4|5|quarter|base|||')).to.equal(FRESH_STATE);
        }
        for (const broken of [
            null,
            undefined,
            '',
            'x',
            '{}',
            '[]',
            JSON.stringify({ key: KEY }),
            JSON.stringify({ key: KEY, state: { waitingSince: 'x', chargeUntil: 1 } }),
            JSON.stringify({ key: KEY, state: { window: { start: 'x', end: 'y', average: 1 } } }),
        ]) {
            expect(parseState(broken, KEY), String(broken)).to.equal(FRESH_STATE);
        }
    });

    it('shows a wait with certainty, saving and deadline', () => {
        const { advice, state } = ask(flat(120, { 90: 0.15, 91: 0.15 }));
        const values = adviceValues(advice, NOW, 40);
        expect(values).to.deep.equal({
            'chargeOrWait.advice': 'wait',
            'chargeOrWait.wait': true,
            'chargeOrWait.active': false,
            'chargeOrWait.start': '2026-12-26T11:00:00Z',
            'chargeOrWait.end': '2026-12-26T13:00:00Z',
            'chargeOrWait.reason': null,
            'chargeOrWait.certaintyPercent': 88,
            'chargeOrWait.expectedSaving': 0.04,
            'chargeOrWait.expectedSavingTotal': 1.6,
            'chargeOrWait.waitUntilAtMost': '2026-12-27T17:00:00Z',
        });
        // Without the energy of a charge there is no amount for one.
        expect(adviceValues(advice, NOW, 0)['chargeOrWait.expectedSavingTotal']).to.equal(null);
        const stored = JSON.parse(serializeAdvice(KEY, state, advice));
        expect(stored.advice.later.start).to.equal('2026-12-26T11:00:00Z');
        expect(stored.state.waitingSince).to.equal('2026-12-22T17:00:00Z');
    });

    it('is active only while the window to charge in is running', () => {
        const { advice } = ask(flat(120, { 3: 0.1, 4: 0.1 }));
        const at = (/** @type {number} */ hours) => adviceValues(advice, NOW + hours * HOUR, 40);
        expect(at(0)['chargeOrWait.active']).to.equal(false);
        expect(at(3)['chargeOrWait.active']).to.equal(true);
        expect(at(4.75)['chargeOrWait.active']).to.equal(true);
        expect(at(5)['chargeOrWait.active']).to.equal(false);
        expect(at(0)).to.include({
            'chargeOrWait.advice': 'charge_soon',
            'chargeOrWait.wait': false,
            'chargeOrWait.reason': 'cheaper_now',
            'chargeOrWait.certaintyPercent': null,
            'chargeOrWait.expectedSaving': null,
            'chargeOrWait.waitUntilAtMost': null,
        });
        // A window that is waited for never counts as running.
        const waiting = ask(flat(120, { 90: 0.15, 91: 0.15 })).advice;
        expect(adviceValues(waiting, NOW + 90.5 * HOUR, 40)['chargeOrWait.active']).to.equal(false);
    });

    it('leaves every state empty while there is no advice', () => {
        const values = adviceValues(null, NOW, 40);
        expect(values['chargeOrWait.active']).to.equal(false);
        for (const [id, value] of Object.entries(values)) {
            if (id !== 'chargeOrWait.active') {
                expect(value, id).to.equal(null);
            }
        }
    });

    it('fills every one of its states with a value of the declared type', () => {
        const { advice, state } = ask(flat(120, { 90: 0.15, 91: 0.15 }));
        const values = {
            ...adviceValues(advice, NOW, 40),
            'chargeOrWait.json': serializeAdvice(KEY, state, advice),
            'chargeOrWait.reason': 'cheaper_now',
        };
        expect(Object.keys(values).sort()).to.deep.equal([...ADVICE_STATES].sort());
        for (const id of ADVICE_STATES) {
            expect(values[id], id).to.be.a(STATES[id].type);
            expect(STATES[id].name, id).to.have.all.keys(
                'en',
                'de',
                'ru',
                'pt',
                'nl',
                'fr',
                'it',
                'es',
                'pl',
                'uk',
                'zh-cn',
            );
        }
    });

    it('exists only with the new model, and the amount for a charge only with its energy', () => {
        expect(ADVICE_STATES).to.have.length(11);
        for (const id of ADVICE_STATES) {
            expect(appliesTo(id, { basis: 'base' }), id).to.equal(false);
            expect(appliesTo(id, { basis: 'base', model: 'new', energy: true }), id).to.equal(true);
            expect(appliesTo(id, { basis: 'base', model: 'new' }), id).to.equal(
                id !== 'chargeOrWait.expectedSavingTotal',
            );
        }
        // Worked out by the rule, never read straight from a response.
        const read = extractValues({ ...newSummary, wait_or_charge: apiTable }, newPrices, { basis: 'base' }, 'new');
        expect(Object.keys(read).filter(id => id.startsWith('chargeOrWait'))).to.deep.equal([]);
    });

    it('shows the saving per kWh in the price unit and the amount in the currency', () => {
        const units = unitsFrom(newSummary);
        expect(resolveUnit(STATES['chargeOrWait.expectedSaving'].unit, units)).to.equal('EUR/kWh');
        expect(resolveUnit(STATES['chargeOrWait.expectedSavingTotal'].unit, units)).to.equal('EUR');
        expect(resolveUnit(STATES['chargeOrWait.certaintyPercent'].unit, units)).to.equal('%');
        expect(resolveUnit(STATES['chargeOrWait.expectedSavingTotal'].unit, unitsFrom({}))).to.equal(undefined);
    });

    it('takes the factor of the tariff, or the VAT of the estimate', () => {
        expect(exchangePriceFactor({ basis: 'base' }, newSummary)).to.equal(1);
        expect(exchangePriceFactor({ basis: 'formula', factor: 1.19 }, newSummary)).to.equal(1.19);
        expect(exchangePriceFactor({ basis: 'formula' }, newSummary)).to.equal(null);
        const estimate = { ...newSummary, assumptions: { vat_percent: 19 } };
        expect(exchangePriceFactor({ basis: 'estimate' }, estimate)).to.equal(1.19);
        // An estimate that does not say its VAT gives no advice, not a wrong one.
        expect(exchangePriceFactor({ basis: 'estimate' }, newSummary)).to.equal(null);
    });

    it('gives the same advice with the own tariff, with the saving in that tariff', () => {
        const series = { entries: entries(flat(120, { 90: 0.15, 91: 0.15 })) };
        const own = applyFormula({}, series, 1.19, 0.2).prices;
        const { advice } = advise(new Slots(own.entries), TABLE, NOW, {
            windowHours: 2,
            maxWaitDays: 5,
            factor: 1.19,
        });
        // The surcharge is the same in both windows, so 5 ct on the exchange stay 5 ct there.
        expect(advice.advice).to.equal(ADVICE_WAIT);
        expect(advice.hitRate).to.equal(0.88);
        expect(advice.saving).to.be.closeTo(0.04 * 1.19, 1e-9);
        expect(advice.window.average).to.be.closeTo(0.15 * 1.19 + 0.2, 1e-6);
    });
});
