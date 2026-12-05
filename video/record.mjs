// Records three short videos (one per workflow): the real n8n 2.34.4 canvas, then a live page that shows what the
// workflow writes (sheet rows, Drive files, HubSpot contacts, Xero invoices, alert emails) while test events are sent,
// then n8n's own Executions list. Invented data only; nothing leaves this computer.
// Run (after the test, they share port 4031):  node docs/БІРЖІ/workflows/video/record.mjs
// Output: video/*.mp4 + evidence/video-run-<time>.json
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAll, MOCK } from "../build/build.mjs";
import { createMock } from "../test/mock.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(process.env.PLAYWRIGHT_FROM || path.join(os.homedir(), "AppData/Roaming/npm/node_modules/@playwright/cli/package.json"));
const { chromium } = require("playwright");
const N8N_DIR = path.join(os.tmpdir(), "n8n-wf-pack-video");
const WF_TMP = path.join(os.tmpdir(), "n8n-wf-pack-video-import");
const PORT = 5694, PAGE_PORT = 4032;
const N8N = `http://127.0.0.1:${PORT}`;
const FORM_KEY = "video-form-key-0123456789";
// Local test instance only: an owner account is required to open the editor. Generated here, never used anywhere else.
const OWNER = { email: "owner@video.test", firstName: "Demo", lastName: "Owner", password: `Vid${Math.random().toString(36).slice(2, 10)}A1!` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = {
  ...process.env, N8N_USER_FOLDER: N8N_DIR, N8N_PORT: String(PORT), N8N_LISTEN_ADDRESS: "127.0.0.1", N8N_HOST: "127.0.0.1",
  WEBHOOK_URL: `${N8N}/`, N8N_DIAGNOSTICS_ENABLED: "false", N8N_VERSION_NOTIFICATIONS_ENABLED: "false", N8N_TEMPLATES_ENABLED: "false",
  N8N_PERSONALIZATION_ENABLED: "false", N8N_SECURE_COOKIE: "false", N8N_RUNNERS_BROKER_PORT: "5695", N8N_CONCURRENCY_PRODUCTION_LIMIT: "1",
};
const cli = (args) => { const r = spawnSync("n8n", args, { env, shell: true, encoding: "utf8", timeout: 300000 }); if (r.status !== 0) throw new Error(`n8n ${args.join(" ")}: ${(r.stdout || "") + (r.stderr || "")}`.slice(-1500)); };
const post = async (p, body, headers = {}) => { const r = await fetch(`${N8N}/webhook/${p}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); return r.status; };

const mock = createMock();
const S = mock.state;
let view = { title: "", subtitle: "", step: "", caption: "", mainTitle: "", sideTitle: "", head: [], rows: [], side: [], alerts: [] };
let mapper = () => ({});
const pageServer = createServer((req, res) => {
  if (req.url === "/view") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...view, ...mapper(), alerts: S.mails })); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fs.readFileSync(path.join(HERE, "page.html")));
});
const say = async (step, caption, ms) => { view.step = step; view.caption = caption; await sleep(ms); };
const until = async (ok, ms = 40000) => { const t = Date.now(); while (Date.now() - t < ms && !ok()) await sleep(300); };

const b64 = (s) => Buffer.from(s).toString("base64");
const pdf = (name, c = "%PDF-1.4 demo") => ({ name, mime: "application/pdf", b64: b64(c) });
const mail = (id, extra) => ({ id, from: "billing@acme-supplies.example", from_name: "Acme Supplies", subject: `Invoice for order #PO-${id.slice(-4)}`, date: "2026-12-05T09:15:00Z", text: "Hello,\nInvoice attached. Total due: $1,284.50", files: [], ...extra });
const order = (id, extra = {}) => ({ id, name: `#${id}`, email: "jane.doe@example.com", test: false, financial_status: "paid", currency: "USD", taxes_included: false, created_at: "2026-12-05T10:00:00-05:00",
  customer: { first_name: "Jane", last_name: "Doe" }, billing_address: {},
  line_items: [{ title: "Ceramic Mug", variant_title: "Blue", sku: "MUG-B", quantity: 2, price: "18.00", discount_allocations: [{ amount: "3.60" }], tax_lines: [{ price: "2.59" }] }, { title: "Coffee Beans 1kg", sku: "BEAN-1", quantity: 1, price: "32.00", discount_allocations: [], tax_lines: [{ price: "2.56" }] }],
  shipping_lines: [{ title: "Standard", price: "7.95", discounted_price: "7.95", tax_lines: [] }], total_price: "77.50", ...extra });

const SCENES = [
  {
    file: "01_gmail_to_sheets_and_drive", id: "wfGmailSheets01",
    title: "Gmail → Google Sheets → Google Drive", subtitle: "n8n 2.34.4 · invented test emails · Google APIs replaced by a local stand-in",
    setup() { S.sheets.Emails = [["message_id"]]; },
    map: () => ({ mainTitle: "Google Sheet · tab “Emails”", sideTitle: "Google Drive folder", head: ["email id", "from", "subject", "order #", "amount", "attachment links", "status"],
      rows: (S.sheets.Emails ?? []).slice(1).map((r) => ({ key: r[0], cells: [{ v: r[0] }, { v: r[2] }, { v: r[4] }, { v: r[5] }, { v: r[6] }, { v: r[8], cls: /FAILED/.test(r[8]) ? "bad" : "" }, { v: r[9], cls: r[9] === "ok" ? "ok" : "bad" }] })),
      side: Object.values(S.files).filter((f) => f.parents.length).map((f) => `📄 ${f.name}`) }),
    async run() {
      await say("1", "A supplier email with 2 attachments arrives", 1500);
      await post("test-email", { emails: [mail("m-1001", { files: [pdf("invoice-1001.pdf"), pdf("delivery-note.pdf")] })] });
      await until(() => S.sheets.Emails.length >= 2); await say("1", "One row with sender, order number and amount; both files are in the Drive folder, linked in the row", 6000);
      await say("2", "Gmail shows the same email again (re-check of the inbox)", 1500);
      await post("test-email", { emails: [mail("m-1001", { files: [pdf("invoice-1001.pdf"), pdf("delivery-note.pdf")] })] });
      await sleep(3500); await say("2", "Skipped: still one row, no duplicate files", 4000);
      S.fail.uploadNamesWith = "BROKEN";
      await say("3", "Next email: one of its two files cannot be stored in Drive", 1500);
      await post("test-email", { emails: [mail("m-1002", { files: [pdf("good.pdf"), pdf("scan.pdf", "BROKEN file")] })] });
      await until(() => S.mails.length >= 1); await say("3", "The row is still saved, the failed file is marked, and you get an email saying which file to save by hand", 7000);
      S.fail.uploadNamesWith = ""; S.fail.sheetsAppend = 3;
      await say("4", "Google Sheets is down for a moment", 1500);
      await post("test-email", { emails: [mail("m-1003")] });
      await until(() => S.mails.length >= 2); await say("4", "3 tries, then an email with the full row, so nothing is silently lost", 7000);
    },
  },
  {
    file: "02_form_lead_to_hubspot_no_duplicates", id: "wfFormHubspot02",
    title: "Website form → HubSpot, no duplicate contacts", subtitle: "n8n 2.34.4 · invented leads · HubSpot API replaced by a local stand-in",
    setup() {},
    map: () => ({ mainTitle: "HubSpot contacts", sideTitle: "Notes on contacts", head: ["id", "email", "first name", "last name", "phone", "company"],
      rows: S.contacts.map((c) => ({ key: c.id + JSON.stringify(c.properties), cells: [{ v: c.id }, { v: c.properties.email }, { v: c.properties.firstname }, { v: c.properties.lastname }, { v: c.properties.phone }, { v: c.properties.company }] })),
      side: S.notes.map((n) => `🗒 contact ${n.contact}: ${n.body.slice(0, 80)}`) }),
    async run() {
      const H = { "X-Form-Key": FORM_KEY };
      await say("1", "A new lead fills in the website form", 1500);
      await post("lead-in", { name: "Maria Lopez", email: " Maria.Lopez@Example.com", phone: "(555) 010-2030", message: "Need our form connected to HubSpot." }, H);
      await until(() => S.notes.length >= 1); await say("1", "Contact created: email cleaned, phone in international format, name split; the message is a note", 6000);
      await say("2", "The same person writes again, with a company name this time", 1500);
      await post("lead-in", { name: "Maria L", email: "maria.lopez@example.com", company: "Lopez Dental", message: "Also need booking reminders." }, H);
      await until(() => S.notes.length >= 2); await say("2", "Still ONE contact: the empty company field is filled, existing values are kept, second note added", 6500);
      await say("3", "A phone-only form, number typed differently", 1500);
      await post("lead-in", { first_name: "Maria", phone: "+1 555-010-2030", message: "Called from the mobile form." }, H);
      await until(() => S.notes.length >= 3); await say("3", "Matched by phone to the same contact: no duplicate", 5000);
      S.fail.hubspot = true;
      await say("4", "HubSpot is down", 1500);
      await post("lead-in", { name: "Eli Brown", email: "eli@example.com", message: "Please call me." }, H);
      await until(() => S.mails.length >= 1); S.fail.hubspot = false;
      await say("4", "3 tries; the form still gets a friendly answer and you get the full lead by email", 7000);
    },
  },
  {
    file: "03_shopify_order_to_xero_invoice", id: "wfShopifyXero03",
    title: "Shopify order → Xero invoice, once per order", subtitle: "n8n 2.34.4 · invented orders · Xero API replaced by a local stand-in",
    setup() {},
    map: () => ({ mainTitle: "Xero invoices", sideTitle: "Invoice lines", head: ["invoice", "order", "customer", "status", "tax", "total"],
      rows: S.invoices.map((i) => ({ key: i.InvoiceID, cells: [{ v: i.InvoiceNumber }, { v: i.Reference }, { v: i.Contact.Name }, { v: i.Status }, { v: `${i.TotalTax} ${i.CurrencyCode}` }, { v: `${i.Total} ${i.CurrencyCode}`, cls: "ok" }] })),
      side: S.invoices.flatMap((i) => i.LineItems.map((l) => `${i.Reference} · ${l.Description} · ${l.LineAmount}`)) }),
    async run() {
      await say("1", "A paid Shopify order: 2 products, a discount, shipping and sales tax", 1500);
      await post("test-order", order(1001));
      await until(() => S.invoices.length >= 1); await say("1", "One DRAFT invoice in Xero; its total 77.50 is checked against the Shopify total", 6500);
      await say("2", "Shopify sends the same order two more times", 1500);
      await post("test-order", order(1001)); await post("test-order", order(1001));
      await sleep(4000); await say("2", "Still one invoice", 3500);
      await say("3", "An order whose lines do not add up to its total (a tip or gift card)", 1500);
      await post("test-order", order(1002, { total_price: "90.00" }));
      await until(() => S.mails.length >= 1); await say("3", "No wrong invoice is created; you get an email explaining the difference", 6500);
      await say("4", "An EU order with tax included in prices, in euros", 1500);
      await post("test-order", order(1003, { currency: "EUR", taxes_included: true, billing_address: { company: "Tienda Sol SL" }, line_items: [{ title: "Leather Wallet", quantity: 1, price: "60.50", discount_allocations: [], tax_lines: [{ price: "10.50" }] }], shipping_lines: [{ title: "Correos", price: "4.50", discounted_price: "4.50", tax_lines: [{ price: "0.78" }] }], total_price: "65.00" }));
      await until(() => S.invoices.length >= 2); await say("4", "Invoice marked tax-inclusive, billed to the company", 6000);
    },
  },
];

let n8n, browser, auth;
const evidence = { ran_at: new Date().toISOString(), videos: [] };
try {
  // Launch the browser first so a missing browser fails in seconds, not after n8n start-up.
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const built = buildAll();
  fs.rmSync(N8N_DIR, { recursive: true, force: true }); fs.mkdirSync(N8N_DIR, { recursive: true });
  fs.rmSync(WF_TMP, { recursive: true, force: true }); fs.mkdirSync(WF_TMP, { recursive: true });
  for (const [f, w] of Object.entries(built.stand)) fs.writeFileSync(path.join(WF_TMP, f), JSON.stringify(w));
  const credFile = path.join(os.tmpdir(), "n8n-wf-pack-video-cred.json");
  fs.writeFileSync(credFile, JSON.stringify([{ id: "stdFormKey0001", name: "Lead form key (test)", type: "httpHeaderAuth", data: { name: "X-Form-Key", value: FORM_KEY } }]));
  cli(["import:credentials", `--input="${credFile}"`]);
  cli(["import:workflow", "--separate", `--input="${WF_TMP}"`]);
  for (const w of Object.values(built.stand)) cli(["publish:workflow", `--id=${w.id}`]);
  await mock.listen(Number(new URL(MOCK).port));
  await new Promise((r) => pageServer.listen(PAGE_PORT, "127.0.0.1", r));
  n8n = spawn("n8n", ["start"], { env, shell: true, stdio: ["ignore", fs.openSync(path.join(N8N_DIR, "run.log"), "w"), "ignore"] });
  const t0 = Date.now();
  while (Date.now() - t0 < 300000) { try { if ((await fetch(`${N8N}/webhook/test-order`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status !== 404) break; } catch {} await sleep(2000); }
  await sleep(3000);
  const setup = await fetch(`${N8N}/rest/owner/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(OWNER) });
  if (!setup.ok) throw new Error(`owner setup HTTP ${setup.status}: ${(await setup.text()).slice(0, 300)}`);

  for (const sc of SCENES) {
    mock.reset(); sc.setup(); mapper = sc.map;
    view = { ...view, title: sc.title, subtitle: sc.subtitle, step: "", caption: "" };
    // Sign in outside the recording, so the video's first frame is the live result page, not a login screen.
    if (!auth) {
      const lc = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      const lp = await lc.newPage();
      await lp.goto(`${N8N}/signin`);
      await lp.locator('input[type="email"], input[name="emailOrLdapLoginId"], input[name="email"]').first().fill(OWNER.email);
      await lp.locator('input[type="password"]').first().fill(OWNER.password);
      await lp.keyboard.press("Enter");
      await lp.waitForURL((u) => !/signin/.test(String(u)), { timeout: 30000 });
      auth = await lc.storageState();
      await lc.close();
    }
    const ctx = await browser.newContext({ storageState: auth, viewport: { width: 1280, height: 720 }, recordVideo: { dir: path.join(os.tmpdir(), "wf-video-raw"), size: { width: 1280, height: 720 } } });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${PAGE_PORT}/`);
    await page.waitForTimeout(1200);
    const t = Date.now();
    await sc.run();
    await say("✓", "Next: the same workflow inside n8n, and its run history.", 2500);
    await page.goto(`${N8N}/workflow/${sc.id}`);
    await page.waitForTimeout(3500);
    await page.keyboard.press("Escape"); await page.keyboard.press("1"); // zoom to fit
    await page.waitForTimeout(7000);
    await page.goto(`${N8N}/workflow/${sc.id}/executions`);
    await page.waitForTimeout(9000);
    const vid = page.video();
    await ctx.close();
    const raw = await vid.path();
    const out = path.join(HERE, `${sc.file}.mp4`);
    const ff = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", "0.8", "-i", raw, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "28", "-movflags", "+faststart", out], { encoding: "utf8" });
    if (ff.status !== 0) throw new Error(`ffmpeg: ${ff.stderr}`);
    const dur = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { encoding: "utf8" }).stdout.trim();
    evidence.videos.push({ file: path.basename(out), seconds: Number(Number(dur).toFixed(1)), scenario_seconds: Math.round((Date.now() - t) / 1000), alerts: S.mails.length, final: sc.map().rows.length });
    console.log(`video: ${path.basename(out)} ${dur}s`);
  }
  const ev = path.resolve(HERE, "../evidence", `video-run-${evidence.ran_at.replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(ev, JSON.stringify(evidence, null, 2));
  console.log("evidence:", path.basename(ev));
} catch (e) {
  console.error("FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (n8n?.pid) spawnSync("taskkill", ["/pid", String(n8n.pid), "/T", "/F"], { shell: true });
  mock.close(); pageServer.close();
}
