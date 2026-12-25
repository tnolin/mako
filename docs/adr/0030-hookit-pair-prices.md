# 0030. Pair prices from Hookit's API

Date: 2026-12-19
Status: Accepted

Amends ADR 0023.

## Context

Hookit launches pair with currencies that InkyPump does not list, such as HKT and wANTx. Without a USD price their cards show quote amounts only, and the USD-gated alerts (ADR 0022) stay off. Hookit's launch list (`/api/launches`) gives a USD price of the quote currency on every pool.

## Decision

A quote currency other than ETH, WETH and the stablecoins, with no fresh InkyPump price, takes Hookit's price. The list is read every 5 minutes, and prices have the freshness and outage rules of InkyPump's.

The response is untrusted:

- the body is read up to 16 MB, and a redirect is refused;
- only a finite number above zero counts as a price;
- a currency whose pools differ by more than 5% has no price.

## Consequences

- The dollar values and USD gates of these pairs depend on Hookit's figures. The checks above do not detect a price that is wrong on every pool.
- A Hookit outage of 30 minutes removes these prices and is reported once.
