'use strict';

const { expect } = require('chai');
const {
    blockContaining,
    fromNaive,
    toNaive,
    untilNextQuarter,
    floorQuarter,
    isTimeZone,
    toIso,
} = require('../../lib/time');

const BERLIN = 'Europe/Berlin';
const iso = block => ({ start: toIso(block.start), end: toIso(block.end) });

describe('time in the market zone', () => {
    it('lays a daily block from local midnight to local midnight', () => {
        // 14:17 UTC on 8 December is 15:17 in Berlin (UTC+1).
        const block = blockContaining(Date.parse('2026-12-08T14:17:00Z'), 0, 24, BERLIN);
        expect(iso(block)).to.deep.equal({ start: '2026-12-07T23:00:00Z', end: '2026-12-08T23:00:00Z' });
    });

    it('does not depend on the time zone of the host', () => {
        // 23:30 UTC is already the next day in Berlin.
        const block = blockContaining(Date.parse('2026-12-08T23:30:00Z'), 0, 24, BERLIN);
        expect(toIso(block.start)).to.equal('2026-12-08T23:00:00Z');
    });

    it('keeps blocks on local midnight across both clock changes', () => {
        // 29 March 2026 has 23 hours, 25 October 2026 has 25.
        const spring = blockContaining(Date.parse('2026-03-29T10:00:00Z'), 0, 24, BERLIN);
        expect(iso(spring)).to.deep.equal({ start: '2026-03-28T23:00:00Z', end: '2026-03-29T22:00:00Z' });
        const autumn = blockContaining(Date.parse('2026-10-25T10:00:00Z'), 0, 24, BERLIN);
        expect(iso(autumn)).to.deep.equal({ start: '2026-10-24T22:00:00Z', end: '2026-10-25T23:00:00Z' });
    });

    it('starts blocks at the chosen hour and repeats them at the chosen length', () => {
        // Twelve-hour blocks from 06:00: 06-18 and 18-06 local time.
        const evening = blockContaining(Date.parse('2026-12-08T20:00:00Z'), 6, 12, BERLIN);
        expect(iso(evening)).to.deep.equal({ start: '2026-12-08T17:00:00Z', end: '2026-12-09T05:00:00Z' });
        const morning = blockContaining(Date.parse('2026-12-09T05:00:00Z'), 6, 12, BERLIN);
        expect(toIso(morning.start)).to.equal('2026-12-09T05:00:00Z');
    });

    it('converts between an instant and its wall-clock reading', () => {
        const instant = Date.parse('2026-07-01T10:00:00Z');
        expect(toIso(toNaive(instant, BERLIN))).to.equal('2026-07-01T12:00:00Z');
        expect(fromNaive(toNaive(instant, BERLIN), BERLIN)).to.equal(instant);
        expect(toIso(toNaive(instant, 'Europe/London'))).to.equal('2026-07-01T11:00:00Z');
    });

    it('finds the next quarter hour', () => {
        const now = Date.parse('2026-12-08T14:17:30Z');
        expect(untilNextQuarter(now)).to.equal(12.5 * 60_000);
        expect(toIso(floorQuarter(now))).to.equal('2026-12-08T14:15:00Z');
        expect(untilNextQuarter(Date.parse('2026-12-08T14:30:00Z'))).to.equal(15 * 60_000);
    });

    it('recognises a time zone the runtime knows', () => {
        expect(isTimeZone(BERLIN)).to.equal(true);
        expect(isTimeZone('Nowhere/Atlantis')).to.equal(false);
        expect(isTimeZone(undefined)).to.equal(false);
    });
});
