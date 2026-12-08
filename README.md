# Power Price for BUSY Bar

Today's electricity price on your BUSY Bar, and the cheapest hours to run the dishwasher, the washing machine or charge the car.

## What it shows

Turn the wheel or press OK to switch views:

- **Now**: the price right now, in green, yellow or red against today's range.
- **Day**: today's 24 hours as bars. The current hour is white, the cheapest 3-hour window is green.
- **Best**: when the cheapest 3 hours start, and how long until then.

The back display shows the price, today's chart and the cheapest window together.

Press Back to quit.

## Settings

- **Market zone**: the day-ahead market your price follows. 26 European zones, from Spain and Portugal to the Nordics and the Baltics.
- **Show price in**: EUR per kWh or EUR per MWh.

## Notes

- Prices are wholesale day-ahead market prices, before taxes, grid fees and your supplier's margin. They tell you when power is cheap or expensive, not your exact bill.
- Prices refresh every 15 minutes. Tomorrow's prices are usually published around 13:00 CET; once they are, the cheapest window can be tomorrow.
- Data: [Energy-Charts](https://energy-charts.info) by Fraunhofer ISE, for private use.

## Build

Run npm ci, then npx busy-cli build.

License: MIT
