import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { normalizeSettings } from '../src/core.js';
import { normalizeFeed } from '../src/storage.js';
import { MAX_STORE_BYTES, MAX_FEED_BYTES, HOST_STORE_NAME, HOST_PLUGIN_MARKER, encodedLimit, parseBytes, settingsFrom, storeFrom, sizeOf, migrateLegacy } from '../src/storage-format.js';
import { storeFixture } from './storage-fixtures.js';

const bytes = text => new TextEncoder().encode(text);

test('the shared format uses browser primitives and exposes the host filenames and byte limits', async () => {
    assert.equal(MAX_STORE_BYTES, 128 * 1024 * 1024);
    assert.equal(MAX_FEED_BYTES, 20 * 1024 * 1024);
    assert.equal(HOST_STORE_NAME, 'hopper-store.json');
    assert.equal(HOST_PLUGIN_MARKER, 'hopper-server-storage.json');
    assert.equal(encodedLimit(), Math.ceil(MAX_STORE_BYTES / 3) * 4 + 1024);
    assert.equal(encodedLimit(MAX_FEED_BYTES), Math.ceil(MAX_FEED_BYTES / 3) * 4 + 1024);
    const source = await readFile(new URL('../src/storage-format.js', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\b(?:node:|Buffer|process|require\s*\()/);
    const buffer = globalThis.Buffer;
    try {
        globalThis.Buffer = undefined;
        const parsed = parseBytes(bytes(btoa('{"version":2,"sessions":{}}')), { base64: true });
        const migrated = await migrateLegacy(parsed, () => { assert.fail('No deleted timelines may be read.'); });
        assert.deepEqual(storeFrom(migrated.store, { strict: true }), { store: migrated.store, warnings: [] });
    } finally {
        globalThis.Buffer = buffer;
    }
});

test('strict UTF-8 JSON accepts a BOM and only opts into canonical legacy base64', () => {
    const raw = { text: 'Original \u2603', nested: [true, null, 3] };
    const json = `\uFEFF\n${JSON.stringify(raw)}\n`;
    const encoded = Buffer.from(json).toString('base64');
    assert.deepEqual(parseBytes(bytes(json)), raw);
    assert.deepEqual(parseBytes(bytes(json), { base64: true }), raw);
    assert.deepEqual(parseBytes(bytes(encoded), { base64: true }), raw);
    assert.deepEqual(parseBytes(bytes(`\n${encoded.replace(/=+$/, '')}\t`), { base64: true }), raw);
    assert.throws(() => parseBytes(bytes(encoded)), { status: 500 });
    assert.equal(parseBytes(bytes('1234'), { base64: true }), 1234, 'JSON is tried before base64');
    assert.deepEqual(parseBytes(bytes('e30='), { base64: true }), {});
    assert.deepEqual(parseBytes(bytes('e30'), { base64: true }), {});
    for (const input of ['', ' \n', '{broken', '<html>not JSON</html>', 'e31=', 'e30==', 'e30===', 'e=30', 'e30!', 'e30=garbage', '/w==']) {
        assert.throws(() => parseBytes(bytes(input), { base64: true }), { status: 500 }, input);
    }
    assert.throws(() => parseBytes(new Uint8Array([0xff, 0xfe])), { status: 500 });
    assert.throws(() => parseBytes(null), { status: 500 });
});

test('byte limits count UTF-8, decoded base64 and its bounded whitespace allowance independently', () => {
    const json = '"\u2603"';
    const encoded = Buffer.from(json).toString('base64');
    assert.equal(json.length, 3);
    assert.equal(bytes(json).byteLength, 5);
    for (const base64 of [false, true]) {
        assert.equal(parseBytes(bytes(json), { limit: 5, base64 }), '\u2603');
        assert.throws(() => parseBytes(bytes(json), { limit: 4, base64 }), { status: 413 });
    }
    assert.equal(parseBytes(bytes(encoded), { limit: 5, base64: true }), '\u2603');
    assert.throws(() => parseBytes(bytes(encoded), { limit: 4, base64: true }), { status: 413 });
    assert.deepEqual(parseBytes(bytes(`${' '.repeat(encodedLimit(2) - 4)}e30=`), { limit: 2, base64: true }), {});
    assert.throws(() => parseBytes(bytes(`${' '.repeat(encodedLimit(2) - 3)}e30=`), { limit: 2, base64: true }), { status: 413 });
    assert.equal(sizeOf('\u2603', 5, 'Value'), json);
    assert.throws(() => sizeOf('\u2603', 4, 'Value'), { status: 413 });
});

test('settings validation keeps identities intact, rejects unsafe shapes and honours the caller status', () => {
    assert.deepEqual(settingsFrom(undefined), normalizeSettings());
    for (const raw of [
        null, [], { version: 3 }, { sessions: [] }, { sessions: { '': {} } },
        { sessions: { main: { id: 'other' } } }, { sessions: { ['x'.repeat(121)]: {} } },
        { sessions: { main: { feedPath: '/user/files/../settings.json' } } },
        { shards: ['/user/files/not-hopper.json'] }, { activeSessionByPersona: { me: 3 } },
    ]) {
        assert.throws(() => settingsFrom(raw), { status: 500 });
        assert.throws(() => settingsFrom(raw, 400), { status: 400 });
    }
    let accessed = false;
    const raw = {};
    Object.defineProperty(raw, 'sessions', { enumerable: true, get() { accessed = true; return {}; } });
    assert.throws(() => settingsFrom(raw), { status: 500 });
    assert.equal(accessed, false);
    const settings = settingsFrom(JSON.parse('{"version":2,"sessions":{"__proto__":{},"constructor":{}}}'));
    assert.deepEqual(Object.keys(settings.sessions), ['__proto__', 'constructor']);
    assert.equal(settings.sessions.__proto__.id, '__proto__');
    assert.equal(Object.getPrototypeOf(settings.sessions), Object.prototype);
});

test('store validation reports display repairs without mutating sources and refuses lossy saves', () => {
    const raw = storeFixture({ version: 2, sessions: { main: { name: 'Main' } } });
    raw.revision = 5;
    raw.feeds.main.posts = [{ id: 'p', authorKey: 'historical:old', body: 'Keep this' }];
    const before = structuredClone(raw);
    const result = storeFrom(raw, { strict: true });
    assert.equal(result.store.revision, 5);
    assert.deepEqual(result.store.feeds.main, normalizeFeed(raw.feeds.main));
    assert.equal(result.warnings.length, 1);
    assert.deepEqual(raw, before);
    const normal = result.store;
    normal.settings = Object.fromEntries(Object.entries(normal.settings).reverse());
    normal.feeds.main = Object.fromEntries(Object.entries(normal.feeds.main).reverse());
    assert.deepEqual(storeFrom(normal, { strict: true }).warnings, [], 'property order is not a repair');
    raw.feeds.main.posts.push({ id: 'p', authorKey: 'other', body: 'Duplicate' });
    assert.equal(storeFrom(raw).store.feeds.main.posts.length, 1);
    assert.throws(() => storeFrom(raw, { strict: true }), { status: 500 });
    assert.throws(() => storeFrom(raw, { strict: true, status: 400 }), { status: 400 });
    assert.equal(raw.feeds.main.posts.length, 2);
});

test('shared JSON validation rejects non-JSON values, accessors, cycles and excessive nesting', () => {
    for (const value of [undefined, Infinity, NaN, 1n, new Date(), new Map(), [, 1], Symbol('invalid')]) {
        assert.throws(() => storeFrom({ ...storeFixture(), extra: value }, { status: 400 }), { status: 400 });
    }
    const raw = storeFixture();
    raw.extra = raw;
    assert.throws(() => storeFrom(raw), { status: 500 });
    delete raw.extra;
    let nested = {};
    for (let index = 0; index < 66; index += 1) nested = { nested };
    raw.extra = nested;
    assert.throws(() => storeFrom(raw), { status: 500 });
    assert.throws(() => storeFrom({ ...storeFixture(), format: 2 }), { status: 500 });
    assert.throws(() => storeFrom({ ...storeFixture(), feeds: {} }), { status: 500 });
});

test('legacy import uses bounded host paths and combines raw shards before repairing cross-shard replies and votes', async () => {
    const first = '/user/files/twitterlike-feed-first.json';
    const second = '/user/files/twitterlike-feed-second.json';
    const raw = { version: 2, shards: [first, second, first], sessions: {
        legacy: { name: 'Legacy', feedPath: first }, 'unsafe/id': { name: 'Other' }, missing: { name: 'Never saved' },
    } };
    const firstFeed = { version: 1, epoch: 'kept-reset', posts: [
        { id: 'p', authorKey: 'persona:old', body: 'Original', poll: { question: 'Pick', options: [{ text: 'Tea' }, { text: '' }, { text: 'Coffee' }] } },
    ], interactions: [] };
    const secondFeed = { version: 1, epoch: 'kept-reset', posts: [], interactions: [
        { id: 'r', type: 'reply', postId: 'p', actorKey: 'historical:old', content: 'Across shards' },
        { id: 'v', type: 'vote', postId: 'p', actorKey: 'historical:old', pollOptionIndex: 2 },
    ] };
    const files = new Map([
        [first, bytes(JSON.stringify(firstFeed))], [second, bytes(btoa(JSON.stringify(secondFeed)))],
        ['/user/files/twitterlike-feed-unsafeid-22945135.json', bytes('{"posts":[],"interactions":[]}')],
    ]);
    const before = structuredClone({ raw, files });
    const calls = [];
    const result = await migrateLegacy(raw, async (pointer, limit) => {
        calls.push([pointer, limit]);
        return files.get(pointer) ?? null;
    });
    assert.deepEqual(calls, [first, second, '/user/files/twitterlike-feed-unsafeid-22945135.json', '/user/files/twitterlike-feed-missing.json']
        .map(pointer => [pointer, encodedLimit(MAX_FEED_BYTES)]));
    assert.equal(result.store.revision, 0);
    assert.equal(result.store.feeds.legacy.interactions[0].content, 'Across shards');
    assert.equal(result.store.feeds.legacy.interactions[1].pollOptionIndex, 1);
    assert.equal(result.store.feeds.legacy.epoch, 'kept-reset');
    assert.deepEqual(result.store.feeds.missing.posts, []);
    assert.equal(result.warnings.length, 2);
    assert.deepEqual({ raw, files }, before);
    assert.deepEqual(storeFrom(result.store, { strict: true }).store, result.store);
});

test('legacy import treats only null as missing and fails closed on paths, identities, reset conflicts and byte limits', async () => {
    const raw = { shards: ['/user/files/twitterlike-feed-a.json', '/user/files/twitterlike-feed-b.json'] };
    await assert.rejects(migrateLegacy(raw, async () => null), { status: 500 });
    await assert.rejects(migrateLegacy(raw, async () => undefined), { status: 500 });
    const denied = new Error('Read denied');
    await assert.rejects(migrateLegacy(raw, async () => { throw denied; }), error => error === denied);
    await assert.rejects(migrateLegacy(raw, async () => bytes('{"version":2,"posts":[],"interactions":[]}')), { status: 500 });
    await assert.rejects(migrateLegacy(raw, async pointer => bytes(JSON.stringify({ version: 1, posts: [], interactions: [], epoch: pointer }))), /conflicting reset markers/);
    await assert.rejects(migrateLegacy(raw, async () => new Uint8Array(encodedLimit(MAX_FEED_BYTES) + 1)), { status: 413 });
    for (const settings of [{ shards: ['/user/files/../settings.json'] }, { sessions: { main: { id: 'other' } } }, { sessions: { ['a'.repeat(121)]: {} } }]) {
        await assert.rejects(migrateLegacy(settings, () => { assert.fail('Invalid identities and paths must not be read.'); }), { status: 500 });
    }
    const empty = await migrateLegacy(undefined, async () => null);
    assert.equal(empty.store.revision, 0);
    assert.deepEqual(empty.store.feeds.legacy, { version: 1, posts: [], interactions: [] });
    assert.deepEqual(empty.warnings, []);
    const deleted = await migrateLegacy({ version: 2, sessions: {}, shards: raw.shards }, () => { assert.fail('Deleted timelines must stay deleted.'); });
    assert.deepEqual(deleted.store.feeds, {});
});
