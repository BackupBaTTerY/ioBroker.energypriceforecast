'use strict';

const { expect } = require('chai');
const summary = require('../fixtures/summary_de_series.json');
const prices = require('../fixtures/prices_de_15m.json');
const { liveValues, windowStatus, spikeRuns, spikeHintOffered, spikeStatus, entryCovering } = require('../../lib/live');

const at = text => Date.parse(text);
const slotAt = text => prices.entries.find(entry => entry.start === text);

describe('clock-dependent states', () => {
    it('takes the current price from the quarter hour that is running', () => {
        const first = liveValues(summary, prices, at('2026-12-08T14:20:00Z'));
        expect(first['price.current']).to.equal(slotAt('2026-12-08T14:15:00Z').value);
        expect(first['price.currentSource']).to.equal('day_ahead');
        // The summary of that poll carries the average of the whole hour.
        expect(first['price.current']).to.not.equal(summary.price.current.value);

        const next = liveValues(summary, prices, at('2026-12-08T14:30:00Z'));
        expect(next['price.current']).to.equal(slotAt('2026-12-08T14:30:00Z').value);
    });

    it('moves the CO2 intensity on with the hour', () => {
        const now = liveValues(summary, prices, at('2026-12-08T14:20:00Z'));
        expect(now['co2.current']).to.equal(423.3);
        const nextHour = liveValues(summary, prices, at('2026-12-08T15:00:00Z'));
        expect(nextHour['co2.current']).to.equal(418.7);
    });

    it('starts and ends a window between two polls', () => {
        const window = summary.price.best_window; // 10 December 00:00-04:00 UTC
        expect(liveValues(summary, prices, at('2026-12-08T14:20:00Z'))['price.bestWindow.status']).to.equal('upcoming');

        const during = liveValues(summary, prices, at('2026-12-10T01:30:00Z'));
        expect(during['price.bestWindow.active']).to.equal(true);
        expect(during['price.bestWindow.remainingMinutes']).to.equal(150);
        expect(during['price.bestWindow.status']).to.equal('active');
        expect(during['combined.bestWindow.active']).to.equal(true);

        const after = liveValues(summary, prices, at(window.end));
        expect(after['price.bestWindow.active']).to.equal(false);
        expect(after['price.bestWindow.remainingMinutes']).to.equal(0);
        expect(after['price.bestWindow.status']).to.equal('passed');
    });

    it('has no window status without a window', () => {
        expect(windowStatus(null, at('2026-12-08T14:20:00Z'))).to.equal(null);
        const withoutWindow = { ...summary, co2: { ...summary.co2, best_window: null } };
        const values = liveValues(withoutWindow, prices, at('2026-12-08T14:20:00Z'));
        expect(values).to.not.have.property('co2.bestWindow.active');
        expect(values['combined.bestWindow.active']).to.equal(false);
    });

    it('reports a missing published price only for the slot that is running', () => {
        expect(liveValues(summary, prices, at('2026-12-08T14:20:00Z'))['price.publishedMissing']).to.equal(false);
        // From 9 December 23:00 UTC on, this series is a forecast.
        const later = liveValues(summary, prices, at('2026-12-09T23:10:00Z'));
        expect(later['price.currentSource']).to.equal('forecast');
        expect(later['price.publishedMissing']).to.equal(true);
    });

    it('does not count an early-auction price as missing', () => {
        const early = {
            ...prices,
            entries: prices.entries.map(entry => ({ ...entry, source: 'early_auction' })),
        };
        expect(liveValues(summary, early, at('2026-12-08T14:20:00Z'))['price.publishedMissing']).to.equal(false);
    });

    it('falls back to the summary when the series request failed', () => {
        const values = liveValues(summary, undefined, at('2026-12-08T14:20:00Z'));
        expect(values).to.not.have.property('price.current');
        expect(values).to.not.have.property('price.spikePossible');
        expect(values['price.publishedMissing']).to.equal(false);
        expect(values['co2.current']).to.equal(423.3);
    });

    it('leaves the current price alone once the series no longer reaches the present', () => {
        const values = liveValues(summary, prices, at('2026-12-20T00:00:00Z'));
        expect(values).to.not.have.property('price.current');
        expect(entryCovering(prices.entries, at('2026-12-20T00:00:00Z'))).to.equal(undefined);
    });

    describe('price spike hint', () => {
        const marked = new Set([
            '2026-12-09T16:00:00Z',
            '2026-12-09T16:15:00Z',
            '2026-12-09T16:30:00Z',
            '2026-12-10T17:00:00Z',
        ]);
        const withHint = status => ({
            ...prices,
            source: { ...prices.source, spike_hint: { status } },
            entries: [
                ...prices.entries.map(entry => (marked.has(entry.start) ? { ...entry, spike_possible: true } : entry)),
                {
                    start: '2026-12-10T17:00:00Z',
                    end: '2026-12-10T17:15:00Z',
                    value: 0.4,
                    source: 'forecast',
                    spike_possible: true,
                },
            ],
        });

        it('has no spike states where the API offers no hint', () => {
            expect(spikeHintOffered(prices)).to.equal(false);
            expect(spikeHintOffered(withHint('not_available'))).to.equal(false);
            expect(spikeHintOffered(undefined)).to.equal(false);
            for (const status of ['ok', 'stale', 'missing', 'unavailable']) {
                expect(spikeHintOffered(withHint(status)), status).to.equal(true);
            }
            const values = liveValues(summary, withHint('not_available'), at('2026-12-08T14:20:00Z'));
            expect(values).to.not.have.property('price.spikePossible');
            expect(values).to.not.have.property('price.spikePeriods');
        });

        it('does not sound the all-clear while the hint is not current', () => {
            const values = liveValues(summary, withHint('stale'), at('2026-12-08T14:20:00Z'));
            expect(values['price.spikePossible']).to.equal(null);
            expect(values['price.spikePeriods']).to.equal('[]');
        });

        it('joins marked quarter hours into one stretch', () => {
            const values = liveValues(summary, withHint('ok'), at('2026-12-08T14:20:00Z'));
            expect(values['price.spikePossible']).to.equal(true);
            expect(JSON.parse(values['price.spikePeriods'])).to.deep.equal([
                { start: '2026-12-09T16:00:00Z', end: '2026-12-09T16:45:00Z' },
                { start: '2026-12-10T17:00:00Z', end: '2026-12-10T17:15:00Z' },
            ]);
            expect(spikeRuns(withHint('ok').entries, at('2026-12-08T14:20:00Z'))).to.have.length(2);
        });

        it('drops a stretch once it has passed', () => {
            const status = spikeStatus(withHint('ok'), at('2026-12-09T16:45:00Z'));
            expect(status.periods).to.deep.equal([{ start: '2026-12-10T17:00:00Z', end: '2026-12-10T17:15:00Z' }]);
        });

        it('says "none in sight" when the hint is current and marks nothing', () => {
            const none = { ...prices, source: { ...prices.source, spike_hint: { status: 'ok' } } };
            expect(spikeStatus(none, at('2026-12-08T14:20:00Z'))).to.deep.equal({ possible: false, periods: [] });
        });
    });
});
