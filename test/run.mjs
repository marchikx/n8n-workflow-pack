// Real run: a separate n8n (2.34.4) on 127.0.0.1:5684 in a temp folder + the local API stand-in on 127.0.0.1:4031.
// Nothing is sent to the internet; your own ~/.n8n is not touched.
// Run:      node docs/БІРЖІ/workflows/test/run.mjs
// Mutant:   WF_MUTANT=<name> node .../run.mjs   (names in MUTANTS below; the matching test must go red)
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll, MOCK } from "../build/build.mjs";
import { createMock } from "./mock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE = path.resolve(HERE, "../evidence");
const N8N_DIR = path.join(os.tmpdir(), "n8n-wf-pack-test");
const WF_TMP = path.join(os.tmpdir(), "n8n-wf-pack-import");
const PORT = 5684, MOCK_PORT = Number(new URL(MOCK).port);
const BASE = `http://127.0.0.1:${PORT}/webhook`;
const FORM_KEY = "test-form-key-0123456789";
const MUTANT = process.env.WF_MUTANT || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Each mutant removes one safeguard; the test that guards it must fail.
const MUTANTS = {
  "no-sheet-dedup": (set) => { const w = set["01_gmail_to_sheets_and_drive.json"]; w.connections["Already in the sheet?"].main[0] = [{ node: "Restore email", type: "main", index: 0 }]; },
  "no-crm-search": (set) => { const w = set["02_form_lead_to_hubspot_no_duplicates.json"]; w.nodes.find((n) => n.name === "Decide").parameters.jsCode = w.nodes.find((n) => n.name === "Decide").parameters.jsCode.replace("const match = byEmail ?? byPhone ?? null;", "const match = null;"); },
  "no-webhook-dedup": (set) => { const w = set["04_webhook_twice_one_action.json"]; w.connections["Delivery key"].main[0] = [{ node: "Do the action (once)", type: "main", index: 0 }]; },
  // Each guard alone (asked on the forum, topic 334578): X2 should still make one invoice with only one of the two guards left.
  "key-only": (set) => { const w = set["03_shopify_order_to_xero_invoice.json"]; w.connections["Already invoiced?"].main[0] = [{ node: "Create invoice in Xero", type: "main", index: 0 }]; },
  "lookup-only": (set) => { const w = set["03_shopify_order_to_xero_invoice.json"]; w.nodes.find((n) => n.name === "Create invoice in Xero").parameters.headerParameters.parameters.pop(); },
  // Workflow 03 without the "changed since invoiced?" check: an edited order must make X9 go red.
  "no-change-check": (set) => { const w = set["03_shopify_order_to_xero_invoice.json"]; w.connections["Not invoiced yet?"].main[1] = []; },
  "no-invoice-check": (set) => { const w = set["03_shopify_order_to_xero_invoice.json"]; w.connections["Already invoiced?"].main[0] = [{ node: "Create invoice in Xero", type: "main", index: 0 }]; w.nodes.find((n) => n.name === "Create invoice in Xero").parameters.headerParameters.parameters.pop(); },
};

const env = {
  ...process.env, N8N_USER_FOLDER: N8N_DIR, N8N_PORT: String(PORT), N8N_LISTEN_ADDRESS: "127.0.0.1", N8N_HOST: "127.0.0.1",
  WEBHOOK_URL: `http://127.0.0.1:${PORT}/`, N8N_DIAGNOSTICS_ENABLED: "false", N8N_VERSION_NOTIFICATIONS_ENABLED: "false",
  N8N_TEMPLATES_ENABLED: "false", N8N_PERSONALIZATION_ENABLED: "false", N8N_SECURE_COOKIE: "false",
  N8N_RUNNERS_BROKER_PORT: "5685", N8N_CONCURRENCY_PRODUCTION_LIMIT: "1",
};
function cli(args) {
  const r = spawnSync("n8n", args, { env, shell: true, encoding: "utf8", timeout: 240000 });
  if (r.status !== 0) throw new Error(`n8n ${args.join(" ")} -> exit ${r.status}\n${`${r.stdout || ""}${r.stderr || ""}`.slice(-1500)}`);
  return `${r.stdout || ""}${r.stderr || ""}`;
}

const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};
const mock = createMock();
const S = mock.state;
async function until(ok, ms = 30000) { const t = Date.now(); while (Date.now() - t < ms) { if (ok()) return true; await sleep(400); } return ok(); }
const settle = () => sleep(2500);
const post = async (p, body, headers = {}) => { const r = await fetch(`${BASE}/${p}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.text() }; };

// ---------- test data (all invented) ----------
const b64 = (s) => Buffer.from(s).toString("base64");
const email = (id, extra = {}) => ({ id, from: "billing@acme-supplies.example", from_name: "Acme Supplies", subject: `Invoice INV-${id.slice(-4)} for order #PO-7731`, date: "2026-12-05T09:15:00Z", text: "Hello,\nPlease find attached invoice. Total due: $1,284.50\nThanks", files: [], ...extra });
const pdf = (name, content = "%PDF-1.4 demo invoice") => ({ name, mime: "application/pdf", b64: b64(content) });
const csv = (name) => ({ name, mime: "text/csv", b64: b64("sku,qty\nA-1,2\n") });

const order = (id, extra = {}) => ({
  id, name: `#${id}`, email: "jane.doe@example.com", test: false, financial_status: "paid", currency: "USD", taxes_included: false,
  created_at: "2026-12-05T10:00:00-05:00", customer: { first_name: "Jane", last_name: "Doe", email: "jane.doe@example.com" }, billing_address: { company: "" },
  line_items: [
    { title: "Ceramic Mug", variant_title: "Blue", sku: "MUG-B", quantity: 2, price: "18.00", discount_allocations: [{ amount: "3.60" }], tax_lines: [{ price: "2.59", rate: 0.08 }] },
    { title: "Coffee Beans 1kg", sku: "BEAN-1", quantity: 1, price: "32.00", discount_allocations: [], tax_lines: [{ price: "2.56", rate: 0.08 }] },
  ],
  shipping_lines: [{ title: "Standard", price: "7.95", discounted_price: "7.95", tax_lines: [] }],
  // 36 - 3.60 + 32 + 7.95 = 72.35 net; tax 5.15; total 77.50
  total_price: "77.50", ...extra,
});

let n8n;
const logFile = path.join(N8N_DIR, "n8n-run.log");
try {
  // 0. build both versions and prove the Code nodes are identical in what the client gets and what is tested
  const built = buildAll();
  let same = 0, diff = [];
  for (const f of Object.keys(built.prod)) {
    const prodCode = Object.fromEntries(built.prod[f].nodes.filter((n) => n.type === "n8n-nodes-base.code" && n.name !== "Settings (edit me)").map((n) => [n.name, n.parameters.jsCode]));
    for (const n of built.stand[f].nodes.filter((n) => n.type === "n8n-nodes-base.code" && n.name !== "Settings (edit me)" && !n.name.startsWith("Test:"))) {
      if (prodCode[n.name] === n.parameters.jsCode) same++; else diff.push(`${f}:${n.name}`);
    }
  }
  record("T00 tested logic = shipped logic (every Code node identical in both versions)", diff.length === 0 && same > 20, { identical: same, different: diff });
  // T03: the client version refuses to run until Settings is filled in (instead of failing quietly against PUT-YOUR-... IDs)
  const guards = Object.values(built.prod).map((w) => {
    const js = w.nodes.find((n) => n.name === "Settings (edit me)").parameters.jsCode;
    try { new Function("$input", js)({ all: () => [{ json: {} }] }); return "ran"; } catch (e) { return String(e.message).slice(0, 80); }
  });
  record("T03 unedited Settings stops the client version with 'fill in ...' (all 4 workflows)", guards.every((g) => g.startsWith("Settings (edit me): fill in")), guards);
  if (MUTANT) { MUTANTS[MUTANT](built.stand); console.log(`*** MUTANT: ${MUTANT}`); }

  fs.rmSync(N8N_DIR, { recursive: true, force: true }); fs.mkdirSync(N8N_DIR, { recursive: true });
  fs.rmSync(WF_TMP, { recursive: true, force: true }); fs.mkdirSync(WF_TMP, { recursive: true });
  for (const [f, w] of Object.entries(built.stand)) fs.writeFileSync(path.join(WF_TMP, f), JSON.stringify(w));
  const credFile = path.join(os.tmpdir(), "n8n-wf-pack-cred.json");
  fs.writeFileSync(credFile, JSON.stringify([{ id: "stdFormKey0001", name: "Lead form key (test)", type: "httpHeaderAuth", data: { name: "X-Form-Key", value: FORM_KEY } }]));
  const t0 = Date.now();
  cli(["import:credentials", `--input="${credFile}"`]);
  cli(["import:workflow", "--separate", `--input="${WF_TMP}"`]);
  for (const w of Object.values(built.stand)) cli(["publish:workflow", `--id=${w.id}`]);
  record("T01 import + publish 4 workflows and 1 credential", true, `${Math.round((Date.now() - t0) / 1000)} s`);

  await mock.listen(MOCK_PORT);
  const log = fs.openSync(logFile, "w");
  n8n = spawn("n8n", ["start"], { env, shell: true, stdio: ["ignore", log, log], detached: process.platform !== "win32" });
  const ts = Date.now();
  let hooks = false;
  while (Date.now() - ts < 300000) { try { const r = await fetch(`${BASE}/test-order`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); if (r.status !== 404) { hooks = true; break; } } catch {} await sleep(2000); }
  record("T02 n8n started, webhooks registered", hooks, `${Math.round((Date.now() - ts) / 1000)} s`);
  if (!hooks) throw new Error("webhooks were not registered");
  // The warm-up POSTs above start real executions of workflow 03 (an empty order ends in an alert email).
  // On a slow machine they finish after a fixed pause, so wait until the stub has been quiet for 5 s before counting anything.
  for (let seen = -1, tq = Date.now(); S.calls.length !== seen && Date.now() - tq < 120000; ) { seen = S.calls.length; await sleep(5000); }
  console.log(`warm-up executions made ${S.calls.length} stub calls (${S.mails.length} alert emails); cleared`);
  mock.reset();

  // ===================== 01 Gmail -> Sheets -> Drive =====================
  S.sheets.Emails = [["message_id", "received_at", "from_email", "from_name", "subject", "order_number", "amount", "attachments", "drive_links", "status"]];
  await post("test-email", { emails: [email("m-0001", { files: [pdf("invoice-0001.pdf"), csv("items.csv")] })] });
  await until(() => S.sheets.Emails.length >= 2);
  await settle();
  const r1 = S.sheets.Emails[1] ?? [];
  const inFolder = Object.values(S.files).filter((f) => f.parents.includes("test-folder"));
  record("G1 email with 2 attachments -> 1 row with sender, subject, order number, amount; 2 files in the Drive folder, both linked in the row",
    S.sheets.Emails.length === 2 && r1[0] === "m-0001" && r1[2] === "billing@acme-supplies.example" && r1[5] === "PO-7731" && r1[6] === "1,284.50" && inFolder.length === 2
      && inFolder.map((f) => f.name).sort().join() === "invoice-0001.pdf,items.csv" && r1[8].split("\n").length === 2 && r1[8].includes("drive.google.com") && r1[9] === "ok" && S.mails.length === 0,
    { row: r1, filesInFolder: inFolder.map((f) => f.name), alerts: S.mails.length });

  await post("test-email", { emails: [email("m-0001", { files: [pdf("invoice-0001.pdf"), csv("items.csv")] })] });
  await settle(); await settle();
  record("G2 the same email seen again (inbox re-check) -> still 1 row, no new uploads", S.sheets.Emails.length === 2 && Object.keys(S.files).length === 2, { rows: S.sheets.Emails.length - 1, files: Object.keys(S.files).length });

  await post("test-email", { emails: [email("m-0002", { subject: "Quick question", text: "No attachment here." })] });
  await until(() => S.sheets.Emails.length >= 3); await settle();
  const r3 = S.sheets.Emails[2] ?? [];
  record("G3 email without attachments -> row added, links empty, extra fields empty when not found", r3[0] === "m-0002" && r3[7] === "" && r3[8] === "" && r3[5] === "" && r3[9] === "ok", { row: r3 });

  S.fail.uploadNamesWith = "FAIL_UPLOAD";
  await post("test-email", { emails: [email("m-0003", { files: [pdf("good.pdf"), pdf("broken.pdf", "FAIL_UPLOAD corrupted")] })] });
  await until(() => S.sheets.Emails.length >= 4 && S.mails.length >= 1, 45000); await settle();
  const r4 = S.sheets.Emails[3] ?? [];
  const uploadTries = S.calls.filter((c) => c.startsWith("PATCH /upload/drive/v3/files/")).length;
  record("G4 one attachment fails to upload (after 3 tries) -> row still saved with the good link + 'UPLOAD FAILED: broken.pdf'; Errors tab row; alert email",
    r4[0] === "m-0003" && r4[8].includes("drive.google.com") && r4[8].includes("UPLOAD FAILED: broken.pdf") && r4[9] === "attachment problem"
      && (S.sheets.Errors ?? []).some((e) => e[1] === "attachment not saved" && e[2] === "m-0003") && S.mails.some((m) => m.subject.includes("attachment not saved") && m.body.includes("broken.pdf")),
    { row: r4, errorsTab: S.sheets.Errors, mail: S.mails[0]?.subject, uploadCallsSoFar: uploadTries });
  S.fail.uploadNamesWith = "";

  const mails4 = S.mails.length;
  await post("test-email", { emails: [{ id: "m-0004", subject: "no sender", text: "x", date: "2026-12-05T09:00:00Z" }] });
  await until(() => S.mails.length > mails4); await settle();
  record("G5 unreadable email (no sender) -> NOT added; Errors tab + alert email say why", S.sheets.Emails.length === 4 && S.mails.some((m) => m.subject.includes("email not understood")) && S.sheets.Errors.some((e) => e[1] === "email not understood"), { rows: S.sheets.Emails.length - 1, lastMail: S.mails.at(-1)?.subject });

  const mails5 = S.mails.length, appendsBefore = S.calls.filter((c) => /Emails'?!A1:append/.test(c)).length;
  S.fail.sheetsAppend = 3;
  await post("test-email", { emails: [email("m-0005", { subject: "Order #ZX-9001 confirmation" })] });
  await until(() => S.mails.length > mails5, 45000); await settle();
  const appendTries = S.calls.filter((c) => /Emails'?!A1:append/.test(c)).length - appendsBefore;
  record("G6 Google Sheets refuses the row 3 times -> no row, alert email with the row content, 3 tries made",
    S.sheets.Emails.length === 4 && appendTries === 3 && S.mails.some((m) => m.subject.includes("row not saved") && m.body.includes("ZX-9001")), { appendTries, lastMail: S.mails.at(-1)?.subject });

  await post("test-email", { emails: [email("m-0006", { files: [pdf("six-a.pdf")] }), email("m-0007", { subject: "Invoice for order #PO-8000", files: [pdf("seven-a.pdf"), pdf("seven-b.pdf")] }), email("m-0008", { subject: "plain note" })] });
  await until(() => S.sheets.Emails.length >= 7, 45000); await settle();
  const byId = Object.fromEntries(S.sheets.Emails.slice(1).map((r) => [r[0], r]));
  const linkIds = (r) => (r?.[8] ?? "").split("\n").filter(Boolean).map((l) => /d\/(file\d+)/.exec(l)?.[1]);
  const nameOf = (id) => S.files[id]?.name;
  record("G7 three emails in one check (1, 2 and 0 attachments) -> 3 rows, each with exactly its own files (no mix-up)",
    byId["m-0006"] && byId["m-0007"] && byId["m-0008"] && linkIds(byId["m-0006"]).map(nameOf).join() === "six-a.pdf" && linkIds(byId["m-0007"]).map(nameOf).sort().join() === "seven-a.pdf,seven-b.pdf" && byId["m-0008"][8] === "" && byId["m-0007"][5] === "PO-8000",
    { m6: linkIds(byId["m-0006"]).map(nameOf), m7: linkIds(byId["m-0007"]).map(nameOf), m8: byId["m-0008"]?.[8] });

  const filesBefore8 = Object.keys(S.files).length;
  await post("test-email", { emails: [email("m-0009", { subject: "=HYPERLINK(\"http://evil.example\",\"click\") order #PO-9009", files: [pdf("contract.pdf"), { name: "image001.png", mime: "image/png", b64: b64("PNGDATA") }] })] });
  await until(() => S.sheets.Emails.some((r) => r[0] === "m-0009")); await settle();
  const r8 = S.sheets.Emails.find((r) => r[0] === "m-0009") ?? [];
  const newFiles8 = Object.values(S.files).slice(filesBefore8).map((f) => f.name);
  record("G8 signature picture image001.png is not saved to Drive; only the real attachment is", newFiles8.join() === "contract.pdf" && r8[7] === "contract.pdf", { newFiles: newFiles8, attachmentsCol: r8[7] });
  const appendUrls = S.urls.filter((u) => u.includes(":append"));
  record("G9 a subject starting with = is written as plain text (valueInputOption=RAW on every append), never as a formula",
    appendUrls.length > 0 && appendUrls.every((u) => u.includes("valueInputOption=RAW")) && r8[4].startsWith("=HYPERLINK"), { appends: appendUrls.length, rawEverywhere: appendUrls.every((u) => u.includes("valueInputOption=RAW")) });

  // ===================== 02 Form lead -> HubSpot =====================
  mock.reset();
  const H = { "X-Form-Key": FORM_KEY };
  const L1 = await post("lead-in", { name: "Maria Lopez", email: "Maria.Lopez@Example.com ", phone: "(555) 010-2030", company: "Lopez Dental", message: "Need our website form connected to HubSpot." }, H);
  await settle();
  const c1 = S.contacts[0]?.properties ?? {};
  record("H1 new lead -> contact created (email lower-cased, phone +15550102030, first/last split), note with the message, reply 200 created",
    L1.status === 200 && JSON.parse(L1.body).status === "created" && S.contacts.length === 1 && c1.email === "maria.lopez@example.com" && c1.phone === "+15550102030" && c1.firstname === "Maria" && c1.lastname === "Lopez" && c1.lifecyclestage === "lead" && S.notes.length === 1 && S.notes[0].contact === S.contacts[0].id && S.notes[0].body.includes("connected to HubSpot"),
    { http: L1.status, body: L1.body, contact: c1, notes: S.notes.length });

  S.contacts[0].properties.firstname = "María (edited in CRM)";
  delete S.contacts[0].properties.company;
  const L2 = await post("lead-in", { name: "Maria L", email: "maria.lopez@example.com", company: "Lopez Dental Clinic", message: "Second message: also need a booking reminder." }, H);
  await settle();
  const c2 = S.contacts[0].properties;
  record("H2 same person again -> no second contact; empty field filled (company), existing value kept (first name), second note, reply 200 updated",
    L2.status === 200 && JSON.parse(L2.body).status === "updated" && S.contacts.length === 1 && c2.firstname === "María (edited in CRM)" && c2.company === "Lopez Dental Clinic" && S.notes.length === 2,
    { http: L2.status, body: L2.body, contacts: S.contacts.length, firstname: c2.firstname, company: c2.company, notes: S.notes.length });

  const L3 = await post("lead-in", { first_name: "Maria", phone: "+1 555-010-2030", message: "Called from my phone form, no email." }, H);
  await settle();
  record("H3 lead with only a phone, typed differently -> matched to the same contact by phone, no duplicate", L3.status === 200 && JSON.parse(L3.body).status === "updated" && S.contacts.length === 1 && S.notes.length === 3, { http: L3.status, body: L3.body, contacts: S.contacts.length });

  const callsBefore4 = S.calls.length;
  const L4 = await post("lead-in", { name: "No Contact", email: "not-an-email", message: "hi" }, H);
  await settle();
  record("H4 lead without a usable email or phone -> 422 with the reason, HubSpot not called", L4.status === 422 && /no valid email or phone/.test(L4.body) && S.calls.length === callsBefore4, { http: L4.status, body: L4.body });

  const L5 = await post("lead-in", { name: "Spam Bot", email: "bot@example.com" }, { "X-Form-Key": "wrong-key" });
  const L5b = await post("lead-in", { name: "Spam Bot", email: "bot@example.com" });
  await settle();
  record("H5 request without the right form key -> 403, nothing reaches HubSpot", L5.status === 403 && L5b.status === 403 && S.calls.length === callsBefore4, { wrongKey: L5.status, noKey: L5b.status });

  S.fail.hubspot = true;
  const searches6 = S.calls.filter((c) => c.endsWith("/contacts/search")).length;
  const L6 = await post("lead-in", { name: "Eli Brown", email: "eli@example.com", message: "Please call me about CRM follow-ups." }, H);
  await settle();
  S.fail.hubspot = false;
  record("H6 HubSpot down -> 3 tries, form still gets 202, alert email carries the full lead (nothing lost)",
    L6.status === 202 && S.calls.filter((c) => c.endsWith("/contacts/search")).length - searches6 === 3 && S.mails.some((m) => m.subject.includes("CRM not reachable") && m.body.includes("eli@example.com") && m.body.includes("CRM follow-ups")),
    { http: L6.status, tries: S.calls.filter((c) => c.endsWith("/contacts/search")).length - searches6, mail: S.mails.at(-1)?.subject });

  // H7: search misses a contact that exists (HubSpot search index lag) -> create says 409 -> workflow uses that contact
  S.contacts.push({ id: "1999", properties: { email: "late@example.com", firstname: "", lastname: "Late" } });
  const hidden = S.contacts.pop(); // search index lag: the contact is invisible to search until the create call arrives
  const origPush = S.calls.push.bind(S.calls);
  S.calls.push = (c) => { if (c === "POST /crm/v3/objects/contacts") { S.contacts.push(hidden); S.calls.push = origPush; } return origPush(c); };
  const L7 = await post("lead-in", { name: "Lena Late", email: "late@example.com", message: "Found you on Google." }, H);
  await settle();
  S.calls.push = origPush;
  const late = S.contacts.filter((c) => c.properties.email === "late@example.com");
  record("H7 search misses an existing contact (index lag) -> create answers 409 -> same contact updated (first name filled), no duplicate, note added",
    L7.status === 200 && JSON.parse(L7.body).status === "updated" && late.length === 1 && late[0].properties.firstname === "Lena" && S.notes.some((n) => n.contact === "1999"),
    { http: L7.status, body: L7.body, contactsWithEmail: late.length, firstname: late[0]?.properties.firstname });

  // H8: a contact typed into HubSpot by hand, phone in another format, no email on the form
  S.contacts.push({ id: "2500", properties: { email: "", firstname: "Tom", lastname: "Reyes", phone: "(555) 777-1234" } });
  const contacts8 = S.contacts.length;
  const L8 = await post("lead-in", { name: "Tom Reyes", phone: "555.777.1234", company: "Reyes Plumbing", message: "Quote for a water heater." }, H);
  await settle();
  record("H8 contact typed into HubSpot by hand as (555) 777-1234; form sends 555.777.1234 -> same contact (HubSpot's digits-only phone index), company filled",
    L8.status === 200 && JSON.parse(L8.body).contact_id === "2500" && S.contacts.length === contacts8 && S.contacts.find((c) => c.id === "2500").properties.company === "Reyes Plumbing",
    { http: L8.status, body: L8.body, contacts: S.contacts.length });

  // H9: HubSpot refuses the optional phone-index search -> the workflow carries on (new contact), no false "CRM not reachable"
  S.fail.phoneIndex400 = true;
  const mails9 = S.mails.length, contacts9 = S.contacts.length;
  const L9 = await post("lead-in", { name: "Ana Ruiz", email: "ana@example.com", phone: "555 222 3344", message: "Booking question." }, H);
  await settle();
  S.fail.phoneIndex400 = false;
  record("H9 HubSpot refuses the optional phone-index search (400) -> lead still saved as a new contact, no alert",
    L9.status === 200 && JSON.parse(L9.body).status === "created" && S.contacts.length === contacts9 + 1 && S.mails.length === mails9 && S.urls.some((u) => u.includes("/contacts/search")),
    { http: L9.status, body: L9.body, newContacts: S.contacts.length - contacts9, alerts: S.mails.length - mails9 });

  // H10: a stranger types a known customer's phone plus their own email -> the email is NOT written onto that customer's contact
  S.contacts.push({ id: "2600", properties: { email: "", firstname: "Rosa", lastname: "Diaz", phone: "+15558889999" } });
  const L10 = await post("lead-in", { name: "Mallory", email: "mallory@evil.example", phone: "555-888-9999", message: "Change my details." }, H);
  await settle();
  const rosa = S.contacts.find((c) => c.id === "2600").properties;
  record("H10 public form: stranger sends a known customer's phone + own email -> no email/phone written onto that contact (note only)",
    L10.status === 200 && rosa.email === "" && rosa.firstname === "Rosa" && S.notes.some((n) => n.contact === "2600"), { http: L10.status, email: rosa.email, firstname: rosa.firstname });

  // ===================== 03 Shopify -> Xero =====================
  mock.reset();
  await post("test-order", order(1001));
  await until(() => S.invoices.length >= 1); await settle();
  const i1 = S.invoices[0] ?? {};
  record("X1 paid order (2 products, discount, shipping, tax) -> one Xero DRAFT invoice, ref #1001, 3 lines, total 77.50 = Shopify total, no alert",
    S.invoices.length === 1 && i1.Reference === "#1001" && i1.Status === "DRAFT" && i1.LineItems.length === 3 && i1.Total === 77.5 && i1.TotalTax === 5.15 && i1.LineItems[0].DiscountAmount === 3.6 && i1.Contact.Name === "Jane Doe" && i1.DueDate === "2026-12-19" && S.mails.length === 0,
    { total: i1.Total, tax: i1.TotalTax, lines: i1.LineItems?.map((l) => l.Description), alerts: S.mails.length });

  await post("test-order", order(1001));
  await post("test-order", order(1001));
  await settle(); await settle();
  record("X2 Shopify sends the same order twice more -> still exactly one invoice", S.invoices.length === 1, { invoices: S.invoices.length, creates: S.calls.filter((c) => c === "PUT /api.xro/2.0/Invoices").length });

  await post("test-order", order(1002, { test: true }));
  await settle(); await settle();
  record("X3 Shopify test order -> skipped, no invoice, no alert", S.invoices.length === 1 && !S.invoices.some((i) => i.Reference === "#1002") && S.mails.length === 0, { invoices: S.invoices.length });

  await post("test-order", order(1003, { total_price: "90.00" }));
  await until(() => S.mails.length >= 1); await settle();
  record("X4 order whose lines do not add up to its total (gift card / tip) -> NOT invoiced, alert explains the difference",
    !S.invoices.some((i) => i.Reference === "#1003") && S.mails.some((m) => m.subject.includes("order not invoiced") && m.body.includes("77.5") && m.body.includes("90")), { mail: S.mails.at(-1)?.body?.slice(0, 160) });

  S.fail.xero = true;
  const m5 = S.mails.length, gets5 = S.calls.filter((c) => c === "GET /api.xro/2.0/Invoices").length;
  await post("test-order", order(1004));
  await until(() => S.mails.length > m5, 45000); await settle();
  S.fail.xero = false;
  record("X5 Xero down -> 5 tries, alert email names the order and how to re-run", S.calls.filter((c) => c === "GET /api.xro/2.0/Invoices").length - gets5 === 5 && S.mails.some((m) => m.subject.includes("Xero problem") && m.body.includes("did not answer") && m.body.includes("#1004")), { tries: S.calls.filter((c) => c === "GET /api.xro/2.0/Invoices").length - gets5 });

  await post("test-order", order(1005, { taxes_included: true, currency: "EUR", line_items: [{ title: "Leather Wallet", quantity: 1, price: "60.50", discount_allocations: [], tax_lines: [{ price: "10.50", rate: 0.21 }] }], shipping_lines: [{ title: "Correos", price: "4.50", discounted_price: "4.50", tax_lines: [{ price: "0.78" }] }], total_price: "65.00", email: "compras@tiendasol.example", customer: { first_name: "Ana", last_name: "Ruiz", email: "compras@tiendasol.example" }, billing_address: { company: "Tienda Sol SL" } }));
  await until(() => S.invoices.some((i) => i.Reference === "#1005")); await settle();
  const i5 = S.invoices.find((i) => i.Reference === "#1005") ?? {};
  record("X6 EU order with tax included in prices (EUR) -> invoice marked tax-inclusive, total 65.00, billed to the company name",
    i5.LineAmountTypes === "Inclusive" && i5.Total === 65 && i5.CurrencyCode === "EUR" && i5.Contact?.Name === "Tienda Sol SL", { type: i5.LineAmountTypes, total: i5.Total, contact: i5.Contact?.Name });

  await post("test-order", order(1006, { email: null, customer: { first_name: "Walk", last_name: "In" } }));
  await until(() => S.invoices.some((i) => i.Reference === "#1006")); await settle();
  const i7 = S.invoices.find((i) => i.Reference === "#1006") ?? {};
  record("X7 order without an email (POS / phone order) -> invoice created without an empty EmailAddress (Xero rejects empty ones)", i7.Contact?.Name === "Walk In" && !("EmailAddress" in (i7.Contact ?? {})), { contact: i7.Contact });

  S.fail.xeroReject = true;
  const m8 = S.mails.length;
  await post("test-order", order(1007));
  await until(() => S.mails.length > m8, 45000); await settle();
  S.fail.xeroReject = false;
  const x8 = S.mails.at(-1) ?? {};
  record("X8 Xero refuses the invoice (400, account code not valid) -> alert says 'refused', quotes Xero's reason, tells you to fix Settings (not 'did not answer')",
    !S.invoices.some((i) => i.Reference === "#1007") && /Xero refused/.test(x8.body) && /Xero says: Account code/.test(x8.body) && /Account code '200' is not a valid code/.test(x8.body) && !/did not answer/.test(x8.body),
    { mail: String(x8.body).slice(0, 400) });

  // X9-X11: the order is edited in Shopify after its invoice exists (orders/updated).
  await post("test-order", order(1008));
  await until(() => S.invoices.some((i) => i.Reference === "#1008")); await settle();
  // Mug quantity 2 -> 3: 54 - 3.60 + 32 + 7.95 = 90.35 net; tax 3.89 + 2.56; total 96.80
  const edited = order(1008, { line_items: [
    { title: "Ceramic Mug", variant_title: "Blue", sku: "MUG-B", quantity: 3, price: "18.00", discount_allocations: [{ amount: "3.60" }], tax_lines: [{ price: "3.89", rate: 0.08 }] },
    { title: "Coffee Beans 1kg", sku: "BEAN-1", quantity: 1, price: "32.00", discount_allocations: [], tax_lines: [{ price: "2.56", rate: 0.08 }] },
  ], total_price: "96.80" });
  const m9 = S.mails.length;
  const U9 = await post("test-order-updated", edited);
  await until(() => S.mails.length > m9, 45000); await settle();
  const x9 = S.mails.at(-1) ?? {};
  const inv1008 = S.invoices.filter((i) => i.Reference === "#1008");
  record("X9 order edited after invoicing (total 77.50 -> 96.80) -> no second invoice, invoice left as is, alert names the order and both totals",
    U9.status === 200 && inv1008.length === 1 && inv1008[0].Total === 77.5 && S.mails.length === m9 + 1 && /changed after invoicing/.test(x9.subject) && /#1008/.test(x9.body) && /96\.8/.test(x9.body) && /77\.5/.test(x9.body),
    { http: U9.status, invoices: inv1008.length, alerts: S.mails.length - m9, mail: String(x9.body).slice(0, 300) });

  const m13 = S.mails.length;
  await post("test-order-updated", { ...edited, fulfillment_status: "fulfilled" });
  await settle(); await settle();
  record("X13 another update while the same mismatch is still open (77.50 vs 96.80) -> no second alert",
    S.mails.length === m13 && S.invoices.filter((i) => i.Reference === "#1008").length === 1, { alerts: S.mails.length - m13 });

  const m10 = S.mails.length, n10 = S.invoices.length;
  await post("test-order-updated", order(1001, { fulfillment_status: "fulfilled" }));
  await settle(); await settle();
  record("X10 update that does not change the total (fulfilled) -> no alert, no invoice",
    S.mails.length === m10 && S.invoices.length === n10, { alerts: S.mails.length - m10, invoices: S.invoices.length - n10 });

  const m11 = S.mails.length, n11 = S.invoices.length;
  await post("test-order-updated", order(1009));
  await settle(); await settle();
  record("X11 update for an order placed before the go-live date in Settings, never invoiced -> no invoice created, no alert",
    S.invoices.length === n11 && !S.invoices.some((i) => i.Reference === "#1009") && S.mails.length === m11, { invoices: S.invoices.length - n11, alerts: S.mails.length - m11 });

  // X12: an order placed after go-live whose first event is an update (paid later with onlyPaid on, or the create event was missed)
  const m12 = S.mails.length;
  await post("test-order-updated", order(1010, { created_at: "2026-12-07T10:00:00-05:00" }));
  await until(() => S.invoices.some((i) => i.Reference === "#1010")); await settle();
  record("X12 order placed after go-live, first seen as an update (paid later / create event missed) -> invoiced once, no alert",
    S.invoices.filter((i) => i.Reference === "#1010").length === 1 && S.mails.length === m12, { invoices: S.invoices.filter((i) => i.Reference === "#1010").length, alerts: S.mails.length - m12 });

  // X14: an invoiced order is edited so its lines no longer add up to the total (a tip added at the counter).
  await post("test-order", order(1011));
  await until(() => S.invoices.some((i) => i.Reference === "#1011")); await settle();
  const m14 = S.mails.length;
  await post("test-order-updated", order(1011, { total_price: "82.50" }));
  await until(() => S.mails.length > m14, 45000); await settle();
  const x14 = S.mails.at(-1) ?? {};
  record("X14 invoiced order edited so its lines no longer add up (tip: 77.50 -> 82.50) -> one alert naming both totals, still one invoice",
    S.mails.length === m14 + 1 && /changed after invoicing/.test(x14.subject) && /#1011/.test(x14.body) && /82\.5/.test(x14.body) && /77\.5/.test(x14.body) && S.invoices.filter((i) => i.Reference === "#1011").length === 1,
    { alerts: S.mails.length - m14, mail: String(x14.body).slice(0, 300), invoices: S.invoices.filter((i) => i.Reference === "#1011").length });

  const puts = () => S.calls.filter((c) => c === "PUT /api.xro/2.0/Invoices").length;
  const invoicesFor = (ref) => S.invoices.filter((i) => i.Reference === ref);

  // X15: three deliveries of one order at the same moment. The test's n8n runs executions one at a time, so the race is
  // made in the stand-in: the "already invoiced?" lookup does not see this order's invoice, as when all three look before any creates.
  S.fail.xeroLookupBlindRef = "#1012";
  const puts15 = puts(), m15 = S.mails.length;
  await Promise.all([1, 2, 3].map(() => post("test-order", order(1012))));
  await until(() => puts() - puts15 >= 3, 45000); await settle();
  S.fail.xeroLookupBlindRef = "";
  record("X15 the same order delivered 3 times at once (all three lookups find nothing) -> 3 create calls with the same Idempotency-Key, one invoice, no alert",
    puts() - puts15 === 3 && invoicesFor("#1012").length === 1 && S.mails.length === m15, { creates: puts() - puts15, invoices: invoicesFor("#1012").length, alerts: S.mails.length - m15 });

  // X16: the same order re-sent after Xero's 6-minute Idempotency-Key window (the stand-in's clock moves 7 minutes).
  await post("test-order", order(1013));
  await until(() => invoicesFor("#1013").length > 0); await settle();
  const puts16 = puts();
  S.clockOffsetMs += 7 * 60 * 1000;
  await post("test-order", order(1013));
  await settle(); await settle();
  record("X16 the same order re-sent 7 minutes later, after Xero forgot the Idempotency-Key -> the Reference lookup alone stops it: no create call, one invoice",
    puts() === puts16 && invoicesFor("#1013").length === 1, { creates: puts() - puts16, invoices: invoicesFor("#1013").length });

  // X17: a repeat customer whose name is typed differently; Xero matches a contact given by name on the exact name only.
  const contacts17 = S.xeroContacts.length;
  await post("test-order", order(1014, { email: "Jane.Doe@Example.com", customer: { first_name: "jane", last_name: "doe", email: "Jane.Doe@Example.com" } }));
  await until(() => invoicesFor("#1014").length > 0); await settle();
  const first17 = invoicesFor("#1001")[0]?.Contact ?? {}, i17 = invoicesFor("#1014")[0]?.Contact ?? {};
  record("X17 repeat customer, name typed 'jane doe' and the email in another case -> invoice goes to the existing Xero contact (matched by email), no second contact",
    !!i17.ContactID && i17.ContactID === first17.ContactID && S.xeroContacts.length === contacts17, { contact: i17, first: first17.ContactID, newContacts: S.xeroContacts.length - contacts17 });

  // X17b: at a guest checkout anyone can type someone else's email. Unverified email + another name must not land on that contact.
  const contacts17b = S.xeroContacts.length;
  await post("test-order", order(1019, { email: "jane.doe@example.com", customer: { first_name: "Mallory", last_name: "Smith", email: "jane.doe@example.com", verified_email: false } }));
  await until(() => invoicesFor("#1019").length > 0); await settle();
  const i17b = invoicesFor("#1019")[0]?.Contact ?? {};
  record("X17b stranger types a known customer's email at a guest checkout (not verified, another name) -> invoice NOT put on that customer's Xero contact",
    !!i17b.ContactID && i17b.ContactID !== first17.ContactID && i17b.Name === "Mallory Smith" && S.xeroContacts.length === contacts17b + 1, { contact: i17b, jane: first17.ContactID });

  // X17c: Shopify's verified flag is about customer.email; an order email that differs from it is not verified.
  await post("test-order", order(1020, { email: "jane.doe@example.com", customer: { first_name: "Mallory", last_name: "Smith", email: "mallory@example.net", verified_email: true } }));
  await until(() => invoicesFor("#1020").length > 0); await settle();
  const i17c = invoicesFor("#1020")[0]?.Contact ?? {};
  record("X17c order email = a known customer's, but the verified address on the Shopify account is another one -> invoice NOT put on that customer's contact",
    !!i17c.ContactID && i17c.ContactID !== first17.ContactID, { contact: i17c, jane: first17.ContactID });

  // X18: a refund on #1001 (one mug back). Shopify's refunds/create payload carries only order_id, so the workflow reads the order first.
  S.shopifyOrders["1001"] = order(1001);
  const refund = { id: 7001, order_id: 1001, created_at: "2026-12-10T09:00:00-05:00", note: "damaged in transit",
    refund_line_items: [{ quantity: 1, line_item: { title: "Ceramic Mug", variant_title: "Blue", sku: "MUG-B" }, subtotal: 16.2, total_tax: 1.3 }],
    transactions: [{ kind: "refund", status: "success", amount: "17.50" }], order_adjustments: [] };
  const m18 = S.mails.length;
  const R18 = await post("test-refund", refund);
  await until(() => S.creditNotes.length > 0, 45000); await settle();
  const cn = S.creditNotes[0] ?? {};
  record("X18 refund of one mug on #1001 -> one Xero credit note: 17.50, reference names the order and the refund id, same contact as the invoice, no alert",
    R18.status === 200 && S.creditNotes.length === 1 && cn.Type === "ACCRECCREDIT" && cn.Total === 17.5 && cn.Reference === "#1001 refund 7001" && cn.Contact?.ContactID === first17.ContactID && S.mails.length === m18,
    { http: R18.status, creditNotes: S.creditNotes.length, total: cn.Total, ref: cn.Reference, contact: cn.Contact?.ContactID, alerts: S.mails.length - m18 });
  await post("test-refund", refund);
  await post("test-refund", refund);
  await settle(); await settle();
  record("X18b the same refund delivered twice more -> still one credit note", S.creditNotes.length === 1, { creditNotes: S.creditNotes.length });

  // X19: the "alert once per mismatch" memory is bounded. The test version keeps 3 mismatches (yours: 1000, and 30 days).
  for (const id of [1015, 1016]) {
    await post("test-order", order(id));
    await until(() => invoicesFor(`#${id}`).length > 0); await settle();
    const mm = S.mails.length;
    await post("test-order-updated", order(id, { total_price: "80.00" }));
    await until(() => S.mails.length > mm, 45000); await settle();
  }
  const m19 = S.mails.length;
  await post("test-order-updated", edited);
  await until(() => S.mails.length > m19, 30000); await settle();
  record("X19 mismatch memory is bounded: after newer mismatches fill it, the oldest (#1008) is forgotten and alerts again",
    S.mails.length === m19 + 1 && /#1008/.test(S.mails.at(-1)?.body ?? ""), { alerts: S.mails.length - m19 });

  // X20: Xero's rate limit. Two 429 answers, then normal service; then 429 on every call.
  S.fail.xero429 = 2;
  const m20 = S.mails.length;
  await post("test-order", order(1017));
  await until(() => invoicesFor("#1017").length > 0, 45000); await settle();
  record("X20 Xero answers 429 (rate limit) twice -> retried, one invoice, no alert", invoicesFor("#1017").length === 1 && S.mails.length === m20, { invoices: invoicesFor("#1017").length, alerts: S.mails.length - m20 });
  S.fail.xero429 = 1000;
  const m20b = S.mails.length;
  await post("test-order", order(1018));
  await until(() => S.mails.length > m20b, 60000); await settle();
  S.fail.xero429 = 0;
  const x20 = S.mails.at(-1) ?? {};
  record("X20b Xero keeps answering 429 -> alert says Xero's rate limit was hit and the order is not invoiced yet (not 'did not answer')",
    invoicesFor("#1018").length === 0 && /rate limit/.test(x20.body ?? "") && /#1018/.test(x20.body ?? "") && !/did not answer/.test(x20.body ?? ""), { mail: String(x20.body).slice(0, 300) });

  // ===================== 04 Webhook delivered twice -> one action =====================
  const ev4 = (id, extra = {}) => ({ event_id: id, type: "order.paid", order: 1042, total: "77.50", ...extra });
  const timed = async (body, headers) => { const t = Date.now(); const r = await post("event-in", body, headers); return { ...r, ms: Date.now() - t }; };
  const a0 = S.actions.length, mail0 = S.mails.length;
  const w1 = [];
  for (let i = 0; i < 3; i++) { w1.push(await timed(ev4("evt_1042"))); await sleep(600); }
  await until(() => S.actions.length > a0); await settle(); await settle();
  record("W1 the same event delivered 3 times (sender retries) -> the action runs once, every delivery gets 200",
    S.actions.length - a0 === 1 && S.actions.at(-1)?.key === "f:evt_1042" && w1.every((r) => r.status === 200) && S.mails.length === mail0,
    { actions: S.actions.length - a0, statuses: w1.map((r) => r.status), key: S.actions.at(-1)?.key });

  await post("event-in", ev4("evt_1043", { order: 1043 }));
  await until(() => S.actions.length - a0 >= 2); await settle();
  record("W2 a different event -> its own action (the check does not swallow new events)", S.actions.length - a0 === 2 && S.actions.at(-1)?.body?.order === 1043, { actions: S.actions.length - a0 });

  const a3 = S.actions.length;
  await post("event-in", { order: 2001, total: "10.00", customer: { email: "a@example.com", name: "Ann" } });
  await until(() => S.actions.length > a3); await settle();
  await post("event-in", { customer: { name: "Ann", email: "a@example.com" }, total: "10.00", order: 2001 });
  await settle(); await settle();
  record("W3 no event id; the same body again with its fields in another order -> still one action (fingerprint of the sorted body)",
    S.actions.length - a3 === 1 && String(S.actions.at(-1)?.key).startsWith("b:"), { actions: S.actions.length - a3, key: S.actions.at(-1)?.key });

  S.fail.action = true;
  const m4 = S.mails.length, tries4 = S.calls.filter((c) => c === "POST /action").length;
  await post("event-in", ev4("evt_1044", { order: 1044 }));
  await until(() => S.mails.length > m4, 45000); await settle();
  S.fail.action = false;
  const w4 = S.mails.at(-1) ?? {};
  record("W4 the receiver is down -> 3 tries, then an alert that says NOT done, names the event and carries the full payload (nothing lost silently)",
    S.calls.filter((c) => c === "POST /action").length - tries4 === 3 && /action failed/.test(w4.subject) && /NOT done/.test(w4.body) && /evt_1044/.test(w4.body) && /"order":1044/.test(w4.body),
    { tries: S.calls.filter((c) => c === "POST /action").length - tries4, subject: w4.subject });

  S.fail.actionDelayMs = 6000;
  const a5 = S.actions.length;
  const w5 = await timed(ev4("evt_1045", { order: 1045 }));
  await until(() => S.actions.length > a5, 30000); await settle();
  S.fail.actionDelayMs = 0;
  record("W5 the action takes 6 s -> the sender still gets 200 in under 2 s (why it stops re-sending), and the action is still done once",
    w5.status === 200 && w5.ms < 2000 && S.actions.length - a5 === 1, { answer_ms: w5.ms, actions: S.actions.length - a5 });

  const ev = { ran_at: new Date().toISOString(), n8n_version: cli(["--version"]).trim().split(/\s+/).pop(), mutant: MUTANT || null, results,
    final_state: { actions_04: S.actions.length, sheet_rows: S.sheets.Emails?.length, invoices: S.invoices.map((i) => ({ ref: i.Reference, total: i.Total })) } };
  fs.mkdirSync(EVIDENCE, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(EVIDENCE, `run-${MUTANT ? `mutant-${MUTANT}-` : ""}${stamp}.json`);
  fs.writeFileSync(file, JSON.stringify(ev, null, 2));
  console.log(`\nevidence: ${path.relative(path.resolve(HERE, ".."), file)}`);
} catch (e) {
  record("harness", false, String(e.message || e).slice(0, 1500));
  try { console.log("--- n8n log tail ---\n" + fs.readFileSync(logFile, "utf8").slice(-3000)); } catch {}
} finally {
  if (n8n?.pid) {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(n8n.pid), "/T", "/F"], { shell: true });
    else try { process.kill(-n8n.pid, "SIGKILL"); } catch {}
  }
  mock.close();
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}
