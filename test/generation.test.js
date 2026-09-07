import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';

import {
    applyCarryover,
    ensureActiveSession,
    flushFeed,
    generatePersonaProfile,
    generatePostImage,
    getSession,
    getSettings,
    initializeStorage,
    regenerateAllProfiles,
    regenerateProfile,
    runRefresh,
    saveFeedDebounced,
    updateSession,
    updateSettings,
} from '../src/api.js';
import { SETTINGS_KEY } from '../src/core.js';
import { memoryIndexedDB, memoryDrafts, storeFixture, storeServer } from './storage-fixtures.js';

let current;
let uploads;
let server;
let nextId = 0;
globalThis.SillyTavern = { getContext: () => current };

const emptyFeed = () => ({ version: 1, posts: [], interactions: [] });
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
const PROFILES = JSON.stringify({ profiles: [
    { entityId: 'ada.png', name: 'Ada', handle: 'proof_by_tea', bio: 'qed', location: 'the board' },
    { entityId: 'bo.png', name: 'Bo', handle: 'late_again', bio: 'on my way', location: 'the van' },
    { entityId: 'me.png', name: 'Me', handle: 'me_here', bio: 'hello', location: 'home' },
] });
const recentFeed = () => ({
    version: 1,
    posts: [{ id: 'p1', authorKey: 'character:ada.png', body: 'recent post', createdAt: Date.now(), authorSnapshot: { name: 'Ada' } }],
    interactions: [],
});

test.beforeEach(async () => {
    uploads = [];
    globalThis.indexedDB = memoryIndexedDB();
    globalThis.localStorage = memoryDrafts();
    current = {
        calls: [],
        characters: [
            { avatar: 'ada.png', name: 'Ada', data: { description: 'a mathematician' } },
            { avatar: 'bo.png', name: 'Bo', data: { description: 'a courier' } },
        ],
        characterId: 0,
        groups: [],
        groupId: null,
        name1: 'Me',
        userAvatar: 'me.png',
        powerUserSettings: { personas: { 'me.png': 'Me' }, persona_descriptions: { 'me.png': { description: 'a person' } } },
        extensionSettings: { [SETTINGS_KEY]: {
            invited: ['ada.png', 'bo.png'],
            profiles: { 'character:ada.png': { handle: 'ada' }, 'character:bo.png': { handle: 'bo' } },
        } },
        uuidv4: () => `generation-${++nextId}`,
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        saveSettingsDebounced() { current.calls.push(['saveSettings']); },
        setExtensionPrompt(...args) { current.calls.push(['prompt', ...args]); },
        async generateRaw(options) { current.calls.push(['generateRaw', options]); return PROFILES; },
        async getTokenCountAsync() { return 100; },
        async executeSlashCommandsWithOptions(command, options) {
            current.calls.push(['slash', command, options]);
            return { pipe: '/user/images/picture.png' };
        },
    };
    server = storeServer(storeFixture(current.extensionSettings[SETTINGS_KEY]));
    globalThis.fetch = async (url, init = {}) => {
        const parsed = new URL(url, 'http://fixture.invalid');
        assert.equal(parsed.pathname, '/api/plugins/hopper/store', `unexpected request: ${url}`);
        assert.ok(['GET', 'POST'].includes(init.method));
        const body = init.body ? JSON.parse(init.body) : undefined;
        if (init.method === 'POST') uploads.push(body);
        const revision = parsed.searchParams.get('revision');
        const value = await server.request(init.method, body, revision === null ? undefined : Number(revision));
        return { ok: !value.conflict, status: value.conflict ? 409 : 200, text: async () => JSON.stringify(value) };
    };
    await initializeStorage();
});
test.afterEach(async () => { server.before = null; await flushFeed(); });

const profileRequests = [
    ['initial profiles', (sessionId, signal) => runRefresh({ sessionId, signal, feed: emptyFeed() })],
    ['one profile', (sessionId, signal) => regenerateProfile('character:ada.png', sessionId, { signal })],
    ['all profiles', (sessionId, signal) => regenerateAllProfiles(sessionId, { signal })],
    ['persona profile', (sessionId, signal) => generatePersonaProfile(sessionId, { signal })],
];
for (const profileId of ['', 'selected']) {
    for (const [name, request] of profileRequests) {
        test(`${name}: an ignored ${profileId ? 'profile' : 'fallback'} cancellation cannot save a late result`, async () => {
            const session = ensureActiveSession();
            updateSettings({ profileId, profiles: {} });
            const started = deferred();
            const finish = deferred();
            const provider = async () => { started.resolve(); await finish.promise; return PROFILES; };
            current.generateRaw = provider;
            current.ConnectionManagerRequestService = { getSupportedProfiles: () => [{ id: 'selected' }], sendRequest: provider };
            const controller = new AbortController();
            const before = structuredClone(getSettings());
            const pending = request(session.id, controller.signal);
            await started.promise;
            const saved = current.calls.length;
            controller.abort();
            finish.resolve();
            await assert.rejects(pending, { name: 'AbortError' });
            await flushFeed();
            assert.deepEqual(getSettings(), before);
            assert.equal(current.calls.length, saved);
            assert.equal(uploads.filter(store =>
                !isDeepStrictEqual(store.settings.profiles, before.profiles)
                || !isDeepStrictEqual(store.settings.sessions[session.id].personaProfile, before.sessions[session.id].personaProfile)
                || Object.values(store.feeds).some(feed => feed.posts.length || feed.interactions.length)).length, 0);
        });
    }
}

test('pre-aborted profile and refresh calls do not create a session or call the host', async () => {
    const before = getSettings();
    const requests = server.calls.length;
    const signal = AbortSignal.abort();
    for (const [, request] of profileRequests) {
        await assert.rejects(request(undefined, signal), { name: 'AbortError' });
    }
    await assert.rejects(generatePostImage('a cat', signal), { name: 'AbortError' });
    assert.deepEqual(current.calls, []);
    assert.deepEqual(getSettings(), before);
    assert.equal(server.calls.length, requests);
    assert.equal(uploads.length, 0);
});

test('overlapping fallback requests keep their own budgets and restore the original host budget', async (t) => {
    const session = ensureActiveSession();
    const gates = [deferred(), deferred()];
    const started = [deferred(), deferred()];
    t.after(() => gates.forEach(gate => gate.resolve()));
    let responseLength = 4096;
    let savedLength = -1;
    let calls = 0;
    const sent = [];
    current.generateRaw = async options => {
        const index = calls++;
        savedLength = responseLength;
        responseLength = options.responseLength;
        started[index].resolve();
        await gates[index].promise;
        sent.push(responseLength);
        if (savedLength !== -1) {
            responseLength = savedLength;
            savedLength = -1;
        }
        return PROFILES;
    };
    updateSettings({ maxTokens: 700 });
    const first = generatePersonaProfile(session.id);
    await started[0].promise;
    updateSettings({ maxTokens: 900 });
    const second = generatePersonaProfile(session.id);
    await tick();
    assert.equal(calls, 1);
    gates[0].resolve();
    await first;
    await started[1].promise;
    gates[1].resolve();
    await second;
    assert.deepEqual(sent, [700, 900]);
    assert.equal(responseLength, 4096);
});

test('aborting a queued fallback skips its host call and leaves the queue usable', async () => {
    const session = ensureActiveSession();
    const started = deferred();
    const finish = deferred();
    let calls = 0;
    current.generateRaw = async () => { calls += 1; started.resolve(); await finish.promise; return PROFILES; };
    const first = generatePersonaProfile(session.id);
    await started.promise;
    const controller = new AbortController();
    const queued = generatePersonaProfile(session.id, { signal: controller.signal });
    await tick();
    controller.abort();
    finish.resolve();
    await first;
    await assert.rejects(queued, { name: 'AbortError' });
    assert.equal(calls, 1);
    await generatePersonaProfile(session.id);
    assert.equal(calls, 2);
});

test('profile edits during account loading survive a regenerate-all result', async () => {
    const session = ensureActiveSession();
    const characters = current.characters;
    const started = deferred();
    const finish = deferred();
    current.characters = [];
    current.getCharacters = async () => { started.resolve(); await finish.promise; current.characters = characters; };
    const pending = regenerateAllProfiles(session.id);
    await started.promise;
    updateSettings({ profiles: { ...getSettings().profiles, 'character:ada.png': { handle: 'hand_ada', bio: 'my edit' } } });
    finish.resolve();
    assert.equal(await pending, 1);
    assert.equal(getSettings().profiles['character:ada.png'].handle, 'hand_ada');
    assert.equal(getSettings().profiles['character:bo.png'].handle, 'late_again');
});

test('initial profile generation keeps manual target edits and reports only profiles actually written', async () => {
    const session = ensureActiveSession();
    updateSettings({ profiles: {} });
    const started = deferred();
    const finish = deferred();
    current.generateRaw = async ({ prompt }) => {
        if (prompt.includes('# Characters Needing Profiles')) {
            started.resolve();
            await finish.promise;
            return PROFILES;
        }
        assert.match(prompt, /hand_ada/);
        return JSON.stringify({ posts: [], interactions: [] });
    };
    const pending = runRefresh({ sessionId: session.id, feed: emptyFeed() });
    await started.promise;
    updateSettings({ profiles: { 'character:ada.png': { handle: 'hand_ada', bio: 'my edit' } } });
    finish.resolve();
    const result = await pending;
    assert.equal(result.profilesWritten, 1);
    assert.equal(getSettings().profiles['character:ada.png'].bio, 'my edit');
});

for (const persona of [false, true]) {
    test(`a late ${persona ? 'persona' : 'character'} profile cannot replace a newer manual edit`, async () => {
        const session = ensureActiveSession();
        const started = deferred();
        const finish = deferred();
        current.generateRaw = async () => { started.resolve(); await finish.promise; return PROFILES; };
        const pending = persona ? generatePersonaProfile(session.id) : regenerateProfile('character:ada.png', session.id);
        await started.promise;
        if (persona) {
            updateSession(session.id, { personaProfile: { handle: 'hand_me' } });
        } else {
            updateSettings({ profiles: { ...getSettings().profiles, 'character:ada.png': { handle: 'hand_ada' } } });
        }
        const before = structuredClone(getSettings());
        finish.resolve();
        await assert.rejects(pending, /changed.*Your edits were kept/);
        assert.deepEqual(getSettings(), before);
    });
}

test('carryover disabled during token counting cannot install the old prompt', async () => {
    const session = ensureActiveSession();
    updateSettings({ carry: { enabled: true } });
    const started = deferred();
    const finish = deferred();
    let counts = 0;
    current.getTokenCountAsync = async () => { counts += 1; started.resolve(); await finish.promise; return 2000; };
    const pending = applyCarryover(recentFeed(), session.id);
    await started.promise;
    updateSettings({ carry: { enabled: false } });
    finish.resolve();
    assert.equal(await pending, '');
    assert.equal(counts, 1);
    assert.ok(current.calls.filter(([name]) => name === 'prompt').every(call => call[2] === ''));
});

test('changed carryover limits invalidate a pending build without clearing a newer prompt', async () => {
    const session = ensureActiveSession();
    updateSettings({ carry: { enabled: true, hours: 48, items: 8, depth: 1 } });
    const started = deferred();
    const finish = deferred();
    current.getTokenCountAsync = async () => { started.resolve(); await finish.promise; return 100; };
    const old = applyCarryover(recentFeed(), session.id);
    await started.promise;
    updateSettings({ carry: { enabled: true, hours: 1, items: 1, depth: 3 } });
    current.getTokenCountAsync = async () => 100;
    const feed = recentFeed();
    feed.posts[0].body = 'newer text';
    await applyCarryover(feed, session.id);
    finish.resolve();
    assert.equal(await old, '');
    const prompts = current.calls.filter(([name]) => name === 'prompt');
    assert.equal(prompts.length, 1);
    assert.match(prompts[0][2], /newer text/);
    assert.equal(prompts[0][4], 3);
});

test('image cancellation reaches only its own slash request, including a late listener', async () => {
    const finish = deferred();
    const cancelled = [];
    current.executeSlashCommandsWithOptions = async (command, { abortController }) => {
        const index = cancelled.push(false) - 1;
        await finish.promise;
        abortController.addEventListener('abort', () => { cancelled[index] = true; });
        return { pipe: '/user/images/picture.png' };
    };
    const controller = new AbortController();
    const first = generatePostImage('first image', controller.signal);
    const second = generatePostImage('other image', new AbortController().signal);
    controller.abort();
    finish.resolve();
    await assert.rejects(first, { name: 'AbortError' });
    assert.equal(await second, '/user/images/picture.png');
    assert.deepEqual(cancelled, [true, false]);
});

test('Quick Image Gen cancellation reports its limitation and discards the late image without a global cancel', async () => {
    current.SlashCommandParser = { commands: { qig: { namedArgumentList: [{ name: 'quiet' }] } } };
    const finish = deferred();
    const commands = [];
    current.executeSlashCommandsWithOptions = async command => { commands.push(command); await finish.promise; return { pipe: '/user/images/late.png' }; };
    const controller = new AbortController();
    const progress = [];
    const pending = generatePostImage('a cat', controller.signal, text => progress.push(text));
    controller.abort();
    assert.match(progress.at(-1), /cannot cancel.*discarded/);
    finish.resolve();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(commands.length, 1);
    assert.match(commands[0], /^\/qig quiet=true mode=direct /);
});

for (const pause of ['image', 'upload']) {
    test(`reactions to a post deleted during ${pause} work are absent from results, memory and the saved feed`, { timeout: 2000 }, async (t) => {
        const session = ensureActiveSession();
        updateSettings({ images: { enabled: true, perRefresh: 1 } });
        const feed = recentFeed();
        feed.posts[0].authorKey = 'persona:me.png';
        saveFeedDebounced(feed, 60_000, session.id);
        await flushFeed();
        current.generateRaw = async () => JSON.stringify({
            posts: [{ authorHandle: 'ada', content: 'new post', imagePrompt: 'a cat' }],
            interactions: [{ actorHandle: 'bo', type: 'reply', targetPostId: 'p1', content: 'late reply' }],
        });
        const started = deferred();
        const finish = deferred();
        t.after(finish.resolve);
        if (pause === 'image') {
            current.executeSlashCommandsWithOptions = async () => { started.resolve(); await finish.promise; return { pipe: '/user/images/cat.png' }; };
        } else {
            server.before = async (method, body) => {
                if (method === 'POST' && body.feeds[session.id].posts.some(post => post.body === 'new post')) {
                    started.resolve();
                    await finish.promise;
                }
            };
        }
        const pending = runRefresh({ sessionId: session.id, feed });
        await Promise.race([started.promise, pending.then(() => assert.fail(`refresh did not pause during ${pause}`))]);
        feed.posts = [];
        feed.interactions = [];
        saveFeedDebounced(feed, 60_000, session.id);
        finish.resolve();
        const result = await pending;
        await flushFeed(session.id);
        assert.equal(result.posts.length, 1);
        assert.deepEqual({
            resultInteractions: result.interactions,
            memoryInteractions: feed.interactions,
            savedInteractions: uploads.at(-1).feeds[session.id].interactions,
            savedPosts: uploads.at(-1).feeds[session.id].posts.length,
            targetChangedWarning: result.warnings.some(warning => /target changed/.test(warning)),
        }, {
            resultInteractions: [], memoryInteractions: [], savedInteractions: [], savedPosts: 1, targetChangedWarning: true,
        });
    });
}

test('a valid manual like made during upload survives alongside the generated post', { timeout: 2000 }, async (t) => {
    const session = ensureActiveSession();
    const feed = recentFeed();
    saveFeedDebounced(feed, 60_000, session.id);
    await flushFeed();
    current.generateRaw = async () => JSON.stringify({ posts: [{ authorHandle: 'bo', content: 'new post' }], interactions: [] });
    const started = deferred();
    const finish = deferred();
    t.after(finish.resolve);
    server.before = async (method, body) => {
        if (method === 'POST' && body.feeds[session.id].posts.some(post => post.body === 'new post')) {
            started.resolve();
            await finish.promise;
        }
    };
    const pending = runRefresh({ sessionId: session.id, feed });
    await Promise.race([started.promise, pending.then(() => assert.fail('refresh did not pause during upload'))]);
    feed.interactions.push({ id: 'manual-like', postId: 'p1', type: 'like', actorKey: 'persona:me.png', createdAt: Date.now() });
    saveFeedDebounced(feed, 60_000, session.id);
    finish.resolve();
    const result = await pending;
    await flushFeed(session.id);
    assert.equal(result.posts.length, 1);
    assert.equal(feed.posts.length, 2);
    assert.ok(feed.interactions.some(item => item.id === 'manual-like'));
    assert.ok(uploads.at(-1).feeds[session.id].interactions.some(item => item.id === 'manual-like'));
    assert.equal(uploads.at(-1).feeds[session.id].posts.length, 2);
});

test('a stopped parallel refresh settles ignored requests and keeps the timestamp for already committed work', { timeout: 2000 }, async (t) => {
    const session = ensureActiveSession();
    updateSettings({ profileId: 'selected', incremental: true, concurrency: 2, quotas: { posts: 2, replies: 0, reposts: 0, likes: 0 } });
    const finish = deferred();
    t.after(finish.resolve);
    const committed = deferred();
    const controller = new AbortController();
    let calls = 0;
    current.ConnectionManagerRequestService = {
        getSupportedProfiles: () => [{ id: 'selected' }],
        async sendRequest(_id, messages) {
            const index = ++calls;
            if (index === 2) await finish.promise;
            const authorHandle = /as @(\w+) only/.exec(messages.map(message => message.content).join('\n'))[1];
            return JSON.stringify({ posts: [{ authorHandle, content: `post ${index}` }] });
        },
    };
    const feed = emptyFeed();
    let settled = false;
    const pending = runRefresh({ sessionId: session.id, feed, signal: controller.signal, onPartial: () => { controller.abort(); committed.resolve(); } });
    pending.then(() => { settled = true; }, () => { settled = true; });
    await committed.promise;
    await tick();
    assert.equal(calls, 2);
    assert.equal(settled, false);
    finish.resolve();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(feed.posts.length, 1);
    assert.ok(getSession(session.id).lastRefreshAt > 0);
});
