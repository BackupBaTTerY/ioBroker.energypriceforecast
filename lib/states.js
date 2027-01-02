'use strict';

/**
 * The adapter's object tree and how each state is read from the API payload.
 *
 * Kept free of adapter calls so the mapping can be tested against a saved
 * API response (test/unit/states.test.js) without a running js-controller.
 *
 * `unit` is either a fixed string or "price"/"co2"/"component"/"currency",
 * which resolve to the unit the API reports - the price unit depends on the
 * market (EUR/kWh, DKK/kWh, NOK/kWh, ...) and the retail components come in ct
 * or øre per kWh, so neither can be written into the definition. "currency"
 * is the price unit without its "/kWh".
 *
 * The names, in all eleven admin languages, live in names.json, keyed by id.
 */

const { OWN_SOURCE } = require('./ownPrices');
const NAMES = require('./names.json');

const CHANNEL_IDS = [
    'price',
    'price.bestWindow',
    'co2',
    'co2.bestWindow',
    'combined',
    'combined.bestWindow',
    'forecast',
    'chargeOrWait',
    'plan',
    'plan.cheapestHours',
    'quality',
    'retail',
];

/**
 * @param {'number'|'string'|'boolean'} type
 * @param {string} role
 * @param {(summary: any, prices: any, retail: any, model: string) => any} read
 * @param {string} [unit]
 * @param {{fromPrices?: boolean, basis?: string, plan?: boolean, spike?: boolean, model?: string, advice?: boolean, energy?: boolean}} [options]
 *   fromPrices: read from the /prices response instead of the summary;
 *   basis: the state only exists while that price basis is in use; plan: the
 *   state belongs to the cheapest-hours plan, exists only while the plan is
 *   switched on, and is worked out by plan.js instead of read from a
 *   response; spike: the state belongs to the price spike hint, exists only
 *   where the API offers the hint, and is worked out by live.js; model: the
 *   state only exists while that forecast model is chosen; advice: the state
 *   belongs to "charge or wait" and is worked out by chargeOrWait.js;
 *   energy: the state only exists while the energy of one charge is set
 */
function def(type, role, read, unit, options = {}) {
    return {
        type,
        role,
        read,
        unit,
        fromPrices: !!options.fromPrices,
        basis: options.basis,
        plan: !!options.plan,
        spike: !!options.spike,
        model: options.model,
        advice: !!options.advice,
        energy: !!options.energy,
    };
}

/**
 * A state only the new forecast model fills.
 *
 * @param {'number'|'string'|'boolean'} type
 * @param {string} role
 * @param {(summary: any) => any} read
 */
function newModelDef(type, role, read) {
    return def(type, role, read, undefined, { model: 'new' });
}

/**
 * A state of "charge or wait", only with the new forecast model. Its value
 * comes from chargeOrWait.js.
 *
 * @param {'number'|'string'|'boolean'} type
 * @param {string} role
 * @param {string} [unit]
 * @param {{energy?: boolean}} [options]
 */
function adviceDef(type, role, unit, options = {}) {
    return def(type, role, () => undefined, unit, { model: 'new', advice: true, energy: options.energy });
}

/**
 * A state of the cheapest-hours plan. Its value comes from plan.js.
 *
 * @param {'number'|'string'|'boolean'} type
 * @param {string} role
 * @param {string} [unit]
 */
function planDef(type, role, unit) {
    return def(type, role, () => undefined, unit, { plan: true });
}

/**
 * The six states every best window has.
 *
 * @param {string} prefix
 * @param {string} unitKind
 * @param {(summary: any) => any} pick
 */
function windowStates(prefix, unitKind, pick) {
    return {
        [`${prefix}.start`]: def('string', 'date.start', s => pick(s)?.start),
        [`${prefix}.end`]: def('string', 'date.end', s => pick(s)?.end),
        [`${prefix}.average`]: def('number', 'value', s => pick(s)?.average_value, unitKind),
        [`${prefix}.active`]: def('boolean', 'indicator', s => pick(s)?.is_active_now ?? false),
        // The API reports no remaining time outside the window. 0 says the
        // same and keeps the state a number, as its type promises.
        [`${prefix}.remainingMinutes`]: def('number', 'value.interval', s => pick(s)?.remaining_minutes ?? 0, 'min'),
        [`${prefix}.status`]: def('string', 'text', s => pick(s)?.status),
    };
}

const DEFINITIONS = {
    'info.lastUpdate': def('string', 'date', s => s.generated_at),
    'info.apiKeyState': def('string', 'text', s => s.meta?.api_key_state),
    'info.plan': def('string', 'text', s => s.meta?.plan),
    'info.usedHorizonHours': def('number', 'value', s => s.meta?.used_horizon_hours, 'h'),
    'info.model': def('string', 'text', (_s, _p, _r, model) => model),

    'price.current': def('number', 'value', s => s.price?.current?.value, 'price'),
    'price.currentSource': def('string', 'text', s => s.price?.current?.source),
    // The clock-dependent states below are read here as the poll found them
    // and brought up to the minute by live.js.
    'price.publishedMissing': def('boolean', 'indicator', s => {
        const source = s.price?.current?.source;
        return typeof source === 'string' && source ? source === 'forecast' : undefined;
    }),
    'price.spikePossible': def('boolean', 'indicator', () => undefined, undefined, { spike: true }),
    'price.spikePeriods': def('string', 'json', () => undefined, undefined, { spike: true }),
    ...windowStates('price.bestWindow', 'price', s => s.price?.best_window),

    'co2.current': def('number', 'value', s => s.co2?.current?.value, 'co2'),
    ...windowStates('co2.bestWindow', 'co2', s => s.co2?.best_window),
    'co2.json': def('string', 'json', s =>
        Array.isArray(s.series?.co2) ? JSON.stringify(slimCo2(s.series.co2)) : undefined,
    ),
    'co2.stale': newModelDef('boolean', 'indicator.maintenance', s => s.source?.co2?.stale),

    'combined.scoreNow': def('number', 'value', s => s.combined?.score_now?.score, '%'),
    'combined.bestWindow.start': def('string', 'date.start', s => s.combined?.best_window_next_horizon?.start),
    'combined.bestWindow.end': def('string', 'date.end', s => s.combined?.best_window_next_horizon?.end),
    'combined.bestWindow.active': def('boolean', 'indicator', () => false),

    'plan.cheapestHours.active': planDef('boolean', 'indicator'),
    'plan.cheapestHours.nextStart': planDef('string', 'date.start'),
    'plan.cheapestHours.average': planDef('number', 'value', 'price'),
    'plan.cheapestHours.savingPercent': planDef('number', 'value', '%'),
    'plan.cheapestHours.settled': planDef('boolean', 'indicator'),
    'plan.cheapestHours.json': planDef('string', 'json'),

    'forecast.json': def('string', 'json', (_s, p) => JSON.stringify(slimEntries(p.entries)), undefined, {
        fromPrices: true,
    }),
    'forecast.lastDayAheadSlot': def(
        'string',
        'date',
        (_s, p) => lastEnd(p.entries, ['day_ahead', OWN_SOURCE]),
        undefined,
        {
            fromPrices: true,
        },
    ),
    'forecast.end': def('string', 'date.end', (_s, p) => lastEnd(p.entries), undefined, { fromPrices: true }),
    // Read from the summary, so they survive a failed series request.
    'forecast.issuedAt': newModelDef('string', 'date', s => s.source?.price?.issued_at),
    'forecast.stale': newModelDef('boolean', 'indicator.maintenance', s => s.source?.price?.stale),
    'forecast.notice': newModelDef('string', 'text', s => s.source?.price?.notice),
    'forecast.limitedFrom': newModelDef('string', 'date', s => s.source?.price?.limited_from),
    'forecast.attribution': newModelDef('string', 'text', s => s.source?.price?.day_ahead?.attribution),

    'chargeOrWait.advice': adviceDef('string', 'text'),
    'chargeOrWait.wait': adviceDef('boolean', 'indicator'),
    'chargeOrWait.active': adviceDef('boolean', 'indicator'),
    'chargeOrWait.start': adviceDef('string', 'date.start'),
    'chargeOrWait.end': adviceDef('string', 'date.end'),
    'chargeOrWait.reason': adviceDef('string', 'text'),
    'chargeOrWait.certaintyPercent': adviceDef('number', 'value', '%'),
    'chargeOrWait.expectedSaving': adviceDef('number', 'value', 'price'),
    'chargeOrWait.expectedSavingTotal': adviceDef('number', 'value', 'currency', { energy: true }),
    'chargeOrWait.waitUntilAtMost': adviceDef('string', 'date'),
    'chargeOrWait.json': adviceDef('string', 'json'),

    'quality.windowEvaluatedDays': def('number', 'value', s => s.forecast_quality?.price_window?.evaluated_days),
    'quality.windowExactHitDays': def('number', 'value', s => s.forecast_quality?.price_window?.exact_hit_days),
    'quality.windowWithinOneHourDays': def(
        'number',
        'value',
        s => s.forecast_quality?.price_window?.within_one_hour_days,
    ),
    'quality.windowMeanExtraCost': def(
        'number',
        'value',
        s => s.forecast_quality?.price_window?.mean_extra_cost,
        'price',
    ),
    'quality.hourlyMeanAbsError': def('number', 'value', s => s.hourly_accuracy?.mean_abs_error, 'price'),
    'quality.hourlyCorrelation': def('number', 'value', s => s.hourly_accuracy?.pearson_r),
    'quality.byDay': newModelDef('string', 'json', s => accuracyByDay(s.accuracy_by_day)),

    'retail.basis': def('string', 'text', (_s, _p, r) => r.basis),
    'retail.gridArea': def('string', 'text', s => s.assumptions?.netzgebiet_label, undefined, {
        basis: 'estimate',
    }),
    'retail.gridFee': def('number', 'value', s => s.assumptions?.grid_fee_ct_kwh, 'component', {
        basis: 'estimate',
    }),
    'retail.supplierMarkup': def('number', 'value', s => s.assumptions?.supplier_markup_ct_kwh, 'component', {
        basis: 'estimate',
    }),
    'retail.leviesAndTaxes': def('number', 'value', s => s.assumptions?.levies_and_taxes_excl_vat_ct_kwh, 'component', {
        basis: 'estimate',
    }),
    'retail.vatPercent': def('number', 'value', s => s.assumptions?.vat_percent, '%', { basis: 'estimate' }),
    'retail.factor': def('number', 'value', (_s, _p, r) => r.factor, undefined, { basis: 'formula' }),
    'retail.surcharge': def('number', 'value', (_s, _p, r) => r.surcharge, 'price', { basis: 'formula' }),
};

const STATES = Object.fromEntries(
    Object.entries(DEFINITIONS).map(([id, definition]) => [id, { ...definition, name: NAMES[id] }]),
);

const CHANNELS = Object.fromEntries(CHANNEL_IDS.map(id => [id, NAMES[id]]));

/**
 * Whether a state belongs to the object tree for these settings. The retail
 * components exist only for the basis they describe, the plan states only
 * while the plan is switched on, the spike states only where the API offers
 * the hint, the states of the new forecast model only while it is chosen and
 * the saving of one charge only while its energy is set, so an instance has
 * no states that will never get a value.
 *
 * @param {string} id state id below the instance
 * @param {string|{basis: string, plan?: boolean, spike?: boolean, model?: string, energy?: boolean}} settings
 *   the price basis ("base", "estimate" or "formula"), alone or with whether
 *   the cheapest-hours plan is on, the spike hint is offered, which forecast
 *   model is chosen ("current" unless said otherwise) and whether the energy
 *   of one charge is set
 */
function appliesTo(id, settings) {
    const {
        basis,
        plan = false,
        spike = false,
        model = 'current',
        energy = false,
    } = typeof settings === 'string' ? { basis: settings } : settings;
    const state = STATES[id];
    return (
        (!state.basis || state.basis === basis) &&
        (!state.plan || plan) &&
        (!state.spike || spike) &&
        (!state.model || state.model === model) &&
        (!state.energy || energy)
    );
}

/** @param {any[]} entries */
function slimEntries(entries) {
    return (entries || []).map(e => {
        const slim = { start: e.start, end: e.end, value: e.value, source: e.source };
        // The 80 % range of the new model. Published prices and today's
        // forecast have none; those slots keep the four keys they always had.
        if (typeof e.value_low === 'number' && typeof e.value_high === 'number') {
            slim.value_low = e.value_low;
            slim.value_high = e.value_high;
        }
        // Only where the API marks a possible price spike.
        return e.spike_possible === true ? { ...slim, spike_possible: true } : slim;
    });
}

/**
 * The mean error of the new model by days ahead, in the adapter's own
 * spelling. `ready` is false while fewer than 30 settled days are in; the
 * figures can still move a lot then.
 *
 * @param {any} block accuracy_by_day of the summary
 * @returns {string|undefined} undefined while there is nothing to report
 */
function accuracyByDay(block) {
    if (!block || block.available !== true || !Array.isArray(block.days)) {
        return undefined;
    }
    return JSON.stringify({
        ready: block.ready === true,
        unit: block.unit ?? null,
        periodStart: block.period_start ?? null,
        periodEnd: block.period_end ?? null,
        days: block.days.map(d => ({
            day: d.day,
            meanAbsError: d.mean_abs_error ?? null,
            lastWeekMeanAbsError: d.mean_abs_error_same_hour_last_week ?? null,
            correlation: d.pearson_r ?? null,
            samples: d.sample_count ?? null,
            roughLevelOnly: d.rough_level_only === true,
        })),
    });
}

/** @param {any[]} entries */
function slimCo2(entries) {
    return entries.map(e => ({ start: e.start, end: e.end, value: e.value }));
}

/**
 * @param {any[]} entries
 * @param {string[]} [sources] only consider entries from these sources
 */
function lastEnd(entries, sources) {
    const matching = (entries || []).filter(e => !sources || sources.includes(e.source));
    return matching.length ? matching[matching.length - 1].end : null;
}

/**
 * @param {string|undefined} unitKind
 * @param {{price?: string, co2?: string, component?: string, currency?: string}} units
 */
function resolveUnit(unitKind, units) {
    if (unitKind === 'price' || unitKind === 'co2' || unitKind === 'component' || unitKind === 'currency') {
        return units[unitKind];
    }
    return unitKind;
}

/** @param {any} summary */
function unitsFrom(summary) {
    return {
        price: summary.price?.unit,
        co2: summary.co2?.unit,
        component: summary.assumptions?.component_unit,
        // "EUR/kWh" -> "EUR", for an amount of money.
        currency: typeof summary.price?.unit === 'string' ? summary.price.unit.split('/')[0] : undefined,
    };
}

/**
 * Every state's value from one poll. A field the summary leaves out becomes
 * `null` - "no window" is a real answer and must overwrite the old window.
 * Without a prices response (that request failed) the price-series states
 * are left out entirely, so they keep their last good value. States of
 * another price basis or forecast model are left out too; they do not exist.
 * So are the plan, spike and advice states: plan.js, live.js and
 * chargeOrWait.js work them out.
 *
 * @param {any} summary /iobroker/summary response
 * @param {any} [prices] /iobroker/prices response, if that request succeeded
 * @param {{basis: string, factor?: number, surcharge?: number}} [retail] the price basis in use
 * @param {string} [model] the forecast model in use, "current" or "new"
 * @returns {Record<string, any>}
 */
function extractValues(summary, prices, retail = { basis: 'base' }, model = 'current') {
    const values = {};
    for (const [id, state] of Object.entries(STATES)) {
        if (
            (state.fromPrices && !prices) ||
            state.plan ||
            state.spike ||
            state.advice ||
            !appliesTo(id, { basis: retail.basis, model })
        ) {
            continue;
        }
        const value = state.read(summary, prices, retail, model);
        values[id] = value === undefined ? null : value;
    }
    return values;
}

module.exports = { CHANNELS, STATES, NAMES, appliesTo, extractValues, resolveUnit, unitsFrom };
