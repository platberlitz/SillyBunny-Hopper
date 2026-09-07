import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { info, init } from '../server/index.js';
import { normalizeSettings, SETTINGS_KEY } from '../src/core.js';
import { normalizeFeed } from '../src/storage.js';
import { MAX_STORE_BYTES, MAX_FEED_BYTES, HOST_STORE_NAME, HOST_PLUGIN_MARKER, encodedLimit } from '../src/storage-format.js';

const markerBytes = '{"format":1,"storage":"server"}\n';

async function routes(register = init) {
    const handlers = {};
    await register({
        get(route, handler) { assert.equal(route, '/store'); handlers.GET = handler; },
        post(route, handler) { assert.equal(route, '/store'); handlers.POST = handler; },
    });
    return async (method, user, body, query = {}, headers = {}) => {
        const response = {
            statusCode: 200, headers: {}, body: null,
            set(key, value) { this.headers[key] = value; return this; },
            status(status) { this.statusCode = status; return this; },
            json(value) { this.body = value; return this; },
        };
        await handlers[method]({ user, body, query, headers }, response);
        return response;
    };
}

function candidate(revision = 0, tone = '') {
    return {
        format: 1, revision, account: 'alice',
        settings: normalizeSettings({ version: 2, tone, sessions: { main: { name: 'Main' } } }),
        feeds: { main: normalizeFeed({ version: 1, posts: [{ id: 'p', authorKey: 'persona:me', body: 'Keep this', createdAt: 1 }], interactions: [] }) },
    };
}

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(tmpdir(), 'hopper-server-'));
    const files = path.join(root, 'files');
    await fs.mkdir(files);
    const children = [];
    t.after(async () => {
        for (const child of children) {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill('SIGKILL');
                await exited;
            }
        }
        await fs.rm(root, { recursive: true, force: true });
    });
    return {
        root, files, children, directory: path.join(root, 'hopper'), file: path.join(root, 'hopper', 'store.json'),
        hostFile: path.join(files, HOST_STORE_NAME), marker: path.join(files, HOST_PLUGIN_MARKER),
        user: { profile: { handle: 'alice' }, directories: { root, files } },
        request: await routes(),
        async settings(settings) {
            const bytes = JSON.stringify({ secret: 'do-not-return-this', extension_settings: { [SETTINGS_KEY]: settings } }, null, 2);
            await fs.writeFile(path.join(root, 'settings.json'), bytes);
            return bytes;
        },
    };
}

function waitMessage(child, type) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error(`Worker did not send ${type}`)), 15000);
        const onMessage = message => { if (message.type === type) finish(null, message); };
        const onExit = () => finish(new Error(`Worker exited before ${type}`));
        function finish(error, message) {
            clearTimeout(timer);
            child.off('message', onMessage);
            child.off('exit', onExit);
            child.off('error', finish);
            if (error) reject(error);
            else resolve(message);
        }
        child.on('message', onMessage);
        child.once('exit', onExit);
        child.once('error', finish);
    });
}

async function worker(f) {
    const child = fork(fileURLToPath(import.meta.url), [], {
        env: { ...process.env, HOPPER_SERVER_TEST_WORKER: '1' },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    f.children.push(child);
    await waitMessage(child, 'ready');
    return child;
}

async function workerRequest(child, user, body, hold = false) {
    const result = waitMessage(child, 'result');
    child.send({ type: 'request', user, body, hold });
    return (await result).response;
}

if (process.env.HOPPER_SERVER_TEST_WORKER === '1') {
    const request = await routes();
    const rename = fs.rename.bind(fs);
    let hold = false;
    let release;
    fs.rename = async (source, destination) => {
        if (hold && path.basename(destination) === 'store.json') {
            hold = false;
            const gate = new Promise(resolve => { release = resolve; });
            process.send({ type: 'locked', pid: process.pid });
            await gate;
        }
        return rename(source, destination);
    };
    process.on('message', async message => {
        if (message.type === 'release') return release?.();
        if (message.type !== 'request') return;
        hold = message.hold;
        const response = await request('POST', message.user, message.body);
        process.send({ type: 'result', response });
    });
    process.send({ type: 'ready', pid: process.pid });
} else {
    test('plugin routes require authenticated host directories and reject clearly cross-site requests', async t => {
        const f = await fixture(t);
        assert.equal(info.id, 'hopper');
        assert.equal(info.name, 'Hopper');
        for (const user of [undefined, {}, { profile: {} }, { profile: { handle: '' }, directories: f.user.directories }]) {
            assert.equal((await f.request('GET', user)).statusCode, 401);
            assert.equal((await f.request('POST', user, candidate())).statusCode, 401);
        }
        assert.equal((await f.request('GET', { profile: { handle: 'alice' } })).statusCode, 500);
        assert.equal((await f.request('POST', f.user, candidate(), {}, { 'sec-fetch-site': 'cross-site' })).statusCode, 403);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
    });

    test('GET creates only a revision-zero view; POST stores the exact envelope privately and derives account from auth', async t => {
        const f = await fixture(t);
        const first = await f.request('GET', f.user);
        assert.equal(first.statusCode, 200);
        assert.equal(first.body.revision, 0);
        assert.equal(first.body.account, 'alice');
        assert.equal(first.headers['Cache-Control'], 'no-store');
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
        assert.deepEqual(await fs.readdir(f.files), []);
        const rejected = await f.request('POST', f.user, { ...candidate(), account: 'forged-user' });
        assert.equal(rejected.statusCode, 409);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
        const body = { ...candidate(), root: '/not/the/user', files: '/not/the/files' };
        const before = structuredClone(body);
        const saved = await f.request('POST', f.user, body);
        assert.equal(saved.statusCode, 200);
        assert.equal(saved.body.revision, 1);
        assert.equal(saved.body.account, 'alice');
        assert.deepEqual(body, before);
        const bytes = await fs.readFile(f.file, 'utf8');
        const stored = JSON.parse(bytes);
        assert.deepEqual(Object.keys(stored), ['format', 'revision', 'settings', 'feeds']);
        const { account: _account, ...expected } = candidate();
        assert.deepEqual(stored, { ...expected, revision: 1 });
        assert.doesNotMatch(bytes, /forged-user|not\/the\/user/);
        assert.deepEqual(await fs.readdir(f.files), [HOST_PLUGIN_MARKER]);
        assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
        assert.equal((await fs.stat(f.file)).mode & 0o077, 0);
        assert.equal((await fs.stat(f.directory)).mode & 0o077, 0);
        assert.deepEqual(await fs.readdir(f.directory), ['store.json', 'store.previous.json']);
        const { account: _firstAccount, ...baseline } = first.body;
        assert.equal(await fs.readFile(path.join(f.directory, 'store.previous.json'), 'utf8'), `${JSON.stringify(baseline)}\n`);
        const restarted = await routes((await import(`../server/index.js?restart=${Date.now()}`)).init);
        assert.deepEqual((await restarted('GET', f.user)).body, saved.body);
        const unchanged = await f.request('GET', f.user, undefined, { revision: '1' });
        assert.deepEqual(unchanged.body, { account: 'alice', revision: 1, unchanged: true });
        assert.equal((await f.request('GET', f.user, undefined, { revision: '0' })).body.feeds.main.posts[0].body, 'Keep this');
        for (const revision of ['-1', '1.5', 'NaN', '9007199254740992', ['1']]) {
            assert.equal((await f.request('GET', f.user, undefined, { revision })).statusCode, 400);
        }
    });

    test('host stores migrate at their existing revision without changing their original JSON or base64 bytes', async t => {
        for (const encoding of ['json', 'base64', 'no-account']) {
            await t.test(encoding, async t => {
                const f = await fixture(t);
                const body = candidate(7, 'Host store');
                if (encoding === 'no-account') delete body.account;
                const json = `\uFEFF\n${JSON.stringify(body, null, 4)}\n\n`;
                const original = encoding === 'base64' ? `\n${Buffer.from(json).toString('base64')}\t\n` : json;
                await fs.writeFile(f.hostFile, original);
                await fs.writeFile(path.join(f.root, 'settings.json'), '{obsolete legacy settings');
                const result = await f.request('GET', f.user);
                assert.equal(result.statusCode, 200);
                assert.deepEqual(result.body, { ...body, account: 'alice' });
                assert.deepEqual((await f.request('GET', f.user, undefined, { revision: '7' })).body, { account: 'alice', revision: 7, unchanged: true });
                await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
                assert.deepEqual(await fs.readdir(f.files), [HOST_STORE_NAME]);
                const stale = await f.request('POST', f.user, candidate());
                assert.equal(stale.statusCode, 409);
                assert.equal(stale.body.revision, 7);
                assert.equal(stale.body.settings.tone, 'Host store');
                await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
                const saved = await f.request('POST', f.user, result.body);
                assert.equal(saved.statusCode, 200);
                assert.equal(saved.body.revision, 8);
                assert.deepEqual(saved.body.feeds, body.feeds);
                assert.equal(await fs.readFile(f.hostFile, 'utf8'), original);
                assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
                const privateBytes = await fs.readFile(f.file);
                assert.deepEqual(Object.keys(JSON.parse(privateBytes)), ['format', 'revision', 'settings', 'feeds']);
                assert.deepEqual(await fs.readdir(f.directory), ['store.json', 'store.previous.json']);
                const { account: _account, ...baseline } = result.body;
                assert.equal(await fs.readFile(path.join(f.directory, 'store.previous.json'), 'utf8'), `${JSON.stringify(baseline)}\n`);
                assert.equal((await f.request('POST', f.user, saved.body)).body.revision, 9);
                assert.deepEqual(await fs.readFile(path.join(f.directory, 'store.previous.json')), privateBytes);
                assert.equal(await fs.readFile(f.hostFile, 'utf8'), original);
                assert.equal(await fs.readFile(path.join(f.root, 'settings.json'), 'utf8'), '{obsolete legacy settings');
            });
        }
    });

    test('encoded host stores can exceed the legacy feed limit while each timeline keeps its own limit', async t => {
        const f = await fixture(t);
        const body = candidate(12);
        body.feeds.main.posts[0].image = { url: `data:image/png;base64,${'A'.repeat(11 * 1024 * 1024)}`, prompt: 'Keep image' };
        body.settings.sessions.second = { ...body.settings.sessions.main, id: 'second' };
        body.feeds.second = body.feeds.main;
        const json = JSON.stringify(body);
        const bytes = Buffer.from(json).toString('base64');
        assert.ok(Buffer.byteLength(json) > MAX_FEED_BYTES);
        assert.ok(bytes.length > encodedLimit(MAX_FEED_BYTES));
        await fs.writeFile(f.hostFile, bytes);
        const result = await f.request('GET', f.user);
        assert.equal(result.statusCode, 200);
        assert.equal(result.body.revision, 12);
        assert.equal(result.body.feeds.second.posts[0].image.url, body.feeds.main.posts[0].image.url);
        assert.equal(await fs.readFile(f.hostFile, 'utf8'), bytes);
        body.feeds.main.posts[0].image.url += 'A'.repeat(10 * 1024 * 1024);
        await fs.writeFile(f.hostFile, Buffer.from(JSON.stringify(body)).toString('base64'));
        assert.equal((await f.request('GET', f.user)).statusCode, 413);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
    });

    test('host reads bound encoded file size for the full 128 MiB store before reading bytes', async t => {
        const f = await fixture(t);
        await fs.writeFile(f.hostFile, Buffer.from(JSON.stringify(candidate(3))).toString('base64'));
        for (const size of [encodedLimit(MAX_STORE_BYTES), encodedLimit(MAX_STORE_BYTES) + 1]) {
            const open = fs.open.bind(fs);
            let read = false;
            t.mock.method(fs, 'open', async (file, ...args) => {
                const handle = await open(file, ...args);
                if (file === f.hostFile) {
                    const stat = await handle.stat();
                    const readFile = handle.readFile.bind(handle);
                    t.mock.method(handle, 'stat', async () => Object.assign(stat, { size }));
                    t.mock.method(handle, 'readFile', async () => { read = true; return readFile(); });
                }
                return handle;
            });
            const result = await f.request('GET', f.user);
            assert.equal(result.statusCode, size === encodedLimit(MAX_STORE_BYTES) ? 200 : 413);
            assert.equal(read, size === encodedLimit(MAX_STORE_BYTES));
            t.mock.restoreAll();
        }
    });

    test('corrupt, newer and malformed host stores never fall through to valid legacy settings', async t => {
        for (const [label, bytes] of [
            ['empty', ' \n'], ['corrupt', '{broken'], ['bad-utf8', Buffer.from([0xff, 0xfe])],
            ['newer', JSON.stringify({ ...candidate(7), format: 2 })],
            ['bad-revision', JSON.stringify({ ...candidate(7), revision: -1 })],
            ['mismatched-feeds', JSON.stringify({ ...candidate(7), feeds: {} })],
            ['newer-settings', JSON.stringify({ ...candidate(7), settings: { version: 3, sessions: {} } })],
        ]) {
            await t.test(label, async t => {
                const f = await fixture(t);
                await f.settings({ version: 2, sessions: {} });
                await fs.writeFile(f.hostFile, bytes);
                for (const method of ['GET', 'POST']) {
                    assert.equal((await f.request(method, f.user, candidate(7))).statusCode, 500);
                }
                assert.deepEqual(await fs.readFile(f.hostFile), Buffer.from(bytes));
                assert.deepEqual(await fs.readdir(f.files), [HOST_STORE_NAME]);
                assert.deepEqual(await fs.readdir(f.directory), []);
            });
        }
    });

    test('persisted account identity is checked before both conditional GET and POST, for host and private stores', async t => {
        for (const location of ['hostFile', 'file']) {
            for (const account of ['someone-else', '', null, {}]) {
                const f = await fixture(t);
                if (location === 'file') await fs.mkdir(f.directory);
                const bytes = JSON.stringify({ ...candidate(7), account });
                await fs.writeFile(f[location], bytes);
                for (const method of ['GET', 'POST']) {
                    const result = await f.request(method, f.user, candidate(7), { revision: '7' });
                    assert.equal(result.statusCode, 409);
                    assert.match(result.body.error, /account changed/);
                    assert.equal(result.body.feeds, undefined);
                }
                assert.equal(await fs.readFile(f[location], 'utf8'), bytes);
                await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
            }
        }
    });

    test('an existing private store takes precedence over a corrupt or foreign-account host fallback', async t => {
        const f = await fixture(t);
        await fs.mkdir(f.directory);
        await fs.writeFile(f.file, JSON.stringify(candidate(4, 'Private')));
        for (const bytes of ['{broken', JSON.stringify({ ...candidate(99, 'Stale host'), account: 'someone-else' })]) {
            await fs.writeFile(f.hostFile, bytes);
            const result = await f.request('GET', f.user);
            assert.equal(result.statusCode, 200);
            assert.equal(result.body.revision, 4);
            assert.equal(result.body.settings.tone, 'Private');
        }
        await assert.rejects(fs.stat(f.marker), { code: 'ENOENT' });
        assert.equal((await f.request('POST', f.user, candidate(4))).statusCode, 200);
        assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
        assert.equal(JSON.parse(await fs.readFile(f.hostFile)).revision, 99);
    });

    test('legacy JSON, base64, configured feeds and all shards migrate without altering original bytes', async t => {
        const f = await fixture(t);
        const first = JSON.stringify({ version: 1, posts: [{ id: 'p', authorKey: 'persona:old', body: 'Original \u2603', createdAt: 1 }], interactions: [] }, null, 2);
        const second = Buffer.from(JSON.stringify({ version: 1, posts: [], interactions: [{ id: 'r', postId: 'p', actorKey: 'historical:old', type: 'reply', content: 'Across shards', createdAt: 2 }] })).toString('base64') + '\n';
        const other = JSON.stringify({ version: 1, posts: [{ id: 'other', authorKey: 'a', body: 'Other timeline', createdAt: 3 }], interactions: [] });
        const legacyPaths = ['/user/files/twitterlike-feed-first.json', '/user/files/twitterlike-feed-second.json'];
        const settingsBytes = await f.settings({ version: 2, shards: legacyPaths, sessions: {
            legacy: { name: 'Legacy', feedPath: legacyPaths[0] },
            other: { name: 'Other', feedPath: '/user/files/twitterlike-feed-custom.json' },
        } });
        await fs.writeFile(path.join(f.files, 'twitterlike-feed-first.json'), first);
        await fs.writeFile(path.join(f.files, 'twitterlike-feed-second.json'), second);
        await fs.writeFile(path.join(f.files, 'twitterlike-feed-custom.json'), other);
        const result = await f.request('GET', f.user);
        assert.equal(result.statusCode, 200);
        assert.equal(result.body.revision, 0);
        assert.equal(result.body.feeds.legacy.posts[0].body, 'Original \u2603');
        assert.equal(result.body.feeds.legacy.interactions[0].content, 'Across shards');
        assert.equal(result.body.feeds.other.posts[0].id, 'other');
        assert.ok(result.body.warnings.length);
        assert.doesNotMatch(JSON.stringify(result.body), /do-not-return-this/);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
        assert.equal((await f.request('POST', f.user, result.body)).statusCode, 200);
        assert.equal(await fs.readFile(path.join(f.root, 'settings.json'), 'utf8'), settingsBytes);
        assert.equal(await fs.readFile(path.join(f.files, 'twitterlike-feed-first.json'), 'utf8'), first);
        assert.equal(await fs.readFile(path.join(f.files, 'twitterlike-feed-second.json'), 'utf8'), second);
        assert.equal(await fs.readFile(path.join(f.files, 'twitterlike-feed-custom.json'), 'utf8'), other);
    });

    test('missing pointers recover only their deterministic old filenames, including sanitised and long ids', async t => {
        const f = await fixture(t);
        const names = new Map([
            ['legacy', 'twitterlike-feed.json'], ['safe-id', 'twitterlike-feed-safe-id.json'],
            ['unsafe/id', 'twitterlike-feed-unsafeid-22945135.json'],
            ['a'.repeat(90), `twitterlike-feed-${'a'.repeat(80)}-afc0776f.json`],
            ['../a name', 'twitterlike-feed-aname-d19ec35c.json'],
        ]);
        await f.settings({ version: 2, sessions: Object.fromEntries([...names.keys(), 'never-saved'].map(id => [id, { name: id }])) });
        for (const [id, name] of names) {
            await fs.writeFile(path.join(f.files, name), JSON.stringify({ version: 1, posts: [{ id: 'p', authorKey: 'a', body: id, createdAt: 1 }], interactions: [] }));
        }
        const result = await f.request('GET', f.user);
        assert.equal(result.statusCode, 200);
        for (const id of names.keys()) assert.equal(result.body.feeds[id].posts[0].body, id);
        assert.deepEqual(result.body.feeds['never-saved'].posts, []);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
    });

    test('explicitly deleted v2 timelines are not resurrected from leftover legacy files', async t => {
        const f = await fixture(t);
        await f.settings({ version: 2, sessions: {}, shards: ['/user/files/twitterlike-feed.json'] });
        await fs.writeFile(path.join(f.files, 'twitterlike-feed.json'), JSON.stringify(candidate().feeds.main));
        assert.deepEqual((await f.request('GET', f.user)).body.feeds, {});
    });

    test('legacy shards from different reset epochs cannot revive pre-reset history', async t => {
        for (const beforeEpoch of [undefined, 'old']) {
            const f = await fixture(t);
            await f.settings({ shards: ['/user/files/twitterlike-feed-old.json', '/user/files/twitterlike-feed-reset.json'] });
            const old = candidate().feeds.main;
            if (beforeEpoch !== undefined) old.epoch = beforeEpoch;
            await fs.writeFile(path.join(f.files, 'twitterlike-feed-old.json'), JSON.stringify(old));
            await fs.writeFile(path.join(f.files, 'twitterlike-feed-reset.json'), JSON.stringify({ version: 1, posts: [], interactions: [], epoch: 'reset' }));
            const result = await f.request('GET', f.user);
            assert.equal(result.statusCode, 500);
            assert.match(result.body.error, /conflicting reset markers/);
            assert.equal((await f.request('POST', f.user, candidate())).statusCode, 500);
            await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
        }
    });

    test('missing, corrupt, empty, newer or invalid legacy data blocks both reads and writes', async t => {
        for (const [label, bytes] of [
            ['missing', null], ['empty', '  \n'], ['corrupt', '{broken'], ['HTML', '<html>private secret</html>'],
            ['newer', '{"version":2,"posts":[],"interactions":[]}'], ['bad-shape', '{"version":1,"posts":[],"interactions":{}}'],
            ['bad-utf8', Buffer.from([0xff, 0xfe])],
        ]) {
            await t.test(label, async t => {
                const f = await fixture(t);
                await f.settings({ shards: ['/user/files/twitterlike-feed.json'] });
                const file = path.join(f.files, 'twitterlike-feed.json');
                if (bytes !== null) await fs.writeFile(file, bytes);
                for (const method of ['GET', 'POST']) {
                    const result = await f.request(method, f.user, candidate());
                    assert.equal(result.statusCode, 500, label);
                    assert.equal(typeof result.body.error, 'string');
                    assert.ok(!JSON.stringify(result.body).includes(f.root));
                    assert.doesNotMatch(JSON.stringify(result.body), /private secret|do-not-return-this/);
                }
                await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
                if (bytes !== null) assert.deepEqual(await fs.readFile(file), Buffer.from(bytes));
                assert.deepEqual(await fs.readdir(f.directory), []);
            });
        }
    });

    test('invalid legacy pointers and symlinks cannot traverse outside the authenticated files directory', async t => {
        for (const pointer of ['/user/files/../settings.json', '/etc/passwd', '/user/files/%2e%2e/settings.json', '/user/files/not-hopper.json', '/user/files/twitterlike-feed.json?extra=1', '/user/files\\twitterlike-feed.json']) {
            const f = await fixture(t);
            await f.settings({ version: 2, sessions: { main: { feedPath: pointer } } });
            assert.equal((await f.request('GET', f.user)).statusCode, 500, pointer);
            await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
        }
        const f = await fixture(t);
        await f.settings({ shards: ['/user/files/twitterlike-feed.json'] });
        await fs.symlink(path.join(f.root, 'settings.json'), path.join(f.files, 'twitterlike-feed.json'));
        assert.equal((await f.request('GET', f.user)).statusCode, 500);
        await fs.symlink(f.files, f.directory);
        assert.equal((await f.request('POST', f.user, candidate())).statusCode, 500);
        assert.deepEqual(await fs.readdir(f.files), ['twitterlike-feed.json']);
    });

    test('corrupt host settings, newer settings and corrupt authoritative stores never fall back to empty state', async t => {
        for (const bytes of ['{broken', '{"extension_settings":[]}', JSON.stringify({ extension_settings: { [SETTINGS_KEY]: { version: 3 } } })]) {
            const f = await fixture(t);
            await fs.writeFile(path.join(f.root, 'settings.json'), bytes);
            assert.equal((await f.request('GET', f.user)).statusCode, 500);
        }
        for (const bytes of ['{broken', JSON.stringify({ ...candidate(7), format: 2 }), JSON.stringify({ ...candidate(7), feeds: {} })]) {
            const f = await fixture(t);
            await fs.writeFile(f.hostFile, JSON.stringify(candidate(6)));
            await fs.mkdir(f.directory);
            await fs.writeFile(f.file, bytes);
            assert.equal((await f.request('GET', f.user)).statusCode, 500);
            assert.equal((await f.request('POST', f.user, candidate(7))).statusCode, 500);
            assert.equal(await fs.readFile(f.file, 'utf8'), bytes);
        }
    });

    test('a missing authoritative file with a backup fails closed rather than reimporting obsolete legacy state', async t => {
        const f = await fixture(t);
        await fs.mkdir(f.directory);
        const bytes = JSON.stringify(candidate(5));
        await fs.writeFile(path.join(f.directory, 'store.previous.json'), bytes);
        await fs.writeFile(f.hostFile, JSON.stringify(candidate(3)));
        await fs.writeFile(f.marker, markerBytes);
        const result = await f.request('GET', f.user);
        assert.equal(result.statusCode, 500);
        assert.match(result.body.error, /previous version exists/);
        assert.equal((await f.request('POST', f.user, candidate())).statusCode, 500);
        await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
        assert.equal(JSON.parse(await fs.readFile(f.hostFile)).revision, 3);
        assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
    });

    test('losing the first committed private store blocks reads and saves without accessing host or legacy files', async t => {
        for (const source of ['host', 'legacy']) {
            await t.test(source, async t => {
                const f = await fixture(t);
                const body = candidate(source === 'host' ? 7 : 0, 'Original');
                const settingsBytes = await f.settings(body.settings);
                const legacyFile = path.join(f.files, 'twitterlike-feed-main.json');
                const legacyBytes = JSON.stringify(body.feeds.main);
                await fs.writeFile(legacyFile, legacyBytes);
                const hostBytes = `\n${Buffer.from(JSON.stringify(body)).toString('base64')}\n`;
                if (source === 'host') await fs.writeFile(f.hostFile, hostBytes);
                const saved = await f.request('POST', f.user, { ...body, settings: { ...body.settings, tone: 'Committed' } });
                assert.equal(saved.statusCode, 200);
                assert.equal(saved.body.revision, body.revision + 1);
                const backup = await fs.readFile(path.join(f.directory, 'store.previous.json'));
                const { account: _account, ...baseline } = body;
                assert.equal(backup.toString(), `${JSON.stringify(baseline)}\n`);
                await fs.unlink(f.file);
                const restarted = await routes((await import(`../server/index.js?lost-first=${source}`)).init);
                const open = fs.open.bind(fs);
                const hostAccess = [];
                t.mock.method(fs, 'open', async (file, ...args) => {
                    if (file === path.join(f.root, 'settings.json') || file === f.files || path.dirname(String(file)) === f.files) hostAccess.push(file);
                    return open(file, ...args);
                });
                for (const [method, candidateBody, query] of [
                    ['GET', undefined, {}], ['GET', undefined, { revision: String(body.revision) }],
                    ['POST', body, {}], ['POST', saved.body, {}],
                ]) {
                    const result = await restarted(method, f.user, candidateBody, query);
                    assert.equal(result.statusCode, 500);
                    assert.match(result.body.error, /previous version exists/);
                    assert.equal(result.body.revision, undefined);
                    assert.equal(result.body.feeds, undefined);
                }
                assert.deepEqual(hostAccess, []);
                assert.deepEqual(await fs.readdir(f.directory), ['store.previous.json']);
                assert.deepEqual(await fs.readFile(path.join(f.directory, 'store.previous.json')), backup);
                assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
                assert.equal(await fs.readFile(path.join(f.root, 'settings.json'), 'utf8'), settingsBytes);
                assert.equal(await fs.readFile(legacyFile, 'utf8'), legacyBytes);
                if (source === 'host') assert.equal(await fs.readFile(f.hostFile, 'utf8'), hostBytes);
                assert.deepEqual((await fs.readdir(f.files)).sort(), [HOST_PLUGIN_MARKER, ...(source === 'host' ? [HOST_STORE_NAME] : []), 'twitterlike-feed-main.json'].sort());
            });
        }
    });

    test('POST rejects invalid JSON shapes, lossy rows, mismatched sessions and unsupported versions', async t => {
        const f = await fixture(t);
        const variants = [
            body => { body.format = 2; }, body => { body.revision = -1; }, body => { body.revision = 0.5; }, body => { body.revision = Number.MAX_SAFE_INTEGER + 1; },
            body => { body.settings.version = 3; }, body => { body.feeds.main.version = 2; }, body => { body.feeds.main.epoch = 3; },
            body => { delete body.feeds.main; }, body => { body.settings.sessions.main.id = 'other'; },
            body => { body.settings.sessions.main.feedPath = '/user/files/../settings.json'; },
            body => { body.feeds.main.posts[0].body = {}; }, body => { body.feeds.main.posts[0].createdAt = Infinity; },
            body => { body.feeds.main.posts[0].createdAt = new Date(); }, body => { body.feeds.main.posts[0].image = { url: 'javascript:alert(1)' }; },
            body => { body.feeds.main.posts.push(body.feeds.main.posts[0]); }, body => { body.feeds.main.posts[0].newerField = 'must not discard'; },
            body => { body.bad = undefined; }, body => { body.bad = 1n; }, body => { body.bad = body; }, body => { body.bad = new Map(); },
            body => { body.bad = [, 'sparse']; }, body => { body.bad = [, 'sparse']; body.bad.extra = 'not an index'; },
        ];
        for (const change of variants) {
            const body = candidate();
            change(body);
            assert.equal((await f.request('POST', f.user, body)).statusCode, 400, change.toString());
        }
        let accessed = false;
        const body = candidate();
        Object.defineProperty(body, 'bad', { enumerable: true, get() { accessed = true; return 'unsafe'; } });
        assert.equal((await f.request('POST', f.user, body)).statusCode, 400);
        assert.equal(accessed, false);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
    });

    test('size limits count UTF-8 bytes and reject oversized requests before saving', async t => {
        const f = await fixture(t);
        const body = candidate();
        body.feeds.main.padding = '\u2603'.repeat(7 * 1024 * 1024);
        assert.ok(JSON.stringify(body).length < 20 * 1024 * 1024);
        assert.equal((await f.request('POST', f.user, body)).statusCode, 413);
        delete body.feeds.main.padding;
        assert.equal((await f.request('POST', f.user, body, {}, { 'content-length': String(128 * 1024 * 1024 + 1) })).statusCode, 413);
        body.padding = 'x'.repeat(128 * 1024 * 1024);
        const result = await f.request('POST', f.user, body);
        assert.equal(result.statusCode, 413);
        assert.match(result.body.error, /128 MiB/);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
    });

    test('same-process concurrent writers serialize and the loser receives the current full envelope with 409', async t => {
        const f = await fixture(t);
        const results = await Promise.all([f.request('POST', f.user, candidate(0, 'First')), f.request('POST', f.user, candidate(0, 'Second'))]);
        assert.deepEqual(results.map(result => result.statusCode), [200, 409]);
        assert.equal(results[1].body.revision, 1);
        assert.equal(results[1].body.settings.tone, 'First');
        assert.equal(results[1].body.account, 'alice');
        assert.ok(results[1].body.feeds.main);
        const before = await fs.readFile(f.file);
        assert.equal((await f.request('POST', f.user, candidate())).statusCode, 409);
        assert.deepEqual(await fs.readFile(f.file), before);
        assert.deepEqual(await fs.readdir(f.directory), ['store.json', 'store.previous.json']);
    });

    test('optional row defaults cannot expand an accepted feed beyond the readable 20 MiB limit', async t => {
        const f = await fixture(t);
        const body = candidate();
        body.feeds.main.posts = Array.from({ length: 60000 }, (_, index) => ({ id: `p${index}`, authorKey: 'a', body: 'x'.repeat(260) }));
        assert.ok(Buffer.byteLength(JSON.stringify(body.feeds.main)) < 20 * 1024 * 1024);
        assert.ok(Buffer.byteLength(JSON.stringify(normalizeFeed(body.feeds.main))) > 20 * 1024 * 1024);
        assert.equal((await f.request('POST', f.user, body)).statusCode, 413);
        await assert.rejects(fs.stat(f.directory), { code: 'ENOENT' });
    });

    test('stale device-local selections do not block a valid store after the selected timeline was deleted', async t => {
        const f = await fixture(t);
        const body = candidate();
        body.settings.sessions = {};
        body.settings.activeSessionId = 'main';
        body.settings.activeSessionByPersona = { me: 'main' };
        body.feeds = {};
        const result = await f.request('POST', f.user, body);
        assert.equal(result.statusCode, 200);
        assert.deepEqual(result.body.feeds, {});
        assert.equal(result.body.settings.activeSessionId, '');
        assert.deepEqual(result.body.settings.activeSessionByPersona, {});
    });

    test('own constructor and __proto__ identities round-trip without prototype changes', async t => {
        const f = await fixture(t);
        const body = candidate();
        body.settings = normalizeSettings({ version: 2, sessions: Object.fromEntries(['constructor', '__proto__'].map(id => [id, { name: id, follows: { constructor: ['other'] } }])) });
        body.feeds = Object.fromEntries(['constructor', '__proto__'].map(id => [id, candidate().feeds.main]));
        assert.equal((await f.request('POST', f.user, body)).statusCode, 200);
        const result = await f.request('GET', f.user);
        assert.deepEqual(Object.keys(result.body.feeds), ['constructor', '__proto__']);
        assert.equal(Object.hasOwn(result.body.settings.sessions, '__proto__'), true);
        assert.equal(Object.getPrototypeOf(result.body.feeds), Object.prototype);
        assert.deepEqual(result.body.settings.sessions.__proto__.follows.constructor, ['other']);
    });

    test('users are isolated by their trusted roots and one user does not block another', async t => {
        const first = await fixture(t);
        const second = await fixture(t);
        second.user.profile.handle = '../../not-a-filesystem-path';
        let release;
        let started;
        const gate = new Promise(resolve => { release = resolve; });
        const waiting = new Promise(resolve => { started = resolve; });
        const rename = fs.rename.bind(fs);
        t.mock.method(fs, 'rename', async (source, destination) => {
            if (destination === first.file) { started(); await gate; }
            return rename(source, destination);
        });
        const pending = first.request('POST', first.user, candidate(0, 'First user'));
        await waiting;
        try {
            const result = await second.request('POST', second.user, { ...candidate(0, 'Second user'), account: second.user.profile.handle });
            assert.equal(result.statusCode, 200);
            assert.equal(result.body.account, second.user.profile.handle);
            assert.equal(JSON.parse(await fs.readFile(second.file, 'utf8')).settings.tone, 'Second user');
        } finally {
            release();
        }
        assert.equal((await pending).statusCode, 200);
        assert.equal((await first.request('GET', first.user)).body.settings.tone, 'First user');
        for (const f of [first, second]) {
            assert.deepEqual(await fs.readdir(f.files), [HOST_PLUGIN_MARKER]);
            assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
        }
    });

    test('the marker, migration baseline and first backup are synced under the lock before the candidate commits', async t => {
        const f = await fixture(t);
        const events = [];
        const open = fs.open.bind(fs);
        const rename = fs.rename.bind(fs);
        t.mock.method(fs, 'open', async (file, ...args) => {
            if (path.dirname(String(file)) === f.directory && String(file).endsWith('.tmp')) {
                assert.deepEqual(events.slice(0, 3), ['marker-file-sync', 'marker-rename', 'marker-directory-sync']);
            }
            const handle = await open(file, ...args);
            if ([f.files, f.directory].includes(file) || String(file).endsWith('.tmp')) {
                const sync = handle.sync.bind(handle);
                t.mock.method(handle, 'sync', async () => {
                    await sync();
                    const location = file === f.files || path.dirname(String(file)) === f.files ? 'marker' : 'private';
                    events.push(`${location}-${[f.files, f.directory].includes(file) ? 'directory' : 'file'}-sync`);
                });
            }
            return handle;
        });
        t.mock.method(fs, 'rename', async (source, destination) => {
            if (destination === f.marker) {
                assert.deepEqual(events, ['marker-file-sync']);
                assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'store.lock', 'owner.json'))).pid, process.pid);
                assert.equal(await fs.readFile(source, 'utf8'), markerBytes);
            }
            if (destination === f.file) {
                assert.deepEqual(events.slice(0, 3), ['marker-file-sync', 'marker-rename', 'marker-directory-sync']);
                assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
                assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'store.lock', 'owner.json'))).pid, process.pid);
            }
            await rename(source, destination);
            events.push(destination === f.marker ? 'marker-rename' : destination === f.file ? 'private-commit' : 'private-backup');
        });
        assert.equal((await f.request('GET', f.user)).statusCode, 200);
        assert.deepEqual(events, []);
        assert.equal((await f.request('POST', f.user, { ...candidate(), root: '/untrusted', files: '/untrusted' })).statusCode, 200);
        assert.deepEqual(events, [
            'marker-file-sync', 'marker-rename', 'marker-directory-sync',
            'private-file-sync', 'private-directory-sync', 'private-commit', 'private-directory-sync',
            'private-file-sync', 'private-file-sync', 'private-backup', 'private-directory-sync', 'private-commit', 'private-directory-sync',
        ]);
        assert.deepEqual(await fs.readdir(f.files), [HOST_PLUGIN_MARKER]);
    });

    test('marker failures block private writes and an already-visible unsynced marker is synced on retry', async t => {
        for (const failure of ['open', 'write', 'file-sync', 'rename', 'directory-sync']) {
            await t.test(failure, async t => {
                const f = await fixture(t);
                const original = `\n${JSON.stringify(candidate(6), null, 2)}\n`;
                await fs.writeFile(f.hostFile, original);
                const open = fs.open.bind(fs);
                const rename = fs.rename.bind(fs);
                let privateStarted = false;
                const fail = () => { throw Object.assign(new Error(`${f.root}/private secret EIO`), { code: 'EIO' }); };
                t.mock.method(fs, 'open', async (file, ...args) => {
                    if (file === f.files && failure === 'open') fail();
                    if (path.dirname(String(file)) === f.directory && String(file).endsWith('.tmp')) privateStarted = true;
                    const handle = await open(file, ...args);
                    if (path.dirname(String(file)) === f.files && String(file).endsWith('.tmp')) {
                        if (failure === 'write') t.mock.method(handle, 'writeFile', fail);
                        if (failure === 'file-sync') t.mock.method(handle, 'sync', fail);
                    }
                    if (file === f.files && failure === 'directory-sync') t.mock.method(handle, 'sync', fail);
                    return handle;
                });
                t.mock.method(fs, 'rename', async (source, destination) => {
                    if (destination === f.marker && failure === 'rename') fail();
                    return rename(source, destination);
                });
                const result = await f.request('POST', f.user, candidate(6, 'Must not save'));
                assert.equal(result.statusCode, 500);
                assert.doesNotMatch(JSON.stringify(result.body), /private secret|EIO/);
                assert.ok(!JSON.stringify(result.body).includes(f.root));
                assert.equal(privateStarted, false);
                assert.deepEqual(await fs.readdir(f.directory), []);
                assert.deepEqual((await fs.readdir(f.files)).sort(), (failure === 'directory-sync' ? [HOST_STORE_NAME, HOST_PLUGIN_MARKER] : [HOST_STORE_NAME]).sort());
                assert.equal(await fs.readFile(f.hostFile, 'utf8'), original);
                assert.equal((await f.request('GET', f.user)).body.revision, 6);
                t.mock.restoreAll();
                let synced = false;
                t.mock.method(fs, 'open', async (file, ...args) => {
                    const handle = await open(file, ...args);
                    if (file === f.files) {
                        const sync = handle.sync.bind(handle);
                        t.mock.method(handle, 'sync', async () => { await sync(); synced = true; });
                    }
                    return handle;
                });
                t.mock.method(fs, 'rename', async (source, destination) => {
                    if (destination === f.file) assert.equal(synced, true);
                    return rename(source, destination);
                });
                const saved = await f.request('POST', f.user, candidate(6, 'Retry'));
                assert.equal(saved.statusCode, 200);
                assert.equal(saved.body.revision, 7);
                assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
                assert.equal(await fs.readFile(f.hostFile, 'utf8'), original);
            });
        }
    });

    test('failed first saves retain the prior revision: baseline failures reimport, candidate failures keep the private baseline', async t => {
        for (const source of ['host', 'legacy']) {
            for (const [stage, failure] of ['baseline', 'candidate'].flatMap(stage => ['write', 'file-sync', 'rename', 'directory-sync'].map(failure => [stage, failure]))) {
                await t.test(`${source}: ${stage} ${failure}`, async t => {
                    const f = await fixture(t);
                    const body = candidate(source === 'host' ? 8 : 0, 'Original');
                    const originalFile = source === 'host' ? f.hostFile : path.join(f.files, 'twitterlike-feed-main.json');
                    const bytes = source === 'host' ? Buffer.from(JSON.stringify(body)).toString('base64') : JSON.stringify(body.feeds.main);
                    await fs.writeFile(originalFile, bytes);
                    const settingsBytes = source === 'legacy' ? await f.settings(body.settings) : null;
                    const open = fs.open.bind(fs);
                    const rename = fs.rename.bind(fs);
                    let saving = 0;
                    let baselineBytes;
                    let checkingPrivate = false;
                    const hostReads = [];
                    t.mock.method(fs, 'open', async (file, ...args) => {
                        if (checkingPrivate && (file === path.join(f.root, 'settings.json') || path.dirname(String(file)) === f.files)) hostReads.push(file);
                        if (file === f.directory) {
                            saving += 1;
                            if (saving === 2) baselineBytes = await fs.readFile(f.file);
                        }
                        const handle = await open(file, ...args);
                        if (saving !== (stage === 'baseline' ? 1 : 2)) return handle;
                        if (path.dirname(String(file)) === f.directory && String(file).endsWith('.tmp')) {
                            if (failure === 'write') t.mock.method(handle, 'writeFile', async () => { throw new Error('write failed'); });
                            if (failure === 'file-sync') t.mock.method(handle, 'sync', async () => { throw new Error('file sync failed'); });
                        }
                        if (failure === 'directory-sync' && file === f.directory) {
                            const sync = handle.sync.bind(handle);
                            let calls = 0;
                            t.mock.method(handle, 'sync', async () => { if (++calls === 2) throw new Error('sync failed'); await sync(); });
                        }
                        return handle;
                    });
                    t.mock.method(fs, 'rename', async (pending, destination) => {
                        if (saving === (stage === 'baseline' ? 1 : 2) && failure === 'rename' && destination === f.file) throw new Error('rename failed');
                        return rename(pending, destination);
                    });
                    assert.equal((await f.request('POST', f.user, { ...body, settings: { ...body.settings, tone: 'Unsaved' } })).statusCode, 500);
                    assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
                    if (stage === 'baseline') {
                        assert.deepEqual(await fs.readdir(f.directory), []);
                    } else {
                        assert.deepEqual(await fs.readFile(f.file), baselineBytes);
                        const { account: _account, ...baseline } = body;
                        assert.equal(baselineBytes.toString(), `${JSON.stringify(baseline)}\n`);
                        const hasBackup = ['rename', 'directory-sync'].includes(failure);
                        assert.deepEqual(await fs.readdir(f.directory), hasBackup ? ['store.json', 'store.previous.json'] : ['store.json']);
                        if (hasBackup) assert.deepEqual(await fs.readFile(path.join(f.directory, 'store.previous.json')), baselineBytes);
                    }
                    assert.equal(await fs.readFile(originalFile, 'utf8'), bytes);
                    checkingPrivate = stage === 'candidate';
                    const current = await f.request('GET', f.user);
                    assert.equal(current.statusCode, 200);
                    assert.equal(current.body.revision, body.revision);
                    assert.equal(current.body.settings.tone, 'Original');
                    assert.deepEqual(current.body.feeds, body.feeds);
                    assert.deepEqual(hostReads, []);
                    t.mock.restoreAll();
                    const retried = await f.request('POST', f.user, current.body);
                    assert.equal(retried.statusCode, 200);
                    assert.equal(retried.body.revision, body.revision + 1);
                    assert.equal(await fs.readFile(f.marker, 'utf8'), markerBytes);
                    assert.equal(await fs.readFile(originalFile, 'utf8'), bytes);
                    if (settingsBytes !== null) assert.equal(await fs.readFile(path.join(f.root, 'settings.json'), 'utf8'), settingsBytes);
                    const { account: _account, warnings: _warnings, ...baseline } = current.body;
                    assert.equal(await fs.readFile(path.join(f.directory, 'store.previous.json'), 'utf8'), `${JSON.stringify(baseline)}\n`);
                });
            }
        }
    });

    test('successful replacement retains exact previous bytes, including original whitespace', async t => {
        const f = await fixture(t);
        await fs.mkdir(f.directory);
        const original = `\n${JSON.stringify(candidate(3, 'Previous'), null, 4)}\n\n`;
        await fs.writeFile(f.file, original);
        assert.equal((await f.request('POST', f.user, candidate(3, 'Next'))).statusCode, 200);
        assert.equal(await fs.readFile(path.join(f.directory, 'store.previous.json'), 'utf8'), original);
        const next = await fs.readFile(f.file);
        assert.equal(JSON.parse(next).revision, 4);
        assert.equal((await f.request('POST', f.user, candidate(4, 'Again'))).statusCode, 200);
        assert.deepEqual(await fs.readFile(path.join(f.directory, 'store.previous.json')), next);
        assert.deepEqual((await fs.readdir(f.directory)).sort(), ['store.json', 'store.previous.json']);
    });

    test('failed writes and renames keep the previous store and clean temporary files and locks', async t => {
        for (const failure of ['write', 'rename', 'directory-sync']) {
            await t.test(failure, async t => {
                const f = await fixture(t);
                assert.equal((await f.request('POST', f.user, candidate())).statusCode, 200);
                const previous = await fs.readFile(f.file);
                const open = fs.open.bind(fs);
                const rename = fs.rename.bind(fs);
                if (failure === 'rename') {
                    t.mock.method(fs, 'rename', async (source, destination) => {
                        if (destination === f.file) throw Object.assign(new Error(`${f.root}/secret EIO`), { code: 'EIO' });
                        return rename(source, destination);
                    });
                } else {
                    t.mock.method(fs, 'open', async (file, ...args) => {
                        const handle = await open(file, ...args);
                        if (failure === 'write' && path.dirname(String(file)) === f.directory && String(file).endsWith('.tmp')) {
                            t.mock.method(handle, 'writeFile', async () => { throw Object.assign(new Error('private secret ENOSPC'), { code: 'ENOSPC' }); });
                        }
                        if (failure === 'directory-sync' && file === f.directory) {
                            const sync = handle.sync.bind(handle);
                            let calls = 0;
                            t.mock.method(handle, 'sync', async () => { if (++calls === 2) throw new Error('sync failed'); await sync(); });
                        }
                        return handle;
                    });
                }
                const result = await f.request('POST', f.user, candidate(1, 'Must not replace'));
                assert.equal(result.statusCode, 500);
                assert.ok(!JSON.stringify(result.body).includes(f.root));
                assert.doesNotMatch(JSON.stringify(result.body), /private secret|ENOSPC|EIO/);
                assert.deepEqual(await fs.readFile(f.file), previous);
                assert.ok((await fs.readdir(f.directory)).every(name => ['store.json', 'store.previous.json'].includes(name)));
                t.mock.restoreAll();
                assert.equal((await f.request('POST', f.user, candidate(1, 'Retry'))).statusCode, 200);
            });
        }
    });

    test('independent Node processes really contend on the mkdir lock and then enforce revision 409', async t => {
        const f = await fixture(t);
        const first = await worker(f);
        const second = await worker(f);
        assert.notEqual(first.pid, second.pid);
        const locked = waitMessage(first, 'locked');
        const pending = workerRequest(first, f.user, candidate(0, 'Process one'), true);
        await locked;
        const owner = JSON.parse(await fs.readFile(path.join(f.directory, 'store.lock', 'owner.json'), 'utf8'));
        assert.equal(owner.pid, first.pid);
        assert.equal(typeof owner.hostname, 'string');
        assert.ok(Number.isFinite(Date.parse(owner.startedAt)));
        assert.equal((await workerRequest(second, f.user, candidate(0, 'Process two'))).statusCode, 423);
        assert.equal((await f.request('GET', f.user)).body.revision, 0, 'read sees only the last complete revision');
        first.send({ type: 'release' });
        assert.equal((await pending).statusCode, 200);
        const stale = await workerRequest(second, f.user, candidate(0, 'Process two'));
        assert.equal(stale.statusCode, 409);
        assert.equal(stale.body.settings.tone, 'Process one');
        assert.equal((await workerRequest(second, f.user, candidate(1, 'Process two'))).statusCode, 200);
        assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).revision, 2);
        assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'store.previous.json'), 'utf8')).settings.tone, 'Process one');
    });

    test('a crashed independent writer leaves a visible lock that is never stolen', async t => {
        const f = await fixture(t);
        assert.equal((await f.request('POST', f.user, candidate())).statusCode, 200);
        const original = await fs.readFile(f.file);
        const child = await worker(f);
        const locked = waitMessage(child, 'locked');
        child.send({ type: 'request', user: f.user, body: candidate(1, 'Interrupted'), hold: true });
        await locked;
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
        const result = await f.request('POST', f.user, candidate(1, 'Must wait'));
        assert.equal(result.statusCode, 423);
        assert.match(result.body.error, /administrator.*lock/);
        assert.equal(JSON.parse(await fs.readFile(path.join(f.directory, 'store.lock', 'owner.json'), 'utf8')).pid, child.pid);
        assert.deepEqual(await fs.readFile(f.file), original);
        assert.equal((await f.request('GET', f.user)).body.revision, 1);
    });
}
