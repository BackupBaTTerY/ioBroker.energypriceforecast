'use strict';

const { expect } = require('chai');
const { beforeEach, afterEach } = require('mocha');
const { fetchSummary, fetchPrices } = require('../../lib/api');

const BASE = { market: 'DE', horizonHours: 48, windowHours: 4, retail: { basis: 'base' }, userAgent: 'test' };

describe('API requests', () => {
    const realFetch = global.fetch;
    let requested;

    beforeEach(() => {
        requested = [];
        global.fetch = async url => {
            requested.push(new URL(String(url)));
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
    });
    afterEach(() => {
        global.fetch = realFetch;
    });

    const params = () => Object.fromEntries(requested[0].searchParams);

    it('asks the summary for the series, which carries the CO2 slots', async () => {
        await fetchSummary(BASE);
        expect(requested[0].pathname).to.equal('/api/v1/iobroker/summary');
        expect(params()).to.deep.equal({
            country: 'de',
            hours: '48',
            summary_hours: '48',
            window_hours: '4',
            include_series: 'true',
        });
    });

    it('asks for quarter-hour prices unless the tariff bills by the hour', async () => {
        await fetchPrices(BASE);
        expect(params()).to.deep.equal({ country: 'de', hours: '48', mode: 'mixed', resolution: '15m' });
    });

    it('asks both endpoints for whole hours for a tariff that bills by the hour', async () => {
        await fetchSummary({ ...BASE, hourlyBilling: true });
        await fetchPrices({ ...BASE, hourlyBilling: true });
        expect(requested[0].searchParams.get('resolution')).to.equal('hourly');
        expect(requested[1].searchParams.get('resolution')).to.equal('hourly');
    });

    it('adds the household price estimate to both requests', async () => {
        const estimate = { ...BASE, retail: { basis: 'estimate', postalCode: '10115' } };
        await fetchSummary(estimate);
        await fetchPrices(estimate);
        for (const url of requested) {
            expect(url.searchParams.get('price_mode')).to.equal('retail');
            expect(url.searchParams.get('plz')).to.equal('10115');
        }
    });
});
