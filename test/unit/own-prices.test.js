'use strict';

const { expect } = require('chai');
const { parseOwnPrices, mergeOwnPrices, checkOwnPrices, bestWindow } = require('../../lib/ownPrices');
const { Slots } = require('../../lib/chargeOrWait');
const { applyFormula } = require('../../lib/retail');
const { liveValues } = require('../../lib/live');
const { STATES } = require('../../lib/states');

const HOUR = 3_600_000;
const QUARTER = HOUR / 4;
const T0 = Date.parse('2027-01-02T10:00:00Z');
const iso = ms => new Date(ms).toISOString();

/**
 * @param {number} count
 * @param {number} step in ms
 * @param {(index: number) => any} fields
 */
const list = (count, step, fields) =>
    Array.from({ length: count }, (_, i) => ({
        start: iso(T0 + i * step),
        end: iso(T0 + (i + 1) * step),
        ...fields(i),
    }));
const series = (count, step, fields) => ({
    entries: list(count, step, i => ({ value: 0.1, source: 'forecast', ...fields(i) })),
});
const own = (count, step, value) => parseOwnPrices(list(count, step, i => ({ value: value(i) })));

describe('own price source: reading', () => {
    it('reads start, end and value from JSON text', () => {
        const slots = parseOwnPrices(
            '[{"start":"2027-01-02T00:00:00+01:00","end":"2027-01-02T00:15:00+01:00","value":0.1}]',
        );
        expect(slots).to.deep.equal([
            { start: Date.parse('2027-01-01T23:00:00Z'), end: Date.parse('2027-01-01T23:15:00Z'), value: 0.1 },
        ]);
    });

    it('reads the Tibber adapter: the price before tax, the end from the next start', () => {
        const slots = parseOwnPrices([
            { total: 0.3, energy: 0.1, tax: 0.2, startsAt: '2027-01-02T01:00:00.000+01:00' },
            { total: 0.4, energy: 0.2, tax: 0.2, startsAt: '2027-01-02T00:00:00.000+01:00' },
        ]);
        expect(slots.map(slot => slot.value)).to.deep.equal([0.2, 0.1]);
        expect(slots.map(slot => slot.end - slot.start)).to.deep.equal([HOUR, HOUR]);
    });

    it('takes a quarter hour as the step when the starts say so, also across a gap', () => {
        const starts = [0, 1, 2, 9].map(i => ({ start: iso(T0 + i * QUARTER), value: 1 }));
        expect(parseOwnPrices(starts).map(slot => slot.end - slot.start)).to.deep.equal(Array(4).fill(QUARTER));
    });

    it('converts ct/kWh and EUR/MWh', () => {
        const entry = [{ start: iso(T0), value: 105 }];
        expect(parseOwnPrices(entry, 'mwh')[0].value).to.be.closeTo(0.105, 1e-9);
        expect(parseOwnPrices(entry, 'cent')[0].value).to.be.closeTo(1.05, 1e-9);
    });

    it('leaves out entries that are a forecast themselves', () => {
        const mixed = [
            { start: iso(T0), value: 0.1, source: 'day_ahead' },
            { start: iso(T0 + HOUR), value: 0.2, source: 'forecast' },
        ];
        expect(parseOwnPrices(mixed)).to.have.length(1);
        expect(parseOwnPrices([mixed[1]])).to.deep.equal([]);
    });

    it('tells an empty list from something that is not a price list', () => {
        for (const empty of ['', '[]', null, undefined, []]) {
            expect(parseOwnPrices(empty)).to.deep.equal([]);
        }
        for (const wrong of ['{"a":1}', 'no json', 0.13, '[1,2]', [{ start: iso(T0) }]]) {
            expect(parseOwnPrices(wrong)).to.equal(null);
        }
    });

    it('does not guess the time zone of a start without one', () => {
        expect(parseOwnPrices([{ start: '2027-01-02T00:00:00', value: 0.1 }])).to.equal(null);
    });
});

describe('own price source: mixing', () => {
    it('replaces covered forecast slots and nothing else', () => {
        const prices = series(12, QUARTER, i => ({
            source: i < 2 ? 'day_ahead' : 'forecast',
            value_low: 0.05,
            value_high: 0.15,
            spike_possible: true,
        }));
        const merged = mergeOwnPrices(
            prices,
            own(8, QUARTER, () => 0.2),
        );
        expect(merged.entries.map(entry => entry.source)).to.deep.equal([
            ...Array(2).fill('day_ahead'),
            ...Array(6).fill('own_source'),
            ...Array(4).fill('forecast'),
        ]);
        expect(merged.entries[2]).to.have.all.keys('start', 'end', 'value', 'source');
        expect(merged.entries[8]).to.include({ value: 0.1, value_low: 0.05, spike_possible: true });
        expect(prices.entries[2].source, 'the input stays as it was').to.equal('forecast');
    });

    it('takes the mean of four quarters for an hour, and the hour for a quarter', () => {
        const hourly = mergeOwnPrices(
            series(2, HOUR, () => ({})),
            own(6, QUARTER, i => i / 10),
        );
        expect(hourly.entries.map(entry => entry.value)).to.deep.equal([0.15, 0.1]);
        expect(hourly.entries[1].source, 'only half covered').to.equal('forecast');
        const quarters = mergeOwnPrices(
            series(4, QUARTER, () => ({})),
            own(1, HOUR, () => 0.3),
        );
        expect(quarters.entries.map(entry => entry.value)).to.deep.equal([0.3, 0.3, 0.3, 0.3]);
    });

    it('gets the own tariff like every other slot, and counts as published', () => {
        const prices = mergeOwnPrices(
            series(8, QUARTER, () => ({})),
            own(4, QUARTER, () => 0.2),
        );
        const converted = applyFormula({ price: {} }, prices, 1.2, 0.1);
        const values = liveValues(converted.summary, converted.prices, T0 + 1);
        expect(values['price.current']).to.be.closeTo(0.34, 1e-9);
        expect(values['price.currentSource']).to.equal('own_source');
        expect(values['price.publishedMissing']).to.equal(false);
        expect(STATES['forecast.lastDayAheadSlot'].read({}, prices, {}, 'current')).to.equal(iso(T0 + HOUR));
    });
});

describe('own price source: the check', () => {
    const published = series(24, QUARTER, i => ({ source: 'day_ahead', value: 0.1 + (i % 4) / 50 }));
    const forecast = series(24, QUARTER, i => ({ value: 0.1 + i / 1000 }));
    const check = (prices, value, currency) => checkOwnPrices(prices, own(24, QUARTER, value), currency);

    it('accepts the same auction, also when one side is hourly', () => {
        expect(check(published, i => 0.1 + (i % 4) / 50).problem).to.equal(null);
        expect(
            checkOwnPrices(
                published,
                own(6, HOUR, () => 0.13),
            ).problem,
        ).to.equal(null);
    });

    it('refuses VAT and other areas where published prices show it', () => {
        expect(check(published, i => (0.1 + (i % 4) / 50) * 1.21).problem).to.equal('published');
    });

    it('refuses another unit or currency where there is only a forecast', () => {
        for (const times of [4.3, 11, 100, 1000, 0.01, 0.001]) {
            expect(check(forecast, i => (0.1 + i / 1000) * times).problem, `x${times}`).to.equal('level');
        }
    });

    it('accepts a dear day, a cheap day and negative prices the forecast did not see', () => {
        expect(check(forecast, i => (i < 12 ? 0.15 : 0.45)).problem).to.equal(null);
        expect(check(forecast, i => (i < 20 ? 0 : 0.06)).problem).to.equal(null);
        expect(check(forecast, () => -0.05).problem).to.equal(null);
    });

    it('reports a steady offset without refusing it', () => {
        expect(check(forecast, i => 0.15 + i / 1000)).to.deep.include({ problem: null });
        expect(check(forecast, i => 0.15 + i / 1000).offset).to.be.closeTo(0.05, 1e-9);
        expect(check(forecast, i => 0.11 + i / 1000).offset).to.equal(null);
    });

    it('says nothing without enough overlap', () => {
        expect(
            checkOwnPrices(
                forecast,
                own(8, QUARTER, () => 99),
            ),
        ).to.deep.equal({ problem: null, offset: null });
        expect(checkOwnPrices(undefined, [])).to.deep.equal({ problem: null, offset: null });
    });
});

describe('own price source: the cheapest window', () => {
    const slots = new Slots(series(32, QUARTER, i => ({ value: i >= 12 && i < 20 ? 0.02 : 0.1 })).entries);

    it('is picked from the mixed series', () => {
        expect(bestWindow(slots, 2, T0, null)).to.deep.equal({
            start: '2027-01-02T13:00:00Z',
            end: '2027-01-02T15:00:00Z',
            average_value: 0.02,
        });
    });

    it('stays while it runs, and is picked anew before and after', () => {
        const running = { start: iso(T0 - HOUR), end: iso(T0 + HOUR), average_value: 0.09 };
        expect(bestWindow(slots, 2, T0, running)).to.deep.equal(running);
        expect(bestWindow(slots, 3, T0, running).start, 'another length').to.not.equal(running.start);
        const over = { start: iso(T0 - 2 * HOUR), end: iso(T0), average_value: 0.01 };
        expect(bestWindow(slots, 2, T0, over).average_value).to.equal(0.02);
        const ahead = { start: iso(T0 + HOUR), end: iso(T0 + 3 * HOUR), average_value: 0.01 };
        expect(bestWindow(slots, 2, T0, ahead).average_value).to.equal(0.02);
    });

    it('is null when the series is too short', () => {
        expect(bestWindow(slots, 24, T0, null)).to.equal(null);
        expect(bestWindow(new Slots([]), 2, T0, null)).to.equal(null);
    });
});
