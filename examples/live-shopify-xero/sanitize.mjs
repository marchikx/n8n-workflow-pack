// Cleans a real Shopify / Xero / n8n body before it goes into the repo.
// Every key stays where it is (new Shopify fields are exactly what the field review looks for);
// only values are replaced: secrets and links -> "redacted", people -> invented, our hosts and ids -> placeholders.
import { createHash } from "node:crypto";

// Values that are secret or point at the live store / checkout.
const REDACT = new Set(["token", "cart_token", "checkout_token", "order_status_url", "client_details", "browser_ip"]);
// Values that describe a person.
const PERSON = new Set(["first_name", "last_name", "email", "contact_email", "phone", "address1", "address2", "city", "province", "zip", "company", "latitude", "longitude"]);
// Inside these objects `name` is a person's name (elsewhere it is an order number "#1001" or a product title).
const PERSON_PARENTS = new Set(["customer", "billing_address", "shipping_address", "default_address", "addresses"]);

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

function fakePerson(key, value) {
  if (value === null || value === undefined || value === "") return value;
  if (typeof value === "number") return 0; // latitude / longitude
  if (typeof value !== "string") return value;
  switch (key) {
    case "first_name": return pick(FIRST, value);
    case "last_name": return pick(LAST, value);
    case "name": return `${pick(FIRST, value)} ${pick(LAST, value)}`;
    case "email": case "contact_email": return value.endsWith("@example.com") ? value : `customer-${hash(value.toLowerCase()).slice(0, 8)}@example.com`;
    case "phone": return "+15550100000";
    case "address1": return "1 Example Street";
    case "address2": return "";
    case "city": return "Exampleville";
    case "province": return "Example Province";
    case "zip": return "00000";
    case "company": return "Example Co";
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
  return out.replace(EMAIL_RE, (m) => (m.toLowerCase().endsWith("@example.com") ? m : `customer-${hash(m.toLowerCase()).slice(0, 8)}@example.com`));
}

function walk(value, ctx, key, parent) {
  if (key !== undefined && REDACT.has(key)) return redactTree(value);
  if (key !== undefined && (PERSON.has(key) || (key === "name" && PERSON_PARENTS.has(parent))) && (value === null || typeof value !== "object")) return fakePerson(key, value);
  if (Array.isArray(value)) return value.map((v) => walk(v, ctx, undefined, key === undefined ? parent : key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, ctx, k, key ?? parent)]));
  if (typeof value === "string") return replaceContext(value, ctx);
  return value;
}

/** Returns a cleaned copy; the input is not changed. ctx: { shopDomain, shopName, tunnelHost, tenantId, emails: [], extra: [] } */
export function sanitize(value, ctx = {}) {
  return walk(value, ctx, undefined, undefined);
}

/** Every key path in the value, array positions folded to [] (so the shape can be compared before and after). */
export function keyPaths(value, prefix = "", out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => keyPaths(v, `${prefix}[]`, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { out.add(`${prefix}.${k}`); keyPaths(v, `${prefix}.${k}`, out); }
  return out;
}

// The sensitive values of the original: what must not survive. Same key/parent rules as walk().
function sensitiveValues(value, key, parent, out = new Set()) {
  const sensitive = key !== undefined && (REDACT.has(key) || PERSON.has(key) || (key === "name" && PERSON_PARENTS.has(parent)));
  if (sensitive) {
    for (const s of leaves(value)) if (s.length >= 3 && s !== "redacted" && !s.toLowerCase().endsWith("@example.com")) out.add(s);
    return out;
  }
  if (Array.isArray(value)) value.forEach((v) => sensitiveValues(v, undefined, key === undefined ? parent : key, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) sensitiveValues(v, k, key ?? parent, out);
  return out;
}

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
  for (const v of sensitiveValues(original)) {
    // Exact leaf matches for short values (a first name may be part of a product title); substring for long ones.
    if (cleanLeaves.includes(v) || (v.length >= 8 && text.includes(v))) found.add(v);
  }
  const ctxValues = [ctx.shopDomain, ctx.shopName, ctx.tunnelHost, ctx.tenantId, ...(ctx.emails ?? []), ...(ctx.extra ?? [])].filter((v) => v && v.length >= 3);
  for (const v of ctxValues) if (text.includes(v)) found.add(v);
  for (const m of text.match(EMAIL_RE) ?? []) if (!m.toLowerCase().endsWith("@example.com")) found.add(m);
  const before = [...keyPaths(original)].sort().join("\n"), after = [...keyPaths(cleaned)].sort().join("\n");
  return { ok: found.size === 0 && before === after, leaked: found.size, sameKeys: before === after };
}
