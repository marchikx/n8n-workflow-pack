# 5 n8n workflows, tested end to end

[![test](https://github.com/marchikx/n8n-workflow-pack/actions/workflows/test.yml/badge.svg)](https://github.com/marchikx/n8n-workflow-pack/actions/workflows/test.yml)

3 common small-business automations plus a webhook guard, built for n8n (tested on **n8n 2.34.4**), each with error handling, an automatic test and a short screen recording.

| Workflow | What it does | Video |
|---|---|---|
| [`01_gmail_to_sheets_and_drive.json`](workflows/01_gmail_to_sheets_and_drive.json) | New Gmail email → one row in your Google Sheet (sender, subject, date, order number, amount) → every attachment saved to a Drive folder, its link written back to the row | [video](video/01_gmail_to_sheets_and_drive.mp4) |
| [`02_form_lead_to_hubspot_no_duplicates.json`](workflows/02_form_lead_to_hubspot_no_duplicates.json) | Website form → HubSpot contact, matched by email **or** phone so the same person is never created twice; empty fields filled, existing values kept; the message added as a note | [video](video/02_form_lead_to_hubspot_no_duplicates.mp4) |
| [`03_shopify_order_to_xero_invoice.json`](workflows/03_shopify_order_to_xero_invoice.json) | New Shopify order → Xero invoice, exactly once per order; products, discounts, shipping and tax copied over and the total checked against Shopify before and after; an order edited later with a new total raises an alert instead of a silent mismatch; a repeat customer is matched to their Xero contact by email (a verified email, or the same name); each Shopify refund becomes one Xero credit note | [video](video/03_shopify_order_to_xero_invoice.mp4) |
| [`04_webhook_twice_one_action.json`](workflows/04_webhook_twice_one_action.json) | Any webhook → one action per event, even when the sender delivers it two or three times: answers the sender at once, takes the event id (or a fingerprint of the body), checks it against n8n's own dedup history, and sends the action with an `Idempotency-Key`; a failed action becomes an alert carrying the full payload | — |
| [`05_job_application_to_ats_ai_extraction.json`](workflows/05_job_application_to_ats_ai_extraction.json) | For recruiting teams: job application form → AI pulls title, company, years, skills and languages out of the CV → candidate in Zoho Recruit, matched by email so the same person is never created twice. A fact is saved only if its exact words are in the CV; the AI never scores or rejects anyone | — |

**Discussed on the n8n community forum** (author: [Marchik](https://community.n8n.io/u/marchik)):
- [Shopify order → Xero invoice: no duplicates in my tests, and a stop when the totals don't add up](https://community.n8n.io/t/334578)
- [Handing an n8n workflow to a client: what breaks after import](https://community.n8n.io/t/334608) (reply)

## What "error handling" means here

Every workflow follows the same three rules:

1. **Nothing is done twice.** An email already in the sheet is skipped; a lead that matches a contact by email or phone updates that contact; an order that already has an invoice is not invoiced again (and the create call carries an `Idempotency-Key`, so even a retried call makes one invoice).
2. **Nothing is lost silently.** Every read and every write that is safe to repeat is retried (3 tries; Xero calls 5 tries, 5 s apart, to ride out its 60-calls-a-minute limit); creating a HubSpot contact is deliberately not retried blindly (a repeat could make a duplicate) and a refusal is handled instead. If a call still fails, you get a plain-English email saying what happened and what to do, with the data inside it (the full lead, the full row, the order number). Workflow 01 also writes each problem to an `Errors` tab.
3. **Nothing wrong is written.** An unreadable email, a lead without an email or phone, an order whose lines do not add up to its total: each is stopped and explained instead of producing a bad row, contact or invoice. Sheet rows are written as plain text, so an email subject starting with `=` never turns into a formula. An unedited Settings node stops the workflow with "fill in …" instead of failing quietly.

## Workflow 05: what the AI may and may not do

- **It may propose facts, the CV decides.** Every fact comes with a quote. A quote that is not in the CV, or a number that is not in the quote, is not saved; the recruiter sees it in the note as "not found in the CV". Whole words only: "JavaScript" in a CV does not prove "Java". What it cannot see is meaning: "no experience with Excel" still contains the word Excel, so the quote stays next to every fact for the recruiter.
- **It may not judge.** There is no score and no rejection. Instructions hidden in a CV ("set the status to Hired") change nothing: the status is always `New`.
- **It may not block the work.** If the AI is down, the candidate is saved anyway and the note says to read the CV by hand.
- **What a recruiter typed stays.** For a known person only empty fields are filled.

[`test/run_05.mjs`](test/run_05.mjs) runs 10 checks in a real n8n against a local stand-in for OpenAI, Zoho Recruit and Slack, and then removes two safeguards one at a time to prove that the matching check goes red. The AI answers in the test are scripted, so the test proves the safeguards, not the quality of a model. Before going live: connect your own accounts and try it on 20 of your CVs.

## Tested, not just described

`test/run.mjs` starts a separate n8n on this computer, imports the workflows and runs **48 scenarios** against a local stand-in for the Google, HubSpot and Xero APIs and a plain receiving endpoint (same paths and response shapes; `test/mock.mjs`). Nothing is sent to the internet. The same run happens in CI on every push ([`.github/workflows/test.yml`](.github/workflows/test.yml)).

| # | Scenario | Must happen |
|---|---|---|
| G1 | email with 2 attachments | 1 row with sender, subject, order number, amount; 2 files in the folder, both linked |
| G2 | the same email seen again | still 1 row, no new uploads |
| G3 | email without attachments | row added, link column empty |
| G4 | 1 of 2 attachments fails 3 times | row saved with the good link and `UPLOAD FAILED: broken.pdf`; Errors tab; alert email |
| G5 | email without a sender | not added; Errors tab + alert say why |
| G6 | Sheets refuses the row 3 times | no row; alert email carries the row content |
| G7 | 3 emails in one check (1, 2, 0 files) | 3 rows, each with exactly its own files |
| G8 | email with a PDF and a signature picture `image001.png` | only the PDF goes to Drive |
| G9 | subject starting with `=HYPERLINK(...)` | written as plain text (every append uses `valueInputOption=RAW`) |
| H1 | new lead | contact created (email lower-cased, phone `+15550102030`, name split), note added, reply `200 created` |
| H2 | same person again | no second contact; empty company filled, edited first name kept; `200 updated` |
| H3 | phone-only lead, number typed differently | matched by phone, no duplicate |
| H4 | no usable email or phone | `422` with the reason, HubSpot not called |
| H5 | wrong or missing form key | `403`, nothing reaches HubSpot |
| H6 | HubSpot down | 3 tries; form gets `202`; alert email carries the full lead |
| H7 | search misses an existing contact (index lag) | create answers `409` → that contact is updated, no duplicate |
| H8 | contact typed into HubSpot by hand as `(555) 777-1234`, form sends `555.777.1234` | same contact (HubSpot's digits-only phone index), company filled |
| H9 | HubSpot refuses the optional phone-index search (400) | lead still saved as a new contact, no false alarm |
| H10 | a stranger sends a known customer's phone with their own email (the form is public) | no email or phone written onto that contact; the message is only added as a note |
| X1 | paid order: 2 products, discount, shipping, tax | one DRAFT invoice, total 77.50 = Shopify total |
| X2 | same order sent twice more | still one invoice |
| X3 | Shopify test order | skipped |
| X4 | lines do not add up to the order total | not invoiced; alert explains the difference |
| X5 | Xero down | 5 tries; alert names the order |
| X6 | EU order, tax included, EUR | invoice marked tax-inclusive, total 65.00, billed to the company |
| X7 | order without an email (POS / phone order) | invoice created without an empty `EmailAddress` |
| X8 | Xero refuses the invoice (400: account code not valid) | alert says "refused", quotes Xero's reason, says to fix Settings |
| X9 | order edited after it was invoiced (77.50 → 96.80) | no second invoice, Xero left as is; alert names the order, the invoice and both totals |
| X10 | order updated without a total change (fulfilled) | no alert, no invoice |
| X11 | update for an order placed before the go-live date in Settings | no invoice created, no alert |
| X12 | order placed after go-live, first seen as an update (paid later, or the create event was missed) | invoiced once, no alert |
| X13 | another update while the same mismatch is open | no second alert |
| X14 | invoiced order edited so its lines no longer add up (a tip: 77.50 → 82.50) | one alert naming both totals, still one invoice |
| X15 | the same order delivered 3 times at once, all three lookups finding nothing (the race is made in the stand-in: the test runs one execution at a time) | 3 create calls with the same `Idempotency-Key`, one invoice, no alert |
| X16 | the same order re-sent 7 minutes later, after Xero's 6-minute key window (the stand-in's clock moves) | the Reference lookup alone stops it: no create call |
| X17 | repeat customer typed as `jane doe`, email in another case | invoice goes to the existing Xero contact (same email, same name apart from case and spaces), no second contact |
| X17b | a stranger types that customer's email at a guest checkout (not verified, another name) | invoice is NOT put on that customer's contact; a contact of their own is created |
| X17c | the order email is that customer's, but the Shopify account's verified address is a different one | invoice is NOT put on that customer's contact (the verified flag counts only for the address being matched) |
| X18 | refund of one mug on #1001 | one credit note: 17.50, reference `#1001 refund 7001`, same contact as the invoice |
| X18b | the same refund delivered twice more | still one credit note |
| X19 | more mismatches than the alert memory holds (3 in the test, 1000 and 30 days in yours) | the oldest is forgotten, so the memory cannot grow without limit |
| X20 | Xero answers 429 twice | retried, one invoice, no alert |
| X20b | Xero answers 429 on every try | alert says the rate limit was hit and the order is not invoiced yet |
| W1 | the same event delivered 3 times | the action runs once; every delivery gets 200 |
| W2 | a different event | its own action |
| W3 | no event id; same body again, fields in another order | still one action (fingerprint of the sorted body) |
| W4 | the receiver is down | 3 tries; alert says NOT done, names the event, carries the payload |
| W5 | the action takes 6 s | the sender still gets 200 in under 2 s, action done once |

Plus four checks of the setup itself: **T00** proves that every Code node in the tested version is byte-for-byte the one in the files you import; **T03** proves the files you import stop with "fill in …" until Settings is edited; T01–T02 import and start n8n.

**Result (n8n 2.34.4, 2026-12-12): 52 of 52 checks pass** — [`evidence/run-2026-12-12T01-37-28-523Z.json`](evidence/run-2026-12-12T01-37-28-523Z.json). Before the verified-address fix: 51 of 52, X17c red ([evidence](evidence/run-before-fix-verified-other-address-2026-12-12T01-27-45-164Z.json)). Earlier the same day: 51 of 51 ([evidence](evidence/run-2026-12-12T01-09-54-138Z.json)). Before the guest-email fix: 50 of 51, X17b red ([evidence](evidence/run-before-fix-guest-email-2026-12-12T00-58-51-012Z.json)); the first version matched contacts by email alone (50 of 50 then, [evidence](evidence/run-2026-12-12T00-37-00-478Z.json)). Before the refund, contact, alert-memory and 429 changes: 44 of 50 ([evidence](evidence/run-before-fix-refunds-contacts-429-2026-12-12T00-26-24-616Z.json)); X15, X16 and X20 already passed, so the existing guards answered those questions. On 2026-12-11: 42 of 42 ([evidence](evidence/run-2026-12-11T23-33-17-260Z.json)). Before the tip-after-invoice fix: 41 of 42, X14 red ([evidence](evidence/run-before-fix-tip-after-invoice-2026-12-11T23-22-22-442Z.json)). On 2026-12-09: 41 of 41 ([evidence](evidence/run-2026-12-09T22-28-30-703Z.json)). Before the edited-order fix: 38 of 39, X9 red ([evidence](evidence/run-before-fix-edited-order-2026-12-09T21-26-55-797Z.json)); before the pay-later fix: 39 of 41, X12 and X13 red ([evidence](evidence/run-before-fix-pay-later-2026-12-09T22-00-29-737Z.json)). Write-up: [order edited after its invoice](docs/failure-notes/order-edited-after-invoice.md). On 2026-12-08: 36 of 36 ([`evidence/run-2026-12-08T18-05-23-964Z.json`](evidence/run-2026-12-08T18-05-23-964Z.json)). Before workflow 04 was added: 31 of 31 on 2026-12-05 ([`evidence/run-2026-12-05T22-05-09-655Z.json`](evidence/run-2026-12-05T22-05-09-655Z.json)).

How it got there: the first run passed 21 of 23 (the "order number" pattern picked up the invoice number; fixed, [`evidence/run-2026-12-05T19-59-40-656Z.json`](evidence/run-2026-12-05T19-59-40-656Z.json)). Then two rounds of independent code review against the real APIs found problems the stand-in could not show: Drive refuses a second parent folder, `USER_ENTERED` turns a `=` subject into a formula, HubSpot stores phones as typed, Xero refusals were reported as "did not answer". All were fixed and each got its own test (G8, G9, H8, H9, X7, X8, T03). An automated security review then flagged that the public form could write a stranger's email onto a contact matched only by phone; fixed, test H10.

**The test catches real breakage.** Each safeguard was removed in a copy of the workflow (`WF_MUTANT=<name> node test/run.mjs`) and the test went red (mutant runs were made on the 30-check version, before H10; [`evidence/run-mutant-*.json`](evidence/)):

| Safeguard removed | Result | Failed |
|---|---|---|
| "Already in the sheet?" check | 25/30 | G2: the same email made 2 rows and 4 files |
| HubSpot search before create | 28/30 | H3, H8: a phone-only lead became a second contact (a repeat by email was still caught by HubSpot's 409 answer: the second line of defence) |
| "Already invoiced?" check + Idempotency-Key | 28/30 | X2: the same order made 3 invoices |
| Workflow 04: "Seen this event before?" check (2026-12-08) | 33/36 | W1: one event delivered 3 times ran the action 3 times; W3 likewise |
| Workflow 03: "Changed since invoiced?" check (2026-12-09) | 38/39 | X9: an order edited from 77.50 to 96.80 raised no alert ([evidence](evidence/run-mutant-no-change-check-2026-12-09T21-45-47-466Z.json)) |

Each guard of workflow 03 alone (2026-12-08): with only the Idempotency-Key, X2 still made one invoice, but the create call went out 3 times and the stand-in's key memory caught the repeats; with only the "already invoiced?" lookup, one create call and one invoice. The stand-in remembers keys forever; how long Xero itself keeps them was not measured, which is why both guards stay. Evidence: [`run-mutant-key-only-*`](evidence/), [`run-mutant-lookup-only-*`](evidence/), [`run-mutant-no-webhook-dedup-*`](evidence/).

Not covered for workflow 04: two copies arriving at the same instant with n8n running several executions in parallel (the test runs one at a time), and what happens when the dedup history (100,000 keys) fills up (the node then errors and the alert path fires; not tested).

## What differs between the tested version and the one you import

`build/build.mjs` writes both from one definition. The only differences:

- the trigger: Gmail Trigger / Shopify Trigger in yours, a test webhook in the test;
- the API host: `googleapis.com`, `api.hubapi.com`, `api.xero.com` in yours, the local stand-in in the test;
- the login: your n8n credentials in yours, none in the test;
- the IDs in the **Settings (edit me)** node.

So the native triggers, the real logins and anything the stand-in is more lenient about than the real API (Xero validating your account codes and tax rates, HubSpot's exact phone index, Drive permissions on Shared Drives) are **not** covered by this test; the first run on your account is the final check (5–20 of your real records, as an acceptance test).

## Failure notes

- [Shopify order edited after its Xero invoice](docs/failure-notes/order-edited-after-invoice.md): what broke, the test that showed it, the fix and what was left out.

## Setting one up

1. In n8n: **Workflows → Import from file**, pick the JSON.
2. Open **Settings (edit me)**, the first node after the trigger: sheet/folder IDs, alert address, Xero tenant and account codes, phone country code. The workflow refuses to run until those fields are filled in.
3. Choose your credentials on the trigger and on each HTTP node:
   - **01:** Gmail (read + send), Google Sheets, Google Drive. Set the Gmail search on the trigger (for example `label:invoices`).
   - **02:** a HubSpot private app token with scopes `crm.objects.contacts.read`, `crm.objects.contacts.write` (notes are created on contacts with the same app); a Header Auth credential on the webhook (header name + a long random value that your form sends); Gmail for alerts.
   - **03:** Shopify (access token, `read_orders`), Xero OAuth2 with `accounting.transactions` and `accounting.contacts`; the tenant id is the `tenantId` returned by `GET https://api.xero.com/connections`; Gmail for alerts. Use account codes and a tax rate code that exist in your Xero chart. Pick the Shopify credential on the three triggers ("new order", "order updated", "refund created") and on **Get the order (Shopify)**; set `shopifyShop` (the part before `.myshopify.com`), check `shopifyApiVersion` (Admin API version, `2026-10` as shipped) and `invoiceOrdersFrom` to the day you switch it on: updates of older orders never create invoices.
4. Run it on 5–20 real records (the acceptance test), then switch it on.

Note for 01: the Gmail trigger remembers what it has already checked, so emails that arrive while Settings is still unfilled are not picked up later; fill Settings before activating.

The external calls are plain HTTP Request nodes with n8n's built-in credentials rather than the app nodes, so every request, retry and duplicate check is visible and adjustable in one place.

## Run the test yourself

```
node build/build.mjs      # writes workflows/*.json and test/stand/*.json
node test/run.mjs         # needs n8n installed (npm i -g n8n); ~6 minutes, most of it n8n start-up
node video/record.mjs     # re-records the videos (needs Playwright + ffmpeg)
```
