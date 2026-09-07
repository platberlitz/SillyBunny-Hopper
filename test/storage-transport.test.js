import test from 'node:test';
import assert from 'node:assert/strict';
import { SETTINGS_KEY } from '../src/core.js';
import { createStorageTransport } from '../src/storage-transport.js';
import { createStorageClient } from '../src/storage-client.js';
import { HOST_STORE_NAME, HOST_PLUGIN_MARKER } from '../src/storage-format.js';
import { memoryRecovery, memoryDrafts, storeFixture } from './storage-fixtures.js';

const pluginPath = '/api/plugins/hopper/store';
const storePath = `/user/files/${HOST_STORE_NAME}`;
const markerPath = `/user/files/${HOST_PLUGIN_MARKER}`;
const legacyPath = '/user/files/twitterlike-feed.json';
const uploadPath = '/api/files/upload';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const post = (id, body = id) => ({ id, authorKey: 'persona:me.png', body, createdAt: 1 });
const feed = (...posts) => ({ version: 1, posts, interactions: [] });

function hostFixture() {
    const host = {
        account: 'test-account', files: new Map(), calls: [], drafts: memoryDrafts(),
        settings: { extension_settings: { [SETTINGS_KEY]: { invited: ['ada.png'] } } },
        plugin: () => new Response(null, { status: 404 }),
    };
    host.fetchResponse = async (url, options) => {
        host.calls.push({ url, ...options });
        const override = await host.before?.(url, options);
        if (override !== undefined) return override;
        if (url.startsWith(pluginPath)) return host.plugin(url, options);
        if (url === '/api/users/me') {
            assert.equal(options.method, 'GET');
            return json({ handle: host.account });
        }
        if (url === '/api/settings/get') {
            assert.equal(options.method, 'POST');
            assert.deepEqual(JSON.parse(options.body), {});
            return json({ settings: JSON.stringify(host.settings) });
        }
        if (url === uploadPath) {
            assert.equal(options.method, 'POST');
            const { name, data } = JSON.parse(options.body);
            assert.equal(name, HOST_STORE_NAME);
            host.files.set(storePath, Buffer.from(data, 'base64'));
            return await host.afterUpload?.() ?? json({ path: storePath });
        }
        if (url.startsWith('/user/files/')) {
            assert.equal(options.method, 'GET');
            return new Response(host.files.get(url) ?? null, { status: host.files.has(url) ? 200 : 404 });
        }
        assert.fail(`Unexpected request: ${options.method} ${url}`);
    };
    host.transport = (options = {}) => createStorageTransport({
        request: host.fetchResponse, readJson: response => response.json(), localStorage: () => host.drafts, ...options,
    });
    host.uploads = () => host.calls.filter(call => call.url === uploadPath);
    return host;
}

for (const base64 of [false, true]) {
    test(`standalone authenticates, imports ${base64 ? 'base64' : 'JSON'} legacy UTF-8 and verifies a saved reload`, async () => {
        const host = hostFixture();
        host.settings.extension_settings[SETTINGS_KEY].shards = [legacyPath];
        const legacy = JSON.stringify(feed(post('old', 'Caf\u00e9 \u96ea \ud83d\udc07')));
        host.files.set(legacyPath, base64 ? Buffer.from(legacy).toString('base64') : legacy);
        const originalSettings = structuredClone(host.settings);
        const transport = host.transport();
        const initial = await transport.request('GET');
        assert.equal(transport.mode, 'extension');
        assert.equal(initial.account, host.account);
        assert.equal(initial.revision, 0);
        assert.equal(initial.feeds.legacy.posts[0].body, 'Caf\u00e9 \u96ea \ud83d\udc07');
        assert.deepEqual(host.calls.slice(0, 5).map(call => call.url),
            [pluginPath, '/api/users/me', markerPath, storePath, '/api/settings/get']);
        assert.equal(host.uploads().length, 0, 'opening does not write');

        initial.settings.sessions.legacy.lastRefreshAt = 123;
        initial.feeds.legacy.posts.push(post('new', '\u3053\u3093\u306b\u3061\u306f \ud83d\udc07'));
        const saved = await transport.request('POST', initial);
        assert.equal(saved.revision, 1);
        assert.equal(host.uploads().length, 1);
        const upload = JSON.parse(host.uploads()[0].body);
        const decoded = JSON.parse(Buffer.from(upload.data, 'base64').toString('utf8'));
        assert.equal(decoded.feeds.legacy.posts[1].body, '\u3053\u3093\u306b\u3061\u306f \ud83d\udc07');
        assert.equal(decoded.settings.sessions.legacy.lastRefreshAt, 123);
        assert.deepEqual(saved.feeds, decoded.feeds);
        assert.deepEqual(host.calls.slice(-3).map(call => call.url), ['/api/users/me', markerPath, storePath]);
        assert.deepEqual(host.settings, originalSettings);
        assert.equal(host.files.get(legacyPath), base64 ? Buffer.from(legacy).toString('base64') : legacy);

        host.calls.length = 0;
        assert.deepEqual(await host.transport().request('GET'), saved);
        assert.ok(!host.calls.some(call => call.url === '/api/settings/get' || call.url === legacyPath));
        assert.deepEqual(await transport.request('GET', undefined, 1), { account: host.account, revision: 1, unchanged: true });
    });
}

for (const [name, reply, error] of [
    ['500', () => json({ error: 'storage disk failed' }, 500), /storage disk failed/],
    ['401', () => json({ error: 'sign in again' }, 401), /sign in again/],
    ['network failure', () => { throw new Error('connection lost'); }, /connection lost/],
    ['invalid JSON', () => new Response('<html>Login</html>'), SyntaxError],
]) {
    test(`server ${name} never falls back, even after standalone was selected`, async () => {
        for (const opened of [false, true]) {
            const host = hostFixture();
            const transport = host.transport();
            const initial = opened ? await transport.request('GET') : storeFixture();
            host.calls.length = 0;
            host.plugin = reply;
            await assert.rejects(transport.request('GET'), error);
            await assert.rejects(transport.request('POST', initial), error);
            assert.ok(host.calls.every(call => call.url === pluginPath));
            assert.equal(transport.mode, opened ? 'extension' : 'unknown');
        }
    });
}

test('a transport that has seen the server refuses later 404s on reads and writes', async () => {
    const host = hostFixture();
    host.plugin = () => json(storeFixture());
    const transport = host.transport();
    const initial = await transport.request('GET');
    assert.equal(transport.mode, 'server');
    host.plugin = () => new Response(null, { status: 404 });
    await assert.rejects(transport.request('GET'), /server plugin is unavailable/);
    await assert.rejects(transport.request('POST', initial), /server plugin is unavailable/);
    assert.ok(host.calls.every(call => call.url === pluginPath));
    assert.equal(transport.mode, 'server');
});

test('server requests preserve conditional revisions and turn HTTP 409 into a conflict', async () => {
    const host = hostFixture();
    const current = { ...storeFixture(), revision: 5 };
    host.plugin = (_url, options) => options.method === 'POST' ? json(current, 409) : json(current);
    const transport = host.transport();
    assert.deepEqual(await transport.request('GET', undefined, 4), current);
    assert.equal(host.calls[0].url, `${pluginPath}?revision=4`);
    const stale = storeFixture();
    assert.deepEqual(await transport.request('POST', stale), { ...current, conflict: true });
    assert.deepEqual(JSON.parse(host.calls[1].body), stale);
    assert.equal(host.calls.length, 2);
});

for (const [name, reply] of [
    ['signed out', () => json({}, 401)], ['missing handle', () => json({})], ['blank handle', () => json({ handle: ' ' })],
]) {
    test(`standalone rejects an unsafe account: ${name}`, async () => {
        const host = hostFixture();
        host.before = url => url === '/api/users/me' ? reply() : undefined;
        await assert.rejects(host.transport().request('GET'), /Sign in|signed-in account/);
        assert.deepEqual(host.calls.map(call => call.url), [pluginPath, '/api/users/me']);
    });
}

test('a server migration marker blocks both initial fallback and later standalone writes', async () => {
    const host = hostFixture();
    const transport = host.transport();
    const initial = await transport.request('GET');
    host.files.set(markerPath, '');
    host.calls.length = 0;
    await assert.rejects(host.transport().request('GET'), /moved to server storage/);
    await assert.rejects(transport.request('POST', initial), /moved to server storage/);
    assert.ok(!host.calls.some(call => [storePath, '/api/settings/get', uploadPath].includes(call.url)));
});

for (const [name, contents, error] of [
    ['corrupt JSON', '{broken', /corrupt or unreadable/],
    ['invalid UTF-8', new Uint8Array([0xff]), /corrupt or unreadable/],
    ['newer store', JSON.stringify({ ...storeFixture(), format: 2 }), /invalid or newer/],
    ['invalid revision', JSON.stringify({ ...storeFixture(), revision: -1 }), /revision/],
    ['newer settings', JSON.stringify({ ...storeFixture(), settings: { version: 3, sessions: {} } }), /invalid or newer/],
    ['corrupt settings', JSON.stringify({ ...storeFixture(), settings: { sessions: [] } }), /invalid or newer/],
    ['newer feed', JSON.stringify({ ...storeFixture(), feeds: { legacy: { ...feed(), version: 2 } } }), /invalid or newer/],
    ['missing feed', JSON.stringify({ ...storeFixture(), feeds: {} }), /do not match/],
    ['wrong account', JSON.stringify(storeFixture(undefined, 'other-account')), /different account/],
]) {
    test(`${name} in the standalone store fails without importing legacy data`, async () => {
        const host = hostFixture();
        host.files.set(storePath, contents);
        host.files.set(legacyPath, JSON.stringify(feed(post('must-not-import'))));
        await assert.rejects(host.transport().request('GET'), error);
        assert.ok(!host.calls.some(call => [legacyPath, '/api/settings/get', uploadPath].includes(call.url)));
        assert.equal(host.files.get(storePath), contents);
    });
}

for (const [name, response, error] of [
    ['missing wrapper', () => json({}), /host settings/],
    ['object instead of settings string', () => json({ settings: {} }), /host settings/],
    ['invalid response JSON', () => new Response('<html>Login</html>'), SyntaxError],
    ['invalid settings JSON', () => json({ settings: '{broken' }), /corrupt/],
    ['null settings', () => json({ settings: 'null' }), /host settings/],
    ['array settings', () => json({ settings: '[]' }), /host settings/],
    ['invalid extensions', () => json({ settings: '{"extension_settings":[]}' }), /host settings/],
    ['newer Hopper settings', () => json({ settings: JSON.stringify({ extension_settings: { [SETTINGS_KEY]: { version: 3 } } }) }), /invalid or newer/],
    ['corrupt Hopper settings', () => json({ settings: JSON.stringify({ extension_settings: { [SETTINGS_KEY]: null } }) }), /settings are invalid/],
    ['settings read failure', () => json({}, 500), /settings could not be read \(500\)/],
]) {
    test(`${name} cannot become a writable empty standalone store`, async () => {
        const host = hostFixture();
        host.before = url => url === '/api/settings/get' ? response() : undefined;
        await assert.rejects(host.transport().request('GET'), error);
        assert.ok(!host.calls.some(call => call.url === legacyPath || call.url === uploadPath));
    });
}

test('only the host settings POST JSON wrapper is used for a fresh standalone store', async () => {
    const host = hostFixture();
    host.settings = { extension_settings: { [SETTINGS_KEY]: { version: 2, sessions: {} } } };
    const initial = await host.transport().request('GET');
    assert.deepEqual(initial.settings.sessions, {});
    assert.deepEqual(initial.feeds, {});
    assert.deepEqual(host.calls.find(call => call.url === '/api/settings/get'), {
        url: '/api/settings/get', method: 'POST', body: '{}',
    });
    assert.equal(host.uploads().length, 0);
});

test('a known standalone file disappearing cannot resurrect legacy history or accept a write', async () => {
    const host = hostFixture();
    host.files.set(storePath, JSON.stringify(storeFixture()));
    const transport = host.transport();
    const initial = await transport.request('GET');
    host.files.delete(storePath);
    host.calls.length = 0;
    await assert.rejects(transport.request('GET'), /saved Hopper file is missing/);
    await assert.rejects(transport.request('POST', initial), /saved Hopper file is missing/);
    assert.ok(!host.calls.some(call => [legacyPath, '/api/settings/get', uploadPath].includes(call.url)));
});

for (const established of ['read', 'save', 'upload acknowledgement']) {
    test(`standalone evidence from ${established} survives restart and masked 404s without overwriting the real file`, async () => {
        const host = hostFixture();
        host.settings.extension_settings[SETTINGS_KEY].shards = [legacyPath];
        host.files.set(legacyPath, JSON.stringify(feed(post('old'))));
        const waiting = host.transport();
        const stale = await waiting.request('GET');
        const transport = host.transport();
        const initial = await transport.request('GET');
        initial.feeds.legacy.posts = [post('standalone-only')];
        const mask = url => url === storePath ? new Response(null, { status: 404 }) : undefined;
        if (established === 'read') {
            host.files.set(storePath, JSON.stringify({ ...initial, revision: 4 }));
            await transport.request('GET');
        } else if (established === 'save') {
            await transport.request('POST', initial);
        } else {
            host.afterUpload = () => { host.before = mask; };
            await assert.rejects(transport.request('POST', initial), /saved Hopper file is missing/);
        }
        const actual = host.files.get(storePath);
        host.files.set(legacyPath, JSON.stringify(feed(post('changed-legacy'))));
        host.before = mask;
        host.calls.length = 0;
        const restarted = host.transport();
        await assert.rejects(restarted.request('GET'), /saved Hopper file is missing/);
        await assert.rejects(restarted.request('GET'), /saved Hopper file is missing/);
        await assert.rejects(restarted.request('POST', stale), /Open Hopper storage/);
        await assert.rejects(waiting.request('POST', stale), /saved Hopper file is missing/);
        assert.ok(!host.calls.some(call => [legacyPath, '/api/settings/get', uploadPath].includes(call.url)));
        assert.equal(host.files.get(storePath), actual, 'the existing standalone history was not overwritten');
        host.before = undefined;
        assert.equal((await restarted.request('GET')).feeds.legacy.posts[0].id, 'standalone-only');
    });
}

test('standalone evidence is account-scoped and a wrong-account file cannot establish it', async () => {
    const host = hostFixture();
    const firstAccount = host.account;
    host.files.set(storePath, JSON.stringify(storeFixture()));
    await host.transport().request('GET');
    assert.equal(host.drafts.length, 1);

    host.account = `${firstAccount}:other`;
    await assert.rejects(host.transport().request('GET'), /different account/);
    assert.equal(host.drafts.length, 1, 'a wrong-account file must not establish evidence for the current account');
    host.files.delete(storePath);
    const other = host.transport();
    const fresh = await other.request('GET');
    assert.equal(fresh.account, host.account);
    assert.equal(fresh.revision, 0, 'another account can still perform its first import');
    await other.request('POST', fresh);
    host.files.delete(storePath);
    await assert.rejects(host.transport().request('GET'), /saved Hopper file is missing/);
    host.account = firstAccount;
    await assert.rejects(host.transport().request('GET'), /saved Hopper file is missing/);
    assert.equal(host.uploads().length, 1);
});

for (const failure of ['getter', 'unavailable', 'getItem', 'setItem', 'invalid evidence']) {
    test(`localStorage ${failure} failure blocks standalone reads and uploads`, async () => {
        for (const existing of [false, true]) {
            const host = hostFixture();
            if (existing) host.files.set(storePath, JSON.stringify(storeFixture()));
            let broken = false;
            const options = { localStorage: () => {
                if (broken && failure === 'getter') throw new Error('access denied');
                if (broken && failure === 'unavailable') return undefined;
                return host.drafts;
            } };
            const transport = host.transport(options);
            const initial = await transport.request('GET');
            broken = true;
            if (failure === 'getItem' || failure === 'setItem') host.drafts[failure] = () => { throw new Error('storage failed'); };
            if (failure === 'invalid evidence') host.drafts.getItem = () => 'invalid';
            host.calls.length = 0;
            await assert.rejects(host.transport(options).request('GET'), /localStorage.*standalone.*blocked/i);
            await assert.rejects(transport.request('POST', initial), /localStorage.*standalone.*blocked/i);
            assert.ok(!host.calls.some(call => [legacyPath, '/api/settings/get', uploadPath].includes(call.url)));
        }
    });
}

for (const afterUpload of [false, true]) {
    test(`failure to persist evidence after ${afterUpload ? 'upload acknowledgement' : 'reading a file'} keeps the in-memory missing-file guard`, async () => {
        const host = hostFixture();
        const transport = host.transport();
        const setItem = host.drafts.setItem;
        const failStorage = () => { host.drafts.setItem = () => { throw new Error('quota exceeded'); }; };
        if (afterUpload) {
            const initial = await transport.request('GET');
            host.afterUpload = failStorage;
            await assert.rejects(transport.request('POST', initial), /localStorage.*blocked/i);
        } else {
            host.files.set(storePath, JSON.stringify(storeFixture()));
            failStorage();
            await assert.rejects(transport.request('GET'), /localStorage.*blocked/i);
        }
        host.drafts.setItem = setItem;
        const actual = host.files.get(storePath);
        host.before = url => url === storePath ? new Response(null, { status: 404 }) : undefined;
        await assert.rejects(transport.request('GET'), /saved Hopper file is missing/);
        await assert.rejects(host.transport().request('GET'), /saved Hopper file is missing/);
        await assert.rejects(transport.request('POST', storeFixture()), /saved Hopper file is missing|Open Hopper storage/);
        assert.equal(host.uploads().length, afterUpload ? 1 : 0);
        assert.equal(host.files.get(storePath), actual);
    });
}

test('a first upload that never creates a file remains retryable after restart', async () => {
    const host = hostFixture();
    const transport = host.transport();
    const initial = await transport.request('GET');
    initial.feeds.legacy.posts.push(post('retry-me'));
    host.before = url => url === uploadPath ? json({}, 500) : undefined;
    await assert.rejects(transport.request('POST', initial), /could not be saved/);
    assert.equal(host.files.has(storePath), false);
    assert.equal((await transport.request('GET')).revision, 0);
    const restarted = host.transport();
    assert.equal((await restarted.request('GET')).revision, 0);
    host.before = undefined;
    const saved = await restarted.request('POST', initial);
    assert.equal(saved.revision, 1);
    assert.equal(saved.feeds.legacy.posts[0].id, 'retry-me');
    assert.equal(host.uploads().length, 2);
});

for (const duringRead of [false, true]) {
    test(`a plugin appearing ${duringRead ? 'during the pre-write read' : 'before a write'} blocks upload until a fresh transport opens`, async () => {
        const host = hostFixture();
        const transport = host.transport();
        const initial = await transport.request('GET');
        const shared = { ...storeFixture(), revision: 8 };
        if (duringRead) host.before = url => { if (url === storePath) host.plugin = () => json(shared); };
        else host.plugin = () => json(shared);
        host.calls.length = 0;
        await assert.rejects(transport.request('POST', initial), /now available.*Reload/);
        assert.equal(host.uploads().length, 0);
        assert.ok(host.calls.filter(call => call.url === pluginPath).every(call => call.method === 'GET' && call.body === undefined));
        const reloaded = host.transport();
        assert.deepEqual(await reloaded.request('GET'), shared);
        assert.equal(reloaded.mode, 'server');
    });
}

for (const afterUpload of [false, true]) {
    test(`an account change ${afterUpload ? 'after upload' : 'during the pre-write read'} rejects the save`, async () => {
        const host = hostFixture();
        const transport = host.transport();
        const initial = await transport.request('GET');
        host.calls.length = 0;
        if (afterUpload) host.afterUpload = () => { host.account = 'other-account'; };
        else host.before = url => { if (url === storePath) host.account = 'other-account'; };
        await assert.rejects(transport.request('POST', initial), /account changed/);
        assert.equal(host.uploads().length, afterUpload ? 1 : 0);
        assert.equal(host.calls.at(-1).url, '/api/users/me', 'no file is read from the changed account');
    });
}

test('a candidate for another account is rejected before its file can be uploaded', async () => {
    const host = hostFixture();
    const transport = host.transport();
    const initial = await transport.request('GET');
    await assert.rejects(transport.request('POST', { ...initial, account: 'other-account' }), /account changed/);
    assert.equal(host.uploads().length, 0);
});

test('a stale standalone revision returns the current store as a conflict without uploading', async () => {
    const host = hostFixture();
    const first = host.transport();
    const second = host.transport();
    const initial = await first.request('GET');
    const stale = await second.request('GET');
    initial.settings.maxTokens = 900;
    const saved = await first.request('POST', initial);
    stale.settings.maxTokens = 800;
    assert.deepEqual(await second.request('POST', stale), { ...saved, conflict: true });
    assert.equal(host.uploads().length, 1);
});

test('standalone writes reject invalid rows and unsupported settings instead of silently dropping them', async () => {
    const host = hostFixture();
    const transport = host.transport();
    const initial = await transport.request('GET');
    const invalidFeed = structuredClone(initial);
    invalidFeed.feeds.legacy.posts.push({ id: 'invalid', body: 42 });
    await assert.rejects(transport.request('POST', invalidFeed), /invalid or unsupported rows/);
    const invalidSettings = structuredClone(initial);
    invalidSettings.settings.unknownField = 'must not disappear';
    await assert.rejects(transport.request('POST', invalidSettings), /invalid or unsupported values/);
    assert.equal(host.uploads().length, 0);
    assert.equal(host.files.has(storePath), false);
});

for (const [name, configure, error, uploads] of [
    ['failed upload', host => { host.before = url => url === uploadPath ? json({}, 500) : undefined; }, /could not be saved \(500\)/, 2],
    ['lost acknowledgement', host => { host.afterUpload = () => { throw new Error('lost upload acknowledgement'); }; }, /lost upload acknowledgement/, 1],
    ['wrong upload path', host => { host.afterUpload = () => json({ path: '/user/files/unrelated.json' }); }, /expected Hopper file/, 1],
    ['invalid acknowledgement JSON', host => { host.afterUpload = () => new Response('<html>Login</html>'); }, SyntaxError, 1],
]) {
    test(`${name} retains actual client recovery and restarts without losing or duplicating the edit`, async t => {
        const host = hostFixture();
        const recovery = memoryRecovery();
        const open = async () => {
            const client = createStorageClient({ request: host.transport().request, recovery, drafts: () => host.drafts, events: {} });
            t.after(() => client.dispose());
            await client.initialise();
            return client;
        };
        const client = await open();
        configure(host);
        await assert.rejects(client.write(feed(post('precious', 'Saved \u96ea')), 'legacy'), error);
        assert.equal(client.getSaveStatus().state, 'error');
        assert.deepEqual(client.feed('legacy').posts, [], 'an unconfirmed transaction is not published');
        const pending = await recovery.list(host.account);
        assert.ok(pending.some(entry => entry.attempted && entry.local.feeds.legacy.posts[0].id === 'precious'));
        assert.match(await client.exportRecovery(), /precious/);
        host.before = undefined;
        host.afterUpload = undefined;
        await client.dispose();
        const restarted = await open();
        assert.equal(restarted.getSaveStatus().state, 'saved');
        assert.deepEqual(restarted.feed('legacy').posts.map(item => item.id), ['precious']);
        assert.equal(host.uploads().length, uploads);
        assert.equal(JSON.parse(host.files.get(storePath).toString('utf8')).revision, 1);
        assert.equal(recovery.records.size, 0);
    });
}

test('a successful upload is not acknowledged when the verified file contains a different save', async t => {
    const host = hostFixture();
    const recovery = memoryRecovery();
    const client = createStorageClient({ request: host.transport().request, recovery, drafts: () => host.drafts, events: {} });
    t.after(() => client.dispose());
    await client.initialise();
    host.afterUpload = () => {
        host.files.set(storePath, JSON.stringify({ ...storeFixture(), revision: 2 }));
    };
    await assert.rejects(client.write(feed(post('overwritten')), 'legacy'), /changed before its save could be confirmed/);
    assert.equal(client.getSaveStatus().state, 'error');
    assert.match(await client.exportRecovery(), /overwritten/);
    await client.dispose();
    host.afterUpload = undefined;
    const restarted = createStorageClient({ request: host.transport().request, recovery, drafts: () => host.drafts, events: {} });
    t.after(() => restarted.dispose());
    await restarted.initialise();
    assert.equal(restarted.getSaveStatus().state, 'error');
    assert.match(restarted.getSaveStatus().message, /save response was lost/);
    assert.deepEqual(restarted.feed('legacy').posts, []);
    assert.equal(host.uploads().length, 1, 'a newer revision must not replay a lost edit');
    assert.match(await restarted.exportRecovery(), /overwritten/);
});
