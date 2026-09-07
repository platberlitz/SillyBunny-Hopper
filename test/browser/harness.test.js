import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { get } from 'node:http';
import { mergeStore } from '../../src/storage.js';
import { createStorageTransport } from '../../src/storage-transport.js';
import { memoryDrafts } from '../storage-fixtures.js';
import { fixtureStore } from './fixtures.mjs';
import { startHarness } from './server.mjs';

test('browser fixture is a valid isolated store', () => {
    const store = fixtureStore();
    assert.equal(store.account, 'hopper-browser-synthetic');
    assert.doesNotThrow(() => mergeStore(store, store, store));
});

test('synthetic standalone files, legacy import, upload failures and image gate', { skip: process.env.HOPPER_BROWSER_TEST !== '1' }, async t => {
    const harness = await startHarness({ pluginAvailable: false });
    t.after(() => harness.close());
    const request = (path, options) => fetch(`${harness.origin}${path}`, options);
    const evidence = memoryDrafts();
    const transport = (storage = evidence) => createStorageTransport({ request, readJson: response => response.json(), localStorage: () => storage });
    const post = (path, body) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const storePath = '/user/files/hopper-store.json';
    const initial = JSON.parse(harness.hostFiles.get(storePath));
    for (const name of ['storage-transport', 'storage-format']) assert.equal((await request(`/src/${name}.js`)).status, 200);
    assert.deepEqual(await (await request('/api/users/me')).json(), { handle: initial.account });
    assert.equal((await request('/api/plugins/hopper/store')).status, 404);
    assert.equal((await request('/user/files/hopper-server-storage.json')).status, 404);
    const client = transport();
    assert.deepEqual((await client.request('GET')).feeds, initial.feeds);
    assert.equal(client.mode, 'extension');
    harness.control.failReads = true;
    assert.equal((await request('/api/plugins/hopper/store')).status, 404, 'absent plugin remains 404 during a host-file outage');
    await assert.rejects(client.request('GET'), /could not be read \(503\)/);
    harness.control.failReads = false;
    harness.control.failWrites = true;
    await assert.rejects(client.request('POST', initial), /could not be saved \(503\)/);
    assert.deepEqual(JSON.parse(harness.hostFiles.get(storePath)), initial);

    let release;
    harness.control.uploadGate = new Promise(resolve => { release = resolve; });
    t.after(() => release());
    let finished = false;
    const image = post('/api/files/upload', { name: 'synthetic.png', data: 'aW1hZ2U=' }).then(response => { finished = true; return response.json(); });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, false);
    // Whole-store saves do not wait on the image-only gate.
    harness.control.failWrites = false;
    initial.settings.sessions['fixture-timeline'].personaProfile.bio = 'UTF-8: caf\u00e9 \u65e5\u672c\u8a9e \ud83d\udc07';
    const saved = await client.request('POST', initial);
    assert.equal(saved.revision, initial.revision + 1);
    assert.equal(saved.settings.sessions['fixture-timeline'].personaProfile.bio, initial.settings.sessions['fixture-timeline'].personaProfile.bio);
    assert.deepEqual(JSON.parse(harness.hostFiles.get(storePath)).feeds, initial.feeds);
    assert.equal(finished, false, 'image upload stays gated while whole-store saves complete');
    harness.control.failWrites = true;
    release();
    assert.deepEqual(await image, { path: '/fixture.png' }, 'standalone failure control must not change image upload behaviour');
    harness.control.failWrites = false;

    harness.hostFiles.delete(storePath);
    await assert.rejects(transport().request('GET'), /saved Hopper file is missing/, 'reload must remember an established file');
    const legacyPath = '/user/files/twitterlike-feed-fixture-timeline.json';
    const legacy = JSON.stringify(initial.feeds['fixture-timeline']);
    harness.hostFiles.set(legacyPath, legacy);
    const settings = await (await post('/api/settings/get', {})).json();
    assert.deepEqual(JSON.parse(settings.settings).extension_settings['SillyBunny-TwitterLike'], harness.control.legacySettings);
    // A fresh browser with no established-file evidence can import legacy history.
    const migrated = await transport(memoryDrafts()).request('GET');
    assert.deepEqual(migrated.feeds, initial.feeds);
    assert.equal(migrated.revision, 0);
    assert.equal(harness.hostFiles.get(legacyPath), legacy);
    assert.equal(harness.hostFiles.has(storePath), false, 'legacy reads must not upload');
    assert.equal((await request('/user/files/twitterlike-feed-missing.json')).status, 404);
    assert.deepEqual(harness.control.rejected, []);
});

test('importing the browser helpers never starts a server or browser', () => {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { Server } from 'node:net';
        Server.prototype.listen = () => { throw new Error('Unexpected server startup'); };
        await import(${JSON.stringify(new URL('./server.mjs', import.meta.url).href)});
        await import(${JSON.stringify(new URL('./host.mjs', import.meta.url).href)});
        await import(${JSON.stringify(new URL('../../scripts/browser-test.mjs', import.meta.url).href)});
    `], { encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
});

test('fake HTTP store revisions and local-only file allowlist', { skip: process.env.HOPPER_BROWSER_TEST !== '1' }, async t => {
    const harness = await startHarness();
    t.after(() => harness.close());
    const url = `${harness.origin}/api/plugins/hopper/store`;
    const initial = await (await fetch(url)).json();
    const post = () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(initial) });
    assert.equal((await (await post()).json()).revision, initial.revision + 1);
    assert.equal((await post()).status, 409, 'stale revisions cannot overwrite memory');
    assert.equal((await (await fetch(`${url}?revision=${initial.revision + 1}`)).json()).unchanged, true);
    assert.equal((await fetch(url, { headers: { Origin: 'https://not-the-harness.invalid' } })).status, 403);
    const wrongHost = await new Promise((resolve, reject) => {
        get(url, { headers: { Host: 'not-the-harness.invalid' } }, response => {
            response.resume();
            resolve(response.statusCode);
        }).on('error', reject);
    });
    assert.equal(wrongHost, 403);
    for (const path of ['/index.js', '/package.json', '/.git/config', '/api/secrets/find', '/scripts/personas.js']) {
        assert.equal((await fetch(`${harness.origin}${path}`)).status, 404, path);
    }
});
