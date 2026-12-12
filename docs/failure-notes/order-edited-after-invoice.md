# Shopify order edited after its Xero invoice

## What breaks

Workflow 03 listened only to `orders/create`. An order edited after it was invoiced kept its old total in Xero, and nobody was told. With `onlyPaid` on, an order paid later arrived only as an update and was never invoiced. The edited-order case was raised by [@adewalee](https://community.n8n.io/t/334578/2) on the n8n forum.

## How to reproduce

`node test/run.mjs`. X9 edits invoiced order #1008 from 77.50 to 96.80: before the fix, no alert ([evidence](../../evidence/run-before-fix-edited-order-2026-12-09T21-26-55-797Z.json)). X12–X14 cover an order first seen as an update, a repeated update, and a tip added after invoicing ([evidence](../../evidence/run-before-fix-pay-later-2026-12-09T22-00-29-737Z.json), [evidence](../../evidence/run-before-fix-tip-after-invoice-2026-12-11T23-22-22-442Z.json)).

## Why this fix

A second trigger listens to `orders/updated`, and every update goes through the Xero lookup. An existing invoice is compared with the new total; a difference sends one alert with both totals. With no invoice, the order is invoiced unless it was placed before `invoiceOrdersFrom`. The workflow never edits Xero: an approved invoice needs a credit note, which is an accounting decision.

## Known gaps

- An edit that keeps the same total is not flagged.
- Two deliveries that both miss the lookup are held to one invoice only by the Idempotency-Key, which Xero keeps for 6 minutes ([@Uniano](https://community.n8n.io/t/334578/4)). X15 simulates that race in the stand-in, because the test runs one execution at a time. X16 shows that the lookup alone stops a re-send after the window.
- Credit notes are not allocated to their invoice, and cancellations without a refund are ignored.
- On a Xero 429 the workflow makes 5 tries, 5 s apart, then alerts. It does not read Retry-After.
- Real Shopify and Xero are not covered: the test runs against a local stand-in.
