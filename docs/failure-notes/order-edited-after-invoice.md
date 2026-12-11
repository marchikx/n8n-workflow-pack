# Shopify order edited after its Xero invoice

## What breaks

Workflow 03 listened only to `orders/create`. When a merchant edits an order after it was invoiced, the Shopify total changes, nothing reaches the workflow, and the DRAFT invoice in Xero keeps the old amount. Nobody is told. A related gap: with `onlyPaid` on, an order created unpaid was skipped, and its later payment arrived only as an update, so it was never invoiced.

## How to reproduce

`node test/run.mjs`. X9 invoices order #1008 at 77.50, then sends it as `orders/updated` at 96.80: before the fix, no alert (38 of 39, [evidence](../../evidence/run-before-fix-edited-order-2026-12-09T21-26-55-797Z.json)). X12 sends an order first seen as an update; X13 repeats an update while the mismatch is open: before the second fix, no invoice and a repeated alert (39 of 41, [evidence](../../evidence/run-before-fix-pay-later-2026-12-09T22-00-29-737Z.json)).

## Why this fix

A second trigger listens to `orders/updated`. Every update, even one whose lines no longer add up (a tip added later), goes through the same Xero lookup. If an invoice exists, its total is compared with the new Shopify total; a difference sends one alert with the order, invoice number, status and both totals, and later updates with the same mismatch stay quiet. If no invoice exists, the order is invoiced like a new one, unless it was placed before `invoiceOrdersFrom` in Settings, so switching the workflow on does not invoice old orders.

The workflow never edits Xero: an approved invoice needs a credit note, which is an accounting decision.

## Out of scope

- An edit that keeps the same total (swapped lines, another tax rate) is not flagged.
- Refunds and cancellations need a credit-note flow of their own.
- A real Shopify `orders/updated` delivery: the test stand posts the payload to a webhook, like the existing `orders/create` path.
