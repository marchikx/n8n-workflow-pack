# Three ready n8n workflows, tested end to end

The three automations clients ask for most often on freelance boards, built for n8n (tested on **n8n 2.34.4**), each with error handling, an automatic test and a short screen recording.

| Workflow | What it does | Video |
|---|---|---|
| [`01_gmail_to_sheets_and_drive.json`](workflows/01_gmail_to_sheets_and_drive.json) | New Gmail email → one row in your Google Sheet (sender, subject, date, order number, amount) → every attachment saved to a Drive folder, its link written back to the row | [video](video/01_gmail_to_sheets_and_drive.mp4) |
| [`02_form_lead_to_hubspot_no_duplicates.json`](workflows/02_form_lead_to_hubspot_no_duplicates.json) | Website form → HubSpot contact, matched by email **or** phone so the same person is never created twice; empty fields filled, existing values kept; the message added as a note | [video](video/02_form_lead_to_hubspot_no_duplicates.mp4) |
| [`03_shopify_order_to_xero_invoice.json`](workflows/03_shopify_order_to_xero_invoice.json) | New Shopify order → Xero invoice, exactly once per order; products, discounts, shipping and tax copied over and the total checked against Shopify before and after | [video](video/03_shopify_order_to_xero_invoice.mp4) |

All data in this repository is invented.

## What "error handling" means here

Every workflow follows the same three rules:

1. **Nothing is done twice.** An email already in the sheet is skipped; a lead that matches a contact by email or phone updates that contact; an order that already has an invoice is not invoiced again (and the create call carries an `Idempotency-Key`, so even a retried call makes one invoice).
2. **Nothing is lost silently.** Every read and every write that is safe to repeat is retried (3 tries); creating a HubSpot contact is deliberately not retried blindly (a repeat could make a duplicate) and a refusal is handled instead. If a call still fails, you get a plain-English email saying what happened and what to do, with the data inside it (the full lead, the full row, the order number). Workflow 01 also writes each problem to an `Errors` tab.
3. **Nothing wrong is written.** An unreadable email, a lead without an email or phone, an order whose lines do not add up to its total: each is stopped and explained instead of producing a bad row, contact or invoice. Sheet rows are written as plain text, so an email subject starting with `=` never turns into a formula. An unedited Settings node stops the workflow with "fill in …" instead of failing quietly.

## Tested, not just described

`test/run.mjs` starts a separate n8n on this computer, imports the workflows and runs **27 scenarios** against a local stand-in for the Google, HubSpot and Xero APIs (same paths and response shapes; `test/mock.mjs`). Nothing is sent to the internet.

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
| X5 | Xero down | 3 tries; alert names the order |
| X6 | EU order, tax included, EUR | invoice marked tax-inclusive, total 65.00, billed to the company |
| X7 | order without an email (POS / phone order) | invoice created without an empty `EmailAddress` |
| X8 | Xero refuses the invoice (400: account code not valid) | alert says "refused", quotes Xero's reason, says to fix Settings |

Plus four checks of the setup itself: **T00** proves that every Code node in the tested version is byte-for-byte the one in the files you import; **T03** proves the files you import stop with "fill in …" until Settings is edited; T01–T02 import and start n8n.

**Result (n8n 2.34.4, 2026-12-05): 31 of 31 checks pass** — [`evidence/run-2026-12-05T22-05-09-655Z.json`](evidence/run-2026-12-05T22-05-09-655Z.json).

How it got there, kept honestly: the first run scored 21/23 (the "order number" pattern picked up the invoice number; fixed, [`evidence/run-2026-12-05T19-59-40-656Z.json`](evidence/run-2026-12-05T19-59-40-656Z.json)). Then two rounds of independent code review against the real APIs (6/10, then 7.5/10) found problems the stand-in could not show: Drive refuses a second parent folder, `USER_ENTERED` turns a `=` subject into a formula, HubSpot stores phones as typed, Xero refusals were reported as "did not answer". All were fixed and each got its own test (G8, G9, H8, H9, X7, X8, T03). An automated security review then flagged that the public form could write a stranger's email onto a contact matched only by phone; fixed, test H10.

**The test catches real breakage.** Each safeguard was removed in a copy of the workflow (`WF_MUTANT=<name> node test/run.mjs`) and the test went red (mutant runs were made on the 30-check version, before H10; [`evidence/run-mutant-*.json`](evidence/)):

| Safeguard removed | Result | Failed |
|---|---|---|
| "Already in the sheet?" check | 25/30 | G2: the same email made 2 rows and 4 files |
| HubSpot search before create | 28/30 | H3, H8: a phone-only lead became a second contact (a repeat by email was still caught by HubSpot's 409 answer: the second line of defence) |
| "Already invoiced?" check + Idempotency-Key | 28/30 | X2: the same order made 3 invoices |

## What differs between the tested version and the one you import

`build/build.mjs` writes both from one definition. The only differences:

- the trigger: Gmail Trigger / Shopify Trigger in yours, a test webhook in the test;
- the API host: `googleapis.com`, `api.hubapi.com`, `api.xero.com` in yours, the local stand-in in the test;
- the login: your n8n credentials in yours, none in the test;
- the IDs in the **Settings (edit me)** node.

So the native triggers, the real logins and anything the stand-in is more lenient about than the real API (Xero validating your account codes and tax rates, HubSpot's exact phone index, Drive permissions on Shared Drives) are **not** covered by this test; the first run on your account is the final check (5–20 of your real records, as an acceptance test).

## Setting one up

1. In n8n: **Workflows → Import from file**, pick the JSON.
2. Open **Settings (edit me)**, the first node after the trigger: sheet/folder IDs, alert address, Xero tenant and account codes, phone country code. The workflow refuses to run until the placeholders are replaced.
3. Choose your credentials on the trigger and on each HTTP node:
   - **01:** Gmail (read + send), Google Sheets, Google Drive. Set the Gmail search on the trigger (for example `label:invoices`).
   - **02:** a HubSpot private app token with scopes `crm.objects.contacts.read`, `crm.objects.contacts.write` (notes are created on contacts with the same app); a Header Auth credential on the webhook (header name + a long random value that your form sends); Gmail for alerts.
   - **03:** Shopify (access token, `read_orders`), Xero OAuth2 with `accounting.transactions` and `accounting.contacts`; the tenant id is the `tenantId` returned by `GET https://api.xero.com/connections`; Gmail for alerts. Use account codes and a tax rate code that exist in your Xero chart.
4. Run it on 5–20 real records (the acceptance test), then switch it on.

Note for 01: the Gmail trigger remembers what it has already checked, so emails that arrive while Settings is still unfilled are not picked up later; fill Settings before activating.

The external calls are plain HTTP Request nodes with n8n's built-in credentials rather than the app nodes, so every request, retry and duplicate check is visible and adjustable in one place.

## Run the test yourself

```
node build/build.mjs      # writes workflows/*.json and test/stand/*.json
node test/run.mjs         # needs n8n installed (npm i -g n8n); ~6 minutes, most of it n8n start-up
node video/record.mjs     # re-records the videos (needs Playwright + ffmpeg)
```
