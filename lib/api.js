'use strict';

/**
 * Thin client for the two ioBroker endpoints of api.energypriceforecast.eu.
 *
 * All the arithmetic (cheapest window, CO2 window, combined score, forecast
 * quality) happens on the server. The adapter only fetches and maps, so a
 * fix in the API reaches every installation without an adapter release.
 *
 * There are two forecast models. Each has its own pair of endpoints with the
 * same parameters and field names: /api/v1 for the current model, /api/v2
 * for the new one. Which one is asked is the user's choice; a failing request
 * to one is never answered from the other.
 */

const API_ROOT = 'https://api.energypriceforecast.eu/api';
const MODELS = ['current', 'new'];
const DEFAULT_MODEL = 'current';
// Markets only the new model serves. The current one answers HTTP 400 for
// them, so the adapter says what to do instead of asking.
const NEW_MODEL_ONLY_MARKETS = ['EE', 'IE', 'LT', 'LV'];
const REQUEST_TIMEOUT_MS = 20_000;

// The API never answers 401/403 for a bad key. It responds with 200, serves
// the public horizon and reports the outcome in meta.api_key_state. Only
// these states mean the key itself was examined and refused.
const REJECTED_API_KEY_STATES = new Set(['invalid', 'invalid_format', 'revoked', 'inactive', 'expired']);

/** A request that failed or was refused, with the HTTP status if there was an answer. */
class ApiError extends Error {
    /**
     * @param {string} message
     * @param {number} [status] HTTP status, if the server answered at all
     */
    constructor(message, status) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        /** set when the new model itself is the reason, see modelProblem */
        this.modelProblem = false;
    }
}

/**
 * @param {{model?: string}} config
 * @returns {string} the endpoints of the chosen model
 */
function baseUrl(config) {
    return `${API_ROOT}/${config.model === 'new' ? 'v2' : 'v1'}/iobroker`;
}

/**
 * Why the new model cannot serve this instance, in words a user can act on.
 * 404 means the model is not released yet, 400 that it does not serve the
 * chosen market. Both last until a setting or the API changes, so the adapter
 * says them once instead of on every poll - and it does not ask the current
 * model instead: values of another model must never appear unannounced.
 *
 * @param {number} status HTTP status
 * @param {string} detail the API's own explanation, may be empty
 * @returns {string|null} null when the status has another cause
 */
function modelProblem(status, detail) {
    const choice = 'Choose the current model in the instance settings to get values again';
    if (status === 404) {
        return `The new forecast model is not released yet (HTTP 404). ${choice}.`;
    }
    if (status === 400) {
        return `The new forecast model refused the request (HTTP 400${detail}). ${choice}, if the market is the reason.`;
    }
    return null;
}

/**
 * @param {string} path endpoint of the model, e.g. "summary"
 * @param {Record<string, string|number>} params query parameters
 * @param {{model?: string, apiKey?: string, userAgent: string}} options
 * @returns {Promise<any>}
 */
async function getJson(path, params, options) {
    const url = new URL(`${baseUrl(options)}/${path}`);
    for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, String(value));
    }
    const headers = { Accept: 'application/json', 'User-Agent': options.userAgent };
    if (options.apiKey) {
        headers.Authorization = `Bearer ${options.apiKey}`;
    }

    let response;
    try {
        response = await fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
        throw new ApiError(`Request to ${path} failed: ${error.message}`);
    }

    let body;
    try {
        body = await response.json();
    } catch {
        // A path that is not released answers 404 without a JSON body.
        throw (
            modelError(options, response.status, '') ||
            new ApiError(`${path} answered HTTP ${response.status} without JSON`, response.status)
        );
    }
    if (!response.ok) {
        // Error bodies carry a human-readable "detail", e.g. the list of
        // supported markets for an unknown country.
        const detail = body && typeof body.detail === 'string' ? `: ${body.detail}` : '';
        throw (
            modelError(options, response.status, detail) ||
            new ApiError(`${path} answered HTTP ${response.status}${detail}`, response.status)
        );
    }
    return body;
}

/**
 * @param {{model?: string}} options
 * @param {number} status HTTP status
 * @param {string} detail
 * @returns {ApiError|null} the error to throw when the new model is the reason
 */
function modelError(options, status, detail) {
    const problem = options.model === 'new' ? modelProblem(status, detail) : null;
    if (!problem) {
        return null;
    }
    const error = new ApiError(problem, status);
    error.modelProblem = true;
    return error;
}

/**
 * Asks for the API's household price when that is the configured basis. The
 * user's own formula is applied locally to the wholesale price instead.
 *
 * @param {{retail: {basis: string, postalCode?: string}}} config
 * @returns {Record<string, string>} extra query parameters
 */
function retailParams(config) {
    if (config.retail.basis !== 'estimate') {
        return {};
    }
    const params = { price_mode: 'retail' };
    if (config.retail.postalCode) {
        params.plz = config.retail.postalCode;
    }
    return params;
}

/**
 * Whole hours for a contract that settles by the hour: the API then averages
 * the four quarters of every hour. Otherwise nothing is sent and the request
 * stays what it always was.
 *
 * @param {{hourlyBilling?: boolean}} config
 * @returns {Record<string, string>} extra query parameters
 */
function hourlyParams(config) {
    return config.hourlyBilling ? { resolution: 'hourly' } : {};
}

/**
 * @param {{market: string, model?: string, horizonHours: number, windowHours: number, hourlyBilling?: boolean, retail: {basis: string, postalCode?: string}, apiKey?: string, userAgent: string}} config
 */
function fetchSummary(config) {
    return getJson(
        'summary',
        {
            country: config.market.toLowerCase(),
            hours: config.horizonHours,
            // Search the best windows over the whole horizon, as the Home
            // Assistant integration does, not just over the default 24 h.
            summary_hours: config.horizonHours,
            window_hours: config.windowHours,
            // The CO2 series has no endpoint of its own; the summary is the
            // only place it is published.
            include_series: 'true',
            ...hourlyParams(config),
            ...retailParams(config),
        },
        config,
    );
}

/**
 * @param {{market: string, model?: string, horizonHours: number, hourlyBilling?: boolean, retail: {basis: string, postalCode?: string}, apiKey?: string, userAgent: string}} config
 */
function fetchPrices(config) {
    return getJson(
        'prices',
        {
            country: config.market.toLowerCase(),
            hours: config.horizonHours,
            mode: 'mixed',
            // 15-minute slots throughout: day-ahead natively, the hourly
            // forecast on a straight line between the middles of its hours.
            resolution: '15m',
            ...hourlyParams(config),
            ...retailParams(config),
        },
        config,
    );
}

module.exports = {
    ApiError,
    MODELS,
    DEFAULT_MODEL,
    NEW_MODEL_ONLY_MARKETS,
    REJECTED_API_KEY_STATES,
    fetchSummary,
    fetchPrices,
};
