// Builds four n8n workflows twice from ONE definition:
//   ../workflows/*.json   - the version a client imports (native Gmail / Shopify triggers, real API hosts, n8n credentials)
//   ../test/stand/*.json  - the version the test runs (same nodes and same code; the trigger is a webhook,
//                           API hosts point to a local stand-in, no credentials)
// The only differences between the two are listed in STAND_DIFF below, and test/run.mjs checks that
// every Code node is byte-identical in both versions.
// Run: node docs/БІРЖІ/workflows/build/build.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const MOCK = "http://127.0.0.1:4031";
export const STAND_DIFF = [
  "trigger: Gmail Trigger / Shopify Trigger -> Webhook + a node named 'Test: ...' that reshapes the test payload like the real trigger",
  "HTTP hosts: googleapis.com / hubapi.com / xero.com -> local stand-in " + MOCK,
  "HTTP authentication: n8n credential -> none",
  "Settings (edit me): placeholder IDs -> test IDs",
];

const uid = (wf, n) => `${wf}000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const conn = (to, index = 0) => ({ node: to, type: "main", index });
const IFOPTS = { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 };
const cond = (id, left, op, right = "") => ({ id, leftValue: left, rightValue: right, operator: op });
const isTrue = { type: "boolean", operation: "true", singleValue: true };

function make(stand) {
  const host = (prod) => (stand ? MOCK : prod);
  const code = (id, name, pos, jsCode, extra = {}) => ({ id, name, type: "n8n-nodes-base.code", typeVersion: 2, position: pos, parameters: { jsCode }, ...extra });
  const iff = (id, name, pos, conditions, extra = {}) => ({ id, name, type: "n8n-nodes-base.if", typeVersion: 2.2, position: pos, parameters: { conditions: { options: IFOPTS, conditions, combinator: "and" }, options: {} }, ...extra });
  // HTTP Request: identical in both versions except authentication (credential in production, none on the stand) and the host.
  const http = (id, name, pos, { method, url, cred, query, headers, json, binaryField, response, extra = {} }) => {
    const p = { method, url };
    if (stand) p.authentication = "none";
    else { p.authentication = "predefinedCredentialType"; p.nodeCredentialType = cred; }
    if (query) { p.sendQuery = true; p.queryParameters = { parameters: query.map(([name, value]) => ({ name, value })) }; }
    if (headers) { p.sendHeaders = true; p.headerParameters = { parameters: headers.map(([name, value]) => ({ name, value })) }; }
    if (json) { p.sendBody = true; p.contentType = "json"; p.specifyBody = "json"; p.jsonBody = json; }
    if (binaryField) { p.sendBody = true; p.contentType = "binaryData"; p.inputDataFieldName = binaryField; }
    p.options = { timeout: 30000, ...(response ? { response: { response } } : {}) };
    return { id, name, type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: pos, parameters: p, ...extra };
  };
  const retry = (n, onError) => ({ retryOnFail: true, maxTries: n, waitBetweenTries: 1500, onError });
  const wf = (id, name, nodes, connections) => ({ id, name, active: false, settings: { executionOrder: "v1", saveDataErrorExecution: "all", saveDataSuccessExecution: "all" }, nodes, connections, pinData: {} });

  // Alert e-mail through the Gmail API (the same Google login as the rest). One e-mail per problem.
  const alertEmailCode = (title) => `// One e-mail per problem, sent with the Gmail API. Text only, so it reads well on a phone.
const cfg = $('Settings (edit me)').first().json._cfg;
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const b64url = (s) => b64(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
return $input.all().map((it) => {
  const p = it.json;
  const subject = ${JSON.stringify(title)} + ': ' + p.kind;
  const body = p.message + '\\n\\nReference: ' + (p.ref || '-') + '\\nDetails: ' + (p.detail || '-') + '\\nTime (UTC): ' + new Date().toISOString();
  const mime = ['To: ' + cfg.alertEmail, 'Subject: =?UTF-8?B?' + b64(subject) + '?=', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', body].join('\\r\\n');
  return { json: { kind: p.kind, ref: p.ref, raw: b64url(mime) } };
});`;
  const gmailSend = (id, pos) => http(id, "Email me the problem", pos, {
    method: "POST", url: `=${host("https://gmail.googleapis.com")}/gmail/v1/users/me/messages/send`, cred: "gmailOAuth2",
    json: "={{ JSON.stringify({ raw: $json.raw }) }}", extra: { ...retry(3, "continueRegularOutput"), notes: "Last line of defence: if even this fails, the run is still kept in n8n's Executions list." },
  });

  // =====================================================================================
  // 01  Gmail -> Google Sheets -> Google Drive
  // =====================================================================================
  const W1 = "a1";
  const cfg1 = stand
    ? { spreadsheetId: "test-sheet", sheetTab: "Emails", errorsTab: "Errors", driveFolderId: "test-folder", alertEmail: "ops@example.com" }
    : { spreadsheetId: "PUT-YOUR-SPREADSHEET-ID", sheetTab: "Emails", errorsTab: "Errors", driveFolderId: "PUT-YOUR-DRIVE-FOLDER-ID", alertEmail: "you@example.com" };
  const settings1 = `// THE ONLY NODE YOU NEED TO EDIT. Every other node reads its values from here.
// Sheet columns, left to right: message_id | received_at | from_email | from_name | subject | <one column per field below> | attachments | drive_links | status
const CFG = {
  spreadsheetId: ${JSON.stringify(cfg1.spreadsheetId)},   // the long ID in the Sheet's URL
  sheetTab: ${JSON.stringify(cfg1.sheetTab)},              // tab that gets one row per email
  errorsTab: ${JSON.stringify(cfg1.errorsTab)},            // tab that gets one row per problem
  driveFolderId: ${JSON.stringify(cfg1.driveFolderId)},    // folder for attachments (ID from its URL)
  alertEmail: ${JSON.stringify(cfg1.alertEmail)},          // who is told when something goes wrong
  // Extra columns pulled out of subject + body. The first (...) group is the value; empty if not found.
  fields: [
    { column: 'order_number', pattern: '(?:order|po)\\\\s*(?:#|no\\\\.?|number)?\\\\s*:?\\\\s*((?=[A-Z-]*[0-9])[A-Z0-9][A-Z0-9-]{2,})' },
    { column: 'amount', pattern: '(?:total|amount)(?:\\\\s*due)?\\\\s*:?\\\\s*[$€£]?\\\\s*([0-9][0-9.,]*[0-9])' },
  ],
  // Files NOT saved to Drive: inline pictures from email signatures (Outlook names them image001.png etc.).
  skipFilePattern: '^(image\\\\d{3}|outlook-?\\\\w*)\\\\.(png|jpe?g|gif)$',   // '' = keep every file
};
// Stops at once (red run in Executions) if the placeholders above were not replaced.
const unset = Object.entries(CFG).filter(([, v]) => typeof v === 'string' && (v.startsWith('PUT-YOUR') || v === 'you@example.com'));
if (unset.length) throw new Error('Settings (edit me): fill in ' + unset.map(([k]) => k).join(', '));
return $input.all().map((i) => ({ json: { ...i.json, _cfg: CFG }, binary: i.binary }));`;

  const parse1 = `// One item per email. Pulls the sender, subject, date and the extra fields named in Settings.
const cfg = $('Settings (edit me)').first().json._cfg;
const iso = (d) => { const t = new Date(d); return isNaN(t) ? new Date().toISOString() : t.toISOString(); };
return $input.all().map((item, idx) => {
  const m = item.json;
  const from = (m.from && m.from.value && m.from.value[0]) || {};
  const text = String(m.text ?? '').slice(0, 20000);
  const hay = String(m.subject ?? '') + '\\n' + text;
  const extracted = {};
  for (const f of cfg.fields) { const r = new RegExp(f.pattern, 'i').exec(hay); extracted[f.column] = r ? r[1].trim() : ''; }
  const skip = cfg.skipFilePattern ? new RegExp(cfg.skipFilePattern, 'i') : { test: () => false };
  const attachments = Object.keys(item.binary ?? {}).filter((k) => k.startsWith('attachment_')).sort()
    .map((k) => ({ key: k, name: item.binary[k].fileName || k })).filter((a) => !skip.test(a.name));
  const problems = [];
  if (!m.id) problems.push('the email has no message id');
  if (!from.address) problems.push('the email has no sender address');
  return { json: {
    message_id: String(m.id ?? '').trim(), received_at: iso(m.date), from_email: String(from.address ?? '').toLowerCase(),
    from_name: String(from.name ?? ''), subject: String(m.subject ?? '').slice(0, 300), ...extracted, attachments,
    problem: problems.join('; '),
  }, binary: item.binary, pairedItem: { item: idx } };
});`;

  const restore1 = `// The Sheets lookup replaced the item with its answer; bring back the email (and its files) it belongs to.
return $input.all().map((it, i) => { const src = $('Parse email').itemMatching(i); return { json: src.json, binary: src.binary, pairedItem: { item: i } }; });`;

  const split1 = `// One item per attachment, so each file is uploaded (and retried) on its own.
const out = [];
$input.all().forEach((it, i) => {
  for (const a of it.json.attachments) {
    out.push({ json: { message_id: it.json.message_id, file_name: a.name }, binary: { data: it.binary[a.key] }, pairedItem: { item: i } });
  }
});
return out;`;

  const afterUpload1 = `// The file now exists in the folder (empty); bring back its bytes and keep its id and link.
return $input.all().map((it, i) => {
  const src = $('One item per attachment').itemMatching(i);
  const err = it.json.error ? String(it.json.error.message ?? it.json.error).slice(0, 200) : '';
  return { json: { ...src.json, drive_id: err ? '' : String(it.json.id ?? ''), link: String(it.json.webViewLink ?? ''),
    upload_error: err ? 'could not create the file in the folder: ' + err : (it.json.id ? '' : 'Drive returned no file id') }, binary: src.binary, pairedItem: { item: i } };
});`;

  const attResult1 = `return $input.all().map((it, i) => {
  const src = $('Keep file id').itemMatching(i).json;
  let error = src.upload_error;
  if (!error && it.json.error) error = 'the content could not be uploaded (an empty file with this name is in the folder): ' + String(it.json.error.message ?? it.json.error).slice(0, 150);
  return { json: { message_id: src.message_id, file_name: src.file_name, link: error ? '' : src.link, error }, pairedItem: { item: i } };
});`;

  const buildRows1 = `// One row per email. Files are matched to their email by message id, never by position.
// Runs once per incoming branch (emails with files / without): each email reaches exactly one branch, so no email is counted twice.
const cfg = $('Settings (edit me)').first().json._cfg;
const emails = $('Restore email').all().map((e) => e.json);
const groups = new Map();
for (const it of $input.all()) {
  const mid = it.json.message_id;
  if (!groups.has(mid)) groups.set(mid, []);
  if (it.json.file_name) groups.get(mid).push(it.json);
}
return [...groups].map(([mid, files]) => {
  const e = emails.find((x) => x.message_id === mid);
  const failed = files.filter((f) => f.error);
  const row = [mid, e.received_at, e.from_email, e.from_name, e.subject, ...cfg.fields.map((f) => e[f.column] ?? ''),
    files.map((f) => f.file_name).join(', '),
    files.map((f) => (f.error ? 'UPLOAD FAILED: ' + f.file_name : f.link)).join('\\n'),
    failed.length ? 'attachment problem' : 'ok'];
  return { json: { message_id: mid, subject: e.subject, from_email: e.from_email, failed_files: failed.map((f) => ({ name: f.file_name, error: f.error })), row } };
});`;

  const explainUploads1 = `// The row is saved anyway; each file that could not be stored becomes one problem report.
const out = [];
for (const it of $input.all()) for (const f of it.json.failed_files) out.push({ json: {
  kind: 'attachment not saved', ref: it.json.message_id,
  message: 'The email "' + it.json.subject + '" from ' + it.json.from_email + ' is in the sheet, but its attachment "' + f.name + '" could not be saved to Drive. Please save it from the email by hand.',
  detail: f.error } });
return out;`;
  const explainParse1 = `return $input.all().map((it) => ({ json: {
  kind: 'email not understood', ref: it.json.message_id || '-',
  message: 'An email arrived that could not be read (' + it.json.problem + '). Subject: "' + it.json.subject + '". It was NOT added to the sheet.',
  detail: 'sender: ' + (it.json.from_email || 'unknown') } }));`;
  const explainRead1 = `return $input.all().map((it, i) => { const e = $('Parse email').itemMatching(i).json; return { json: {
  kind: 'sheet not reachable', ref: e.message_id,
  message: 'Google Sheets did not answer (3 tries), so the email "' + e.subject + '" from ' + e.from_email + ' was NOT added. It stays in Gmail; re-run this execution from the Executions list once Sheets works.',
  detail: String(it.json.error?.message ?? it.json.error ?? 'unknown error').slice(0, 300) } }; });`;
  const explainAppend1 = `return $input.all().map((it, i) => { const r = $('Build rows').itemMatching(i).json; return { json: {
  kind: 'row not saved', ref: r.message_id,
  message: 'The email "' + r.subject + '" from ' + r.from_email + ' could not be written to the sheet (3 tries). Its attachments are already in Drive. Row content: ' + r.row.join(' | ').slice(0, 400),
  detail: String(it.json.error?.message ?? it.json.error ?? 'unknown error').slice(0, 300) } }; });`;

  const settingsNode = (id, pos, js) => code(id, "Settings (edit me)", pos, js, { notes: "The only node to edit: sheet, folder, alert address, extra columns." });
  const nodes1 = [];
  const c1 = {};
  if (stand) {
    nodes1.push({ id: uid(W1, 1), name: "Test email in", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [-440, 0], webhookId: uid("b1", 1), parameters: { httpMethod: "POST", path: "test-email", responseMode: "onReceived", options: {} } });
    nodes1.push(code(uid(W1, 2), "Test: shape like Gmail trigger", [-220, 0], `// TEST STAND ONLY. Turns {emails:[{id, from, subject, text, date, files:[{name, mime, b64}]}]} into what the Gmail Trigger outputs.
const out = [];
for (const e of $input.first().json.body.emails ?? []) {
  const binary = {};
  for (const [n, f] of (e.files ?? []).entries()) binary['attachment_' + n] = await this.helpers.prepareBinaryData(Buffer.from(f.b64, 'base64'), f.name, f.mime);
  out.push({ json: { id: e.id, threadId: e.id, subject: e.subject, date: e.date, text: e.text, html: '', from: e.from ? { value: [{ address: e.from, name: e.from_name ?? '' }], text: e.from } : { value: [] } }, binary });
}
return out;`));
    c1["Test email in"] = { main: [[conn("Test: shape like Gmail trigger")]] };
    c1["Test: shape like Gmail trigger"] = { main: [[conn("Settings (edit me)")]] };
  } else {
    nodes1.push({ id: uid(W1, 1), name: "Gmail: new email", type: "n8n-nodes-base.gmailTrigger", typeVersion: 1.2, position: [-220, 0], notes: "Set the label or search filter here (for example label:invoices). Checks every minute.",
      parameters: { pollTimes: { item: [{ mode: "everyMinute" }] }, simple: false, filters: { q: "has:attachment OR subject:(order OR invoice)" }, options: { downloadAttachments: true, dataPropertyAttachmentsPrefixName: "attachment_" } } });
    c1["Gmail: new email"] = { main: [[conn("Settings (edit me)")]] };
  }
  const G = host("https://sheets.googleapis.com");
  const S = "$('Settings (edit me)').first().json._cfg";
  nodes1.push(
    settingsNode(uid(W1, 3), [0, 0], settings1),
    code(uid(W1, 4), "Parse email", [220, 0], parse1),
    iff(uid(W1, 5), "Parsed OK?", [440, 0], [cond(uid("c1", 1), "={{ $json.problem }}", { type: "string", operation: "empty", singleValue: true })]),
    http(uid(W1, 6), "Already in the sheet?", [660, -100], { method: "GET", cred: "googleSheetsOAuth2Api",
      url: `=${G}/v4/spreadsheets/{{ ${S}.spreadsheetId }}/values/{{ encodeURIComponent("'" + ${S}.sheetTab.replace(/'/g, "''") + "'!A:A") }}`,
      extra: { ...retry(3, "continueErrorOutput"), notes: "Rows are written as plain text (RAW), so a subject starting with = never becomes a formula. Reads column A (message ids). An email already in the sheet is skipped, so a re-check of the inbox never makes a second row." } }),
    iff(uid(W1, 7), "New email?", [880, -160], [cond(uid("c1", 2), `={{ !(($json.values ?? []).flat().map((v) => String(v).trim()).includes($('Parse email').item.json.message_id)) }}`, isTrue)]),
    code(uid(W1, 8), "Restore email", [1100, -160], restore1),
    iff(uid(W1, 9), "Has attachments?", [1320, -160], [cond(uid("c1", 3), "={{ $json.attachments.length }}", { type: "number", operation: "gt" }, 0)]),
    code(uid(W1, 10), "One item per attachment", [1540, -300], split1),
    http(uid(W1, 11), "Create file in folder", [1760, -300], { method: "POST", cred: "googleDriveOAuth2Api",
      url: `=${host("https://www.googleapis.com")}/drive/v3/files`, query: [["supportsAllDrives", "true"], ["fields", "id,name,webViewLink"]],
      json: `={{ JSON.stringify({ name: $json.file_name, parents: [ ${S}.driveFolderId ] }) }}`,
      extra: { ...retry(3, "continueRegularOutput"), notes: "Creates the file directly inside your folder (works for Shared Drives too), then the next node uploads its content." } }),
    code(uid(W1, 12), "Keep file id", [1980, -300], afterUpload1),
    http(uid(W1, 13), "Upload file content", [2200, -300], { method: "PATCH", cred: "googleDriveOAuth2Api",
      url: `=${host("https://www.googleapis.com")}/upload/drive/v3/files/{{ $json.drive_id || 'create-failed' }}`,
      query: [["uploadType", "media"], ["supportsAllDrives", "true"]], binaryField: "data", extra: retry(3, "continueRegularOutput") }),
    code(uid(W1, 14), "Attachment result", [2420, -300], attResult1),
    code(uid(W1, 15), "Build rows", [2640, -160], buildRows1),
    http(uid(W1, 16), "Append row to sheet", [2860, -160], { method: "POST", cred: "googleSheetsOAuth2Api",
      url: `=${G}/v4/spreadsheets/{{ ${S}.spreadsheetId }}/values/{{ encodeURIComponent("'" + ${S}.sheetTab.replace(/'/g, "''") + "'!A1") }}:append`,
      query: [["valueInputOption", "RAW"], ["insertDataOption", "INSERT_ROWS"]],
      json: "={{ JSON.stringify({ values: [ $json.row ] }) }}", extra: retry(3, "continueErrorOutput") }),
    code(uid(W1, 17), "Explain attachment problems", [2860, 60], explainUploads1),
    code(uid(W1, 18), "Explain unreadable email", [660, 200], explainParse1),
    code(uid(W1, 19), "Explain sheet not reachable", [880, 40], explainRead1),
    code(uid(W1, 20), "Explain row not saved", [3080, -20], explainAppend1),
    code(uid(W1, 21), "Problem", [3300, 200], "// Every problem passes here: it goes to the Errors tab and to your inbox.\nreturn $input.all();"),
    http(uid(W1, 22), "Add to Errors tab", [3520, 100], { method: "POST", cred: "googleSheetsOAuth2Api",
      url: `=${G}/v4/spreadsheets/{{ ${S}.spreadsheetId }}/values/{{ encodeURIComponent("'" + ${S}.errorsTab.replace(/'/g, "''") + "'!A1") }}:append`,
      query: [["valueInputOption", "RAW"], ["insertDataOption", "INSERT_ROWS"]],
      json: "={{ JSON.stringify({ values: [[ new Date().toISOString(), $json.kind, $json.ref, $json.message, $json.detail ]] }) }}", extra: retry(2, "continueRegularOutput") }),
    code(uid(W1, 23), "Build alert email", [3520, 300], alertEmailCode("Email-to-Sheet automation")),
    gmailSend(uid(W1, 24), [3740, 300]),
  );
  Object.assign(c1, {
    "Settings (edit me)": { main: [[conn("Parse email")]] },
    "Parse email": { main: [[conn("Parsed OK?")]] },
    "Parsed OK?": { main: [[conn("Already in the sheet?")], [conn("Explain unreadable email")]] },
    "Already in the sheet?": { main: [[conn("New email?")], [conn("Explain sheet not reachable")]] },
    "New email?": { main: [[conn("Restore email")], []] },
    "Restore email": { main: [[conn("Has attachments?")]] },
    "Has attachments?": { main: [[conn("One item per attachment")], [conn("Build rows")]] },
    "One item per attachment": { main: [[conn("Create file in folder")]] },
    "Create file in folder": { main: [[conn("Keep file id")]] },
    "Keep file id": { main: [[conn("Upload file content")]] },
    "Upload file content": { main: [[conn("Attachment result")]] },
    "Attachment result": { main: [[conn("Build rows")]] },
    "Build rows": { main: [[conn("Append row to sheet"), conn("Explain attachment problems")]] },
    "Append row to sheet": { main: [[], [conn("Explain row not saved")]] },
    "Explain attachment problems": { main: [[conn("Problem")]] },
    "Explain unreadable email": { main: [[conn("Problem")]] },
    "Explain sheet not reachable": { main: [[conn("Problem")]] },
    "Explain row not saved": { main: [[conn("Problem")]] },
    "Problem": { main: [[conn("Add to Errors tab"), conn("Build alert email")]] },
    "Build alert email": { main: [[conn("Email me the problem")]] },
  });
  const wf1 = wf("wfGmailSheets01", "Gmail -> Google Sheets row + attachments in Drive (with error tab and alerts)", nodes1, c1);

  // =====================================================================================
  // 02  Form lead -> HubSpot contact, de-duplicated
  // =====================================================================================
  const W2 = "a2";
  const settings2 = `// THE ONLY NODE YOU NEED TO EDIT.
const CFG = {
  defaultCountryCode: '1',          // used when a phone number is typed without +country (1 = US/Canada, 34 = Spain)
  lifecycleStage: 'lead',           // HubSpot lifecycle stage for new contacts
  sourceLabel: 'Website form',      // shown at the start of the note on the contact
  alertEmail: ${JSON.stringify(stand ? "ops@example.com" : "you@example.com")},
};
// Stops at once (red run in Executions) if the placeholders above were not replaced.
const unset = Object.entries(CFG).filter(([, v]) => typeof v === 'string' && (v.startsWith('PUT-YOUR') || v === 'you@example.com'));
if (unset.length) throw new Error('Settings (edit me): fill in ' + unset.map(([k]) => k).join(', '));
return $input.all().map((i) => ({ json: { ...i.json, _cfg: CFG } }));`;
  const normalize2 = `// Accepts the field names most form tools send (Webflow, Typeform, Elementor, WPForms, plain HTML).
const cfg = $('Settings (edit me)').first().json._cfg;
const b = $('Lead form').first().json.body ?? {};
const pick = (...keys) => { for (const k of keys) { const v = b[k]; if (v !== undefined && v !== null && String(v).trim()) return String(v).trim(); } return ''; };
const email = pick('email', 'Email', 'email_address', 'your-email').toLowerCase();
let firstname = pick('first_name', 'firstname', 'firstName'), lastname = pick('last_name', 'lastname', 'lastName');
const full = pick('name', 'full_name', 'your-name');
if (!firstname && full) { const parts = full.split(/\\s+/); firstname = parts.shift(); lastname = lastname || parts.join(' '); }
const raw = pick('phone', 'phone_number', 'tel', 'Phone');
let phone = '';
if (raw) {
  const d = raw.replace(/\\D/g, '');
  if (raw.trim().startsWith('+')) phone = '+' + d;
  else if (d.startsWith('00')) phone = '+' + d.slice(2);
  else if (d.startsWith(cfg.defaultCountryCode) && d.length > 10) phone = '+' + d;
  else phone = '+' + cfg.defaultCountryCode + d.replace(/^0+/, '');
  if (phone.length < 9 || phone.length > 16) phone = '';
}
const emailOk = /^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(email);
const reason = !emailOk && !phone ? 'no valid email or phone' : '';
return [{ json: {
  email: emailOk ? email : '', firstname: firstname.slice(0, 80), lastname: lastname.slice(0, 80), phone,
  // HubSpot keeps phones as typed; it also indexes the digits without the country code, which is what we search on.
  phone_national: phone.startsWith('+' + cfg.defaultCountryCode) ? phone.slice(1 + cfg.defaultCountryCode.length) : '',
  company: pick('company', 'Company', 'business').slice(0, 120), message: pick('message', 'Message', 'comments', 'your-message').slice(0, 4000),
  source: pick('source', 'utm_source') || cfg.sourceLabel, valid: !reason, reason,
} }];`;
  const decide2 = (forced) => `// ${forced ? "HubSpot said the contact already exists: use exactly that contact." : "Match by email first, then by phone. Never create a second contact for the same person."}
// Existing values are never overwritten; only empty fields are filled in.
const cfg = $('Settings (edit me)').first().json._cfg;
const lead = $('Normalize lead').first().json;
const wanted = { email: lead.email, firstname: lead.firstname, lastname: lead.lastname, phone: lead.phone, company: lead.company };
for (const k of Object.keys(wanted)) if (!wanted[k]) delete wanted[k];
${forced ? "const found = $json.id ? [$json] : [];\n" : `// Results of the main search plus, if it ran, the phone-index search (a failed phone-index search is simply ignored).
const seen = new Set();
const found = [...($('Find contact (email or phone)').first().json.results ?? []), ...($json.results ?? [])].filter((r) => !seen.has(r.id) && seen.add(r.id));
`}${forced ? "const match = found[0];\nconst matched_by = 'create conflict';" : `const byEmail = lead.email ? found.find((r) => String(r.properties?.email ?? '').toLowerCase() === lead.email) : null;
const tail = (p) => String(p ?? '').replace(/[^0-9]/g, '').slice(-9);
const byPhone = lead.phone ? found.find((r) => tail(r.properties?.phone).length >= 7 && tail(r.properties?.phone) === tail(lead.phone)) : null;
const match = byEmail ?? byPhone ?? null;
const matched_by = byEmail ? 'email' : byPhone ? 'phone' : '';
if (!match) return [{ json: { action: 'create', properties: { ...wanted, lifecyclestage: cfg.lifecycleStage } } }];`}
const fill = {};
// The form is public: a contact matched only by phone never gets an email or phone written by a stranger (the message still lands as a note).
const identity = matched_by === 'email' ? [] : ['email', 'phone'];
for (const [k, v] of Object.entries(wanted)) if (!identity.includes(k) && !String(match.properties?.[k] ?? '').trim()) fill[k] = v;
return [{ json: { action: 'update', outcome: 'updated', contact_id: String(match.id), matched_by, properties: fill, fill_count: Object.keys(fill).length } }];`;
  const checkCreate2 = `// A create is NOT retried blindly (a retry could make a duplicate). A 409 means the contact exists: use it.
const r = $json;
if (r.error || r.statusCode === undefined) return [{ json: { outcome: 'error', detail: 'no answer from HubSpot: ' + String(r.error?.message ?? r.error ?? 'unknown').slice(0, 250) } }];
const code = Number(r.statusCode);
if (code >= 200 && code < 300) return [{ json: { outcome: 'created', contact_id: String(r.body?.id ?? '') } }];
const msg = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {});
const existing = /Existing ID:\\s*(\\d+)/i.exec(msg)?.[1];
if (code === 409 && existing) return [{ json: { outcome: 'conflict', contact_id: existing } }];
return [{ json: { outcome: 'error', detail: 'HTTP ' + code + ' ' + msg.slice(0, 250) } }];`;
  const buildNote2 = `const cfg = $('Settings (edit me)').first().json._cfg;
const lead = $('Normalize lead').first().json;
const contact_id = String($json.contact_id ?? $json.id ?? '');
const outcome = $json.outcome === 'created' ? 'created' : 'updated';
const body = cfg.sourceLabel + (lead.source && lead.source !== cfg.sourceLabel ? ' (' + lead.source + ')' : '') + ': ' + (lead.message || '(no message)');
return [{ json: { contact_id, outcome, note: { properties: { hs_timestamp: new Date().toISOString(), hs_note_body: body.slice(0, 5000) },
  associations: [{ to: { id: contact_id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] }] } } }];`;
  const explain2 = (kind, text) => `const lead = $('Normalize lead').first().json;
return $input.all().map((it) => ({ json: {
  kind: ${JSON.stringify(kind)}, ref: lead.email || lead.phone,
  message: ${text} + ' The full lead is below, so nothing is lost: ' + JSON.stringify({ email: lead.email, phone: lead.phone, firstname: lead.firstname, lastname: lead.lastname, company: lead.company, message: lead.message }),
  detail: String(it.json.detail ?? it.json.error?.message ?? it.json.error ?? '').slice(0, 300) } }));`;
  const H = host("https://api.hubapi.com");
  const respond = (id, name, pos, code_, body) => ({ id, name, type: "n8n-nodes-base.respondToWebhook", typeVersion: 1.1, position: pos, parameters: { respondWith: "json", responseBody: body, options: { responseCode: code_ } } });
  const nodes2 = [
    { id: uid(W2, 1), name: "Lead form", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [-220, 0], webhookId: uid("b2", 1),
      notes: "Your form posts here with the header you set in the Header Auth credential. Requests without it get 403 and never reach HubSpot.",
      parameters: { httpMethod: "POST", path: "lead-in", authentication: "headerAuth", responseMode: "responseNode", options: {} },
      ...(stand ? { credentials: { httpHeaderAuth: { id: "stdFormKey0001", name: "Lead form key (test)" } } } : {}) },
    settingsNode(uid(W2, 2), [0, 0], settings2),
    code(uid(W2, 3), "Normalize lead", [220, 0], normalize2),
    iff(uid(W2, 4), "Valid lead?", [440, 0], [cond(uid("c2", 1), "={{ $json.valid }}", isTrue)]),
    respond(uid(W2, 5), "Reply 422 (bad lead)", [660, 220], 422, "={{ JSON.stringify({ status: 'rejected', reason: $json.reason }) }}"),
    http(uid(W2, 6), "Find contact (email or phone)", [660, -100], { method: "POST", cred: "hubspotAppToken",
      url: `=${H}/crm/v3/objects/contacts/search`,
      json: "={{ JSON.stringify({ filterGroups: [ ...($json.email ? [{ filters: [{ propertyName: 'email', operator: 'EQ', value: $json.email }] }] : []), ...($json.phone ? [{ filters: [{ propertyName: 'phone', operator: 'EQ', value: $json.phone }] }] : []) ], properties: ['email','firstname','lastname','phone','company'], limit: 10 }) }}",
      extra: { ...retry(3, "continueErrorOutput"), notes: "Filter groups are OR: same email, or the same phone stored in international format." } }),
    iff(uid(W2, 26), "No match yet, phone given?", [880, -100], [
      cond(uid("c2", 6), "={{ ($json.results ?? []).length }}", { type: "number", operation: "equals" }, 0),
      cond(uid("c2", 7), "={{ $('Normalize lead').first().json.phone_national }}", { type: "string", operation: "notEmpty", singleValue: true }),
    ]),
    http(uid(W2, 27), "Find by phone index", [1100, -20], { method: "POST", cred: "hubspotAppToken",
      url: `=${H}/crm/v3/objects/contacts/search`,
      json: "={{ JSON.stringify({ filterGroups: [{ filters: [{ propertyName: 'hs_searchable_calculated_phone_number', operator: 'EQ', value: $('Normalize lead').first().json.phone_national }] }], properties: ['email','firstname','lastname','phone','company'], limit: 10 }) }}",
      extra: { ...retry(2, "continueRegularOutput"), notes: "Finds contacts whose phone was typed in another format, using HubSpot's digits-only phone index. Optional: if this search fails, the workflow carries on without it." } }),
    code(uid(W2, 7), "Decide", [1320, -100], decide2(false)),
    iff(uid(W2, 8), "Existing contact?", [1100, -100], [cond(uid("c2", 2), "={{ $json.action }}", { type: "string", operation: "equals" }, "update")]),
    iff(uid(W2, 9), "Anything to fill in?", [1540, -260], [cond(uid("c2", 3), "={{ $json.fill_count }}", { type: "number", operation: "gt" }, 0)]),
    http(uid(W2, 10), "Fill empty fields", [1760, -360], { method: "PATCH", cred: "hubspotAppToken",
      url: `=${H}/crm/v3/objects/contacts/{{ $json.contact_id }}`, json: "={{ JSON.stringify({ properties: $json.properties }) }}", extra: retry(3, "continueErrorOutput") }),
    http(uid(W2, 11), "Create contact", [1320, 60], { method: "POST", cred: "hubspotAppToken",
      url: `=${H}/crm/v3/objects/contacts`, json: "={{ JSON.stringify({ properties: $json.properties }) }}",
      response: { fullResponse: true, neverError: true, responseFormat: "json" }, extra: { onError: "continueRegularOutput", notes: "Not retried: repeating a create could make a duplicate. A 409 answer is handled in the next node." } }),
    code(uid(W2, 12), "Check create result", [1540, 60], checkCreate2),
    iff(uid(W2, 13), "Created?", [1760, 60], [cond(uid("c2", 4), "={{ $json.outcome }}", { type: "string", operation: "equals" }, "created")]),
    iff(uid(W2, 14), "Already exists (409)?", [1980, 160], [cond(uid("c2", 5), "={{ $json.outcome }}", { type: "string", operation: "equals" }, "conflict")]),
    http(uid(W2, 15), "Get that contact", [2200, 60], { method: "GET", cred: "hubspotAppToken",
      url: `=${H}/crm/v3/objects/contacts/{{ $json.contact_id }}`, query: [["properties", "email,firstname,lastname,phone,company"]], extra: retry(3, "continueErrorOutput") }),
    code(uid(W2, 16), "Decide (after 409)", [2420, 60], decide2(true)),
    code(uid(W2, 17), "Build note", [2640, -160], buildNote2),
    http(uid(W2, 18), "Add note to contact", [2860, -160], { method: "POST", cred: "hubspotAppToken",
      url: `=${H}/crm/v3/objects/notes`, json: "={{ JSON.stringify($json.note) }}", extra: retry(3, "continueErrorOutput") }),
    respond(uid(W2, 19), "Reply 200", [3080, -160], 200, "={{ JSON.stringify({ status: $('Build note').first().json.outcome, contact_id: $('Build note').first().json.contact_id }) }}"),
    code(uid(W2, 20), "Explain CRM not reachable", [880, 160], explain2("CRM not reachable", "'HubSpot did not answer (3 tries), so this lead is NOT in the CRM yet. Please add it by hand.'")),
    code(uid(W2, 21), "Explain contact not saved", [2200, 300], explain2("contact not saved", "'HubSpot refused to create or update the contact, so this lead is NOT in the CRM. Please add it by hand.'")),
    code(uid(W2, 22), "Explain note not saved", [3080, 60], explain2("note not saved", "'The contact is in HubSpot, but the message could not be attached as a note. Copy it from here.'")),
    code(uid(W2, 23), "Build alert email", [3300, 160], alertEmailCode("Form-to-HubSpot automation")),
    gmailSend(uid(W2, 24), [3520, 160]),
    respond(uid(W2, 25), "Reply 202 (kept for follow-up)", [3740, 160], 202, "={{ JSON.stringify({ status: 'received', note: 'saved for manual follow-up' }) }}"),
  ];
  // Make room on the canvas for the two phone-index nodes.
  for (const n of nodes2) if (n.position[0] >= 1100 && !["No match yet, phone given?", "Find by phone index", "Decide"].includes(n.name)) n.position = [n.position[0] + 440, n.position[1]];
  const c2 = {
    "Lead form": { main: [[conn("Settings (edit me)")]] },
    "Settings (edit me)": { main: [[conn("Normalize lead")]] },
    "Normalize lead": { main: [[conn("Valid lead?")]] },
    "Valid lead?": { main: [[conn("Find contact (email or phone)")], [conn("Reply 422 (bad lead)")]] },
    "Find contact (email or phone)": { main: [[conn("No match yet, phone given?")], [conn("Explain CRM not reachable")]] },
    "No match yet, phone given?": { main: [[conn("Find by phone index")], [conn("Decide")]] },
    "Find by phone index": { main: [[conn("Decide")]] },
    "Decide": { main: [[conn("Existing contact?")]] },
    "Existing contact?": { main: [[conn("Anything to fill in?")], [conn("Create contact")]] },
    "Anything to fill in?": { main: [[conn("Fill empty fields")], [conn("Build note")]] },
    "Fill empty fields": { main: [[conn("Build note")], [conn("Explain contact not saved")]] },
    "Create contact": { main: [[conn("Check create result")]] },
    "Check create result": { main: [[conn("Created?")]] },
    "Created?": { main: [[conn("Build note")], [conn("Already exists (409)?")]] },
    "Already exists (409)?": { main: [[conn("Get that contact")], [conn("Explain contact not saved")]] },
    "Get that contact": { main: [[conn("Decide (after 409)")], [conn("Explain contact not saved")]] },
    "Decide (after 409)": { main: [[conn("Anything to fill in?")]] },
    "Build note": { main: [[conn("Add note to contact")]] },
    "Add note to contact": { main: [[conn("Reply 200")], [conn("Explain note not saved")]] },
    "Explain CRM not reachable": { main: [[conn("Build alert email")]] },
    "Explain contact not saved": { main: [[conn("Build alert email")]] },
    "Explain note not saved": { main: [[conn("Build alert email")]] },
    "Build alert email": { main: [[conn("Email me the problem")]] },
    "Email me the problem": { main: [[conn("Reply 202 (kept for follow-up)")]] },
  };
  const wf2 = wf("wfFormHubspot02", "Form lead -> HubSpot contact without duplicates (+ note, alerts)", nodes2, c2);

  // =====================================================================================
  // 03  Shopify order -> Xero invoice
  // =====================================================================================
  const W3 = "a3";
  const settings3 = `// THE ONLY NODE YOU NEED TO EDIT.
const CFG = {
  xeroTenantId: ${JSON.stringify(stand ? "test-tenant" : "PUT-YOUR-XERO-TENANT-ID")}, // Xero organisation id
  salesAccountCode: '200',      // revenue account for products
  shippingAccountCode: '200',   // revenue account for shipping
  taxType: 'OUTPUT',            // Xero tax rate code; the tax amount itself is copied from Shopify
  invoiceStatus: 'DRAFT',       // DRAFT = your accountant approves; AUTHORISED = final at once
  dueDays: 14,
  skipTestOrders: true,
  onlyPaid: false,              // true = invoice only orders already marked paid
  invoiceOrdersFrom: ${JSON.stringify(stand ? "2026-12-06" : "PUT-YOUR-GO-LIVE-DATE")}, // YYYY-MM-DD; edits of older orders never create invoices
  shopifyShop: ${JSON.stringify(stand ? "test-shop" : "PUT-YOUR-SHOP-NAME")}, // the part before .myshopify.com; refunds read their order from it
  shopifyApiVersion: '2026-10', // Admin API version (YYYY-MM); Shopify retires old ones, so move up when shopify.dev lists a newer one
  alertMemory: ${stand ? 3 : 1000},            // "order changed after invoicing" alerts remembered, so each mismatch is sent once
  alertMemoryDays: 30,          // ...and for how long
  alertEmail: ${JSON.stringify(stand ? "ops@example.com" : "you@example.com")},
};
// Stops at once (red run in Executions) if the placeholders above were not replaced.
const unset = Object.entries(CFG).filter(([, v]) => typeof v === 'string' && (v.startsWith('PUT-YOUR') || v === 'you@example.com'));
if (unset.length) throw new Error('Settings (edit me): fill in ' + unset.map(([k]) => k).join(', '));
return $input.all().map((i) => ({ json: { ...i.json, _cfg: CFG } }));`;
  const map3 = `// Shopify order -> Xero invoice. Checks the lines add up to the order total BEFORE anything is created.
const cfg = $('Settings (edit me)').first().json._cfg;
const o = $input.first().json;
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const sum = (a, f) => r2(a.reduce((s, x) => s + Number(f(x) || 0), 0));
const ref = String(o.name ?? o.order_number ?? '');
if (o.test && cfg.skipTestOrders) return [{ json: { outcome: 'skip', reason: 'test order', ref } }];
if (cfg.onlyPaid && o.financial_status !== 'paid') return [{ json: { outcome: 'skip', reason: 'not paid yet (' + o.financial_status + ')', ref } }];
const problems = [];
if (!o.id || !ref) problems.push('the order has no id or number');
const items = Array.isArray(o.line_items) ? o.line_items : [];
if (!items.length) problems.push('the order has no products');
const lines = items.map((li) => {
  const qty = Number(li.quantity), unit = Number(li.price);
  const disc = sum(li.discount_allocations ?? [], (d) => d.amount);
  const line = { Description: [li.title, li.variant_title].filter(Boolean).join(' - ') + (li.sku ? ' (SKU ' + li.sku + ')' : ''), Quantity: qty, UnitAmount: unit,
    AccountCode: cfg.salesAccountCode, TaxType: cfg.taxType, TaxAmount: sum(li.tax_lines ?? [], (t) => t.price), _net: r2(qty * unit - disc) };
  if (disc) line.DiscountAmount = disc;
  if (!(qty > 0) || !(unit >= 0)) problems.push('bad quantity or price on "' + li.title + '"');
  return line;
});
for (const s of o.shipping_lines ?? []) {
  const price = r2(s.discounted_price ?? s.price);
  if (price > 0) lines.push({ Description: 'Shipping: ' + s.title, Quantity: 1, UnitAmount: price, AccountCode: cfg.shippingAccountCode, TaxType: cfg.taxType, TaxAmount: sum(s.tax_lines ?? [], (t) => t.price), _net: price });
}
const net = sum(lines, (l) => l._net), tax = sum(lines, (l) => l.TaxAmount);
const computed = o.taxes_included ? net : r2(net + tax);
const total = r2(o.total_price);
if (items.length && Math.abs(computed - total) > 0.01) problems.push('invoice lines add up to ' + computed + ' but the order total is ' + total + ' (gift card, tip or custom adjustment?)');
const isUpdate = o._order_update === true;
// An edit whose lines do not add up never creates an invoice, but it is still compared with an existing one:
// a tip or adjustment added after invoicing changes the total. With no invoice the check stays silent, so an order
// that could not be invoiced is not alerted again on every update.
if (problems.length && isUpdate) {
  if (!o.id || !ref) return [{ json: { outcome: 'skip', reason: 'update without an order id or number', ref } }];
  return [{ json: { outcome: 'invoice', ref, order_total: total, may_create: false, idempotency_key: 'shopify-order-' + o.id, invoice: null } }];
}
if (problems.length) return [{ json: { outcome: 'problem', ref, reason: problems.join('; ') } }];
const c = o.customer ?? {}, b = o.billing_address ?? {};
const name = b.company || [c.first_name ?? b.first_name, c.last_name ?? b.last_name].filter(Boolean).join(' ') || o.email || 'Shopify customer';
const date = String(o.created_at ?? new Date().toISOString()).slice(0, 10);
const due = new Date(Date.parse(date) + cfg.dueDays * 86400000).toISOString().slice(0, 10);
// An edit may create the missing invoice (paid later, missed create event), but not for orders placed before
// go-live: those were invoiced some other way. Their edits are still checked against an existing invoice.
const mayCreate = !isUpdate || date >= cfg.invoiceOrdersFrom;
return [{ json: { outcome: 'invoice', ref, order_total: total, may_create: mayCreate, idempotency_key: 'shopify-order-' + o.id,
  invoice: { Type: 'ACCREC', Contact: { Name: name, ...((o.email || c.email) ? { EmailAddress: o.email || c.email } : {}) }, Date: date, DueDate: due, Reference: ref,
    CurrencyCode: o.currency, LineAmountTypes: o.taxes_included ? 'Inclusive' : 'Exclusive', Status: cfg.invoiceStatus,
    LineItems: lines.map(({ _net, ...l }) => l) } } }];`;
  const checkTotal3 = `// Xero calculates the total itself: compare it with the Shopify total so a wrong invoice never goes unnoticed.
const want = $('Order to invoice').first().json;
const inv = ($json.Invoices ?? [])[0] ?? {};
if (inv.InvoiceID && Math.abs(Number(inv.Total) - want.order_total) <= 0.01) return [];
return [{ json: { kind: 'invoice total differs', ref: want.ref,
  message: 'Invoice for order ' + want.ref + ' was created in Xero as ' + (inv.Status ?? '?') + ', but its total ' + inv.Total + ' is not the order total ' + want.order_total + '. Please check it before sending.',
  detail: 'InvoiceID ' + (inv.InvoiceID ?? '-') } }];`;
  const changed3 = `// The order already has an invoice (or this is an edit). If Shopify's total moved, say so; never edit Xero silently.
const want = $('Order to invoice').first().json;
const found = $json.Invoices ?? [];
const inv = found.find((i) => !['VOIDED', 'DELETED'].includes(i.Status)) ?? found[0];
if (!inv) return []; // an edit of an order placed before go-live and never invoiced here: leave it alone
if (Math.abs(Number(inv.Total) - want.order_total) <= 0.01) return [];
// One alert per mismatch: later updates (fulfilment, tags) of the same order must not repeat it.
// The memory is bounded (Settings: alertMemory entries, alertMemoryDays), so it cannot grow forever.
const cfg = $('Settings (edit me)').first().json._cfg;
const sent = $getWorkflowStaticData('global');
const now = Date.now();
const mine = () => Object.keys(sent).filter((k) => k.startsWith('mismatch '));
for (const k of mine()) if (now - Date.parse(sent[k]) > cfg.alertMemoryDays * 86400000) delete sent[k];
const key = 'mismatch ' + want.ref + ' ' + inv.Total + ' -> ' + want.order_total;
if (sent[key]) return [];
sent[key] = new Date(now).toISOString();
const oldestFirst = mine().sort((a, b) => Date.parse(sent[a]) - Date.parse(sent[b]));
for (const k of oldestFirst.slice(0, Math.max(0, oldestFirst.length - cfg.alertMemory))) delete sent[k];
return [{ json: { kind: 'order changed after invoicing', ref: want.ref,
  message: 'Order ' + want.ref + ' changed after it was invoiced: the Shopify total is now ' + want.order_total + ', Xero invoice ' + (inv.InvoiceNumber ?? inv.InvoiceID ?? '?') + ' (' + (inv.Status ?? '?') + ') is ' + inv.Total + '. Nothing was changed in Xero: edit the draft, or raise a credit note if it is already approved.',
  detail: 'InvoiceID ' + (inv.InvoiceID ?? '-') } }];`;
  const markUpdate3 = "// Marks an edit so the rest of the workflow checks the invoice instead of creating one.\nreturn $input.all().map((i) => ({ json: { ...i.json, _order_update: true } }));";
  const explain3 = `// Every failure of this workflow ends here and becomes one plain-English alert: an order or refund our own
// checks stopped, or a Shopify / Xero call that failed after its retries.
const ran = (n) => ($(n).isExecuted ? $(n).first().json : null);
const order = ran('Order to invoice'), refund = ran('Refund to credit note');
const isRefund = $('Get the order (Shopify)').isExecuted;
const ref = (isRefund ? refund?.ref : order?.ref) || (isRefund ? 'of refund ' + ($('Settings (edit me)').first().json.id ?? '?') : '?');
const subject = isRefund ? 'the refund for order ' + ref : 'order ' + ref;
const notDone = isRefund ? 'the refund for order ' + ref + ' is NOT credited in Xero' : 'order ' + ref + ' is NOT invoiced';
return $input.all().map((it) => {
  const j = it.json;
  if (!j.error) {
    return { json: { kind: isRefund ? 'refund not credited' : 'order not invoiced', ref,
      message: (isRefund ? 'The refund for order ' + ref + ' was NOT credited in Xero: ' : 'Order ' + ref + ' was NOT invoiced: ') + j.reason + '. Please ' + (isRefund ? 'create the credit note' : 'create this invoice') + ' by hand.',
      detail: j.reason } };
  }
  const e = j.error;
  const raw = typeof e === 'string' ? e : JSON.stringify(e);
  // HTTP status and Xero's own reasons (ValidationErrors[].Message), when the error carries them.
  const status = String(e.httpCode ?? e.status ?? (/(^|[^0-9])([45][0-9][0-9])([^0-9]|$)/.exec(raw) ?? [])[2] ?? '');
  const atShopify = $prevNode.name.includes('Shopify');
  const app = atShopify ? 'Shopify' : 'Xero';
  const reasons = [...raw.matchAll(/Message[^A-Za-z]{0,12}([A-Za-z0-9'][^"]{2,200})/g)]
    .map((m) => m[1].split(String.fromCharCode(92))[0]).filter((m) => m !== 'A validation exception occurred');
  const message = status === '429'
    ? app + "'s rate limit was hit (HTTP 429 on every try), so " + notDone + ' yet. Re-run this execution from the Executions list in a minute or two.'
    : status.startsWith('4')
      ? app + ' refused the ' + (isRefund ? 'credit note' : 'invoice') + ' for ' + subject + ' (see details: usually an account code, tax rate, currency or permission that does not exist in your ' + app + '). Fix it in Settings, then re-run this execution.'
      : app + ' did not answer (' + (atShopify ? 3 : 5) + ' tries), so ' + notDone + ' yet. Re-run this execution from the Executions list once ' + app + ' works.';
  return { json: { kind: app + ' problem', ref, message,
    detail: (reasons.length ? app + ' says: ' + [...new Set(reasons)].join('; ') + ' | ' : '') + 'HTTP ' + (status || '-') + ' | ' + String(e.message ?? '').slice(0, 200) } };
});`;
  const toInvoice3 = `// Repeat customers: Xero matches a contact given by name on the exact name only, so 'jane doe' would become a second
// contact next to 'Jane Doe'. A Xero contact with the same email (any letter case) is reused by its ContactID, but the
// email alone is not proof: at a guest checkout anyone can type someone else's address. So the contact is reused only
// when Shopify says the customer verified that email, or when the name also matches apart from case and spaces.
const want = $('Order to invoice').first().json;
const order = $('Settings (edit me)').first().json;
const norm = (v) => String(v ?? '').trim().toLowerCase().replace(/\\s+/g, ' ');
const email = norm(want.invoice.Contact.EmailAddress);
// Shopify's verified flag is about customer.email, so it counts only when that is the address being matched.
const verified = order.customer?.verified_email === true && norm(order.customer?.email) === email;
const match = ($json.Contacts ?? []).find((c) => email && norm(c.EmailAddress) === email && c.ContactStatus !== 'ARCHIVED'
  && (verified || norm(c.Name) === norm(want.invoice.Contact.Name)));
return [{ json: { invoice: match ? { ...want.invoice, Contact: { ContactID: match.ContactID } } : want.invoice, contact_matched: !!match } }];`;
  const refundMap3 = `// Shopify refund -> Xero credit note. Lines come from the refund; they must add up to the money actually refunded.
const cfg = $('Settings (edit me)').first().json._cfg;
const rf = $('Settings (edit me)').first().json;
const o = $json.order ?? {};
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const sum = (a, f) => r2(a.reduce((s, x) => s + Number(f(x) || 0), 0));
const ref = String(o.name ?? '');
const problems = [];
if (!rf.id) problems.push('the refund has no id');
if (!ref) problems.push('its order was not found in Shopify');
const lines = (rf.refund_line_items ?? []).map((r) => {
  const li = r.line_item ?? {}, qty = Number(r.quantity), sub = Number(r.subtotal);
  return { Description: 'Refund: ' + [li.title, li.variant_title].filter(Boolean).join(' - ') + (li.sku ? ' (SKU ' + li.sku + ')' : ''), Quantity: qty, UnitAmount: r2(sub / qty),
    AccountCode: cfg.salesAccountCode, TaxType: cfg.taxType, TaxAmount: r2(r.total_tax), _net: r2(sub) };
});
for (const a of rf.order_adjustments ?? []) {
  const amount = r2(-Number(a.amount)), tax = r2(-Number(a.tax_amount ?? 0));
  if (a.kind === 'shipping_refund' && amount > 0) lines.push({ Description: 'Refund: shipping', Quantity: 1, UnitAmount: amount, AccountCode: cfg.shippingAccountCode, TaxType: cfg.taxType, TaxAmount: tax, _net: amount });
}
const refunded = sum((rf.transactions ?? []).filter((t) => t.kind === 'refund' && t.status === 'success'), (t) => t.amount);
const net = sum(lines, (l) => l._net), tax = sum(lines, (l) => l.TaxAmount);
const computed = o.taxes_included ? net : r2(net + tax);
if (!lines.length) problems.push('the refund has no product or shipping lines (an amount-only refund)');
if (lines.length && Math.abs(computed - refunded) > 0.01) problems.push('credit note lines add up to ' + computed + ' but ' + refunded + ' was refunded');
if (problems.length) return [{ json: { outcome: 'problem', ref: ref || '?', reason: problems.join('; ') } }];
const reference = ref + ' refund ' + rf.id;
return [{ json: { outcome: 'credit', ref, reference, refund_total: refunded, idempotency_key: 'shopify-refund-' + rf.id,
  credit: { Type: 'ACCRECCREDIT', Date: String(rf.created_at ?? new Date().toISOString()).slice(0, 10), Reference: reference, CurrencyCode: o.currency,
    LineAmountTypes: o.taxes_included ? 'Inclusive' : 'Exclusive', Status: cfg.invoiceStatus, LineItems: lines.map(({ _net, ...l }) => l) } } }];`;
  const creditReady3 = `// Credit note once per refund: none with this reference yet. It goes to the contact of the order's invoice.
const want = $('Refund to credit note').first().json;
if (($json.CreditNotes ?? []).some((c) => !['VOIDED', 'DELETED'].includes(c.Status))) return [];
const inv = ($('Invoice for this order').first().json.Invoices ?? []).find((i) => !['VOIDED', 'DELETED'].includes(i.Status));
if (!inv) return [{ json: { outcome: 'problem', ref: want.ref, reason: 'no Xero invoice was found for this order, so the refund of ' + want.refund_total + ' has no contact to go to' } }];
return [{ json: { ...want, credit: { ...want.credit, Contact: { ContactID: inv.Contact.ContactID } } } }];`;
  const markRefund3 = "// Marks a refund so the workflow builds a credit note instead of an invoice.\nreturn $input.all().map((i) => ({ json: { ...i.json, _refund: true } }));";
  const X = host("https://api.xero.com");
  const xh = (extra = []) => [["xero-tenant-id", `={{ ${S}.xeroTenantId }}`], ["Accept", "application/json"], ...extra];
  // Xero allows 60 calls a minute per organisation and answers 429 above that. n8n's retry waits a fixed time (at most 5 s),
  // so 5 tries 5 s apart cover about 20 s of rate limiting; past that the alert says so and the run can be re-run.
  const xretry = { retryOnFail: true, maxTries: 5, waitBetweenTries: 5000, onError: "continueErrorOutput" };
  const nodes3 = [];
  const c3 = {};
  if (stand) {
    nodes3.push({ id: uid(W3, 1), name: "Test order in", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [-440, 0], webhookId: uid("b3", 1), parameters: { httpMethod: "POST", path: "test-order", responseMode: "onReceived", options: {} } });
    nodes3.push(code(uid(W3, 2), "Test: shape like Shopify trigger", [-220, 0], "// TEST STAND ONLY. The Shopify Trigger outputs the order itself; the webhook wraps it in {body}.\nreturn [{ json: $input.first().json.body }];"));
    c3["Test order in"] = { main: [[conn("Test: shape like Shopify trigger")]] };
    c3["Test: shape like Shopify trigger"] = { main: [[conn("Settings (edit me)")]] };
    nodes3.push({ id: uid(W3, 15), name: "Test order updated in", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [-660, 220], webhookId: uid("b3", 2), parameters: { httpMethod: "POST", path: "test-order-updated", responseMode: "onReceived", options: {} } });
    nodes3.push(code(uid(W3, 16), "Test: shape like Shopify update trigger", [-440, 220], "// TEST STAND ONLY. The Shopify Trigger outputs the order itself; the webhook wraps it in {body}.\nreturn [{ json: $input.first().json.body }];"));
    c3["Test order updated in"] = { main: [[conn("Test: shape like Shopify update trigger")]] };
    c3["Test: shape like Shopify update trigger"] = { main: [[conn("Mark as order update")]] };
    nodes3.push({ id: uid(W3, 19), name: "Test refund in", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [-660, 440], webhookId: uid("b3", 3), parameters: { httpMethod: "POST", path: "test-refund", responseMode: "onReceived", options: {} } });
    nodes3.push(code(uid(W3, 20), "Test: shape like Shopify refund trigger", [-440, 440], "// TEST STAND ONLY. The Shopify Trigger outputs the refund itself; the webhook wraps it in {body}.\nreturn [{ json: $input.first().json.body }];"));
    c3["Test refund in"] = { main: [[conn("Test: shape like Shopify refund trigger")]] };
    c3["Test: shape like Shopify refund trigger"] = { main: [[conn("Mark as refund")]] };
  } else {
    nodes3.push({ id: uid(W3, 1), name: "Shopify: new order", type: "n8n-nodes-base.shopifyTrigger", typeVersion: 1, position: [-220, 0], webhookId: uid("b3", 1),
      notes: "n8n registers the Shopify webhook and checks Shopify's signature for you.", parameters: { authentication: "accessToken", topic: "orders/create" } });
    c3["Shopify: new order"] = { main: [[conn("Settings (edit me)")]] };
    nodes3.push({ id: uid(W3, 15), name: "Shopify: order updated", type: "n8n-nodes-base.shopifyTrigger", typeVersion: 1, position: [-440, 220], webhookId: uid("b3", 2),
      notes: "Edits: checks the total against the invoice; creates the invoice only for orders placed on or after invoiceOrdersFrom that have none yet.", parameters: { authentication: "accessToken", topic: "orders/updated" } });
    c3["Shopify: order updated"] = { main: [[conn("Mark as order update")]] };
    nodes3.push({ id: uid(W3, 19), name: "Shopify: refund created", type: "n8n-nodes-base.shopifyTrigger", typeVersion: 1, position: [-440, 440], webhookId: uid("b3", 3),
      notes: "Each refund becomes one Xero credit note, on the contact of the order's invoice.", parameters: { authentication: "accessToken", topic: "refunds/create" } });
    c3["Shopify: refund created"] = { main: [[conn("Mark as refund")]] };
  }
  nodes3.push(code(uid(W3, 17), "Mark as order update", [-220, 220], markUpdate3));
  c3["Mark as order update"] = { main: [[conn("Settings (edit me)")]] };
  nodes3.push(code(uid(W3, 21), "Mark as refund", [-220, 440], markRefund3));
  c3["Mark as refund"] = { main: [[conn("Settings (edit me)")]] };
  nodes3.push(
    settingsNode(uid(W3, 3), [0, 0], settings3),
    iff(uid(W3, 22), "Refund?", [110, 0], [cond(uid("c3", 5), "={{ $json._refund === true }}", isTrue)]),
    code(uid(W3, 4), "Order to invoice", [220, 0], map3),
    iff(uid(W3, 5), "Invoice it?", [440, 0], [cond(uid("c3", 1), "={{ $json.outcome }}", { type: "string", operation: "equals" }, "invoice")]),
    iff(uid(W3, 6), "Problem?", [660, 200], [cond(uid("c3", 2), "={{ $json.outcome }}", { type: "string", operation: "equals" }, "problem")], { notes: "false = a test order or unpaid order, skipped on purpose." }),
    http(uid(W3, 7), "Already invoiced?", [660, -100], { method: "GET", cred: "xeroOAuth2Api", url: `=${X}/api.xro/2.0/Invoices`,
      query: [["where", "={{ 'Reference==\"' + $json.ref + '\"' }}"]], headers: xh(), extra: { ...xretry, notes: "Shopify can send the same order twice; this check makes sure it is invoiced once." } }),
    iff(uid(W3, 8), "Not invoiced yet?", [880, -100], [cond(uid("c3", 3), "={{ ($json.Invoices ?? []).length }}", { type: "number", operation: "equals" }, 0),
      cond(uid("c3", 4), "={{ $('Order to invoice').first().json.may_create }}", isTrue)],
      { notes: "true = no invoice yet: a new order, or one placed after go-live that is first seen as an edit (paid later, missed create). false = already invoiced (the total is checked), or an edit of an order placed before go-live (left alone)." }),
    code(uid(W3, 18), "Changed since invoiced?", [1100, -20], changed3),
    iff(uid(W3, 23), "Has an email?", [1000, -260], [cond(uid("c3", 6), "={{ !!$('Order to invoice').first().json.invoice.Contact.EmailAddress }}", isTrue)]),
    http(uid(W3, 24), "Find Xero contact", [1100, -360], { method: "GET", cred: "xeroOAuth2Api", url: `=${X}/api.xro/2.0/Contacts`,
      query: [["searchTerm", "={{ $('Order to invoice').first().json.invoice.Contact.EmailAddress }}"]], headers: xh(), extra: { ...xretry, notes: "Finds an existing contact with the customer's email, so a repeat customer is not created twice." } }),
    code(uid(W3, 25), "Use existing contact", [1220, -260], toInvoice3),
    http(uid(W3, 9), "Create invoice in Xero", [1340, -200], { method: "PUT", cred: "xeroOAuth2Api", url: `=${X}/api.xro/2.0/Invoices`,
      headers: xh([["Idempotency-Key", "={{ $('Order to invoice').first().json.idempotency_key }}"]]),
      json: "={{ JSON.stringify({ Invoices: [ $json.invoice ?? $('Order to invoice').first().json.invoice ] }) }}",
      extra: { ...xretry, notes: "Safe to retry: the Idempotency-Key makes Xero create the invoice once even if a retry repeats the call (Xero keeps the key 6 minutes)." } }),
    code(uid(W3, 10), "Check total in Xero", [1560, -200], checkTotal3),
    http(uid(W3, 26), "Get the order (Shopify)", [220, 560], { method: "GET", cred: "shopifyAccessTokenApi",
      url: stand ? `=${MOCK}/admin/api/{{ $json._cfg.shopifyApiVersion }}/orders/{{ $json.order_id }}.json` : "=https://{{ $json._cfg.shopifyShop }}.myshopify.com/admin/api/{{ $json._cfg.shopifyApiVersion }}/orders/{{ $json.order_id }}.json",
      extra: { ...retry(3, "continueErrorOutput"), notes: "Shopify's refund webhook carries only order_id; the order gives the number, currency and tax mode." } }),
    code(uid(W3, 27), "Refund to credit note", [440, 560], refundMap3),
    iff(uid(W3, 28), "Credit it?", [660, 560], [cond(uid("c3", 7), "={{ $json.outcome }}", { type: "string", operation: "equals" }, "credit")]),
    http(uid(W3, 29), "Invoice for this order", [880, 460], { method: "GET", cred: "xeroOAuth2Api", url: `=${X}/api.xro/2.0/Invoices`,
      query: [["where", "={{ 'Reference==\"' + $json.ref + '\"' }}"]], headers: xh(), extra: { ...xretry } }),
    http(uid(W3, 30), "Already credited?", [1100, 460], { method: "GET", cred: "xeroOAuth2Api", url: `=${X}/api.xro/2.0/CreditNotes`,
      query: [["where", "={{ 'Reference==\"' + $('Refund to credit note').first().json.reference + '\"' }}"]], headers: xh(),
      extra: { ...xretry, notes: "Shopify can send the same refund twice; this check makes sure it is credited once." } }),
    code(uid(W3, 31), "Credit note to send", [1320, 460], creditReady3),
    iff(uid(W3, 32), "Ready to credit?", [1540, 460], [cond(uid("c3", 8), "={{ $json.outcome }}", { type: "string", operation: "equals" }, "credit")]),
    http(uid(W3, 33), "Create credit note in Xero", [1760, 400], { method: "PUT", cred: "xeroOAuth2Api", url: `=${X}/api.xro/2.0/CreditNotes`,
      headers: xh([["Idempotency-Key", "={{ $json.idempotency_key }}"]]),
      json: "={{ JSON.stringify({ CreditNotes: [ $json.credit ] }) }}",
      extra: { ...xretry, notes: "Keyed by the Shopify refund id, so a retried call makes one credit note." } }),
    code(uid(W3, 11), "Explain problem", [1320, 160], explain3),
    code(uid(W3, 13), "Build alert email", [1760, 160], alertEmailCode("Shopify-to-Xero automation")),
    gmailSend(uid(W3, 14), [1980, 160]),
  );
  Object.assign(c3, {
    "Settings (edit me)": { main: [[conn("Refund?")]] },
    "Refund?": { main: [[conn("Get the order (Shopify)")], [conn("Order to invoice")]] },
    "Order to invoice": { main: [[conn("Invoice it?")]] },
    "Invoice it?": { main: [[conn("Already invoiced?")], [conn("Problem?")]] },
    "Problem?": { main: [[conn("Explain problem")], []] },
    "Already invoiced?": { main: [[conn("Not invoiced yet?")], [conn("Explain problem")]] },
    "Not invoiced yet?": { main: [[conn("Has an email?")], [conn("Changed since invoiced?")]] },
    "Has an email?": { main: [[conn("Find Xero contact")], [conn("Use existing contact")]] },
    "Find Xero contact": { main: [[conn("Use existing contact")], [conn("Explain problem")]] },
    "Use existing contact": { main: [[conn("Create invoice in Xero")]] },
    "Changed since invoiced?": { main: [[conn("Build alert email")]] },
    "Create invoice in Xero": { main: [[conn("Check total in Xero")], [conn("Explain problem")]] },
    "Check total in Xero": { main: [[conn("Build alert email")]] },
    "Get the order (Shopify)": { main: [[conn("Refund to credit note")], [conn("Explain problem")]] },
    "Refund to credit note": { main: [[conn("Credit it?")]] },
    "Credit it?": { main: [[conn("Invoice for this order")], [conn("Explain problem")]] },
    "Invoice for this order": { main: [[conn("Already credited?")], [conn("Explain problem")]] },
    "Already credited?": { main: [[conn("Credit note to send")], [conn("Explain problem")]] },
    "Credit note to send": { main: [[conn("Ready to credit?")]] },
    "Ready to credit?": { main: [[conn("Create credit note in Xero")], [conn("Explain problem")]] },
    "Create credit note in Xero": { main: [[], [conn("Explain problem")]] },
    "Explain problem": { main: [[conn("Build alert email")]] },
    "Build alert email": { main: [[conn("Email me the problem")]] },
  });
  const wf3 = wf("wfShopifyXero03", "Shopify order -> Xero invoice, once per order (totals checked, alerts)", nodes3, c3);
  // =====================================================================================
  // 04  Webhook delivered twice -> the action runs once
  // =====================================================================================
  const W4 = "a4";
  const settings4 = `// THE ONLY NODE YOU NEED TO EDIT.
const CFG = {
  actionUrl: ${JSON.stringify(stand ? MOCK + "/action" : "PUT-YOUR-ACTION-URL")}, // where the one action goes (your CRM, invoicing, messaging API)
  keyField: 'event_id',   // field in the body that names one event; empty = a fingerprint of the whole body is used
  alertEmail: ${JSON.stringify(stand ? "ops@example.com" : "you@example.com")},
};
// Stops at once (red run in Executions) if the placeholders above were not replaced.
const unset = Object.entries(CFG).filter(([, v]) => typeof v === 'string' && (v.startsWith('PUT-YOUR') || v === 'you@example.com'));
if (unset.length) throw new Error('Settings (edit me): fill in ' + unset.map(([k]) => k).join(', '));
return $input.all().map((i) => ({ json: { ...i.json, _cfg: CFG } }));`;
  const key4 = `// One key per event. Order: the sender's own event id header, then the body field from Settings,
// then a fingerprint of the body with keys sorted (so the same JSON in another key order is the same event).
const cfg = $('Settings (edit me)').first().json._cfg;
const h = $json.headers ?? {};
const body = $json.body ?? {};
const stable = (v) => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v);
// cyrb53: a 53-bit string hash, enough to tell webhook bodies apart; no crypto module needed in the Code node.
const hash = (str) => { let h1 = 0xdeadbeef, h2 = 0x41c6ce57; for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36); };
const fromHeader = h['x-event-id'] ?? h['idempotency-key'] ?? h['x-shopify-webhook-id'] ?? h['x-github-delivery'];
const fromBody = cfg.keyField ? body[cfg.keyField] : undefined;
const key = fromHeader ? 'h:' + fromHeader : fromBody !== undefined && fromBody !== null && String(fromBody) !== '' ? 'f:' + fromBody : 'b:' + hash(stable(body));
return [{ json: { key, key_source: fromHeader ? 'header' : key.startsWith('f:') ? 'field' : 'fingerprint', payload: body } }];`;
  const explain4 = `// Turns a failure into one plain-English alert. The full payload goes into the email, so nothing is lost.
const k = $('Delivery key').first().json;
const err = $json.error?.message ?? $json.error ?? '';
const atAction = $prevNode.name === 'Do the action (once)';
return [{ json: {
  kind: atAction ? 'action failed' : 'duplicate check failed',
  ref: k.key,
  message: atAction
    ? 'The action for event ' + k.key + ' failed after 3 tries, so it is NOT done. This event is already marked as received, so a re-sent copy will be skipped: re-send it by hand from the payload below. The call carries Idempotency-Key ' + k.key + ', so a receiver that supports it will not do it twice.'
    : 'The duplicate check could not run for event ' + k.key + ', so nothing was done. Usually the history is full: raise History Size in the node "Seen this event before?".',
  detail: String(err).slice(0, 300) + '\\nPayload: ' + JSON.stringify(k.payload),
} }];`;
  const c4 = {};
  const nodes4 = [
    { id: uid(W4, 1), name: "Incoming webhook", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [-220, 0], webhookId: uid("b4", 1),
      notes: "Answers 200 the moment the request arrives, so the sender does not time out and send it again. Work continues after the answer.",
      parameters: { httpMethod: "POST", path: "event-in", responseMode: "onReceived", options: {} } },
    code(uid(W4, 2), "Settings (edit me)", [0, 0], settings4),
    code(uid(W4, 3), "Delivery key", [220, 0], key4),
    { id: uid(W4, 4), name: "Seen this event before?", type: "n8n-nodes-base.removeDuplicates", typeVersion: 2, position: [440, 0],
      parameters: { operation: "removeItemsSeenInPreviousExecutions", logic: "removeItemsWithAlreadySeenKeyValues", dedupeValue: "={{ $json.key }}", options: { scope: "workflow", historySize: 100000 } },
      onError: "continueErrorOutput",
      notes: "Keeps every key in n8n's own database. A key seen before: the item stops here, the run ends green with nothing done." },
    { id: uid(W4, 5), name: "Do the action (once)", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [660, -100],
      parameters: { method: "POST", url: "={{ $('Settings (edit me)').first().json._cfg.actionUrl }}", authentication: "none",
        sendHeaders: true, headerParameters: { parameters: [{ name: "Idempotency-Key", value: "={{ $json.key }}" }] },
        sendBody: true, contentType: "json", specifyBody: "json", jsonBody: "={{ JSON.stringify($json.payload) }}", options: { timeout: 30000 } },
      ...retry(3, "continueErrorOutput"),
      notes: "Replace with your own node (CRM, invoice, message) or add your credential here. Keep the Idempotency-Key header if the receiver supports one." },
    code(uid(W4, 6), "Explain problem", [880, 160], explain4),
    code(uid(W4, 7), "Build alert email", [1100, 160], alertEmailCode("Webhook-once automation")),
    gmailSend(uid(W4, 8), [1320, 160]),
  ];
  Object.assign(c4, {
    "Incoming webhook": { main: [[conn("Settings (edit me)")]] },
    "Settings (edit me)": { main: [[conn("Delivery key")]] },
    "Delivery key": { main: [[conn("Seen this event before?")]] },
    "Seen this event before?": { main: [[conn("Do the action (once)")], [conn("Explain problem")]] },
    "Do the action (once)": { main: [[], [conn("Explain problem")]] },
    "Explain problem": { main: [[conn("Build alert email")]] },
    "Build alert email": { main: [[conn("Email me the problem")]] },
  });
  const wf4 = wf("wfWebhookOnce04", "Webhook delivered twice -> the action runs once (key check, alerts)", nodes4, c4);
  return { "01_gmail_to_sheets_and_drive.json": wf1, "02_form_lead_to_hubspot_no_duplicates.json": wf2, "03_shopify_order_to_xero_invoice.json": wf3, "04_webhook_twice_one_action.json": wf4 };
}

export function buildAll() {
  const out = { prod: make(false), stand: make(true) };
  for (const [dir, set] of [["workflows", out.prod], ["test/stand", out.stand]]) {
    fs.mkdirSync(path.join(ROOT, dir), { recursive: true });
    for (const [f, w] of Object.entries(set)) fs.writeFileSync(path.join(ROOT, dir, f), JSON.stringify(w, null, 2) + "\n");
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildAll();
  console.log("written: workflows/*.json (import these) and test/stand/*.json (test only)");
}
