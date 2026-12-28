'use strict';

const { expect } = require('chai');
const { afterEach } = require('mocha');
const summary = require('../fixtures/summary_de.json');
const prices = require('../fixtures/prices_de.json');
const newSummary = require('../fixtures/summary_de_v2.json');
const newPrices = require('../fixtures/prices_de_v2.json');
const { ApiError, MODELS, DEFAULT_MODEL, fetchSummary, fetchPrices } = require('../../lib/api');
const { STATES, appliesTo, extractValues } = require('../../lib/states');
const { applyFormula } = require('../../lib/retail');

const BASE = { market: 'DE', horizonHours: 48, windowHours: 4, retail: { basis: 'base' }, userAgent: 'test' };
const NEW = { ...BASE, model: 'new' };
// "Charge or wait" has states of the new model too; they are worked out by
// its own rule and tested in charge-or-wait.test.js.
const NEW_MODEL_STATES = Object.keys(STATES).filter(id => STATES[id].model === 'new' && !STATES[id].advice);

describe('the new forecast model', () => {
    const realFetch = global.fetch;
    afterEach(() => {
        global.fetch = realFetch;
    });

    /**
     * @param {number} status
     * @param {string} body
     * @returns {URL[]} the requests made, filled as they happen
     */
    function answerWith(status, body) {
        const requested = [];
        global.fetch = async url => {
            requested.push(new URL(String(url)));
            return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
        };
        return requested;
    }

    it('is a choice, and the current model is the default', () => {
        expect(MODELS).to.deep.equal(['current', 'new']);
        expect(DEFAULT_MODEL).to.equal('current');
    });

    it('has its own endpoints, with the parameters of the current model', async () => {
        const requested = answerWith(200, '{}');
        await fetchSummary(BASE);
        await fetchPrices(BASE);
        await fetchSummary(NEW);
        await fetchPrices(NEW);
        expect(requested.map(url => url.pathname)).to.deep.equal([
            '/api/v1/iobroker/summary',
            '/api/v1/iobroker/prices',
            '/api/v2/iobroker/summary',
            '/api/v2/iobroker/prices',
        ]);
        expect(requested[2].search).to.equal(requested[0].search);
        expect(requested[3].search).to.equal(requested[1].search);
    });

    it('stays with the current model for a setting it does not know', async () => {
        const requested = answerWith(200, '{}');
        await fetchSummary({ ...BASE, model: 'newest' });
        expect(requested[0].pathname).to.equal('/api/v1/iobroker/summary');
    });

    it('says that it is not released yet, and does not ask the current model instead', async () => {
        const requested = answerWith(404, 'Not Found');
        const error = await fetchSummary(NEW).catch(e => e);
        expect(error).to.be.instanceOf(ApiError);
        expect(error.modelProblem).to.equal(true);
        expect(error.status).to.equal(404);
        expect(error.message).to.include('not released yet');
        expect(requested.map(url => url.pathname)).to.deep.equal(['/api/v2/iobroker/summary']);
    });

    it('passes on why it refused a request', async () => {
        const detail = 'Unsupported country or price zone for iobroker/prices v2. Supported: de, nl.';
        answerWith(400, JSON.stringify({ detail }));
        const error = await fetchPrices(NEW).catch(e => e);
        expect(error.modelProblem).to.equal(true);
        expect(error.status).to.equal(400);
        expect(error.message).to.include(detail);
    });

    it('leaves an outage an ordinary failure that the next poll may cure', async () => {
        answerWith(503, JSON.stringify({ detail: 'No forecast available at the moment.' }));
        const error = await fetchSummary(NEW).catch(e => e);
        expect(error).to.be.instanceOf(ApiError);
        expect(error.modelProblem).to.equal(false);
    });

    it('does not read the same answers of the current model as a model problem', async () => {
        answerWith(404, 'Not Found');
        const error = await fetchSummary(BASE).catch(e => e);
        expect(error).to.be.instanceOf(ApiError);
        expect(error.modelProblem).to.equal(false);
    });

    it('has states of its own, which exist only while it is chosen', () => {
        expect(NEW_MODEL_STATES).to.have.members([
            'co2.stale',
            'forecast.issuedAt',
            'forecast.stale',
            'forecast.notice',
            'forecast.limitedFrom',
            'forecast.attribution',
            'quality.byDay',
        ]);
        for (const id of NEW_MODEL_STATES) {
            expect(appliesTo(id, 'base'), id).to.equal(false);
            expect(appliesTo(id, { basis: 'base', model: 'current' }), id).to.equal(false);
            expect(appliesTo(id, { basis: 'base', model: 'new' }), id).to.equal(true);
        }
        const current = extractValues(summary, prices);
        expect(Object.keys(current).filter(id => NEW_MODEL_STATES.includes(id))).to.deep.equal([]);
        expect(current['info.model']).to.equal('current');
    });

    it('fills every state from a real response, with the declared type', () => {
        const values = extractValues(newSummary, newPrices, { basis: 'base' }, 'new');
        expect(Object.keys(values)).to.have.members(
            Object.keys(STATES).filter(id => appliesTo(id, { basis: 'base', model: 'new' }) && !STATES[id].advice),
        );
        for (const [id, value] of Object.entries(values)) {
            if (value !== null) {
                expect(typeof value, id).to.equal(STATES[id].type);
            }
        }
        expect(values['info.model']).to.equal('new');
        expect(values['price.current']).to.equal(newSummary.price.current.value);
        expect(values['co2.current']).to.equal(newSummary.co2.current.value);
        expect(values['forecast.issuedAt']).to.equal(newSummary.source.price.issued_at);
        expect(values['forecast.stale']).to.equal(false);
        expect(values['co2.stale']).to.equal(false);
        // No notice and no rough stretch in this response: empty, not absent.
        expect(values['forecast.notice']).to.equal(null);
        expect(values['forecast.limitedFrom']).to.equal(null);
        expect(values['forecast.attribution']).to.equal(newSummary.source.price.day_ahead.attribution);
    });

    it('reports an outdated forecast and where it turns into a rough level', () => {
        const source = {
            ...newSummary.source,
            price: {
                ...newSummary.source.price,
                stale: true,
                notice: 'The forecast is 31 hours old.',
                limited_from: '2026-12-29T23:00:00.000Z',
            },
            co2: { ...newSummary.source.co2, stale: true },
        };
        const values = extractValues({ ...newSummary, source }, newPrices, { basis: 'base' }, 'new');
        expect(values['forecast.stale']).to.equal(true);
        expect(values['forecast.notice']).to.equal('The forecast is 31 hours old.');
        expect(values['forecast.limitedFrom']).to.equal('2026-12-29T23:00:00.000Z');
        expect(values['co2.stale']).to.equal(true);
    });

    it('keeps its states that come from the summary when the series request failed', () => {
        const values = extractValues(newSummary, undefined, { basis: 'base' }, 'new');
        expect(values).to.not.have.property('forecast.json');
        expect(values['forecast.stale']).to.equal(false);
        expect(values['forecast.attribution']).to.be.a('string');
    });

    it('carries the 80 % range on the slots that have one, and only there', () => {
        const values = extractValues(newSummary, newPrices, { basis: 'base' }, 'new');
        const series = JSON.parse(values['forecast.json']);
        expect(series).to.have.length(newPrices.entries.length);
        const ranged = newPrices.entries.filter(e => typeof e.value_low === 'number');
        expect(ranged.length).to.be.greaterThan(0).and.lessThan(series.length);
        expect(series.filter(slot => 'value_low' in slot)).to.have.length(ranged.length);
        for (const slot of series) {
            if ('value_low' in slot) {
                expect(slot).to.have.all.keys('start', 'end', 'value', 'source', 'value_low', 'value_high');
                expect(slot.source).to.equal('forecast');
                expect(slot.value_low).to.be.at.most(slot.value);
                expect(slot.value_high).to.be.at.least(slot.value);
            } else {
                expect(slot).to.have.all.keys('start', 'end', 'value', 'source');
            }
        }
        // The series of the current model has no range and keeps its shape.
        for (const slot of JSON.parse(extractValues(summary, prices)['forecast.json'])) {
            expect(slot).to.not.have.property('value_low');
        }
    });

    it('lists the mean error by days ahead and says while it is still preliminary', () => {
        const values = extractValues(newSummary, newPrices, { basis: 'base' }, 'new');
        const byDay = JSON.parse(values['quality.byDay']);
        expect(byDay.ready).to.equal(newSummary.accuracy_by_day.ready);
        expect(byDay.unit).to.equal('EUR/kWh');
        expect(byDay.days.map(d => d.day)).to.deep.equal(newSummary.accuracy_by_day.days.map(d => d.day));
        expect(byDay.days[0]).to.have.all.keys(
            'day',
            'meanAbsError',
            'lastWeekMeanAbsError',
            'correlation',
            'samples',
            'roughLevelOnly',
        );
        expect(byDay.days[0].meanAbsError).to.equal(newSummary.accuracy_by_day.days[0].mean_abs_error);

        const without = { ...newSummary, accuracy_by_day: { available: false, days: [] } };
        expect(extractValues(without, newPrices, { basis: 'base' }, 'new')['quality.byDay']).to.equal(null);
    });

    it('moves the range along with the price when the own tariff is applied', () => {
        const factor = 1.19;
        const surcharge = 0.2;
        const converted = applyFormula(newSummary, newPrices, factor, surcharge).prices;
        const index = newPrices.entries.findIndex(e => typeof e.value_low === 'number');
        const before = newPrices.entries[index];
        const after = converted.entries[index];
        expect(after.value_low).to.be.closeTo(before.value_low * factor + surcharge, 1e-6);
        expect(after.value_high).to.be.closeTo(before.value_high * factor + surcharge, 1e-6);
        expect(after.value_low).to.be.at.most(after.value);
        expect(after.value_high).to.be.at.least(after.value);
        // A published price has no range before and none after.
        expect(converted.entries[0].value_low).to.equal(null);
        expect(newPrices.entries[index].value_low).to.equal(before.value_low);
    });
});
