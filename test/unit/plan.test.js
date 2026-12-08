'use strict';

const { expect } = require('chai');
const {
    updatePlan,
    planStatus,
    serializePlan,
    parsePlan,
    selectCheapestHours,
    parseEntries,
} = require('../../lib/plan');
const { toIso } = require('../../lib/time');

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-08T23:00:00Z'); // local midnight in Berlin

/**
 * Hourly prices from T0 on, as quarter-hour entries like the API's.
 *
 * @param {number[]} values one price per hour
 * @param {number} [publishedHours] how many of them are day-ahead prices
 * @param {number} [fromMs] drop slots that ended before this
 */
function series(values, publishedHours = values.length, fromMs = T0) {
    const entries = [];
    values.forEach((value, hour) => {
        for (let quarter = 0; quarter < 4; quarter++) {
            const start = T0 + hour * HOUR + quarter * 900_000;
            if (start + 900_000 > fromMs) {
                entries.push({
                    start: toIso(start),
                    end: toIso(start + 900_000),
                    value,
                    source: hour < publishedHours ? 'day_ahead' : 'forecast',
                });
            }
        }
    });
    return entries;
}

const starts = plan => plan.hours.map(hour => (hour.start - T0) / HOUR);
const DAY = [30, 28, 10, 12, 25, 40, 50, 45, 30, 20, 8, 9, 15, 22, 35, 48, 60, 70, 65, 50, 40, 33, 27, 26];
const input = (entries, extra = {}) => ({
    key: 'k',
    entries,
    count: 4,
    blockStart: T0,
    blockEnd: T0 + 24 * HOUR,
    nowMs: T0,
    ...extra,
});

describe('cheapest-hours plan', () => {
    it('picks the cheapest hours of the block, wherever they lie', () => {
        const plan = updatePlan(null, input(series(DAY)));
        // 02:00, 03:00, 10:00 and 11:00 - two separate stretches.
        expect(starts(plan)).to.deep.equal([2, 3, 10, 11]);
        expect(plan.settled).to.equal(true);
        expect(plan.blockAverage).to.be.closeTo(DAY.reduce((a, b) => a + b) / 24, 1e-9);
    });

    it('makes no plan while an hour of the block has no price', () => {
        expect(updatePlan(null, input(series(DAY.slice(0, 20))))).to.equal(null);
    });

    it('keeps the plan when the forecast changes in the middle of the block', () => {
        // Day-ahead prices for the first 12 hours, a forecast for the rest.
        const first = updatePlan(null, input(series(DAY, 12)));
        expect(first.settled).to.equal(false);
        const revised = DAY.map((value, hour) => (hour >= 12 ? 1 : value));
        const later = updatePlan(first, input(series(revised, 12, T0 + 5 * HOUR), { nowMs: T0 + 5 * HOUR }));
        expect(starts(later)).to.deep.equal(starts(first));
    });

    it('picks the hours still ahead once more when the auction settles the block', () => {
        const forecastDay = [...DAY];
        const first = updatePlan(null, input(series(forecastDay, 4)));
        expect(starts(first)).to.deep.equal([2, 3, 10, 11]);
        // The auction makes 20:00-22:00 the cheapest hours of the afternoon.
        const settledDay = DAY.map((value, hour) => (hour === 20 || hour === 21 ? 1 : value));
        const now = T0 + 5 * HOUR;
        const settled = updatePlan(first, input(series(settledDay, 24, now), { nowMs: now }));
        // 02:00 and 03:00 have run and stay; the other two move.
        expect(starts(settled)).to.deep.equal([2, 3, 20, 21]);
        expect(settled.settled).to.equal(true);

        // Settled is final, whatever comes after.
        const again = updatePlan(settled, input(series(DAY, 24, now + HOUR), { nowMs: now + HOUR }));
        expect(starts(again)).to.deep.equal([2, 3, 20, 21]);
    });

    it('does not pull a running hour out from under a device', () => {
        const first = updatePlan(null, input(series(DAY, 4)));
        const now = T0 + 10 * HOUR + 30 * 60_000; // inside the planned hour 10:00
        const cheapEvening = DAY.map((value, hour) => (hour >= 20 ? 1 : value));
        const settled = updatePlan(first, input(series(cheapEvening, 24, now), { nowMs: now }));
        expect(starts(settled)).to.include.members([2, 3, 10]);
        expect(starts(settled)).to.have.length(4);
    });

    it('starts over for a new block and for changed settings', () => {
        const first = updatePlan(null, input(series(DAY)));
        const nextBlock = updatePlan(
            first,
            input(series(DAY), { blockStart: T0 + 24 * HOUR, blockEnd: T0 + 48 * HOUR }),
        );
        expect(nextBlock).to.equal(null); // no prices for tomorrow in this series
        const otherCount = updatePlan(first, input(series(DAY), { key: 'other', count: 2 }));
        expect(starts(otherCount)).to.deep.equal([10, 11]);
    });

    it('cuts the hour a block is already running through to what is left of it', () => {
        const now = T0 + 2 * HOUR + 30 * 60_000;
        const picked = selectCheapestHours(parseEntries(series(DAY, 24, now)), 3, T0, T0 + 24 * HOUR, now);
        // The second half of the 02:00 hour is still on offer, and it is
        // reported as that half, not as a whole hour reaching into the past.
        expect(picked.hours).to.have.length(3);
        expect(picked.hours[0].start).to.equal(now);
        expect(picked.hours[0].end).to.equal(T0 + 3 * HOUR);
    });

    it('reports where the plan stands right now', () => {
        const plan = updatePlan(null, input(series(DAY)));
        const before = planStatus(plan, T0 + HOUR);
        expect(before.active).to.equal(false);
        expect(before.nextStart).to.equal(toIso(T0 + 2 * HOUR));
        expect(before.average).to.equal((10 + 12 + 8 + 9) / 4);
        expect(before.savingPercent).to.be.closeTo((1 - 9.75 / plan.blockAverage) * 100, 0.05);

        const during = planStatus(plan, T0 + 2 * HOUR + 60_000);
        expect(during.active).to.equal(true);
        expect(during.nextStart).to.equal(toIso(T0 + 3 * HOUR));

        const after = planStatus(plan, T0 + 13 * HOUR);
        expect(after.active).to.equal(false);
        expect(after.nextStart).to.equal(null);
    });

    it('has nothing to report without a plan, and no saving against a zero average', () => {
        expect(planStatus(null, T0)).to.deep.equal({
            active: false,
            nextStart: null,
            average: null,
            savingPercent: null,
            settled: null,
        });
        const free = updatePlan(null, input(series(new Array(24).fill(0))));
        expect(planStatus(free, T0).savingPercent).to.equal(null);
    });

    it('survives a restart through its JSON state', () => {
        const plan = updatePlan(null, input(series(DAY, 12)));
        const restored = parsePlan(serializePlan(plan));
        expect(restored).to.deep.equal(plan);
        // The restored plan is the stored plan: it is not picked again.
        const cheapNoon = DAY.map((value, hour) => (hour >= 12 ? 1 : value));
        expect(starts(updatePlan(restored, input(series(cheapNoon, 12))))).to.deep.equal(starts(plan));
    });

    it('reads no plan from an empty or broken state', () => {
        for (const value of [null, undefined, '', 'not json', '{}', '{"key":"k","hours":[{"start":"x"}]}']) {
            expect(parsePlan(value), String(value)).to.equal(null);
        }
        expect(serializePlan(null)).to.equal(null);
    });

    it('treats an entry without a known source as a forecast', () => {
        const entries = series(DAY).map(entry => ({ ...entry, source: undefined }));
        expect(updatePlan(null, input(entries)).settled).to.equal(false);
    });
});
