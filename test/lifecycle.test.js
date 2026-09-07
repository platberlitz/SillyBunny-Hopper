import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import * as core from '../src/core.js';
import { createStorageClient } from '../src/storage-client.js';
import { createStorageTransport } from '../src/storage-transport.js';
import { memoryDrafts, memoryRecovery, storeFixture, storeServer } from './storage-fixtures.js';

// Run the actual modules with in-memory storage and only the DOM surface used by teardown.
const sources = await Promise.all(['src/api.js', 'src/ui.js', 'index.js'].map(async file => {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    const exports = [...source.matchAll(/^export (?:async )?function (\w+)/gm)].map(match => match[1]);
    return source.replace(/import \{([\s\S]*?)\} from ['"](.+?)['"];?/g, (_, names, path) =>
        `const {${names}} = modules[${JSON.stringify(path.split('/').at(-1))}];`)
        .replace("import * as api from './api.js';", "const api = modules['api.js'];")
        .replace(/^export /gm, '')
        + `\nglobalThis.exports = { ${exports.join(', ')}${file === 'src/ui.js' ? ', state' : ''} };`;
}));

const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function fixture(t, { enabled = false, bootstrapEnabled = enabled, initialGate, invalid = false } = {}) {
    const shared = storeFixture({
        carry: { enabled }, activeSessionId: 'shared', activeSessionByPersona: { 'me.png': 'shared' },
        sessions: { shared: { id: 'shared', personaId: 'me.png', invited: ['ada.png'] } },
        profiles: { 'character:ada.png': { handle: 'ada' } },
    });
    shared.feeds.shared.posts.push({
        id: 'post', authorKey: 'character:ada.png', body: 'shared timeline text',
        createdAt: Date.now(), authorSnapshot: { name: 'Ada' },
    });
    const server = storeServer(shared);
    server.before = method => method === 'GET' ? initialGate?.promise : undefined;
    if (invalid) server.value.format = 999;
    const calls = [];
    const prompts = [];
    const errors = [];
    const listeners = new Map();
    const classes = new Set();
    const hooks = {};
    const context = {
        extensionSettings: { [core.SETTINGS_KEY]: { carry: { enabled: bootstrapEnabled } } },
        userAvatar: 'me.png', name1: 'Me', chatId: 'chat-a', characterId: 0, groupId: null,
        characters: [{ avatar: 'ada.png', name: 'Ada' }], groups: [],
        powerUserSettings: { personas: { 'me.png': 'Me', 'other.png': 'Other' } },
        eventTypes: Object.fromEntries(['APP_READY', 'CHAT_CHANGED', 'PERSONA_CHANGED', 'PERSONA_UPDATED', 'GENERATION_AFTER_COMMANDS'].map(name => [name, name])),
        eventSource: {
            on(name, fn) { const handlers = listeners.get(name) ?? new Set(); handlers.add(fn); listeners.set(name, handlers); },
            removeListener(name, fn) { listeners.get(name)?.delete(fn); },
        },
        getRequestHeaders: () => ({}), uuidv4: () => 'new-session',
        setExtensionPrompt(_key, text) { prompts.push(text); },
        getTokenCountAsync: async () => 100,
    };
    const modules = {
        'core.js': core,
        'storage-transport.js': { createStorageTransport },
        'storage-client.js': { createStorageClient: options => createStorageClient({
            ...options, recovery: memoryRecovery(), drafts: () => drafts,
        }) },
    };
    const drafts = memoryDrafts();
    const environment = {
        modules, JSON, structuredClone, AbortController, AbortSignal, DOMException, setTimeout, clearTimeout, clearInterval,
        console: { error: (...args) => errors.push(args), warn: (...args) => errors.push(args) },
        SillyTavern: { getContext: () => ({ ...context }) },
        document: {
            body: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
            getElementById: id => id === 'send_form' ? {} : null,
            addEventListener() {}, removeEventListener() {},
        },
        window: { addEventListener() {}, removeEventListener() {} },
        fetch: async (url, options) => {
            const parsed = new URL(url, 'http://synthetic.invalid');
            assert.equal(parsed.pathname, '/api/plugins/hopper/store', 'no host or external requests');
            const revision = parsed.searchParams.get('revision');
            const value = await server.request(options.method, options.body ? JSON.parse(options.body) : undefined,
                revision === null ? undefined : Number(revision));
            return { ok: true, status: 200, text: async () => JSON.stringify(value) };
        },
    };
    const load = source => {
        const sandbox = { ...environment };
        runInNewContext(source, sandbox);
        return sandbox.exports;
    };
    const realApi = load(sources[0]);
    const api = modules['api.js'] = { ...realApi };
    for (const name of ['initializeStorage', 'ensureActiveSession', 'flushFeed', 'loadFeed', 'applyCarryover']) {
        api[name] = (...args) => {
            calls.push(name);
            return hooks[name] ? hooks[name](...args) : realApi[name](...args);
        };
    }
    const ui = modules['ui.js'] = load(sources[1]);
    const lifecycle = load(sources[2]);
    const emit = async name => {
        for (const fn of [...(listeners.get(name) ?? [])]) await fn();
    };
    t.after(async () => {
        initialGate?.resolve();
        server.before = null;
        await lifecycle.disable()?.catch(() => {});
        await tick();
        await realApi.flushFeed().catch(() => {});
    });
    return { api, realApi, ui, lifecycle, context, calls, prompts, errors, listeners, classes, hooks, server, emit,
        async ready() { await realApi.initializeStorage(); await tick(); },
        open() { ui.state.body = { contains: () => false, remove() {} }; },
    };
}

test('startup loads shared opt-in settings and the shared feed, not bootstrap defaults', async t => {
    const gate = deferred();
    const f = fixture(t, { enabled: true, bootstrapEnabled: false, initialGate: gate });
    assert.deepEqual(f.calls, ['initializeStorage']);
    assert.equal(f.api.getSettings().carry.enabled, false);
    gate.resolve();
    await f.ready();
    assert.equal(f.api.getSettings().activeSessionId, 'shared');
    assert.match(f.prompts.at(-1), /shared timeline text/);
    assert.equal(f.server.calls.filter(call => call.method === 'GET').length, 1);
});

test('disabled generation does no session, feed or additional storage work, even before startup finishes', async t => {
    const gate = deferred();
    const f = fixture(t, { initialGate: gate });
    for (const pending of [true, false]) {
        if (!pending) { gate.resolve(); await f.ready(); }
        const before = f.server.calls.length;
        f.calls.length = 0;
        await f.emit('GENERATION_AFTER_COMMANDS');
        assert.deepEqual(f.calls, []);
        assert.equal(f.server.calls.length, before);
        assert.equal(f.prompts.at(-1), '');
    }
});

test('enabled pre-generation waits for valid shared initialisation and the complete prompt', async t => {
    const gate = deferred();
    const tokens = deferred();
    const counting = deferred();
    const f = fixture(t, { enabled: true, initialGate: gate });
    f.context.getTokenCountAsync = async () => { counting.resolve(); await tokens.promise; return 100; };
    t.after(tokens.resolve);
    let settled = false;
    const generation = f.emit('GENERATION_AFTER_COMMANDS').then(() => { settled = true; });
    await tick();
    assert.equal(settled, false);
    assert.equal(f.calls.includes('ensureActiveSession'), false);
    gate.resolve();
    await counting.promise;
    await tick();
    assert.equal(settled, false, 'the host must not generate before carryover finishes');
    tokens.resolve();
    await generation;
    assert.match(f.prompts.at(-1), /shared timeline text/);
});

test('invalid initial storage never creates a session or loads a feed for generation', async t => {
    const f = fixture(t, { enabled: true, invalid: true });
    await f.emit('GENERATION_AFTER_COMMANDS');
    await tick();
    assert.equal(f.calls.includes('ensureActiveSession'), false);
    assert.equal(f.calls.includes('loadFeed'), false);
    assert.equal(f.prompts.some(Boolean), false);
    assert.ok(f.errors.length);
});

test('disable removes listeners and UI immediately but rejects a failed final save', async t => {
    const f = fixture(t);
    await f.ready();
    f.open();
    const gate = deferred();
    const failure = new Error('synthetic save failure');
    f.hooks.flushFeed = () => gate.promise;
    f.calls.length = 0;
    const stopped = f.lifecycle.disable();
    assert.equal(f.ui.state.body, null);
    assert.equal(f.classes.size, 0);
    assert.ok([...f.listeners.values()].every(handlers => handlers.size === 0));
    assert.equal(f.prompts.at(-1), '');
    assert.equal(stopped, f.ui.closeFeed(), 'unmount and repeated close reuse the pending save');
    await tick();
    assert.equal(f.calls.filter(name => name === 'flushFeed').length, 1);
    gate.reject(failure);
    await assert.rejects(stopped, error => error === failure);
});

test('opt-out clears an installed prompt immediately and rejects an in-flight token result', async t => {
    const f = fixture(t, { enabled: true });
    await f.ready();
    assert.match(f.prompts.at(-1), /shared timeline text/);
    const gate = deferred();
    const counting = deferred();
    f.context.getTokenCountAsync = async () => { counting.resolve(); await gate.promise; return 100; };
    const generation = f.emit('GENERATION_AFTER_COMMANDS');
    await counting.promise;
    f.api.updateSettings({ carry: { enabled: false } });
    assert.equal(f.prompts.at(-1), '');
    const afterOptOut = f.prompts.length;
    gate.resolve();
    await generation;
    assert.equal(f.prompts.slice(afterOptOut).some(Boolean), false);
});

for (const [event, field, value] of [
    ['PERSONA_CHANGED', 'userAvatar', 'other.png'],
    ['CHAT_CHANGED', 'chatId', 'chat-b'],
]) {
    test(`${event} clears immediately while closing and prevents late old-context prompts`, async t => {
        const f = fixture(t, { enabled: true });
        await f.ready();
        const tokens = deferred();
        const counting = deferred();
        f.context.getTokenCountAsync = async () => { counting.resolve(); await tokens.promise; return 100; };
        const generation = f.emit('GENERATION_AFTER_COMMANDS');
        await counting.promise;
        f.open();
        const close = deferred();
        f.hooks.flushFeed = () => close.promise;
        f.context[field] = value;
        const changed = f.emit(event);
        const immediatePrompt = f.prompts.at(-1);
        const changedAt = f.prompts.length;
        tokens.resolve();
        await generation;
        assert.equal(f.prompts.slice(changedAt).some(Boolean), false);
        close.reject(new Error('close failed'));
        await changed;
        assert.equal(immediatePrompt, '', 'the old prompt must clear before close settles');
        assert.equal(f.prompts.at(-1), '');
    });
}

for (const [field, value] of [['userAvatar', 'other.png'], ['chatId', 'chat-b']]) {
    test(`the ${field} identity guard rejects late tokens even before a host change event`, async t => {
        const f = fixture(t);
        await f.ready();
        f.api.updateSettings({ carry: { enabled: true } });
        const gate = deferred();
        const counting = deferred();
        f.context.getTokenCountAsync = async () => { counting.resolve(); await gate.promise; return 100; };
        const generation = f.emit('GENERATION_AFTER_COMMANDS');
        await counting.promise;
        f.context[field] = value;
        gate.resolve();
        await generation;
        assert.equal(f.prompts.some(Boolean), false);
    });
}

test('an older failed context close cannot clear a newer valid prompt', async t => {
    const f = fixture(t, { enabled: true });
    await f.ready();
    f.open();
    const gate = deferred();
    f.hooks.flushFeed = () => gate.promise;
    f.context.chatId = 'chat-b';
    const changed = f.emit('CHAT_CHANGED');
    await tick();
    delete f.hooks.flushFeed;
    await f.emit('GENERATION_AFTER_COMMANDS');
    const latest = f.prompts.at(-1);
    assert.match(latest, /shared timeline text/);
    gate.reject(new Error('old close failed'));
    await changed;
    assert.equal(f.prompts.at(-1), latest);
});

test('a pending generation from a previous activation cannot run after re-enable', async t => {
    const gate = deferred();
    const f = fixture(t, { enabled: true, initialGate: gate });
    const oldGeneration = f.emit('GENERATION_AFTER_COMMANDS');
    await f.lifecycle.disable();
    f.lifecycle.enable();
    gate.resolve();
    await oldGeneration;
    await f.ready();
    assert.equal(f.calls.filter(name => name === 'ensureActiveSession').length, 1);
    assert.equal(f.prompts.filter(Boolean).length, 1);
});

test('a context close from a previous activation cannot restart carryover after re-enable', async t => {
    const f = fixture(t, { enabled: true });
    await f.ready();
    f.open();
    const gate = deferred();
    f.hooks.flushFeed = () => gate.promise;
    f.context.chatId = 'chat-b';
    const changed = f.emit('CHAT_CHANGED');
    await tick();
    const stopped = f.lifecycle.disable();
    delete f.hooks.flushFeed;
    f.lifecycle.enable();
    await f.ready();
    const calls = f.calls.length;
    gate.resolve();
    await Promise.all([changed, stopped]);
    assert.equal(f.calls.length, calls, 'the old close must not start another sync');
});

test('disable and re-enable during initial storage cannot revive the previous startup', async t => {
    const gate = deferred();
    const f = fixture(t, { enabled: true, bootstrapEnabled: false, initialGate: gate });
    await f.lifecycle.disable();
    f.lifecycle.enable();
    f.lifecycle.activate();
    assert.ok([...f.listeners.values()].every(handlers => handlers.size === 1));
    gate.resolve();
    await f.ready();
    assert.equal(f.calls.filter(name => name === 'initializeStorage').length, 3, 'only the current startup may sync');
    assert.equal(f.calls.filter(name => name === 'ensureActiveSession').length, 1);
    assert.equal(f.calls.filter(name => name === 'loadFeed').length, 1);
    assert.equal(f.prompts.filter(Boolean).length, 1);
    assert.equal(f.server.calls.filter(call => call.method === 'GET').length, 1);
});

test('disable while initial storage is pending prevents any later session or prompt work', async t => {
    const gate = deferred();
    const f = fixture(t, { enabled: true, initialGate: gate });
    await f.lifecycle.disable();
    gate.resolve();
    await f.ready();
    assert.equal(f.calls.includes('ensureActiveSession'), false);
    assert.equal(f.prompts.some(Boolean), false);
});
