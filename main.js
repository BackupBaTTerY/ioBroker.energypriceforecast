'use strict';

const utils = require('@iobroker/adapter-core');
const { ApiError, REJECTED_API_KEY_STATES, fetchSummary, fetchPrices } = require('./lib/api');
const { CHANNELS, STATES, appliesTo, extractValues, resolveUnit, unitsFrom } = require('./lib/states');
const { resolveRetailSettings, applyFormula } = require('./lib/retail');
const { liveValues, spikeHintOffered } = require('./lib/live');
const { updatePlan, planStatus, serializePlan, parsePlan } = require('./lib/plan');
const { blockContaining, floorQuarter, untilNextQuarter, isTimeZone } = require('./lib/time');
const { version } = require('./package.json');

const HORIZON_OPTIONS = [24, 48, 72, 120];
const DEFAULT_HORIZON_HOURS = 48;
const DEFAULT_WINDOW_HOURS = 4;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 120;
const DEFAULT_INTERVAL_MINUTES = 30;
// Spread the installations over the minute instead of letting every one of
// them poll at the same second after a restart wave.
const MAX_JITTER_MS = 60_000;
// The clock-dependent states are refreshed just after every quarter hour,
// from the last response and without a request.
const TICK_DELAY_MS = 1_500;
const MAX_PLAN_HOURS = 24;
const MIN_PLAN_BLOCK_HOURS = 2;
const MAX_PLAN_BLOCK_HOURS = 120;
const DEFAULT_PLAN_BLOCK_HOURS = 24;
const PLAN_JSON_ID = 'plan.cheapestHours.json';

/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 */
function clampInt(value, min, max, fallback) {
    const number = Math.round(Number(value));
    if (!Number.isFinite(number)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, number));
}

class EnergyPriceForecast extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    constructor(options = {}) {
        super({ ...options, name: 'energypriceforecast' });
        this.pollTimer = null;
        this.tickTimer = null;
        /** unit last written per state */
        this.writtenUnits = {};
        this.lastApiKeyState = null;
        /** the last poll's responses, with the user's formula applied */
        this.last = { summary: undefined, prices: undefined };
        /** the cheapest-hours plan of the running block */
        this.plan = null;
        this.planWarned = false;
        /** whether the spike states exist; undefined until the first series arrived */
        this.spikeStates = undefined;
        this.on('ready', this.onReady.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        await this.setState('info.connection', false, true);

        const market = String(this.config.market || '').toUpperCase();
        if (!market) {
            this.log.error('No market selected. Please choose one in the instance settings.');
            return;
        }
        const horizonHours = Number(this.config.horizonHours);
        const retail = resolveRetailSettings(market, this.config);
        if (retail.problem) {
            this.log.warn(retail.problem);
        }
        const planCount = clampInt(this.config.cheapestHoursCount, 0, MAX_PLAN_HOURS, 0);
        this.settings = {
            market,
            horizonHours: HORIZON_OPTIONS.includes(horizonHours) ? horizonHours : DEFAULT_HORIZON_HOURS,
            windowHours: clampInt(this.config.windowHours, 1, 24, DEFAULT_WINDOW_HOURS),
            hourlyBilling: this.config.billingInterval === 'hour',
            plan:
                planCount > 0
                    ? {
                          count: planCount,
                          blockHours: clampInt(
                              this.config.cheapestHoursBlockHours,
                              MIN_PLAN_BLOCK_HOURS,
                              MAX_PLAN_BLOCK_HOURS,
                              DEFAULT_PLAN_BLOCK_HOURS,
                          ),
                          startHour: clampInt(this.config.cheapestHoursStartHour, 0, 23, 0),
                      }
                    : null,
            retail,
            // Decrypted by js-controller, see encryptedNative in io-package.json.
            apiKey: String(this.config.apiKey || '').trim(),
            userAgent: `ioBroker.energypriceforecast/${version}`,
        };
        this.intervalMs =
            clampInt(
                this.config.intervalMinutes,
                MIN_INTERVAL_MINUTES,
                MAX_INTERVAL_MINUTES,
                DEFAULT_INTERVAL_MINUTES,
            ) * 60_000;

        await this.createObjects();
        if (this.settings.plan) {
            // A plan is kept for its whole block, across restarts too.
            this.plan = parsePlan((await this.getStateAsync(PLAN_JSON_ID))?.val);
        }
        await this.poll();
        this.scheduleTick();
    }

    /**
     * What makes a stored plan stale when it changes: the plan's own
     * settings and everything the prices it was picked from depend on.
     */
    planKey() {
        const { market, plan, retail, hourlyBilling } = this.settings;
        return [
            market,
            plan.count,
            plan.blockHours,
            plan.startHour,
            hourlyBilling ? 'hour' : 'quarter',
            retail.basis,
            retail.postalCode ?? '',
            retail.factor ?? '',
            retail.surcharge ?? '',
        ].join('|');
    }

    async createObjects() {
        for (const [id, name] of Object.entries(CHANNELS)) {
            await this.extendObjectAsync(id, { type: 'channel', common: { name }, native: {} });
        }
        for (const [id, state] of Object.entries(STATES)) {
            if (state.spike) {
                // Whether the API offers the hint for this market is only
                // known from its response, see syncSpikeObjects.
                continue;
            }
            if (!appliesTo(id, { basis: this.settings.retail.basis, plan: !!this.settings.plan })) {
                // Left over from other settings; an empty state would only
                // suggest a value that is never coming.
                await this.delObjectAsync(id).catch(() => undefined);
                continue;
            }
            await this.createStateObject(id);
        }
    }

    /**
     * @param {string} id state id below the instance
     */
    async createStateObject(id) {
        const state = STATES[id];
        await this.extendObjectAsync(id, {
            type: 'state',
            common: {
                name: state.name,
                type: state.type,
                role: state.role,
                read: true,
                write: false,
            },
            native: {},
        });
    }

    /**
     * The spike states exist only where the API offers the hint - a handful
     * of markets. They are created when a series first carries it and
     * removed when one says it is not available, e.g. after a market change.
     *
     * @param {any} prices /iobroker/prices response
     */
    async syncSpikeObjects(prices) {
        const offered = spikeHintOffered(prices);
        if (offered === this.spikeStates) {
            return;
        }
        this.spikeStates = offered;
        for (const [id, state] of Object.entries(STATES)) {
            if (!state.spike) {
                continue;
            }
            if (offered) {
                await this.createStateObject(id);
            } else {
                await this.delObjectAsync(id).catch(() => undefined);
            }
        }
    }

    async poll() {
        this.pollTimer = null;
        try {
            let summary = await fetchSummary(this.settings);
            let prices;
            try {
                prices = await fetchPrices(this.settings);
            } catch (error) {
                // The summary alone still drives every automation state; the
                // series keeps its previous value until the next poll.
                this.log.warn(`Price series not updated: ${error.message}`);
            }
            await this.checkApiKey(summary.meta?.api_key_state);
            const { retail } = this.settings;
            if (retail.basis === 'formula') {
                ({ summary, prices } = applyFormula(summary, prices, retail.factor, retail.surcharge));
            }
            // A failed series request keeps the last series: it still covers
            // the present, which is all the quarter-hour refresh needs.
            this.last = { summary, prices: prices || this.last.prices };
            if (prices) {
                await this.syncSpikeObjects(prices);
            }
            this.warnAboutPlanBlock(summary.meta?.used_horizon_hours);
            await this.writeValues({
                ...extractValues(summary, prices, retail),
                ...this.valuesForNow(Date.now()),
            });
            await this.setState('info.connection', true, true);
        } catch (error) {
            const reason = error instanceof ApiError ? error.message : `Unexpected error: ${error.stack || error}`;
            this.log.warn(`Update failed, keeping the last values: ${reason}`);
            await this.setState('info.connection', false, true);
        } finally {
            this.pollTimer = this.setTimeout(() => this.poll(), this.intervalMs + Math.random() * MAX_JITTER_MS);
        }
    }

    /**
     * A rejected key still gets public data, so the adapter keeps running -
     * but the user has to hear about it once, not on every poll.
     *
     * @param {string|undefined} apiKeyState
     */
    async checkApiKey(apiKeyState) {
        if (apiKeyState === this.lastApiKeyState) {
            return;
        }
        this.lastApiKeyState = apiKeyState;
        if (this.settings.apiKey && REJECTED_API_KEY_STATES.has(String(apiKeyState))) {
            this.log.error(
                `The API key was not accepted (state: ${apiKeyState}). Continuing with public access and its 48 h horizon.`,
            );
        } else if (apiKeyState === 'lookup_failed') {
            this.log.info('The API could not check the key this time and served public access instead.');
        }
    }

    /**
     * A plan block longer than the served horizon can never be priced end
     * to end, so it would stay without a plan. Said once, not on every poll.
     *
     * @param {unknown} usedHorizonHours
     */
    warnAboutPlanBlock(usedHorizonHours) {
        const { plan } = this.settings;
        if (!plan || this.planWarned || typeof usedHorizonHours !== 'number') {
            return;
        }
        if (plan.blockHours > usedHorizonHours) {
            this.planWarned = true;
            this.log.warn(
                `The cheapest-hours plan covers blocks of ${plan.blockHours} h, but the API serves ${usedHorizonHours} h of prices. A plan needs prices for its whole block; choose a shorter block or a longer horizon.`,
            );
        }
    }

    /**
     * The clock-dependent states at `nowMs`, from the last poll's responses.
     *
     * @param {number} nowMs
     * @returns {Record<string, any>}
     */
    valuesForNow(nowMs) {
        const { summary, prices } = this.last;
        if (!summary) {
            return {};
        }
        const values = liveValues(summary, prices, nowMs);
        const { plan } = this.settings;
        if (plan && prices) {
            // Blocks follow the market's clock, not the host's: many hosts
            // run on UTC.
            const timeZone = isTimeZone(summary.timezone)
                ? summary.timezone
                : Intl.DateTimeFormat().resolvedOptions().timeZone;
            const block = blockContaining(nowMs, plan.startHour, plan.blockHours, timeZone);
            this.plan = updatePlan(this.plan, {
                key: this.planKey(),
                entries: prices.entries,
                count: plan.count,
                blockStart: block.start,
                blockEnd: block.end,
                // The running quarter hour counts as still on offer.
                nowMs: floorQuarter(nowMs),
            });
            const status = planStatus(this.plan, nowMs);
            values['plan.cheapestHours.active'] = status.active;
            values['plan.cheapestHours.nextStart'] = status.nextStart;
            values['plan.cheapestHours.average'] = status.average;
            values['plan.cheapestHours.savingPercent'] = status.savingPercent;
            values['plan.cheapestHours.settled'] = status.settled;
            values[PLAN_JSON_ID] = serializePlan(this.plan);
        }
        return values;
    }

    scheduleTick() {
        this.tickTimer = this.setTimeout(() => this.tick(), untilNextQuarter(Date.now()) + TICK_DELAY_MS);
    }

    async tick() {
        this.tickTimer = null;
        try {
            await this.writeValues(this.valuesForNow(Date.now()));
        } catch (error) {
            this.log.warn(`Quarter-hour refresh failed: ${error.stack || error}`);
        } finally {
            this.scheduleTick();
        }
    }

    /**
     * @param {Record<string, any>} values state id below the instance -> value
     */
    async writeValues(values) {
        const units = unitsFrom(this.last.summary || {});
        for (const [id, value] of Object.entries(values)) {
            const unit = resolveUnit(STATES[id].unit, units);
            if (unit !== this.writtenUnits[id]) {
                await this.extendObjectAsync(id, { common: { unit } });
                this.writtenUnits[id] = unit;
            }
            await this.setStateChangedAsync(id, value, true);
        }
    }

    /**
     * @param {() => void} callback
     */
    onUnload(callback) {
        try {
            if (this.pollTimer) {
                this.clearTimeout(this.pollTimer);
            }
            if (this.tickTimer) {
                this.clearTimeout(this.tickTimer);
            }
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    /**
     * @param {Partial<utils.AdapterOptions>} [options]
     */
    module.exports = options => new EnergyPriceForecast(options);
} else {
    new EnergyPriceForecast();
}
