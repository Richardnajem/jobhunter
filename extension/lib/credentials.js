/*
 * JobHunter credential vault.
 *
 * What this can and cannot do, stated plainly because it drives the design:
 *
 *  - A browser extension CANNOT read Opera's / Chrome's saved passwords. There is
 *    no API for it (`chrome.passwordsPrivate` is Chrome-settings-UI only and is
 *    not available to normal extensions). So the vault below is the only source
 *    of credentials JobHunter can use, and the user has to put them in it once.
 *
 *  - Secrets must never be: written to disk in plaintext, sent to a model, sent
 *    over the network, or typed into a page without the user asking for that
 *    specific site. Everything here is built to keep those true:
 *      * the vault is encrypted at rest (AES-GCM 256, key from PBKDF2-SHA256);
 *      * the derived key lives in chrome.storage.session, which the browser
 *        wipes on exit — so a restart leaves the vault locked, not open;
 *      * reads are per-host: filling a login for jobs.example.com can only ever
 *        return the row stored for jobs.example.com;
 *      * nothing in this file touches the network. There is no fetch here on
 *        purpose, and test/credentials.test.js asserts the vault payload is not
 *        readable without the passphrase.
 *
 * Storage layout (chrome.storage.local):
 *   credentials = { version:1, salt:<b64>, iv:<b64>, cipher:<b64>, count:<n> }
 *
 * The plaintext record list is encrypted as one blob; `count` is stored outside
 * the ciphertext only so the UI can say "3 logins saved" while locked.
 */
(function () {
  'use strict';

  const KEY_ALIAS = 'vaultKey';           // chrome.storage.session
  const VAULT_KEY = 'credentials';        // chrome.storage.local
  const PBKDF2_ITERATIONS = 210000;
  const VERSION = 1;

  const api = () => globalThis.extApi || globalThis.chrome || globalThis.browser || null;
  const subtle = () => (globalThis.crypto && globalThis.crypto.subtle) || null;

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function b64(buf) {
    const bytes = new Uint8Array(buf);
    let out = '';
    for (const b of bytes) out += String.fromCharCode(b);
    return globalThis.btoa(out);
  }

  function unb64(str) {
    const bin = globalThis.atob(String(str || ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function sessionArea() {
    const a = api();
    return (a && a.storage && a.storage.session) || null;
  }

  function localArea() {
    const a = api();
    return (a && a.storage && a.storage.local) || null;
  }

  async function readLocal(key) {
    const area = localArea();
    if (!area) return null;
    const r = await area.get([key]);
    return (r && r[key]) || null;
  }

  async function writeLocal(obj) {
    const area = localArea();
    if (!area) return;
    await area.set(obj);
  }

  async function readSession() {
    const area = sessionArea();
    if (!area) return null;
    const r = await area.get([KEY_ALIAS]);
    return (r && r[KEY_ALIAS]) || null;
  }

  async function writeSession(value) {
    const area = sessionArea();
    if (!area) return;
    if (value == null) await area.remove([KEY_ALIAS]);
    else await area.set({ [KEY_ALIAS]: value });
  }

  function requireCrypto() {
    if (!subtle()) throw new Error('WebCrypto is unavailable in this context');
  }

  async function deriveKey(passphrase, salt, iterations) {
    requireCrypto();
    const material = await subtle().importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
    return subtle().deriveKey(
      { name: 'PBKDF2', salt, iterations: iterations || PBKDF2_ITERATIONS, hash: 'SHA-256' },
      material,
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt'],
    );
  }

  async function encryptRecords(key, records) {
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const cipher = await subtle().encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(records)));
    return { iv: b64(iv), cipher: b64(cipher) };
  }

  async function decryptRecords(key, ivB64, cipherB64) {
    const plain = await subtle().decrypt({ name: 'AES-GCM', iv: unb64(ivB64) }, key, unb64(cipherB64));
    const parsed = JSON.parse(dec.decode(plain));
    return Array.isArray(parsed) ? parsed : [];
  }

  /* Host normalisation: a login saved for jobs.example.com must also match
   * apply.jobs.example.com, and never match notjobs.example.com. */
  function normalizeHost(host) {
    return String(host || '').trim().toLowerCase().replace(/^www\./, '').replace(/:\d+$/, '');
  }

  function hostMatches(entryHost, host) {
    const a = normalizeHost(entryHost);
    const b = normalizeHost(host);
    if (!a || !b) return false;
    return a === b || b.endsWith('.' + a);
  }

  /* ------------------------------- session key ------------------------------- */

  async function isUnlocked() {
    return !!(await readSession());
  }

  async function withKey() {
    const raw = await readSession();
    if (!raw) return null;
    return subtle().importKey('raw', unb64(raw), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  }

  async function status() {
    const vault = await readLocal(VAULT_KEY);
    return {
      exists: !!vault,
      locked: !(await isUnlocked()),
      count: vault ? Number(vault.count) || 0 : 0,
    };
  }

  /*
   * Derive the key from the passphrase. When no vault exists yet, this creates
   * one (first unlock = set-up); when one exists, a wrong passphrase fails the
   * AES-GCM authentication tag and nothing is returned.
   */
  async function unlock(passphrase, opts) {
    const o = opts || {};
    if (!String(passphrase || '').length) return { ok: false, error: 'Passphrase required' };
    requireCrypto();
    const vault = await readLocal(VAULT_KEY);

    if (!vault) {
      const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const key = await deriveKey(passphrase, salt, o.iterations);
      const sealed = await encryptRecords(key, o.records || []);
      await writeLocal({
        [VAULT_KEY]: { version: VERSION, salt: b64(salt), iv: sealed.iv, cipher: sealed.cipher, count: (o.records || []).length },
      });
      await writeSession(b64(await subtle().exportKey('raw', key)));
      return { ok: true, created: true, count: (o.records || []).length };
    }

    const key = await deriveKey(passphrase, unb64(vault.salt), o.iterations || PBKDF2_ITERATIONS);
    let records;
    try {
      records = await decryptRecords(key, vault.iv, vault.cipher);
    } catch (_) {
      return { ok: false, error: 'Wrong passphrase' };
    }
    await writeSession(b64(await subtle().exportKey('raw', key)));
    return { ok: true, created: false, count: records.length };
  }

  async function lock() {
    await writeSession(null);
    return { ok: true };
  }

  /* ------------------------------- records ------------------------------- */

  async function readRecords() {
    const key = await withKey();
    if (!key) return null;                       // locked
    const vault = await readLocal(VAULT_KEY);
    if (!vault) return [];
    try {
      return await decryptRecords(key, vault.iv, vault.cipher);
    } catch (_) {
      await writeSession(null);                  // key no longer valid
      return null;
    }
  }

  async function writeRecords(records) {
    const key = await withKey();
    if (!key) return { ok: false, error: 'Vault is locked' };
    const vault = await readLocal(VAULT_KEY) || { version: VERSION, salt: b64(globalThis.crypto.getRandomValues(new Uint8Array(16))) };
    const sealed = await encryptRecords(key, records);
    await writeLocal({
      [VAULT_KEY]: { version: VERSION, salt: vault.salt, iv: sealed.iv, cipher: sealed.cipher, count: records.length },
    });
    return { ok: true, count: records.length };
  }

  function publicRow(r) {
    return { id: r.id, host: r.host, username: r.username, note: r.note || '', updatedAt: r.updatedAt || 0 };
  }

  /* Never returns the password: the popup lists logins, it does not read them. */
  async function list() {
    const records = await readRecords();
    if (records === null) return { ok: false, error: 'Vault is locked', entries: [] };
    return { ok: true, entries: records.map(publicRow).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)) };
  }

  async function save(entry) {
    const e = entry || {};
    const host = normalizeHost(e.host);
    if (!host) return { ok: false, error: 'A site is required' };
    if (!String(e.username || '').length) return { ok: false, error: 'Username is required' };
    const records = await readRecords();
    if (records === null) return { ok: false, error: 'Vault is locked' };
    const existing = records.find((r) => hostMatches(r.host, host) && r.username === String(e.username).trim());
    const row = {
      id: existing ? existing.id : 'c' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
      host,
      username: String(e.username).trim().slice(0, 200),
      password: String(e.password == null ? (existing ? existing.password : '') : e.password),
      note: String(e.note || '').slice(0, 500),
      createdAt: existing ? existing.createdAt : Date.now(),
      updatedAt: Date.now(),
    };
    const next = existing ? records.map((r) => (r.id === existing.id ? row : r)) : records.concat([row]);
    const written = await writeRecords(next);
    if (!written.ok) return written;
    return { ok: true, entry: publicRow(row) };
  }

  async function remove(id) {
    const records = await readRecords();
    if (records === null) return { ok: false, error: 'Vault is locked' };
    const next = records.filter((r) => r.id !== id);
    if (next.length === records.length) return { ok: false, error: 'No such login' };
    await writeRecords(next);
    return { ok: true, count: next.length };
  }

  async function clear() {
    await writeLocal({ [VAULT_KEY]: null });
    await writeSession(null);
    return { ok: true };
  }

  /*
   * The only read that returns a secret. Scoped to one host on purpose: the
   * caller asks for a site, and gets that site's row or nothing.
   */
  async function getForHost(host, username) {
    const records = await readRecords();
    if (records === null) return { ok: false, error: 'Vault is locked — unlock it first' };
    const matches = records.filter((r) => hostMatches(r.host, host));
    if (!matches.length) return { ok: false, error: `No saved login for ${normalizeHost(host) || 'this site'}` };
    const row = username ? matches.find((r) => r.username === username) : matches[0];
    if (!row) return { ok: false, error: 'No saved login for that username' };
    return { ok: true, username: row.username, password: row.password, host: row.host };
  }

  globalThis.CredentialsLib = {
    normalizeHost,
    hostMatches,
    status,
    unlock,
    lock,
    isUnlocked,
    list,
    save,
    remove,
    clear,
    getForHost,
    /* exposed for tests only */
    _internal: { deriveKey, encryptRecords, decryptRecords, PBKDF2_ITERATIONS, VAULT_KEY, KEY_ALIAS },
  };
})();
