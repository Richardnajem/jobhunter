'use strict';

/*
 * Credential vault tests.
 *
 * The properties that must hold, in order of how much they matter:
 *   1. the password is never readable from storage without the passphrase;
 *   2. a wrong passphrase does not unlock, and does not corrupt the vault;
 *   3. locking (browser restart) leaves the vault unreadable;
 *   4. filling a login can only ever return the row for that host.
 */

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

let store;
let sessionStore;

function makeChromeMock() {
  store = {};
  sessionStore = {};
  const area = (target) => ({
    get: (keys) => Promise.resolve(
      keys == null
        ? { ...target }
        : Object.fromEntries(keys.map((k) => [k, target[k]])),
    ),
    set: (obj) => { Object.assign(target, obj); return Promise.resolve(); },
    remove: (keys) => { for (const k of keys) delete target[k]; return Promise.resolve(); },
    clear: () => { for (const k of Object.keys(target)) delete target[k]; return Promise.resolve(); },
  });
  return {
    storage: {
      local: area(store),
      session: area(sessionStore),
    },
  };
}

beforeEach(() => {
  globalThis.chrome = makeChromeMock();
  delete require.cache[require.resolve('../lib/credentials.js')];
  require('../lib/credentials.js');
});

const V = () => globalThis.CredentialsLib;

/* Fast KDF for tests: the iteration count is a parameter, not a constant. */
const FAST = { iterations: 1000 };

test('a fresh vault starts locked and empty', async () => {
  const s = await V().status();
  assert.deepEqual(s, { exists: false, locked: true, count: 0 });
  const list = await V().list();
  assert.equal(list.ok, false);
  assert.match(list.error, /locked/i);
});

test('first unlock creates the vault, saves and returns a login', async () => {
  const unlocked = await V().unlock('correct horse', FAST);
  assert.equal(unlocked.ok, true);
  assert.equal(unlocked.created, true);
  assert.equal(await V().isUnlocked(), true);

  const saved = await V().save({ host: 'jobs.example.com', username: 'ada@example.com', password: 's3cret!' });
  assert.equal(saved.ok, true);

  const got = await V().getForHost('jobs.example.com');
  assert.equal(got.ok, true);
  assert.equal(got.username, 'ada@example.com');
  assert.equal(got.password, 's3cret!');

  const s = await V().status();
  assert.deepEqual(s, { exists: true, locked: false, count: 1 });
});

test('the password is not readable from storage without the passphrase', async () => {
  await V().unlock('correct horse', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada@example.com', password: 's3cret!' });

  const raw = JSON.stringify(store);
  assert.ok(!raw.includes('s3cret!'), 'plaintext password must never be stored');
  assert.ok(!raw.includes('ada@example.com'), 'username must be inside the ciphertext too');
  assert.equal(JSON.parse(raw).credentials.count, 1, 'only the count is readable while locked');
  assert.ok(JSON.parse(raw).credentials.cipher.length > 20);
});

test('the derived key is only in session storage, never in local storage', async () => {
  await V().unlock('correct horse', FAST);
  assert.ok(sessionStore.vaultKey, 'key is held for the session');
  assert.ok(!store.vaultKey, 'key must not be persisted');
});

test('locking simulates a browser restart: locked, and the wrong key cannot read', async () => {
  await V().unlock('correct horse', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada', password: 's3cret!' });
  await V().lock();

  assert.equal(await V().isUnlocked(), false);
  const afterLock = await V().getForHost('jobs.example.com');
  assert.equal(afterLock.ok, false);
  assert.match(afterLock.error, /locked/i);

  // Restart: same passphrase re-opens the existing vault, data intact.
  const again = await V().unlock('correct horse', FAST);
  assert.equal(again.ok, true);
  assert.equal(again.created, false);
  assert.equal((await V().getForHost('jobs.example.com')).password, 's3cret!');
});

test('a wrong passphrase does not unlock and does not damage the vault', async () => {
  await V().unlock('correct horse', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada', password: 's3cret!' });
  await V().lock();

  const bad = await V().unlock('wrong horse', FAST);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /wrong passphrase/i);
  assert.equal(await V().isUnlocked(), false);

  const good = await V().unlock('correct horse', FAST);
  assert.equal(good.ok, true);
  assert.equal((await V().getForHost('jobs.example.com')).password, 's3cret!');
});

test('a login for one host is never returned for another', async () => {
  await V().unlock('pw123456', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada', password: 's3cret!' });

  const other = await V().getForHost('evil-example.com');
  assert.equal(other.ok, false);
  assert.match(other.error, /no saved login/i);
  assert.equal(await V().getForHost('notjobs.example.com').then((r) => r.ok), false, 'suffix must not match');
  assert.equal(await V().getForHost('apply.jobs.example.com').then((r) => r.ok), true, 'subdomain does match');
  assert.equal(await V().getForHost('www.jobs.example.com').then((r) => r.ok), true, 'www is ignored');
});

test('saving the same username twice updates the row instead of duplicating it', async () => {
  await V().unlock('pw123456', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada', password: 'first' });
  await V().save({ host: 'www.jobs.example.com', username: 'ada', password: 'second' });

  const list = await V().list();
  assert.equal(list.entries.length, 1);
  assert.equal((await V().getForHost('jobs.example.com')).password, 'second');
});

test('the listing never contains a password', async () => {
  await V().unlock('pw123456', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada', password: 's3cret!' });
  const list = await V().list();
  assert.equal(list.entries.length, 1);
  assert.equal(list.entries[0].password, undefined);
  assert.ok(!JSON.stringify(list).includes('s3cret!'));
});

test('saving without a username is refused, and remove works', async () => {
  await V().unlock('pw123456', FAST);
  assert.equal((await V().save({ host: 'jobs.example.com' })).ok, false);

  const saved = await V().save({ host: 'jobs.example.com', username: 'ada', password: 'x' });
  assert.equal((await V().remove(saved.entry.id)).ok, true);
  assert.equal((await V().list()).entries.length, 0);
});

test('a passphrase is required, and clearing wipes everything', async () => {
  assert.equal((await V().unlock('')).ok, false);

  await V().unlock('pw123456', FAST);
  await V().save({ host: 'jobs.example.com', username: 'ada', password: 'x' });
  await V().clear();
  assert.deepEqual(await V().status(), { exists: false, locked: true, count: 0 });
  assert.ok(!store.credentials, 'nothing is left behind');
});
