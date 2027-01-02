'use strict';

const utils = require('@iobroker/adapter-core');
const {
    ApiError,
    MODELS,
    DEFAULT_MODEL,
    NEW_MODEL_ONLY_MARKETS,
    REJECTED_API_KEY_STATES,
    fetchSummary,
    fetchPrices,
} = require('./lib/api');
const { CHANNELS, STATES, appliesTo, extractValues, resolveUnit, unitsFrom } = require('./lib/states');
const { resolveRetailSettings, applyFormula } = require('./lib/retail');
const { liveValues, spikeHintOffered } = require('./lib/live');
const { updatePlan, planStatus, serializePlan, parsePlan } = require('./lib/plan');
const {
    FRESH_STATE,
    Slots,
    usableTable,
    advise,
    exchangePriceFactor,
    adviceValues,
    serializeAdvice,
    parseState,
} = require('./lib/chargeOrWait');
const { UNIT_FACTORS, parseOwnPrices, mergeOwnPrices, checkOwnPrices, bestWindow } = require('./lib/ownPrices');
const { blockContaining, floorQuarter, untilNextQuarter, isTimeZone } = require('./lib/time');
const { version } = require('./package.json');

const HORIZON_OPTIONS = [24, 48, 72, 120, 168, 240];
// The current model ends after five days; only the new one reaches further.
const MAX_CURRENT_MODEL_HORIZON_HOURS = 120;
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
// "Charge or wait", only with the new forecast model. The limits are those
// of the Home Assistant integration.
const ADVICE_JSON_ID = 'chargeOrWait.json';
const MAX_CHARGE_ENERGY_KWH = 200;
const MIN_MAX_WAIT_DAYS = 2;
const MAX_MAX_WAIT_DAYS = 9;
const DEFAULT_MAX_WAIT_DAYS = 5;
// The own price source may be two states (today and tomorrow) written right
// after each other; both are read once things have settled.
const OWN_PRICES_DELAY_MS = 2_000;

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
        /** the new model's last "not released" or "market not served", said once */
        this.lastModelProblem = null;
        this.staleNoted = false;
        /** the last poll's responses, with the user's formula applied */
        this.last = { summary: undefined, prices: undefined };
        /** the same responses as the API sent them, to mix the own prices into */
        this.raw = { summary: undefined, prices: undefined };
        /** the user's own day-ahead prices, [] while there are none */
        this.ownSlots = [];
        this.ownTimer = null;
        /** the last problem with the own price source, said once */
        this.ownProblem = null;
        this.ownOffsetNoted = false;
        /** the cheapest window last shown, when it is picked here */
        this.ownWindow = null;
        /** the cheapest-hours plan of the running block */
        this.plan = null;
        this.planWarned = false;
        /** what "charge or wait" has to remember between updates */
        this.adviceState = FRESH_STATE;
        this.adviceMissingNoted = false;
        /** whether the spike states exist; undefined until the first series arrived */
        this.spikeStates = undefined;
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    async onReady() {
        await this.setState('info.connection', false, true);

        const market = String(this.config.market || '').toUpperCase();
        if (!market) {
            this.log.error('No market selected. Please choose one in the instance settings.');
            return;
        }
        const model = MODELS.includes(this.config.forecastModel) ? this.config.forecastModel : DEFAULT_MODEL;
        if (model !== 'new' && NEW_MODEL_ONLY_MARKETS.includes(market)) {
            // The adapter never switches models on its own, so it asks for
            // nothing here instead of asking the new model unannounced.
            this.log.error(
                `${market} is only available with the new forecast model. Please choose the new model in the instance settings.`,
            );
            return;
        }
        const configuredHorizon = Number(this.config.horizonHours);
        let horizonHours = HORIZON_OPTIONS.includes(configuredHorizon) ? configuredHorizon : DEFAULT_HORIZON_HOURS;
        if (model !== 'new' && horizonHours > MAX_CURRENT_MODEL_HORIZON_HOURS) {
            this.log.info(
                `The current forecast model reaches ${MAX_CURRENT_MODEL_HORIZON_HOURS} h, so that is asked for instead of ${horizonHours} h. Longer horizons need the new model.`,
            );
            horizonHours = MAX_CURRENT_MODEL_HORIZON_HOURS;
        }
        const retail = resolveRetailSettings(market, this.config);
        if (retail.problem) {
            this.log.warn(retail.problem);
        }
        const planCount = clampInt(this.config.cheapestHoursCount, 0, MAX_PLAN_HOURS, 0);
        const chargeEnergy = Number(this.config.chargeEnergyKwh);
        this.settings = {
            market,
            model,
            horizonHours,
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
            charge: {
                // 0 = not set: the saving is then only shown per kWh.
                energyKwh:
                    Number.isFinite(chargeEnergy) && chargeEnergy > 0
                        ? Math.min(chargeEnergy, MAX_CHARGE_ENERGY_KWH)
                        : 0,
                maxWaitDays: clampInt(
                    this.config.maxWaitDays,
                    MIN_MAX_WAIT_DAYS,
                    MAX_MAX_WAIT_DAYS,
                    DEFAULT_MAX_WAIT_DAYS,
                ),
            },
            retail,
            own: this.ownPriceSettings(retail),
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
        if (this.settings.own) {
            // A window that is running outlasts a restart.
            const [start, end, average] = await Promise.all(
                ['start', 'end', 'average'].map(key => this.getStateAsync(`price.bestWindow.${key}`)),
            );
            this.ownWindow = { start: start?.val, end: end?.val, average_value: average?.val };
            for (const id of this.settings.own.ids) {
                await this.subscribeForeignStatesAsync(id);
            }
        }
        if (this.settings.plan) {
            // A plan is kept for its whole block, across restarts too.
            this.plan = parsePlan((await this.getStateAsync(PLAN_JSON_ID))?.val);
        }
        if (model === 'new') {
            // A wait that has begun and an advice to charge outlast a restart.
            this.adviceState = parseState((await this.getStateAsync(ADVICE_JSON_ID))?.val, this.adviceKey());
        }
        await this.poll();
        this.scheduleTick();
    }

    /**
     * @param {{basis: string}} retail the price basis in use
     * @returns {{ids: string[], unit: string}|null} null without a usable own price source
     */
    ownPriceSettings(retail) {
        const ids = [this.config.ownPriceSource, this.config.ownPriceSourceTomorrow]
            .map(id => String(id || '').trim())
            .filter((id, index, all) => id && all.indexOf(id) === index);
        if (!ids.length) {
            return null;
        }
        if (ids.some(id => id.startsWith(`${this.namespace}.`))) {
            this.log.warn('The own price source must not be a state of this instance. It is not used.');
            return null;
        }
        if (retail.basis === 'estimate') {
            // The estimate arrives ready-made; which part of it is the
            // exchange price is not known here.
            this.log.warn(
                'The own price source cannot be combined with the household price estimate and is not used. Choose the wholesale price or your own tariff.',
            );
            return null;
        }
        const unit = String(this.config.ownPriceUnit);
        return { ids, unit: unit in UNIT_FACTORS ? unit : 'main' };
    }

    /**
     * What makes a stored plan stale when it changes: the plan's own
     * settings and everything the prices it was picked from depend on.
     */
    planKey() {
        const { market, model, plan, retail, hourlyBilling } = this.settings;
        return [
            // Only said for the new model, so the plans of instances that
            // stay on the current one survive the update.
            ...(model === 'new' ? ['new'] : []),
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

    /**
     * What makes the remembered advice stale when it changes: the settings
     * of "charge or wait" and everything its prices depend on.
     */
    adviceKey() {
        const { market, windowHours, charge, retail, hourlyBilling } = this.settings;
        return [
            market,
            windowHours,
            charge.maxWaitDays,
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
            const { retail, plan, model, charge } = this.settings;
            if (!appliesTo(id, { basis: retail.basis, plan: !!plan, model, energy: charge.energyKwh > 0 })) {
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
            const summary = await fetchSummary(this.settings);
            let prices;
            try {
                prices = await fetchPrices(this.settings);
            } catch (error) {
                // The summary alone still drives every automation state; the
                // series keeps its previous value until the next poll.
                this.log.warn(`Price series not updated: ${error.message}`);
            }
            await this.checkApiKey(summary.meta?.api_key_state);
            this.lastModelProblem = null;
            this.noteStale(summary.source?.price);
            // A failed series request keeps the last series: it still covers
            // the present, which is all the quarter-hour refresh needs.
            this.raw = { summary, prices: prices || this.raw.prices };
            await this.readOwnPrices();
            this.applySettings();
            if (prices) {
                await this.syncSpikeObjects(prices);
            }
            this.warnAboutPlanBlock(summary.meta?.used_horizon_hours);
            await this.writeAll(!!prices);
            await this.setState('info.connection', true, true);
        } catch (error) {
            if (error instanceof ApiError && error.modelProblem) {
                // Lasts until a setting or the API changes: said once, not
                // on every poll. The current model is not asked instead.
                if (error.message !== this.lastModelProblem) {
                    this.lastModelProblem = error.message;
                    this.log.error(`${error.message} Until then the states keep their last values.`);
                } else {
                    this.log.debug(error.message);
                }
            } else {
                const reason = error instanceof ApiError ? error.message : `Unexpected error: ${error.stack || error}`;
                this.log.warn(`Update failed, keeping the last values: ${reason}`);
            }
            await this.setState('info.connection', false, true);
        } finally {
            this.pollTimer = this.setTimeout(() => this.poll(), this.intervalMs + Math.random() * MAX_JITTER_MS);
        }
    }

    /**
     * The responses as the states show them: the own prices mixed in first,
     * then the user's formula over all of it.
     */
    applySettings() {
        const { retail } = this.settings;
        let { summary, prices } = this.raw;
        prices = mergeOwnPrices(prices, this.ownSlots);
        if (retail.basis === 'formula') {
            ({ summary, prices } = applyFormula(summary, prices, retail.factor, retail.surcharge));
        }
        this.last = { summary, prices };
    }

    /**
     * @param {boolean} withSeries whether the states of the price series are due as well
     */
    async writeAll(withSeries) {
        const { retail, model } = this.settings;
        const { summary, prices } = this.last;
        await this.writeValues({
            ...extractValues(summary, withSeries ? prices : undefined, retail, model),
            ...this.valuesForNow(Date.now()),
        });
    }

    /**
     * Reads the own price source and decides whether it can be used. A source
     * that cannot is left out entirely, so the forecast stands in its place.
     */
    async readOwnPrices() {
        const { own } = this.settings;
        if (!own) {
            return;
        }
        const slots = [];
        let problem = null;
        for (const id of own.ids) {
            let state;
            try {
                state = await this.getForeignStateAsync(id);
            } catch (error) {
                problem = `${id} could not be read: ${error.message}`;
                continue;
            }
            if (!state) {
                problem = `${id} does not exist or has no value yet.`;
                continue;
            }
            const found = parseOwnPrices(state.val, own.unit);
            if (found) {
                slots.push(...found);
            } else {
                problem = `${id} does not contain a price list. Expected is JSON like [{"start": "2027-01-02T00:00:00+01:00", "value": 0.105}].`;
            }
        }
        const unit = this.raw.summary?.price?.unit;
        const currency = typeof unit === 'string' ? unit.split('/')[0] : undefined;
        const check = checkOwnPrices(this.raw.prices, slots, currency);
        if (check.problem === 'published') {
            problem =
                'its prices differ from the published ones. It must be the bare exchange price of this market, without VAT and fees.';
        } else if (check.problem === 'level') {
            problem = `its prices are nowhere near the forecast. Check the unit in the settings; the currency must be ${currency}.`;
        }
        this.ownSlots = check.problem ? [] : slots;
        if (check.offset !== null && !this.ownOffsetNoted) {
            this.ownOffsetNoted = true;
            this.log.warn(
                `The own price source is ${check.offset.toFixed(3)} ${unit} above the forecast. That can be right. If it contains VAT or fees, use one without them and enter those as your own tariff.`,
            );
        }
        if (problem !== this.ownProblem) {
            this.ownProblem = problem;
            if (problem) {
                this.log.warn(`Own price source: ${problem}`);
            } else {
                this.log.info('The own price source can be used again.');
            }
        }
    }

    /**
     * New prices in the own source show up at once, not with the next poll.
     *
     * @param {string} id
     * @param {ioBroker.State|null|undefined} state
     */
    onStateChange(id, state) {
        if (!state || !this.settings?.own?.ids.includes(id) || this.ownTimer) {
            return;
        }
        this.ownTimer = this.setTimeout(async () => {
            this.ownTimer = null;
            try {
                if (this.raw.summary && this.raw.prices) {
                    await this.readOwnPrices();
                    this.applySettings();
                    await this.writeAll(true);
                }
            } catch (error) {
                this.log.warn(`Own price source not applied: ${error.stack || error}`);
            }
        }, OWN_PRICES_DELAY_MS);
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
     * The new model says when its forecast is older than it should be. The
     * values are still served and written; the log hears about it when that
     * begins and when it ends, forecast.stale carries it for scripts.
     *
     * @param {{stale?: boolean, age_hours?: number, notice?: string|null}|undefined} source source.price of the summary
     */
    noteStale(source) {
        const stale = source?.stale === true;
        if (stale === this.staleNoted) {
            return;
        }
        this.staleNoted = stale;
        if (stale) {
            const notice = source.notice ? ` ${source.notice}` : '';
            this.log.warn(`The price forecast is ${source.age_hours} h old and may be outdated.${notice}`);
        } else {
            this.log.info('The price forecast is up to date again.');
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
        const { prices } = this.last;
        let { summary } = this.last;
        if (!summary) {
            return {};
        }
        const values = {};
        if (this.ownSlots.length && prices) {
            // The API picked its window without these prices.
            this.ownWindow = bestWindow(
                new Slots(prices.entries),
                this.settings.windowHours,
                floorQuarter(nowMs),
                this.ownWindow,
            );
            summary = { ...summary, price: { ...summary.price, best_window: this.ownWindow } };
            values['price.bestWindow.start'] = this.ownWindow?.start ?? null;
            values['price.bestWindow.end'] = this.ownWindow?.end ?? null;
            values['price.bestWindow.average'] = this.ownWindow?.average_value ?? null;
        } else if (this.settings.own) {
            // Should the own prices arrive while this one is running, it stays.
            this.ownWindow = summary.price?.best_window ?? null;
        }
        Object.assign(values, liveValues(summary, prices, nowMs));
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
        if (this.settings.model === 'new' && prices) {
            Object.assign(values, this.chargeOrWait(summary, prices, nowMs));
        }
        return values;
    }

    /**
     * "Charge soon or wait" at `nowMs`, in the prices the states show. The
     * comparison is made here, where the tariff, the charging time and the
     * deadline are known; the API only says how often waiting paid off.
     *
     * @param {any} summary the last summary, with the user's formula applied
     * @param {any} prices the last price series, likewise
     * @param {number} nowMs
     * @returns {Record<string, any>}
     */
    chargeOrWait(summary, prices, nowMs) {
        const { windowHours, charge, retail } = this.settings;
        const table = usableTable(summary);
        const factor = exchangePriceFactor(retail, summary);
        let advice = null;
        if (table && factor) {
            // From the start of the running quarter hour, like the plan: the
            // windows then begin and end on the quarter, not at the second
            // the adapter happened to look.
            ({ advice, state: this.adviceState } = advise(new Slots(prices.entries), table, floorQuarter(nowMs), {
                windowHours,
                maxWaitDays: charge.maxWaitDays,
                factor,
                state: this.adviceState,
            }));
        }
        // Said once: the states stay empty until the API serves the figures.
        if (!table !== this.adviceMissingNoted) {
            this.adviceMissingNoted = !table;
            this.log.info(
                table
                    ? '"Charge or wait" has its figures from the API now.'
                    : 'The API does not serve the figures for "charge or wait" yet, so those states stay empty.',
            );
        }
        const values = adviceValues(advice, nowMs, charge.energyKwh);
        if (!(charge.energyKwh > 0)) {
            delete values['chargeOrWait.expectedSavingTotal'];
        }
        values[ADVICE_JSON_ID] = serializeAdvice(this.adviceKey(), this.adviceState, advice);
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
            if (this.ownTimer) {
                this.clearTimeout(this.ownTimer);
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
