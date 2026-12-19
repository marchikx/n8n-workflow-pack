// Cleans a real Shopify / Xero / n8n body before it goes into the repo.
// Every key stays where it is (new Shopify fields are exactly what the field review looks for);
// only values are replaced: secrets, links and free text -> "redacted", people -> invented, our hosts and ids -> placeholders.
// Keys are matched without regard to letter case (Shopify writes first_name, Xero FirstName).
// check() decides what is sensitive by its own, wider rules, so a gap in sanitize() is not also a gap in check().
import { createHash } from "node:crypto";

// Values that are secret, point at the live store / checkout, or are free text a person typed.
const REDACT = new Set(["token", "cart_token", "checkout_token", "order_status_url", "client_details", "browser_ip",
  "note", "note_attributes", "landing_site", "landing_site_ref", "referring_site", "customer_note", "bankaccountdetails", "taxnumber", "website"]);
// Values that describe a person (Shopify and Xero spellings, lower case).
const PERSON = new Set(["first_name", "last_name", "firstname", "lastname", "email", "contact_email", "customer_email", "emailaddress",
  "phone", "phonenumber", "phoneareacode", "address1", "address2", "addressline1", "addressline2", "addressline3", "addressline4",
  "city", "province", "region", "zip", "postalcode", "company", "attentionto", "latitude", "longitude"]);
// Below these objects (at any depth) `name` is a person's name; elsewhere it is an order number "#1001" or a product title.
const PERSON_PARENTS = new Set(["customer", "billing_address", "shipping_address", "default_address", "addresses", "contact", "contacts", "contactpersons", "phones"]);

export const PLACEHOLDER = {
  shopDomain: "example-shop.myshopify.com",
  shopName: "example-shop",
  tunnelHost: "tunnel.example.com",
  tenantId: "00000000-0000-0000-0000-000000000000",
  email: "alerts@example.com",
};

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const FIRST = ["Alex", "Sam", "Robin", "Jordan", "Casey", "Morgan"];
const LAST = ["Example", "Sample", "Placeholder", "Testcase"];

const hash = (v) => createHash("sha256").update(String(v)).digest("hex");
const pick = (list, v) => list[parseInt(hash(v).slice(0, 8), 16) % list.length];
const fakeEmail = (v) => (v.toLowerCase().endsWith("@example.com") ? v : `customer-${hash(v.toLowerCase()).slice(0, 8)}@example.com`);

function fakePerson(k, value) {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "number") return 0; // latitude / longitude
  if (typeof value !== "string") return value;
  switch (k) {
    case "first_name": case "firstname": return pick(FIRST, value);
    case "last_name": case "lastname": return pick(LAST, value);
    case "name": return `${pick(FIRST, value)} ${pick(LAST, value)}`;
    case "email": case "contact_email": case "customer_email": case "emailaddress": return fakeEmail(value);
    case "phone": case "phonenumber": return "+15550100000";
    case "phoneareacode": return "555";
    case "address1": case "addressline1": return "1 Example Street";
    case "city": return "Exampleville";
    case "province": case "region": return "Example Province";
    case "zip": case "postalcode": return "00000";
    case "company": return "Example Co";
    case "address2": case "addressline2": case "addressline3": case "addressline4": case "attentionto": return "";
    default: return "redacted";
  }
}

// Leaves of a redacted subtree become "redacted"; numbers and booleans keep their type.
function redactTree(value) {
  if (Array.isArray(value)) return value.map(redactTree);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactTree(v)]));
  if (typeof value === "string") return value === "" ? "" : "redacted";
  if (typeof value === "number") return 0;
  return value;
}

// Context values (shop domain, tunnel host, owner and alert email, tenant id) -> placeholders, anywhere in any string.
function replaceContext(s, ctx) {
  let out = s;
  const pairs = [
    [ctx.shopDomain, PLACEHOLDER.shopDomain], [ctx.tunnelHost, PLACEHOLDER.tunnelHost], [ctx.tenantId, PLACEHOLDER.tenantId],
    [ctx.shopName, PLACEHOLDER.shopName], ...(ctx.emails ?? []).map((e) => [e, PLACEHOLDER.email]), ...(ctx.extra ?? []).map((e) => [e, "redacted"]),
  ];
  for (const [from, to] of pairs) if (from) out = out.split(from).join(to);
  // Any other email address that is not already invented.
  return out.replace(EMAIL_RE, fakeEmail);
}

function walk(value, ctx, key, inPerson) {
  const k = key?.toLowerCase();
  if (k !== undefined && REDACT.has(k)) return redactTree(value);
  if (k !== undefined && (PERSON.has(k) || (k === "name" && inPerson)) && (value === null || typeof value !== "object")) return fakePerson(k, value);
  const below = inPerson || (k !== undefined && PERSON_PARENTS.has(k));
  if (Array.isArray(value)) return value.map((v) => walk(v, ctx, undefined, below));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([kk, v]) => [kk, walk(v, ctx, kk, below)]));
  if (typeof value === "string") return replaceContext(value, ctx);
  return value;
}

/** Returns a cleaned copy; the input is not changed. ctx: { shopDomain, shopName, tunnelHost, tenantId, emails: [], extra: [] } */
export function sanitize(value, ctx = {}) {
  return walk(value, ctx, undefined, false);
}

/** Every key path in the value, array positions folded to [] (so the shape can be compared before and after). */
export function keyPaths(value, prefix = "", out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => keyPaths(v, `${prefix}[]`, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { out.add(`${prefix}.${k}`); keyPaths(v, `${prefix}.${k}`, out); }
  return out;
}

// check()'s own idea of sensitive, deliberately wider than sanitize(): any key that sounds like a person, an address,
// contact data, free text or a secret, in any letter case; `name` below any person-like ancestor at any depth;
// phone-like strings under phone keys; every email address anywhere.
const CHECK_KEY = /^(first_?name|last_?name|full_?name|e_?mail(_?address)?|contact_?email|customer_?email|phone(_?number|_?area_?code)?|mobile|fax|address(_?line)?_?[1-4]?|street|city|town|province|region|state_?name|zip|post(al)?_?code|company|attention_?to|latitude|longitude|browser_?ip|ip_?address|note(_?attributes)?|customer_?note|landing_?site(_?ref)?|referring_?site|order_?status_?url|(cart_|checkout_)?token|bank_?account(_?details)?|tax_?number|website)$/i;
const CHECK_PERSON_ANCESTOR = /customer|address|contact|person|billing|recipient|phones|owner|user/i;

function checkSensitive(value, key, personAncestor, out) {
  const named = key !== undefined && (CHECK_KEY.test(key) || (/^name$/i.test(key) && personAncestor));
  if (named) {
    for (const s of leaves(value)) if (s.length >= 3 && !isPlaceholder(s)) out.add(s);
    return out;
  }
  const below = personAncestor || (key !== undefined && CHECK_PERSON_ANCESTOR.test(key));
  if (Array.isArray(value)) value.forEach((v) => checkSensitive(v, undefined, below, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) checkSensitive(v, k, below, out);
  else if (typeof value === "string") for (const m of value.match(EMAIL_RE) ?? []) if (!isPlaceholder(m)) out.add(m);
  return out;
}

const INVENTED = new Set(["redacted", "1 Example Street", "Exampleville", "Example Province", "00000", "Example Co", "+15550100000", "555",
  ...FIRST, ...LAST, ...FIRST.flatMap((f) => LAST.map((l) => `${f} ${l}`))]);
const isPlaceholder = (s) => INVENTED.has(s) || s.toLowerCase().endsWith("@example.com") || Object.values(PLACEHOLDER).includes(s);

function leaves(value, out = []) {
  if (Array.isArray(value)) value.forEach((v) => leaves(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => leaves(v, out));
  else if (typeof value === "string") out.push(value);
  return out;
}

/** Checks a cleaned copy against its original. Returns { ok, leaked: count, sameKeys }; never the leaked values themselves. */
export function check(original, cleaned, ctx = {}) {
  const found = new Set();
  const cleanLeaves = leaves(cleaned);
  const text = JSON.stringify(cleaned);
  for (const v of checkSensitive(original, undefined, false, new Set())) {
    // Exact leaf matches for short values (a first name may be part of a product title); substring for long ones.
    if (cleanLeaves.includes(v) || (v.length >= 8 && text.includes(v))) found.add(v);
  }
  const ctxValues = [ctx.shopDomain, ctx.shopName, ctx.tunnelHost, ctx.tenantId, ...(ctx.emails ?? []), ...(ctx.extra ?? [])].filter((v) => v && v.length >= 3);
  for (const v of ctxValues) if (text.includes(v)) found.add(v);
  for (const m of text.match(EMAIL_RE) ?? []) if (!m.toLowerCase().endsWith("@example.com")) found.add(m);
  const before = [...keyPaths(original)].sort().join("\n"), after = [...keyPaths(cleaned)].sort().join("\n");
  return { ok: found.size === 0 && before === after, leaked: found.size, sameKeys: before === after };
}
