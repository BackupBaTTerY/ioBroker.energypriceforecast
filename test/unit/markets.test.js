'use strict';

const { expect } = require('chai');
const config = require('../../admin/jsonConfig.json');
const { NEW_MODEL_ONLY_MARKETS } = require('../../lib/api');

// The markets the ioBroker endpoints of the current model accept, as the API
// lists them in its "Unsupported country" error. Keep this in step with the
// API: a market the selector lacks cannot be chosen at all.
const CURRENT_MODEL_MARKETS = [
    'AT',
    'BE',
    'BG',
    'CH',
    'CZ',
    'DE',
    'DK1',
    'DK2',
    'ES',
    'FI',
    'FR',
    'GB',
    'GR',
    'HR',
    'HU',
    'ITN',
    'IT_CALA',
    'IT_CNOR',
    'IT_CSUD',
    'IT_SARD',
    'IT_SICI',
    'IT_SUD',
    'NL',
    'NO1',
    'NO2',
    'NO3',
    'NO4',
    'NO5',
    'PL',
    'PT',
    'RO',
    'SE1',
    'SE2',
    'SE3',
    'SE4',
    'SI',
    'SK',
];
// The new model's endpoints accept these on top.
const API_MARKETS = [...CURRENT_MODEL_MARKETS, 'EE', 'IE', 'LT', 'LV'];

describe('market selector', () => {
    const options = config.items.market.options;
    const values = options.map(option => option.value);

    it('offers exactly the markets the API serves', () => {
        expect(values).to.have.members(API_MARKETS);
        expect(values).to.have.length(API_MARKETS.length);
    });

    it('offers Hungary, Slovenia and Croatia', () => {
        expect(values).to.include.members(['HU', 'SI', 'HR']);
    });

    it('lists the markets in alphabetical order of their codes', () => {
        expect(values).to.deep.equal([...values].sort());
    });

    it('knows which markets only the new model serves, and says so in their names', () => {
        expect(NEW_MODEL_ONLY_MARKETS).to.have.members(API_MARKETS.filter(m => !CURRENT_MODEL_MARKETS.includes(m)));
        for (const option of options) {
            expect(option.label.includes('(new model)'), option.label).to.equal(
                NEW_MODEL_ONLY_MARKETS.includes(option.value),
            );
        }
    });

    it('shows its hint for exactly those markets while the current model is chosen', () => {
        const hidden = new Function('data', `return ${config.items.marketModelHint.hidden}`);
        for (const market of values) {
            const onlyNew = NEW_MODEL_ONLY_MARKETS.includes(market);
            expect(hidden({ market, forecastModel: 'current' }), market).to.equal(!onlyNew);
            expect(hidden({ market, forecastModel: 'new' }), market).to.equal(true);
        }
    });
});
