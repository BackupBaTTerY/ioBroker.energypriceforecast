'use strict';

const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const { tests } = require('@iobroker/testing');

/**
 * Writes the instance's objects with their state values in the format of the
 * admin's object export, which the ioBroker repository review asks for as
 * "energypriceforecast.0.json". Set OBJECT_DUMP_FILE to produce it.
 *
 * @param {any} harness the integration test harness
 * @param {string} file where to write the dump
 */
async function writeObjectDump(harness, file) {
    const prefix = 'energypriceforecast.0';
    const list = await harness.objects.getObjectListAsync({ startkey: prefix, endkey: `${prefix}.香` });
    const dump = {};
    for (const { id, value } of list.rows) {
        if (id !== prefix && !id.startsWith(`${prefix}.`)) {
            continue;
        }
        const entry = { ...value };
        if (value.type === 'state') {
            const state = await harness.states.getStateAsync(id);
            if (state) {
                Object.assign(entry, { val: state.val, ack: state.ack, ts: state.ts, q: state.q, lc: state.lc });
                if (state.from) {
                    entry.from = state.from;
                }
            }
        }
        dump[id] = entry;
    }
    fs.writeFileSync(file, `${JSON.stringify(dump, null, 2)}\n`);
}

// Starts the adapter in a throwaway js-controller and lets it poll the real
// API once, so this needs network access.
tests.integration(path.join(__dirname, '..'), {
    // The dev build of js-controller requires a newer Node than the adapter
    // supports; test against the released one users actually run.
    controllerVersion: 'latest',

    defineAdditionalTests({ suite }) {
        suite('first poll against the live API', getHarness => {
            it('fills the price and CO2 states for DE', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('energypriceforecast', {
                    native: { market: 'DE', horizonHours: 48, windowHours: 4, intervalMinutes: 30 },
                });
                await harness.startAdapterAndWait();
                await new Promise(resolve => setTimeout(resolve, 15_000));

                const connection = await harness.states.getStateAsync('energypriceforecast.0.info.connection');
                expect(connection && connection.val).to.equal(true);
                const price = await harness.states.getStateAsync('energypriceforecast.0.price.current');
                expect(price && price.val).to.be.a('number');
                const series = await harness.states.getStateAsync('energypriceforecast.0.forecast.json');
                expect(JSON.parse(String(series && series.val))).to.be.an('array').that.is.not.empty;
                const unit = await harness.objects.getObjectAsync('energypriceforecast.0.price.current');
                expect(unit && unit.common.unit).to.equal('EUR/kWh');

                const co2 = await harness.states.getStateAsync('energypriceforecast.0.co2.json');
                expect(JSON.parse(String(co2 && co2.val))).to.be.an('array').that.is.not.empty;
                const missing = await harness.states.getStateAsync('energypriceforecast.0.price.publishedMissing');
                expect(missing && missing.val).to.be.a('boolean');
                // DE is one of the markets with the spike hint. On most days
                // nothing is marked and the list is empty.
                const periods = await harness.states.getStateAsync('energypriceforecast.0.price.spikePeriods');
                expect(JSON.parse(String(periods && periods.val))).to.be.an('array');
                // The plan is off by default and then has no states at all.
                const plan = await harness.objects.getObjectAsync('energypriceforecast.0.plan.cheapestHours.json');
                expect(plan).to.not.be.ok;
            });
        });

        suite('cheapest-hours plan', getHarness => {
            it('picks hours inside the running day', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('energypriceforecast', {
                    native: {
                        market: 'DE',
                        horizonHours: 48,
                        windowHours: 4,
                        intervalMinutes: 30,
                        cheapestHoursCount: 6,
                        cheapestHoursBlockHours: 24,
                        cheapestHoursStartHour: 0,
                    },
                });
                await harness.startAdapterAndWait();
                await new Promise(resolve => setTimeout(resolve, 15_000));

                const json = await harness.states.getStateAsync('energypriceforecast.0.plan.cheapestHours.json');
                const plan = JSON.parse(String(json && json.val));
                // Late in the day fewer than six hours are left to pick from.
                expect(plan.hours).to.be.an('array').that.is.not.empty;
                expect(plan.hours.length).to.be.at.most(6);
                const blockHours = (Date.parse(plan.blockEnd) - Date.parse(plan.blockStart)) / 3_600_000;
                expect(blockHours).to.be.within(23, 25);
                for (const hour of plan.hours) {
                    expect(Date.parse(hour.start)).to.be.at.least(Date.parse(plan.blockStart));
                    expect(Date.parse(hour.end)).to.be.at.most(Date.parse(plan.blockEnd));
                }
                const average = await harness.states.getStateAsync('energypriceforecast.0.plan.cheapestHours.average');
                expect(average && average.val).to.be.a('number');
                const object = await harness.objects.getObjectAsync('energypriceforecast.0.plan.cheapestHours.average');
                expect(object && object.common.unit).to.equal('EUR/kWh');
                const active = await harness.states.getStateAsync('energypriceforecast.0.plan.cheapestHours.active');
                expect(active && active.val).to.be.a('boolean');
            });
        });

        suite('household price estimate', getHarness => {
            it('shows the retail price and the grid operator for a German postal code', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('energypriceforecast', {
                    native: {
                        market: 'DE',
                        horizonHours: 48,
                        windowHours: 4,
                        intervalMinutes: 30,
                        priceBasis: 'estimate',
                        postalCode: '10115',
                        // With the plan on, the object export for the
                        // repository review covers every state there is.
                        cheapestHoursCount: 6,
                    },
                });
                await harness.startAdapterAndWait();
                await new Promise(resolve => setTimeout(resolve, 15_000));

                const basis = await harness.states.getStateAsync('energypriceforecast.0.retail.basis');
                expect(basis && basis.val).to.equal('estimate');
                const gridArea = await harness.states.getStateAsync('energypriceforecast.0.retail.gridArea');
                // Normally "Stromnetz Berlin GmbH"; when the API's grid-operator
                // lookup is down it falls back to a regional estimate. Either
                // way the adapter must pass on a grid area.
                expect(String(gridArea && gridArea.val)).to.not.equal('');
                expect(gridArea && gridArea.val).to.be.a('string');
                const gridFee = await harness.objects.getObjectAsync('energypriceforecast.0.retail.gridFee');
                expect(gridFee && gridFee.common.unit).to.equal('ct/kWh');
                // A household price includes fees and VAT on top of the
                // exchange price, so it cannot be negative or tiny.
                const price = await harness.states.getStateAsync('energypriceforecast.0.price.current');
                expect(price && price.val).to.be.above(0.1);

                if (process.env.OBJECT_DUMP_FILE) {
                    await writeObjectDump(harness, process.env.OBJECT_DUMP_FILE);
                }
            });
        });

        suite('new forecast model', getHarness => {
            it('fills the states of the new model for DE', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('energypriceforecast', {
                    native: {
                        market: 'DE',
                        horizonHours: 48,
                        windowHours: 4,
                        intervalMinutes: 30,
                        forecastModel: 'new',
                    },
                });
                await harness.startAdapterAndWait();
                await new Promise(resolve => setTimeout(resolve, 15_000));

                const state = id => harness.states.getStateAsync(`energypriceforecast.0.${id}`);
                const connection = await state('info.connection');
                expect(connection && connection.val).to.equal(true);
                const model = await state('info.model');
                expect(model && model.val).to.equal('new');
                const price = await state('price.current');
                expect(price && price.val).to.be.a('number');
                const series = JSON.parse(String((await state('forecast.json')).val));
                expect(series).to.be.an('array').that.is.not.empty;
                // Without a key the horizon is 48 hours, as with the current model.
                const horizon = await state('info.usedHorizonHours');
                expect(horizon && horizon.val).to.equal(48);

                expect(Date.parse(String((await state('forecast.issuedAt')).val))).to.be.a('number').that.is.not.NaN;
                expect((await state('forecast.stale')).val).to.be.a('boolean');
                expect((await state('co2.stale')).val).to.be.a('boolean');
                // The source of the published prices must reach the user.
                expect(String((await state('forecast.attribution')).val)).to.not.equal('');
                const byDay = JSON.parse(String((await state('quality.byDay')).val));
                expect(byDay.ready).to.be.a('boolean');
                expect(byDay.days).to.be.an('array').that.is.not.empty;
                expect(byDay.days[0].meanAbsError).to.be.a('number');

                // "Charge or wait": the API serves its table, so there is an
                // advice and a window of the set length to go with it.
                const advice = await state('chargeOrWait.advice');
                expect(advice && advice.val).to.be.oneOf(['charge_soon', 'wait']);
                expect((await state('chargeOrWait.wait')).val).to.equal(advice.val === 'wait');
                const start = Date.parse(String((await state('chargeOrWait.start')).val));
                const end = Date.parse(String((await state('chargeOrWait.end')).val));
                expect(end - start).to.equal(4 * 3_600_000);
                expect((await state('chargeOrWait.active')).val).to.be.a('boolean');
                const kept = JSON.parse(String((await state('chargeOrWait.json')).val));
                expect(kept.advice.advice).to.equal(advice.val);
                expect(kept.advice.window.known).to.be.a('boolean');
            });
        });

        suite('a market of the new model only', getHarness => {
            it('fills the price states for EE with the new model', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('energypriceforecast', {
                    native: {
                        market: 'EE',
                        horizonHours: 48,
                        windowHours: 4,
                        intervalMinutes: 30,
                        forecastModel: 'new',
                    },
                });
                await harness.startAdapterAndWait();
                await new Promise(resolve => setTimeout(resolve, 15_000));

                const state = id => harness.states.getStateAsync(`energypriceforecast.0.${id}`);
                expect((await state('info.connection')).val).to.equal(true);
                expect((await state('info.model')).val).to.equal('new');
                expect((await state('price.current')).val).to.be.a('number');
                const unit = await harness.objects.getObjectAsync('energypriceforecast.0.price.current');
                expect(unit && unit.common.unit).to.equal('EUR/kWh');
                const series = JSON.parse(String((await state('forecast.json')).val));
                expect(series).to.be.an('array').that.is.not.empty;
            });
        });

        suite('a market of the new model only, with the current model', getHarness => {
            it('asks for nothing and stays disconnected', async function () {
                this.timeout(60_000);
                const harness = getHarness();
                await harness.changeAdapterConfig('energypriceforecast', {
                    native: { market: 'EE', horizonHours: 48, windowHours: 4, intervalMinutes: 30 },
                });
                await harness.startAdapterAndWait();
                await new Promise(resolve => setTimeout(resolve, 8_000));

                const connection = await harness.states.getStateAsync('energypriceforecast.0.info.connection');
                expect(connection && connection.val).to.equal(false);
            });
        });
    },
});
