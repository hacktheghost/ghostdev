'use strict';
/*
 * Who publishes ghostdev: server/data/publisher.json, the only place that says it. The server
 * reads it here; scripts/publisher.mjs writes it into the files that need literal values (Tauri,
 * the PWA manifests, the documents). How to fill it in: docs/publisher.md.
 *
 * A fact that is missing is null, and whoever shows it shows nothing. One that is there but
 * wrong (an address that is not https) is an error for the script and left out by the server.
 */
const fs = require('fs');
const P = require('path');
const { readKey } = require('../modules/desktop/minisign');

const FILE = P.join(__dirname, '..', 'data', 'publisher.json');
const EMAIL = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"'.]+$/;

const text = (max) => (v) => (typeof v === 'string' && v.trim() && v.length <= max && !/[\x00-\x1f\x7f]/.test(v) ? v.trim() : null);
function url(v) {
  if (typeof v !== 'string' || v.length > 2048) return null;
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password ? v.trim() : null; } catch (e) { return null; }
}
const email = (v) => (typeof v === 'string' && v.length <= 254 && EMAIL.test(v) ? v : null);

const FIELDS = {
  product: text(60), summary: text(120), description: text(400), publisher: text(120), legalName: text(200),
  copyrightYear: (v) => (typeof v === 'string' && /^\d{4}(-\d{4})?$/.test(v) ? v : null),
  website: url, supportUrl: url, supportEmail: email, securityUrl: url, securityEmail: email, repository: url
};
const REQUIRED = ['product', 'summary', 'description', 'publisher', 'copyrightYear'];
const DOCUMENTS = ['terms', 'privacy'];

// raw -> { facts, problems }. facts.terms and facts.privacy are an address, or null while the
// document is not published.
function readPublisher(raw) {
  const facts = {}, problems = [];
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const [key, read] of Object.entries(FIELDS)) {
    const value = given[key];
    facts[key] = value === null || value === undefined ? null : read(value);
    if (facts[key] === null && (REQUIRED.includes(key) || (value !== null && value !== undefined))) problems.push(`${key} is ${value === null || value === undefined ? 'missing' : 'not valid'}`);
  }
  for (const key of DOCUMENTS) {
    const doc = given[key] || {};
    facts[key] = doc.published === true ? url(doc.url) : null;
    if (doc.published === true && !facts[key]) problems.push(`${key} is published but has no https address`);
  }
  // Where the desktop application gets its updates, and the public keys it accepts them from
  // (docs/desktop-updates.md). The application has the keys compiled in; this is what it is built from.
  const updates = given.updates && typeof given.updates === 'object' ? given.updates : {};
  const keys = Array.isArray(updates.keys) ? updates.keys : [];
  facts.updates = { url: url(updates.url), keys: keys.filter(readKey) };
  if (updates.url && !facts.updates.url) problems.push('updates.url is not an https address');
  if (facts.updates.keys.length !== keys.length || (updates.keys !== undefined && !Array.isArray(updates.keys))) problems.push('updates.keys has something that is not a public key of `cargo tauri signer generate`');
  // Whether the installers carry a code-signing signature. Anything but true is no.
  facts.signed = given.signed === true;
  if (typeof given.signed !== 'boolean' && given.signed !== undefined) problems.push('signed is not true or false');
  for (const key of Object.keys(given)) if (key !== 'signed' && key !== 'updates' && !(key in FIELDS) && !DOCUMENTS.includes(key)) problems.push(`${key} is not a known field`);
  facts.product = facts.product || 'ghostdev';
  facts.publisher = facts.publisher || facts.product;
  facts.copyright = facts.copyrightYear ? `© ${facts.copyrightYear} ${facts.legalName || facts.publisher}` : null;
  return { facts, problems };
}

function loadPublisher(file = FILE) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error(`[publisher] ${e.message}`); }
  const { facts, problems } = readPublisher(raw);
  for (const problem of problems) console.error(`[publisher] ${problem}`);
  return facts;
}

module.exports = { FILE, readPublisher, loadPublisher };
