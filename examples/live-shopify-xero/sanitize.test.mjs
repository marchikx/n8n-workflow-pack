// node --test examples/live-shopify-xero/sanitize.test.mjs
// The body below is invented but shaped like a real orders/create delivery (the live run checks real bodies the same way, in memory).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitize, keyPaths, check, PLACEHOLDER } from "./sanitize.mjs";

const ctx = { shopDomain: "acme-live-7.myshopify.com", shopName: "acme-live-7", tunnelHost: "odd-words-here.trycloudflare.com", tenantId: "9b1c2d3e-1111-2222-3333-444455556666", emails: ["owner.real@mail.test"] };

const body = () => ({
  id: 6123456789012, name: "#1001", email: "Pat.Lee@mail.test", contact_email: "Pat.Lee@mail.test", phone: "+34 600 111 222",
  token: "a1b2c3d4e5f6", cart_token: "cart-xyz-123", checkout_token: "chk-456789",
  order_status_url: "https://acme-live-7.myshopify.com/12345/orders/abcdef/authenticate?key=zzz",
  browser_ip: "203.0.113.9", client_details: { browser_ip: "203.0.113.9", user_agent: "Mozilla/5.0 Something", accept_language: "en", browser_height: 900 },
  note: "wf03-L1 created by driver; alerts go to owner.real@mail.test", total_price: "77.50", test: false,
  customer: { id: 1, email: "pat.lee@mail.test", first_name: "Patricia", last_name: "Leeward", phone: null, verified_email: true,
    default_address: { first_name: "Patricia", last_name: "Leeward", name: "Patricia Leeward", address1: "Calle Real 12", address2: "3B", city: "Valencia", zip: "46001", country: "Spain", country_code: "ES", province: "Valencia", phone: "+34600111222", company: null } },
  billing_address: { name: "Patricia Leeward", address1: "Calle Real 12", city: "Valencia", zip: "46001", latitude: 39.47, longitude: -0.37, company: "Leeward Trading SL", country_code: "ES" },
  shipping_address: { name: "Patricia Leeward", address1: "Calle Real 12", city: "Valencia", zip: "46001", latitude: 39.47, longitude: -0.37 },
  line_items: [{ id: 1, name: "Ceramic Mug - Blue", title: "Ceramic Mug", price: "18.00", quantity: 2, tax_lines: [{ price: "2.59", rate: 0.08, title: "IVA" }] }],
  admin_graphql_api_id: "gid://shopify/Order/6123456789012",
  landing_site: "https://acme-live-7.myshopify.com/", source_url: "https://odd-words-here.trycloudflare.com/webhook/x",
  refunds: [], xero: { tenant: "9b1c2d3e-1111-2222-3333-444455556666" },
});

test("keeps every key, replaces every sensitive value", () => {
  const original = body();
  const clean = sanitize(original, ctx);
  assert.deepEqual([...keyPaths(clean)].sort(), [...keyPaths(original)].sort());
  const r = check(original, clean, ctx);
  assert.equal(r.leaked, 0);
  assert.equal(r.ok, true);
  const text = JSON.stringify(clean);
  for (const v of ["acme-live-7", "trycloudflare", "9b1c2d3e", "owner.real", "mail.test", "Calle Real", "Patricia", "Leeward", "203.0.113.9", "a1b2c3d4e5f6", "chk-456789", "cart-xyz", "46001", "+34"]) {
    assert.ok(!text.includes(v), `"${v}" survived`);
  }
});

test("redacted fields keep their sub-keys, values become 'redacted'", () => {
  const clean = sanitize(body(), ctx);
  assert.equal(clean.token, "redacted");
  assert.equal(clean.order_status_url, "redacted");
  assert.deepEqual(Object.keys(clean.client_details), ["browser_ip", "user_agent", "accept_language", "browser_height"]);
  assert.equal(clean.client_details.user_agent, "redacted");
  assert.equal(clean.client_details.browser_height, 0);
});

test("order number and product names are not people: kept", () => {
  const clean = sanitize(body(), ctx);
  assert.equal(clean.name, "#1001");
  assert.equal(clean.line_items[0].name, "Ceramic Mug - Blue");
  assert.equal(clean.total_price, "77.50");
  assert.equal(clean.customer.verified_email, true);
  assert.equal(clean.customer.default_address.country_code, "ES");
});

test("the same email maps to the same invented address, any letter case", () => {
  const clean = sanitize(body(), ctx);
  assert.match(clean.email, /^customer-[0-9a-f]{8}@example\.com$/);
  assert.equal(clean.email, clean.customer.email);
  assert.equal(clean.email, clean.contact_email);
});

test("hosts, tenant id and the owner's email become placeholders inside longer strings", () => {
  const clean = sanitize({ ...body(), tags: "wf03-L1, alerts to owner.real@mail.test", shop_url: "https://acme-live-7.myshopify.com/admin" }, ctx);
  assert.equal(clean.shop_url, `https://${PLACEHOLDER.shopDomain}/admin`);
  assert.equal(clean.source_url, `https://${PLACEHOLDER.tunnelHost}/webhook/x`);
  assert.equal(clean.xero.tenant, PLACEHOLDER.tenantId);
  assert.equal(clean.tags, `wf03-L1, alerts to ${PLACEHOLDER.email}`);
});

test("free text a person typed is redacted, keys kept", () => {
  const clean = sanitize({ ...body(), note_attributes: [{ name: "gift message", value: "For Pat, Calle Real 12" }], referring_site: "https://mail.test/inbox" }, ctx);
  for (const k of ["note", "landing_site", "referring_site"]) assert.equal(clean[k], "redacted", k);
  assert.deepEqual(clean.note_attributes, [{ name: "redacted", value: "redacted" }]);
});

test("Xero contacts and invoices: any letter case, people replaced, references and lines kept", () => {
  const original = {
    Contacts: [{ ContactID: "c-1", Name: "Leeward Trading SL", FirstName: "Patricia", LastName: "Leeward", EmailAddress: "Pat.Lee@mail.test",
      Addresses: [{ AddressType: "POBOX", AddressLine1: "Calle Real 12", AddressLine2: "3B", City: "Valencia", Region: "Valencia", PostalCode: "46001", Country: "Spain", AttentionTo: "Pat" }],
      Phones: [{ PhoneType: "MOBILE", PhoneNumber: "600111222", PhoneAreaCode: "34", PhoneCountryCode: "34" }],
      ContactPersons: [{ FirstName: "Robin", LastName: "Leeward", EmailAddress: "robin@mail.test" }], TaxNumber: "B12345678", Website: "https://leeward.test" }],
    Invoices: [{ Reference: "#1001", Contact: { ContactID: "c-1", Name: "Patricia Leeward" }, LineItems: [{ Description: "Ceramic Mug - Blue", AccountCode: "200" }] }],
  };
  const clean = sanitize(original, ctx);
  const r = check(original, clean, ctx);
  assert.equal(r.leaked, 0);
  assert.equal(r.ok, true);
  const text = JSON.stringify(clean);
  for (const v of ["Leeward", "Patricia", "Calle Real", "Valencia", "46001", "600111222", "mail.test", "B12345678", "leeward.test"]) assert.ok(!text.includes(v), `"${v}" survived`);
  assert.equal(clean.Invoices[0].Reference, "#1001");
  assert.equal(clean.Invoices[0].LineItems[0].Description, "Ceramic Mug - Blue");
  assert.equal(clean.Contacts[0].Addresses[0].Country, "Spain");
});

test("check() has its own rules: it catches fields sanitize() does not know", () => {
  const original = { recipient: { full_name: "Patricia Leeward", Street: "Calle Real 12" }, id: 7 };
  const clean = sanitize(original, ctx);
  const r = check(original, clean, ctx);
  assert.equal(r.leaked, 2);
  assert.equal(r.ok, false);
});

test("addresses inside arrays are people too", () => {
  const original = { addresses: [{ name: "Patricia Leeward", address1: "Calle Real 12" }] };
  const clean = sanitize(original, ctx);
  assert.notEqual(clean.addresses[0].name, "Patricia Leeward");
  assert.equal(check(original, clean, ctx).ok, true);
});

test("check() notices a leak and a lost key, and does not return the values", () => {
  const original = body();
  const clean = sanitize(original, ctx);
  const leaky = { ...clean, note: "Calle Real 12" };
  assert.equal(check(original, leaky, ctx).leaked, 1);
  const { token, ...lost } = clean;
  assert.equal(check(original, lost, ctx).sameKeys, false);
  assert.deepEqual(Object.keys(check(original, leaky, ctx)).sort(), ["leaked", "ok", "sameKeys"]);
});

test("input is not changed", () => {
  const original = body();
  const before = JSON.stringify(original);
  sanitize(original, ctx);
  assert.equal(JSON.stringify(original), before);
});
