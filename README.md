![Logo](admin/energypriceforecast.png)

# ioBroker.energypriceforecast

[![NPM version](https://img.shields.io/npm/v/iobroker.energypriceforecast.svg)](https://www.npmjs.com/package/iobroker.energypriceforecast)
[![Test and Release](https://github.com/BackupBaTTerY/ioBroker.energypriceforecast/workflows/Test%20and%20Release/badge.svg)](https://github.com/BackupBaTTerY/ioBroker.energypriceforecast/actions/workflows/test-and-release.yml)

## Energy Price Forecast EU adapter for ioBroker

Electricity price and CO2 forecast for 41 European bidding zones from
[energypriceforecast.eu](https://energypriceforecast.eu/).

Day-ahead prices are only published for the next day. This adapter continues
the series with a forecast of up to 120 hours, so an automation can already
decide today whether to charge the car tonight or wait for tomorrow's cheaper
hours. For every market it also reports the CO2 intensity of the grid.

What you get:

- the current price and CO2 intensity, moving on at every quarter hour
- the cheapest and the greenest window of a length you choose (e.g. the 3 hours
  your dishwasher runs), with a flag that is `true` while the window is running
- a plan of the N cheapest hours of every day, for devices that must run daily
  but not in one piece, like a heat pump or a water heater
- a combined score that ranks the present hour against the coming 24 hours
- the whole price series in 15-minute slots and the CO2 series as JSON, for
  charts and your own logic
- a flag when the published price for right now is missing, and a hint when a
  price spike is possible on one of the coming evenings
- how well the forecast did in the last 30 days, so you can decide how much to trust it

Prices, windows and quality figures are calculated on the server. The adapter
polls, maps and writes states; between two polls it keeps the states that
depend on the clock up to date by itself.

### Markets

AT, BE, BG, CH, CZ, DE, DK1, DK2, EE, ES, FI, FR, GB, GR, HR, HU, IE, the seven
Italian zones (NORD, CNOR, CSUD, SUD, CALA, SICI, SARD), LT, LV, NL, NO1–NO5,
PL, PT, RO, SE1–SE4, SI, SK.

Estonia, Ireland, Latvia and Lithuania (EE, IE, LV, LT) are only available with
the new [forecast model](#forecast-model). With the current model chosen the
adapter says so in the log and asks for nothing.

Croatia (HR) has no published day-ahead source yet, so its prices are always
forecasts, as in Slovakia. In newly added markets the CO2 and forecast-quality
states stay empty until the API delivers them; an empty state is not a zero.

Prices are in the market's currency per kWh as the API reports it (EUR, DKK,
NOK, SEK, GBP, ...). By default they are wholesale prices; see
[Household price](#household-price) for what you actually pay.

### Great Britain (GB, beta)

Choose GB in the instance settings. Price states use `GBP/kWh`: 0.10 means
10 p/kWh, not 0.10 p/kWh. GB is hourly wholesale data, not the exact half-hourly
Agile tariff. Quarter-hour output repeats the hourly price and does not add
measured half-hour data. There is no GB household-price estimate. Own-tariff
formulas use surcharges in GBP/kWh. Quality remains unavailable until enough
history has been collected; an empty quality state is not a zero error.

## Configuration

| Setting | Meaning |
|---|---|
| Market | Bidding zone. Germany and Luxembourg share one zone. EE, IE, LT and LV need the new model. |
| Forecast model | Current model (default) or new model, see [Forecast model](#forecast-model). |
| Forecast horizon | 24 to 240 hours. Public access serves up to 48 h; more than 120 h needs the new model. |
| Window length | Hours the cheapest and greenest window should cover, 1–24. |
| Update interval | 15–120 minutes, default 30. This is how often the API is asked; the current price and the window flags follow the clock in between, see [How current the states are](#how-current-the-states-are). |
| Your tariff bills per | Quarter hour (default) or hour. Choose hour if your supplier charges the average price of each hour; the current price and the price series then come in whole hours. |
| Prices show | Wholesale price, household price estimate, or own tariff, see below. |
| Postal code | For the estimate in Germany (required) and the Netherlands (optional). |
| Factor, surcharge | For the own tariff. |
| State with the prices | Optional. Published prices from another adapter or a script, see [Own price source](#own-price-source). |
| State with tomorrow's prices, unit | For the own price source. |
| Number of cheapest hours | 0 = off. See [Cheapest hours plan](#cheapest-hours-plan). |
| Block length, block start | The repeating block the hours are picked in. 24 hours from 0 o'clock = every calendar day. |
| Energy of one charge | In kWh, 0 = not set. For the amount one charge saves, see [Charge or wait](#charge-or-wait). Only with the new model. |
| Wait at most | 2–9 days, default 5. How long "charge or wait" may put a charge off. Only with the new model. |
| API key | Optional. Only needed for a horizon beyond 48 h. Stored encrypted. |

## Forecast model

There are two forecast models. The current one is the default and reaches up
to 120 hours. The new one reaches up to 240 hours with an API key (48 hours
without, as before) and adds:

- an 80 % range around every forecast price: `value_low` and `value_high` in
  `forecast.json`. Published prices and the forecast for today have none.
  Single price spikes can lie far above the range.
- `forecast.stale` and `forecast.notice` when the forecast is older than it
  should be, and `co2.stale` for the CO2 forecast
- `forecast.limitedFrom`, from where on the forecast is a rough level only
- `forecast.attribution`, the source of the published prices. Name it
  wherever you show them; its licence requires that.
- `quality.byDay`, the mean error for each day ahead

You choose the model in the instance settings, and the adapter never switches
on its own. If the new model is not released yet or does not serve your
market, the adapter says so once in the log, `info.connection` turns `false`
and the states keep their last values until you choose the current model
again.

With the household price estimate or your own tariff the range contains all
surcharges, like the price itself. The `quality` states describe the model
you chose.

## Charge or wait

Only with the new forecast model. For a car that does not have to be full
tomorrow, the adapter compares the cheapest window of the next 24 hours with
the cheapest one after that, in the price the states show (your household
price if you set one, otherwise the exchange price). The charging time is the
window length of the settings.

| `chargeOrWait.advice` | Meaning | `chargeOrWait.start` and `.end` |
|---|---|---|
| `charge_soon` | no later window is likely enough to be cheaper | the window to charge in, starting within 24 hours |
| `wait` | waiting was cheaper in most similar cases | the later window |

- `chargeOrWait.certaintyPercent` is the share of similar cases in the past
  year in which waiting really was cheaper. The API sets how high it must be
  for a wait to begin, and a wait that has begun goes on down to 50. 100 means
  both windows have published prices. Following the advice from the first day
  of a wait to its end was right somewhat less often than this number says,
  above all below 80.
- `chargeOrWait.expectedSaving` is what waiting brought on average in those
  cases, per kWh. It is less than the difference between the two prices you
  see, because the lowest of many forecast prices is often too low. A single
  case can also end up more expensive.
- `chargeOrWait.expectedSavingTotal` is that saving for one charge. It exists
  once you enter the energy of one charge in the settings.
- `chargeOrWait.waitUntilAtMost` is the end of your patience: "Wait at most"
  counted from the first time the advice was to wait. When no later window
  fits any more, the adapter names the cheapest one left.
- `chargeOrWait.reason` says why the advice is `charge_soon`: `cheaper_now`,
  `not_sure_enough`, `deadline`, or `advice_kept`.
- An advice to charge stays until its window is over, so a price that moves a
  little does not take back what a charger is already acting on. The adapter
  does not know whether the car has been charged; after the window it starts
  comparing again.

`chargeOrWait.active` is `true` while the advice is `charge_soon` and its
window is running - the one state a charger needs. `chargeOrWait.wait` is the
advice as a switch.

The comparison is made in the adapter, with your tariff and your settings.
The API only supplies how often waiting paid off; nothing about your tariff or
your charging is sent to it. With an API key the adapter looks up to nine days
ahead, without one 48 hours, where waiting is worth it less often.

## Household price

The exchange price is only part of the bill. Three settings decide what the
price states show:

| Setting | What the price states contain | Markets |
|---|---|---|
| Wholesale price | Day-ahead price and its forecast, without any fees or taxes | all |
| Household price estimate | Wholesale price + supplier markup + grid fee + levies, then VAT. In Germany the grid fee comes from the grid operator found by your postal code. | DE, AT, NL, DK1, DK2, NO1–NO5 |
| Own tariff | Wholesale price × factor + surcharge, with your own numbers | all |

For the own tariff, take your contract: the factor is usually 1 + VAT (1.19 in
Germany), the surcharge everything your supplier charges per kWh on top of the
exchange price, including VAT - grid fee, levies and margin. Example for a
German dynamic tariff with 20 ct/kWh on top: factor `1.19`, surcharge `0.20`.

Either way the cheapest window stays the same hours, because every hour gets
the same markup; only the amounts change. Fixed monthly charges are never
included, and the forecast-quality states always stay on the wholesale basis.
A setting that cannot work (e.g. the German estimate without a postal code)
falls back to the wholesale price and says so in the log.

## Own price source

The published prices this adapter passes on come from freely licensed sources.
Those can be hours or days late, and for some markets there is none, so you
only see the forecast. If another adapter or a script of yours has the
published prices, name its state in the settings. Its prices then replace the
forecast for every slot they cover; later hours stay the forecast. They are
only read inside ioBroker and never sent anywhere.

The state must hold a JSON list with a start and a value per slot, hourly or
in quarter hours:

```json
[{ "start": "2027-01-02T00:00:00+01:00", "value": 0.105 }]
```

- `start` needs a time zone (`Z` or `+01:00`). `end` is optional.
- The value is the **bare exchange price** of your market, in its currency and
  without VAT and fees. Enter VAT and fees as your [own tariff](#household-price)
  instead; they are then added to the forecast as well.
- Choose the unit in the settings: per kWh, cents per kWh, or per MWh.
- The Tibber adapter's `PricesToday.json` and `PricesTomorrow.json` can be
  read too, one in each field. Their `energy` value is used, the price before
  tax.

`price.current`, `forecast.json`, the cheapest window (`price.bestWindow`),
the cheapest hours plan and "charge or wait" use these prices.
`price.currentSource` then says `own_source` and `price.publishedMissing` is
`false`. The combined window, `combined.scoreNow` and the quality figures
still come from the API and do not know your prices. Where the API has a
published price, that one stays.

The adapter compares your prices with the published ones, or with the
forecast where there are none. Prices that cannot be right, for example in
another unit or currency, are not used, and the log says why. The own price
source does not work together with the household price estimate.

[This script](#load-published-prices-from-entso-e) loads the prices from
ENTSO-E.

## Cheapest hours plan

The cheapest window is one contiguous stretch - right for a dishwasher. A heat
pump or a water heater needs something else: a number of hours every day, and
it does not matter whether they are next to each other. That is the plan. Set
**Number of cheapest hours** to, say, 6, and the adapter picks the 6 cheapest
clock hours of every day; `plan.cheapestHours.active` is `true` while one of
them runs.

- **Block.** The hours are picked inside a fixed, repeating block: 24 hours
  from 0 o'clock by default, so every calendar day gets its own plan. A block
  of 12 hours starting at 6 gives one plan for 06:00-18:00 and one for
  18:00-06:00. Block times are the market's local time, also when the ioBroker
  host runs on UTC.
- **A plan stays put.** It is picked once per block and kept, across adapter
  restarts too. A new forecast does not reshuffle the hours in the middle of
  the day - a device that has already run three of its six hours must not be
  sent elsewhere for the rest.
- **Except once.** If part of the block was still a forecast when the plan was
  made, the hours that have not started yet are picked once more as soon as
  published prices cover the rest of the block. `plan.cheapestHours.settled`
  is `true` from then on, and nothing moves any more.
- **No partial plans.** A plan needs a price for every hour that is still
  ahead in its block. A block longer than your horizon never gets one; the
  adapter says so in the log.
- When the plan is switched on in the middle of a block, it picks from the
  hours that are left. Late in the evening that can be fewer than you asked for.

The plan uses the prices the instance shows, so with a household price it is
picked on the household price.

## How current the states are

The API is asked every 15 to 120 minutes. Prices change every quarter hour
and a window starts or ends in between, so right after every quarter hour the
adapter works these states out again from the last response, without another
request:

- `price.current`, `price.currentSource` and `price.publishedMissing`
- `co2.current` (CO2 values are hourly)
- `active`, `remainingMinutes` and `status` of the windows
- all `plan.cheapestHours` states and the spike hint

Everything else - the windows themselves, `combined.scoreNow`, the series and
the quality figures - changes with the next poll. If the API cannot be
reached, the clock-dependent states carry on from the last series for as long
as it reaches.

## States

| State | Meaning |
|---|---|
| `price.current` | Price of the quarter hour (or hour, see the billing setting) that is running |
| `price.currentSource` | `day_ahead` (published), `own_source` (your [own price source](#own-price-source)) or `forecast` |
| `price.publishedMissing` | `true` while the price for right now is only a forecast, i.e. the published price did not arrive. Always `true` in markets without published prices. |
| `price.spikePossible` | `true` while the series marks a possible price spike on a coming evening, `false` when it marks none. See [Price spike hint](#price-spike-hint). |
| `price.spikePeriods` | The marked stretches as `[{start, end}]`, soonest first; `[]` when there are none |
| `price.bestWindow.start` / `.end` | Cheapest window in the horizon (ISO 8601, UTC) |
| `price.bestWindow.average` | Average price in that window |
| `price.bestWindow.active` | `true` while the cheapest window is running |
| `price.bestWindow.remainingMinutes` | Minutes left while it runs, otherwise `0` |
| `price.bestWindow.status` | `upcoming`, `active` or `passed` |
| `co2.current`, `co2.bestWindow.*` | The same for CO2 intensity (gCO2/kWh) |
| `co2.json` | CO2 series as `[{start, end, value}]`, one entry per hour |
| `combined.scoreNow` | Share of the coming 24 h that are worse on price and CO2 than now; 100 = now is the best time |
| `combined.bestWindow.start` / `.end` | Best compromise between cheap and clean |
| `combined.bestWindow.active` | `true` while that window is running |
| `plan.cheapestHours.active` | `true` while one of the planned hours is running |
| `plan.cheapestHours.nextStart` | Start of the next planned hour that has not begun |
| `plan.cheapestHours.average` | Average price of the planned hours |
| `plan.cheapestHours.savingPercent` | How far that lies below the average of the whole block |
| `plan.cheapestHours.settled` | `true` once the plan rests on published prices and no longer changes |
| `plan.cheapestHours.json` | The plan as `{blockStart, blockEnd, settled, blockAverage, hours: [{start, end, value}]}` |
| `forecast.json` | Price series as `[{start, end, value, source}]` in 15-minute slots; a slot with a possible spike also has `spike_possible: true`, a forecast slot of the new model also `value_low` and `value_high` |
| `forecast.lastDayAheadSlot` | Where published prices end and the forecast begins |
| `forecast.end` | End of the series |
| `forecast.issuedAt` | When the forecast was made (new model) |
| `forecast.stale`, `forecast.notice` | `true` and a short text while the forecast is older than it should be (new model) |
| `forecast.limitedFrom` | From this hour on the forecast is a rough level only; empty when the series ends before that (new model) |
| `forecast.attribution` | Source of the published prices, to be named wherever they are shown (new model) |
| `co2.stale` | `true` while the CO2 forecast is older than it should be (new model) |
| `chargeOrWait.advice`, `chargeOrWait.wait` | `charge_soon` or `wait`, and the same as `true` for wait, see [Charge or wait](#charge-or-wait) (new model) |
| `chargeOrWait.active` | `true` while the advice is to charge and its window is running (new model) |
| `chargeOrWait.start`, `chargeOrWait.end` | The window to charge in, or the later window that is waited for (new model) |
| `chargeOrWait.certaintyPercent` | Share of similar cases in which waiting was cheaper; empty when no later window is cheaper (new model) |
| `chargeOrWait.expectedSaving`, `chargeOrWait.expectedSavingTotal` | What waiting brought on average, per kWh and for one charge; the latter only with the energy of one charge set (new model) |
| `chargeOrWait.waitUntilAtMost`, `chargeOrWait.reason` | End of the patience while waiting; why the advice is to charge soon (new model) |
| `chargeOrWait.json` | The advice with both windows as JSON, and what the adapter remembers across a restart (new model) |
| `quality.windowExactHitDays` / `.windowEvaluatedDays` | Days in the last 30 on which the forecast found exactly the cheapest window |
| `quality.windowWithinOneHourDays` | Days on which it was at most one hour off |
| `quality.windowMeanExtraCost` | What following the forecast window cost on average compared with the true cheapest one |
| `quality.hourlyMeanAbsError`, `quality.hourlyCorrelation` | Hourly accuracy over 30 days |
| `quality.byDay` | Mean error by days ahead as `{ready, unit, periodStart, periodEnd, days: [{day, meanAbsError, lastWeekMeanAbsError, correlation, samples, roughLevelOnly}]}`. `lastWeekMeanAbsError` is how far off the price of the same hour a week earlier would have been. While `ready` is `false`, fewer than 30 days are in and the figures can still move a lot (new model) |
| `retail.basis` | `base`, `estimate` or `formula` - what the price states contain |
| `retail.gridArea`, `retail.gridFee`, `retail.supplierMarkup`, `retail.leviesAndTaxes`, `retail.vatPercent` | What the estimate is built from (ct/kWh, øre/kWh in DK and NO); only with the estimate |
| `retail.factor`, `retail.surcharge` | Your own tariff; only with the own tariff |
| `info.connection` | Last update succeeded |
| `info.apiKeyState` | `missing` for public access, `valid` with a key, otherwise why the key was refused |
| `info.model` | `current` or `new` - the forecast model the values come from |

Published prices come in their own 15-minute slots and are never changed.
The forecast is made for whole hours. Beyond the published prices the API
draws a straight line from the middle of one forecast hour to the middle of
the next and reports each quarter hour's value on that line, so the series
has no artificial step at every full hour. The four quarters of a forecast
hour therefore need not average exactly to the hourly forecast. With a tariff
billed by the hour the series holds whole hours instead.

The plan states exist only while the plan is switched on, the spike states
only in the markets that have the hint and the states marked "new model" only
while that model is chosen.

## Price spike hint

On some evenings the price jumps far above the forecast. The API marks
forecast hours between 16:00 and 22:59 local time in which such a spike is
possible, for DE, AT, BE, NL, FR, CZ, DK1 and DK2. It is a hint, not a price:
it never changes a value, and an hour whose price is already published is
never marked.

How often it is right: from 18 October to 13 November 2026, 106 of 192 marked
hours were real spikes - in a November with far more evening spikes than
usual. Over a whole year about one mark in seven is to be expected. Use it to
be careful (charge the battery before the evening, do not start the dryer at
18:00), not to count on a spike.

If the hint's own source stops for more than six hours, `price.spikePossible`
is empty instead of `false`: no mark then does not mean no spike.

## Examples for the JavaScript adapter

Replace the device ids with your own.

### Start the dishwasher in the cheapest window

```js
on({ id: 'energypriceforecast.0.price.bestWindow.active', val: true }, () => {
    setState('shelly.0.dishwasher.Relay0.Switch', true);
});
```

### Run the heat pump in the cheapest hours of the day

Needs the cheapest hours plan. The device follows the flag in both directions.

```js
on({ id: 'energypriceforecast.0.plan.cheapestHours.active', change: 'ne' }, obj => {
    setState('shelly.0.heatpump.Relay0.Switch', obj.state.val === true);
});
```

### Charge for 3 hours before 7 o'clock, in the cheapest quarter hours

Picks the cheapest quarter hours between now and the deadline from the price
series, again every quarter hour, so a better price that turns up later is
used. The quarter hours need not be next to each other.

```js
const NEEDED_QUARTERS = 12; // 3 hours
const DEADLINE_HOUR = 7; // local time
const CHARGER = 'go-e.0.allow_charging';
let chargedQuarters = 0;

schedule('1 */15 * * * *', () => {
    const now = Date.now();
    const deadline = new Date();
    deadline.setHours(DEADLINE_HOUR, 0, 0, 0);
    if (deadline.getTime() <= now) {
        deadline.setDate(deadline.getDate() + 1);
    }
    const slots = JSON.parse(getState('energypriceforecast.0.forecast.json').val)
        .filter(slot => Date.parse(slot.end) > now && Date.parse(slot.end) <= deadline.getTime())
        .sort((a, b) => a.value - b.value)
        .slice(0, Math.max(0, NEEDED_QUARTERS - chargedQuarters));
    const chargeNow = slots.some(slot => Date.parse(slot.start) <= now);
    if (chargeNow) {
        chargedQuarters++;
    }
    setState(CHARGER, chargeNow);
});

// A new charge starts when the car is plugged in again.
on({ id: 'go-e.0.car', val: true }, () => (chargedQuarters = 0));
```

With an hourly tariff the series has hourly slots; count hours instead of
quarters then and run the schedule once an hour.

### Charge the car when "charge or wait" says so

With the new model and the window length set to your charging time:

```js
// true while the advice is to charge and its window is running
on({ id: 'energypriceforecast.0.chargeOrWait.active', change: 'ne' }, obj => {
    setState('go-e.0.allow_charging', obj.state.val === true);
});
```

### Load published prices from ENTSO-E

For the [own price source](#own-price-source). You need a free account at the
[ENTSO-E Transparency Platform](https://transparency.entsoe.eu) and an API
token, which ENTSO-E grants on request. Enter the token and your area, then
choose `0_userdata.0.dayAheadPrices` in the adapter settings with the unit
"Per MWh". ENTSO-E gives prices in euro for most areas; the currency must be
the one `price.current` shows.

```js
const TOKEN = 'your ENTSO-E token';
const AREA = '10YNL----------L'; // Netherlands; the codes are in ENTSO-E's API guide
const TARGET = '0_userdata.0.dayAheadPrices';

function load() {
    const day = new Date();
    day.setUTCHours(0, 0, 0, 0);
    const at = days => new Date(day.getTime() + days * 86400000).toISOString().slice(0, 10).replace(/-/g, '') + '0000';
    const url = `https://web-api.tp.entsoe.eu/api?documentType=A44&in_Domain=${AREA}&out_Domain=${AREA}` +
        `&periodStart=${at(-1)}&periodEnd=${at(2)}&securityToken=${TOKEN}`;
    httpGet(url, { timeout: 30000 }, (error, response) => {
        if (error || response.statusCode !== 200) {
            log(`ENTSO-E: ${error || response.statusCode}`, 'warn');
            return;
        }
        const prices = [];
        const tag = (text, name) => (text.match(new RegExp(`<${name}>([^<]+)<`)) || [])[1];
        for (const series of response.data.split('<TimeSeries>').slice(1)) {
            // Some areas have a second auction; only the first one is the day-ahead price.
            if ((tag(series, 'classificationSequence_AttributeInstanceComponent.position') || '1') !== '1') continue;
            for (const period of series.split('<Period>').slice(1)) {
                const step = tag(period, 'resolution') === 'PT15M' ? 900000 : 3600000;
                const start = Date.parse(tag(period, 'start'));
                const count = (Date.parse(tag(period, 'end')) - start) / step;
                const points = {};
                for (const point of period.split('<Point>').slice(1)) {
                    points[tag(point, 'position')] = Number(tag(point, 'price.amount'));
                }
                let value;
                for (let i = 0; i < count; i++) {
                    value = points[i + 1] ?? value; // ENTSO-E leaves out a price that repeats
                    prices.push({ start: new Date(start + i * step).toISOString(), value });
                }
            }
        }
        if (prices.length) setState(TARGET, JSON.stringify(prices), true);
    });
}

createState(TARGET, '[]', { type: 'string', role: 'json' }, load);
schedule('7 5,35 * * * *', load);
```

## Feedback

The adapter is in testing. Feedback is collected in the
[official ioBroker tester thread](https://forum.iobroker.net/topic/85729/test-adapter-energypriceforecast.eu-v0.1.x)
(German); bugs are best reported as a
[GitHub issue](https://github.com/BackupBaTTerY/ioBroker.energypriceforecast/issues).

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**

- New: own price source. Published prices from another adapter or a script replace the forecast for the hours they cover, also in the cheapest window, the cheapest hours plan and "charge or wait". Useful when the published prices arrive late, and in markets without published prices
- New example script: load published prices from ENTSO-E

### 0.4.0 (2027-01-01)

- New with the new model: "charge or wait". The states under `chargeOrWait` say whether a later, cheaper charging window is worth waiting for, how often that paid off in similar cases and what it saved on average. Two new settings: energy of one charge and how long to wait at most
- New markets with the new model: Estonia (EE), Ireland (IE), Latvia (LV) and Lithuania (LT)

### 0.3.0 (2027-01-01)

- New setting "Forecast model": the new model reaches up to 240 hours with an API key and adds an 80 % price range to `forecast.json`. The current model stays the default, and the adapter never switches on its own
- New states with the new model: `forecast.issuedAt`, `forecast.stale`, `forecast.notice`, `forecast.limitedFrom`, `forecast.attribution`, `co2.stale` and `quality.byDay`
- New state `info.model`

### 0.2.0 (2026-12-08)

- Cheapest hours plan: the N cheapest hours of every day or other block, need not be contiguous
- The current price, the window flags and the plan follow the clock at every quarter hour, without waiting for the next poll
- New states: `co2.json` (CO2 series), `price.publishedMissing`, `combined.bestWindow.active` and the price spike hint
- Forecast quarter hours in `forecast.json` lie on a straight line between the hourly forecast values instead of repeating them
- `price.current` is now the price of the running quarter hour instead of the average of the hour; a new setting keeps whole hours for tariffs that bill by the hour
- Example scripts for the JavaScript adapter in the README

### 0.1.4 (2026-11-20)

- Hungary (HU), Slovenia (SI) and Croatia (HR) as new markets

### 0.1.3 (2026-10-31)

- Great Britain (GB, beta): hourly wholesale prices in GBP/kWh, own tariff with surcharges in GBP/kWh
- README in English only
- Updated test tooling (`@iobroker/testing` 6.3)

### 0.1.2 (2026-10-05)

- State and channel names in all eleven admin languages
- The retail component states only exist for the price basis in use; switching the basis removes the others
- `remainingMinutes` is 0 outside a window and `active` is `false` when there is no window, instead of empty values

Older releases are documented in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## License

MIT License

Copyright (c) 2026-2027 BackupBaTTerY <StrompreisVorhersage@proton.me>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
