import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorageClient } from '../src/storage-client.js';
import { memoryRecovery, memoryDrafts, storeServer, storeFixture } from './storage-fixtures.js';
import { claimRecoveryOwner } from '../src/recovery.js';

const post = (id, body = id) => ({ id, authorKey: 'character:ada.png', body, createdAt: 1 });
const feed = (...posts) => ({ version: 1, posts, interactions: [] });
const draft = text => ({ draft: { text, image: null, poll: null, imageDescription: '' }, replies: [] });
function setup() {
    const server = storeServer();
    const recovery = memoryRecovery();
    const drafts = memoryDrafts();
    const clients = [];
    const open = async (events = globalThis) => {
        const client = createStorageClient({ request: server.request, recovery, drafts: () => drafts, events });
        clients.push(client);
        await client.initialise();
        return client;
    };
    return { server, recovery, drafts, open, clients };
}

test('settings and feeds save atomically, concurrent devices merge independent edits and deletes', async () => {
    const { open, server } = setup();
    const a = await open();
    const b = await open();
    await a.write(feed(post('p1')), 'legacy', { sessionPatch: { lastRefreshAt: 10 } });
    b.updateSettings({ concurrency: 2 });
    await b.write(feed(post('p2')), 'legacy');
    assert.deepEqual(server.value.feeds.legacy.posts.map(item => item.id), ['p1', 'p2']);
    assert.equal(server.value.settings.sessions.legacy.lastRefreshAt, 10);
    assert.equal(server.value.settings.concurrency, 2);
    const visible = a.feed('legacy');
    await a.sync(visible, 'legacy');
    assert.equal(visible.posts.length, 2);
    visible.posts.shift();
    a.queue(visible, 'legacy');
    await a.flush();
    assert.deepEqual(server.value.feeds.legacy.posts.map(item => item.id), ['p2']);
});

test('a conflicting edit is retained, stops retries, and can be exported or explicitly discarded', async () => {
    const { open, server, recovery } = setup();
    const a = await open();
    const b = await open();
    a.updateSettings({ concurrency: 2 });
    b.updateSettings({ concurrency: 1 });
    await a.flush();
    await assert.rejects(b.flush(), /another device/);
    const count = server.calls.length;
    await assert.rejects(b.flush(), /conflicting/);
    assert.equal(server.calls.length, count);
    assert.equal(b.getSaveStatus().state, 'error');
    assert.ok(recovery.records.size);
    assert.match(await b.exportRecovery(), /"concurrency": 1/);
    await b.discardRecoveryAndReload();
    assert.equal(b.settings.concurrency, 2);
});

test('an uncertain acknowledgement recovers after restart without duplicating the commit', async () => {
    const { open, server, recovery } = setup();
    const a = await open();
    const request = server.request;
    let lost = true;
    const client = createStorageClient({ recovery, drafts: () => memoryDrafts(), request: async (...args) => {
        const answer = await request(...args);
        if (args[0] === 'POST' && lost) { lost = false; throw new Error('connection lost after commit'); }
        return answer;
    } });
    await client.initialise();
    await assert.rejects(client.write(feed(post('p1')), 'legacy'), /connection lost/);
    assert.equal(client.feed('legacy').posts.length, 0);
    const revision = server.value.revision;
    await client.dispose();
    const restarted = await open();
    assert.equal(restarted.feed('legacy').posts.length, 1);
    assert.equal(server.value.revision, revision);
    assert.equal(recovery.records.size, 0);
    await a.flush();
});

test('recovery failure prevents network writes and requests close protection', async () => {
    const { server } = setup();
    const recovery = memoryRecovery();
    recovery.put = async () => { throw new Error('disk quota'); };
    const client = createStorageClient({ request: server.request, recovery });
    await client.initialise();
    await assert.rejects(client.write(feed(post('p1')), 'legacy'), /disk quota/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    assert.equal(client.needsUnloadWarning(), true);
    assert.equal(client.getSaveStatus().state, 'error');
});

test('an account change blocks all private POSTs and recovery reads from the wrong account', async () => {
    const { open, server, recovery } = setup();
    const a = await open();
    a.updateSettings({ concurrency: 2 });
    server.value = storeFixture(undefined, 'someone-else');
    await assert.rejects(a.flush(), /account changed/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    assert.throws(() => a.readDraft('legacy', 'me'), /account changed/);
    const b = await open();
    assert.equal(b.settings.concurrency, 3);
    assert.ok(recovery.records.size);
});

test('replacement bypasses an oversized pending save and preserves the previous view on rejection', async () => {
    const { open, server } = setup();
    const client = await open();
    await client.write(feed(post('old')), 'legacy');
    client.queue(feed(post('huge', 'x'.repeat(20 * 1024 * 1024))), 'legacy');
    await assert.rejects(client.flush(), /too large/);
    const result = await client.write(feed(), 'legacy', { replace: true });
    assert.ok(result.epoch);
    assert.equal(server.value.feeds.legacy.posts.length, 0);
    server.before = method => { if (method === 'POST') throw new Error('locked'); };
    await assert.rejects(client.write(feed(post('new')), 'legacy', { replace: true }), /locked/);
    assert.equal(client.feed('legacy').posts.length, 0);
    assert.equal(client.feed('legacy').epoch, result.epoch);
});

test('drafts survive new clients, clearing does not resurrect an adopted draft, and concurrent drafts stay separate', async () => {
    const { open, drafts } = setup();
    const a = await open();
    assert.equal(a.readDraft('legacy', 'me'), null);
    a.saveDraft('legacy', 'me', draft('first'));
    const b = await open();
    assert.deepEqual(b.readDraft('legacy', 'me'), draft('first'));
    b.clearDraft('legacy', 'me');
    const c = await open();
    assert.equal(c.readDraft('legacy', 'me'), null);
    a.saveDraft('legacy', 'me', draft('changed in old tab'));
    c.saveDraft('legacy', 'me', draft('new tab'));
    const d = await open();
    assert.throws(() => d.readDraft('legacy', 'me'), /Several tabs/);
    assert.match(await d.exportRecovery(), /changed in old tab/);
    assert.match(await d.exportRecovery(), /new tab/);
    assert.equal(d.readDraft('other', 'me'), null);
    drafts.setItem = () => { throw new Error('quota'); };
    assert.throws(() => c.clearDraft('legacy', 'me'), /quota/);
});

test('CAS retries are bounded and locks are not blindly retried', async () => {
    const { server, recovery } = setup();
    const client = createStorageClient({ recovery, request: async (method, body, revision) => {
        if (method === 'POST') { server.value.revision += 1; return { ...structuredClone(server.value), conflict: true }; }
        return server.request(method, body, revision);
    } });
    await client.initialise();
    await assert.rejects(client.write(feed(post('p1')), 'legacy'), /keeps changing/);
    assert.equal(server.value.revision, 4);
    const locked = createStorageClient({ recovery: memoryRecovery(), request: async (method, body, revision) => {
        if (method === 'POST') throw new Error('423 locked');
        return server.request(method, body, revision);
    } });
    await locked.initialise();
    await assert.rejects(locked.write(feed(post('p1')), 'legacy'), /423 locked/);
    assert.equal(locked.getSaveStatus().state, 'error');
});

test('sync merges unqueued edits in place and a stale second view cannot erase remote posts', async () => {
    const { open, server } = setup();
    const a = await open();
    const b = await open();
    const first = a.feed('legacy');
    const stale = a.feed('legacy');
    await b.write(feed(post('remote')), 'legacy');
    first.posts.push(post('local'));
    assert.equal(await a.sync(first, 'legacy'), first);
    assert.deepEqual(first.posts.map(item => item.id), ['remote', 'local']);
    stale.posts.push(post('second-view'));
    a.queue(stale, 'legacy');
    await a.flush();
    assert.deepEqual(server.value.feeds.legacy.posts.map(item => item.id), ['remote', 'local', 'second-view']);
});

test('the newest durable visible edit supersedes an older failed flush after restart', async () => {
    const { open, server } = setup();
    const client = await open();
    server.before = method => { if (method === 'POST') throw new Error('offline'); };
    client.queue(feed(post('old')), 'legacy');
    await assert.rejects(client.flush(), /offline/);
    client.queue(feed(post('new')), 'legacy');
    // A microtask turn lets the required browser checkpoint complete, without a network save.
    await client.exportRecovery();
    server.before = null;
    await client.dispose();
    const restarted = await open();
    assert.deepEqual(restarted.feed('legacy').posts.map(item => item.id), ['new']);
    assert.equal(restarted.getSaveStatus().state, 'saved');
    await restarted.discardRecoveryAndReload();
});

test('a reset with a lost response never replays the oversized snapshot it superseded', async () => {
    const { open, server, recovery, drafts } = setup();
    let lost = false;
    const client = createStorageClient({ recovery, drafts: () => drafts, request: async (...args) => {
        const result = await server.request(...args);
        if (args[0] === 'POST' && lost) throw new Error('lost reset response');
        return result;
    } });
    await client.initialise();
    client.queue(feed(post('huge', 'x'.repeat(20 * 1024 * 1024))), 'legacy');
    await assert.rejects(client.flush(), /too large/);
    lost = true;
    await assert.rejects(client.write(feed(), 'legacy', { replace: true }), /lost reset response/);
    await client.dispose();
    const restarted = await open();
    assert.equal(restarted.getSaveStatus().state, 'saved');
    assert.equal(restarted.feed('legacy').posts.length, 0);
    assert.ok(restarted.feed('legacy').epoch);
    await restarted.discardRecoveryAndReload();
});

test('durability is awaited before POST, and failed copies remain exportable without IndexedDB', async () => {
    const { server, recovery, drafts } = setup();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const put = recovery.put;
    recovery.put = async entry => { await gate; await put(entry); };
    const client = createStorageClient({ request: server.request, recovery, drafts: () => drafts });
    await client.initialise();
    const saving = client.write(feed(post('pending')), 'legacy');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.needsUnloadWarning(), true);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    release();
    await saving;
    assert.equal(client.needsUnloadWarning(), false);
    recovery.put = async () => { throw new Error('quota'); };
    recovery.list = async () => { throw new Error('unavailable'); };
    await assert.rejects(client.write(feed(post('only-in-memory')), 'legacy'), /quota/);
    assert.match(await client.exportRecovery(), /only-in-memory/);
    assert.equal(client.needsUnloadWarning(), true);
});

test('committed writes still resolve when recovery cleanup fails, with a visible error', async () => {
    const { open, recovery, server } = setup();
    const client = await open();
    recovery.remove = async () => { throw new Error('cleanup failed'); };
    const saved = await client.write(feed(post('committed')), 'legacy');
    assert.equal(saved.posts[0].id, 'committed');
    assert.equal(server.value.feeds.legacy.posts[0].id, 'committed');
    assert.equal(client.getSaveStatus().state, 'error');
});

test('a stale write after a reset conflicts instead of silently resurrecting old history', async () => {
    const { open } = setup();
    const client = await open();
    await client.write(feed(post('old')), 'legacy');
    const stale = client.feed('legacy');
    await client.write(feed(), 'legacy', { replace: true });
    stale.posts.push(post('new'));
    await assert.rejects(client.write(stale, 'legacy'), /another device/);
    assert.equal(client.feed('legacy').posts.length, 0);
    assert.match(await client.exportRecovery(), /"old"/);
});

test('draft recovery is account scoped, conflicts are explicit, and other saves do not hide quota failure', async () => {
    const { open, server, drafts } = setup();
    const a = await open();
    const b = await open();
    a.readDraft('legacy', 'me');
    b.readDraft('legacy', 'me');
    a.saveDraft('legacy', 'me', draft('A'));
    b.saveDraft('legacy', 'me', draft('B'));
    assert.throws(() => a.readDraft('legacy', 'me'), /Several tabs/);
    a.resolveDraft('legacy', 'me', draft('chosen'));
    assert.deepEqual((await open()).readDraft('legacy', 'me'), draft('chosen'));
    const set = drafts.setItem;
    drafts.setItem = () => { throw new Error('draft quota'); };
    assert.throws(() => a.saveDraft('legacy', 'me', draft('unsaved')), /quota/);
    drafts.setItem = set;
    a.saveDraft('other', 'me', draft('different scope'));
    a.updateSettings({ concurrency: 2 });
    await a.flush();
    assert.equal(a.needsUnloadWarning(), true);
    assert.equal(a.getSaveStatus().state, 'error');
    a.saveDraft('legacy', 'me', draft('now saved'));
    assert.equal(a.needsUnloadWarning(), false);
    server.value = storeFixture(undefined, 'other-account');
    const other = await open();
    assert.equal(other.readDraft('legacy', 'me'), null);
    assert.doesNotMatch(await other.exportRecovery(), /now saved|chosen|different scope/);
});

test('replaying recovery never overwrites a newer checkpoint from its still-open tab', async () => {
    const { open, recovery, server } = setup();
    const a = await open();
    a.updateSettings({ concurrency: 2 });
    await a.exportRecovery();
    const list = recovery.list;
    let changed = false;
    recovery.list = async account => {
        const snapshot = await list(account);
        if (!changed) {
            changed = true;
            a.updateSettings({ maxTokens: 900 });
            await new Promise(resolve => setImmediate(resolve));
        }
        return snapshot;
    };
    await open();
    assert.ok([...recovery.records.values()].some(entry => !entry.archived && entry.local.settings.maxTokens === 900));
    await a.flush();
    assert.equal(server.value.settings.maxTokens, 900);
    assert.equal(server.value.settings.concurrency, 2);
});

test('invalid pending rows are retained for export, never silently normalised into a successful save', async () => {
    const { open, server } = setup();
    const client = await open();
    const invalid = feed(post('p1'));
    invalid.interactions.push({ id: 'bad', postId: 'missing', type: 'like', actorKey: 'a' });
    client.queue(invalid, 'legacy');
    await assert.rejects(client.flush(), /invalid or unsupported/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    assert.match(await client.exportRecovery(), /"postId": "missing"/);
    await client.discardRecoveryAndReload();
});

test('missing IndexedDB fails closed and save subscriptions can unsubscribe', async () => {
    const { server, open } = setup();
    const unavailable = createStorageClient({ request: server.request });
    await assert.rejects(unavailable.initialise(), /recovery storage is unavailable/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    const client = await open();
    const states = [];
    const unsubscribe = client.subscribeSaveStatus(value => states.push(value.state));
    client.updateSettings({ concurrency: 2 });
    await client.flush();
    assert.ok(states.includes('saving'));
    assert.equal(states.at(-1), 'saved');
    unsubscribe();
    const count = states.length;
    client.updateSettings({ concurrency: 1 });
    await client.flush();
    assert.equal(states.length, count);
});

test('write cleanup cannot delete a checkpoint created while acknowledged cleanup yields', async () => {
    const { open, recovery, server } = setup();
    const client = await open();
    const list = recovery.list;
    const remove = recovery.remove;
    let injected = false;
    const inject = () => {
        if (injected || !server.value.feeds.legacy.posts.length) return false;
        injected = true;
        const next = client.feed('legacy');
        next.posts.push(post('late-checkpoint'));
        client.queue(next, 'legacy');
        return true;
    };
    recovery.list = async account => {
        await Promise.resolve();
        if (inject()) await client.exportRecovery();
        return list(account);
    };
    recovery.remove = async entry => {
        if (entry.id.includes(':transaction:') && inject()) await client.exportRecovery();
        await remove(entry);
    };
    await client.write(feed(post('acknowledged')), 'legacy');
    await client.exportRecovery();
    assert.equal(injected, true);
    assert.deepEqual(server.value.feeds.legacy.posts.map(item => item.id), ['acknowledged']);
    assert.ok([...recovery.records.values()].some(entry => entry.local.feeds.legacy.posts.some(item => item.id === 'late-checkpoint')));
    await client.dispose();
    const restarted = await open();
    assert.deepEqual(restarted.feed('legacy').posts.map(item => item.id), ['acknowledged', 'late-checkpoint']);
});

test('a human reply concurrent with deleting its root is retained as a conflict, never repaired away', async () => {
    const { open, server } = setup();
    const a = await open();
    await a.write(feed(post('root')), 'legacy');
    const b = await open();
    const reply = a.feed('legacy');
    reply.interactions.push({ id: 'human', postId: 'root', type: 'reply', actorKey: 'persona:me', content: 'Keep my words', createdAt: 2 });
    a.queue(reply, 'legacy');
    await b.write(feed(), 'legacy');
    await assert.rejects(a.flush(), /deleted-target/);
    assert.equal(server.value.feeds.legacy.posts.length, 0);
    assert.match(await a.exportRecovery(), /Keep my words/);
    await a.dispose();
    const restarted = await open();
    assert.equal(restarted.getSaveStatus().state, 'error');
    assert.match(await restarted.exportRecovery(), /Keep my words/);
});

test('only explicitly identified generated replies are discarded after a same-tab hand deletion', async () => {
    const { open, server } = setup();
    const client = await open();
    await client.write(feed(post('root')), 'legacy');
    const candidate = client.feed('legacy');
    candidate.interactions.push({ id: 'generated', postId: 'root', type: 'reply', actorKey: 'character:ada.png', content: 'Generated words', createdAt: 2 });
    server.before = method => {
        if (method === 'POST') {
            server.before = null;
            client.queue(feed(), 'legacy');
        }
    };
    const committed = await client.write(candidate, 'legacy', { generatedInteractionIds: ['generated'] });
    assert.equal(committed.posts.length, 0);
    assert.equal(committed.interactions.length, 0);
    await client.flush();
    assert.equal(server.value.feeds.legacy.interactions.length, 0);
});

test('a lost acknowledgement followed by another device deleting the addition never resurrects it', async () => {
    const { open, server, recovery } = setup();
    const a = createStorageClient({ recovery, drafts: () => memoryDrafts(), request: async (...args) => {
        const result = await server.request(...args);
        if (args[0] === 'POST') throw new Error('response lost');
        return result;
    } });
    await a.initialise();
    await assert.rejects(a.write(feed(post('subsequently-deleted')), 'legacy'), /response lost/);
    assert.equal(server.value.revision, 1);
    const b = await open();
    await b.write(feed(), 'legacy');
    assert.equal(server.value.revision, 2);
    await a.dispose();
    const writes = server.calls.filter(call => call.method === 'POST').length;
    const restarted = await open();
    assert.equal(restarted.getSaveStatus().state, 'error');
    assert.match(restarted.getSaveStatus().message, /save response was lost/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, writes);
    assert.equal(server.value.feeds.legacy.posts.length, 0);
    assert.match(await restarted.exportRecovery(), /subsequently-deleted/);
});

test('an unsent abandoned edit still merges with unseen independent server changes', async () => {
    const { open } = setup();
    const a = await open();
    a.queue(feed(post('unsent')), 'legacy');
    await a.exportRecovery();
    const b = await open();
    await b.write(feed(post('independent')), 'legacy');
    await a.dispose();
    const restarted = await open();
    assert.equal(restarted.getSaveStatus().state, 'saved');
    assert.deepEqual(restarted.feed('legacy').posts.map(item => item.id), ['independent', 'unsent']);
});

test('startup excludes live owners, including an owner reverting its pending setting to the original', async () => {
    const { open, server } = setup();
    const a = await open();
    a.updateSettings({ concurrency: 2 });
    await a.exportRecovery();
    const b = await open();
    assert.equal(server.value.settings.concurrency, 3);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    a.updateSettings({ concurrency: 3 });
    await a.flush();
    await b.sync(b.feed('legacy'), 'legacy');
    assert.equal(b.settings.concurrency, 3);
    a.updateSettings({ maxTokens: 900 });
    await a.dispose();
    assert.throws(() => a.updateSettings({ maxTokens: 1000 }), /disposed/);
    const restarted = await open();
    assert.equal(restarted.settings.concurrency, 3);
    assert.equal(restarted.settings.maxTokens, 900);
});

test('missing Web Locks conservatively blocks automatic recovery without touching its copies', async () => {
    const { open, recovery, server } = setup();
    const a = await open();
    a.updateSettings({ concurrency: 2 });
    await a.dispose();
    const snapshot = structuredClone([...recovery.records.values()]);
    delete recovery.claimOwner;
    const b = await open();
    assert.equal(b.getSaveStatus().state, 'error');
    assert.match(b.getSaveStatus().message, /Web Locks/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
    assert.deepEqual([...recovery.records.values()], snapshot);
    assert.match(await b.exportRecovery(), /"concurrency": 2/);
});

test('the browser ownership adapter holds its Web Lock until awaited disposal releases it', async () => {
    const held = new Set();
    const locks = { async request(name, options, callback) {
        assert.equal(options.ifAvailable, true);
        if (held.has(name)) return callback(null);
        held.add(name);
        try { return await callback({ name }); } finally { held.delete(name); }
    } };
    const release = await claimRecoveryOwner('one-tab', locks);
    assert.equal(typeof release, 'function');
    assert.equal(await claimRecoveryOwner('one-tab', locks), null);
    await release();
    const reacquired = await claimRecoveryOwner('one-tab', locks);
    assert.equal(typeof reacquired, 'function');
    await reacquired();
    assert.equal(await claimRecoveryOwner('one-tab', {}), undefined);
});

test('an uncertain save already present after independent later commits needs no replay', async () => {
    const { open, server, recovery } = setup();
    const a = createStorageClient({ recovery, request: async (...args) => {
        const result = await server.request(...args);
        if (args[0] === 'POST') throw new Error('response lost');
        return result;
    } });
    await a.initialise();
    await assert.rejects(a.write(feed(post('already-saved')), 'legacy'), /response lost/);
    const b = await open();
    b.updateSettings({ concurrency: 2 });
    await b.flush();
    assert.equal(server.value.revision, 2);
    await a.dispose();
    const restarted = await open();
    assert.equal(restarted.getSaveStatus().state, 'saved');
    assert.equal(server.value.revision, 2);
    assert.deepEqual(restarted.feed('legacy').posts.map(item => item.id), ['already-saved']);
    assert.equal(restarted.settings.concurrency, 2);
});

test('a live recovery claimant also protects the original records its replay supersedes', async () => {
    const { open, server, recovery } = setup();
    const original = await open();
    original.updateSettings({ concurrency: 2 });
    await original.dispose();
    server.before = method => { if (method === 'POST') throw new Error('offline'); };
    const claimant = await open();
    assert.equal(claimant.getSaveStatus().state, 'error');
    assert.ok(recovery.records.size >= 2);
    server.before = null;
    const writes = server.calls.filter(call => call.method === 'POST').length;
    await open();
    assert.equal(server.calls.filter(call => call.method === 'POST').length, writes);
    assert.equal(server.value.settings.concurrency, 3);
    await claimant.dispose();
    const restarted = await open();
    assert.equal(restarted.settings.concurrency, 2);
});

test('records created without owner locks stay blocked even when a later client has Web Locks', async () => {
    const { open, recovery, server } = setup();
    const claim = recovery.claimOwner;
    delete recovery.claimOwner;
    const unprotected = await open();
    unprotected.updateSettings({ concurrency: 2 });
    await unprotected.dispose();
    recovery.claimOwner = claim;
    const restarted = await open();
    assert.equal(restarted.getSaveStatus().state, 'error');
    assert.match(restarted.getSaveStatus().message, /did not hold a Web Lock/);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 0);
});

test('discarding local recovery leaves another live owner checkpoint alone', async () => {
    const { open, recovery, server } = setup();
    const a = await open();
    const b = await open();
    a.updateSettings({ concurrency: 2 });
    b.updateSettings({ maxTokens: 900 });
    await a.exportRecovery();
    await b.discardRecoveryAndReload();
    assert.ok([...recovery.records.values()].some(entry => entry.local.settings.concurrency === 2));
    await a.flush();
    assert.equal(server.value.settings.concurrency, 2);
    assert.notEqual(server.value.settings.maxTokens, 900);
});

function storageEvent(events, storageArea, key = null) {
    events.dispatchEvent(Object.assign(new Event('storage'), { storageArea, key }));
}

test('cross-tab draft warnings clear automatically after distinct posts and durable draft clears', async () => {
    const { open, drafts, server } = setup();
    const eventsA = new EventTarget();
    const eventsB = new EventTarget();
    const a = await open(eventsA);
    const b = await open(eventsB);
    const statesA = [];
    const statesB = [];
    a.subscribeSaveStatus(value => { statesA.push(value); assert.deepEqual(a.getSaveStatus(), value); });
    b.subscribeSaveStatus(value => statesB.push(value));
    a.readDraft('legacy', 'me');
    b.readDraft('legacy', 'me');
    a.saveDraft('legacy', 'me', draft('A'));
    b.saveDraft('legacy', 'me', draft('B'));
    storageEvent(eventsA, drafts, drafts.key(1));
    assert.match(statesA.at(-1).message, /Another tab/);
    assert.match(statesB.at(-1).message, /Another tab/);
    await Promise.all([a.write(feed(post('a', 'A')), 'legacy'), b.write(feed(post('b', 'B')), 'legacy')]);
    a.clearDraft('legacy', 'me');
    assert.equal(statesA.at(-1).state, 'saved', 'one non-null version is not a draft conflict');
    assert.equal(statesB.at(-1).state, 'error', 'the other tab has not received its storage event yet');
    storageEvent(eventsB, drafts, drafts.key(0));
    assert.equal(statesB.at(-1).state, 'saved', 'the subscription updates without a reload or status getter');
    b.clearDraft('legacy', 'me');
    storageEvent(eventsA, drafts, drafts.key(1));
    assert.deepEqual(a.getSaveStatus(), { state: 'saved', message: '' });
    assert.deepEqual(b.getSaveStatus(), { state: 'saved', message: '' });
    assert.equal(a.readDraft('legacy', 'me'), null);
    assert.equal(b.readDraft('legacy', 'me'), null);
    assert.deepEqual(server.value.feeds.legacy.posts.map(item => item.body).sort(), ['A', 'B']);
    await Promise.all([a.dispose(), b.dispose()]);
});

test('status refresh clears resolved read conflicts without adopting or superseding other draft versions', async () => {
    const { open, drafts } = setup();
    const a = await open();
    const b = await open();
    a.readDraft('legacy', 'me');
    b.readDraft('legacy', 'me');
    a.saveDraft('legacy', 'me', draft('A'));
    b.saveDraft('legacy', 'me', draft('B'));
    assert.throws(() => a.readDraft('legacy', 'me'), /Several tabs/);
    assert.equal(a.getSaveStatus().state, 'error');
    a.saveDraft('legacy', 'me', draft('A edited'));
    assert.equal(a.getSaveStatus().state, 'error');
    const versions = Array.from({ length: drafts.length }, (_, index) => JSON.parse(drafts.getItem(drafts.key(index))));
    assert.ok(versions.some(item => item.value?.draft.text === 'B' && !versions.some(other => other.supersedes.includes(item.token))));
    b.resolveDraft('legacy', 'me', null);
    assert.deepEqual(a.getSaveStatus(), { state: 'saved', message: '' }, 'refresh works even before the storage event is delivered');
    assert.equal(a.readDraft('legacy', 'me'), null);
});

test('resolving a draft conflict does not clear unrelated server or recovery failures', async () => {
    for (const failure of ['server', 'recovery', 'cleanup']) {
        const { open, drafts, server, recovery } = setup();
        const events = new EventTarget();
        const a = await open(events);
        const b = await open();
        a.readDraft('legacy', 'me');
        b.readDraft('legacy', 'me');
        a.saveDraft('legacy', 'me', draft('A'));
        b.saveDraft('legacy', 'me', draft('B'));
        storageEvent(events, drafts);
        if (failure === 'server') {
            server.before = () => { throw new Error('store unavailable'); };
            await assert.rejects(a.write(feed(post('pending')), 'legacy'), /store unavailable/);
        } else if (failure === 'recovery') {
            recovery.put = async () => { throw new Error('recovery quota'); };
            a.updateSettings({ concurrency: 2 });
            await assert.rejects(a.flush(), /recovery quota/);
        } else {
            recovery.remove = async () => { throw new Error('recovery cleanup failed'); };
            await a.write(feed(post('committed')), 'legacy');
            assert.match(a.getSaveStatus().message, /cleanup failed/);
        }
        const status = a.getSaveStatus();
        b.clearDraft('legacy', 'me');
        storageEvent(events, drafts);
        assert.deepEqual(a.getSaveStatus(), status, failure);
        a.clearDraft('legacy', 'me');
        assert.deepEqual(a.getSaveStatus(), status, 'a successful local clear also leaves the store failure intact');
        if (failure === 'recovery') assert.equal(a.needsUnloadWarning(), true);
    }
});

test('draft storage events preserve failed writes and conflicts in other timeline/persona scopes', async () => {
    const { open, drafts } = setup();
    const events = new EventTarget();
    const a = await open(events);
    const b = await open();
    for (const [timeline, persona] of [['legacy', 'me'], ['other', 'me'], ['legacy', 'other-persona']]) {
        a.readDraft(timeline, persona);
        b.readDraft(timeline, persona);
        a.saveDraft(timeline, persona, draft('A'));
        b.saveDraft(timeline, persona, draft('B'));
    }
    storageEvent(events, drafts);
    b.clearDraft('legacy', 'me');
    storageEvent(events, drafts);
    assert.equal(a.getSaveStatus().state, 'error', 'other timeline and persona conflicts remain');
    const set = drafts.setItem;
    drafts.setItem = () => { throw new Error('draft quota'); };
    assert.throws(() => a.saveDraft('failed', 'me', draft('memory-only')), /draft quota/);
    drafts.setItem = set;
    b.clearDraft('other', 'me');
    b.clearDraft('legacy', 'other-persona');
    storageEvent(events, drafts);
    assert.match(a.getSaveStatus().message, /draft quota/);
    assert.equal(a.needsUnloadWarning(), true);
    assert.match(await a.exportRecovery(), /memory-only/);
    a.saveDraft('failed', 'me', draft('retry succeeded'));
    assert.deepEqual(a.getSaveStatus(), { state: 'saved', message: '' });
    assert.equal(a.needsUnloadWarning(), false);
});

test('draft event listeners ignore other accounts/storage areas and are removed on disposal', async () => {
    const { open, drafts, server } = setup();
    const target = new EventTarget();
    let attached = 0;
    const events = {
        addEventListener(type, callback) { attached += 1; target.addEventListener(type, callback); },
        removeEventListener(type, callback) { attached -= 1; target.removeEventListener(type, callback); },
    };
    const a = await open(events);
    a.readDraft('legacy', 'me');
    a.saveDraft('legacy', 'me', draft('A'));
    const ownKey = drafts.key(0);
    const get = drafts.getItem;
    let reads = 0;
    drafts.getItem = key => { reads += 1; return get(key); };
    storageEvent(target, drafts, 'hopper:draft:["someone-else","legacy","me"]:owner');
    storageEvent(target, memoryDrafts(), ownKey);
    assert.equal(reads, 0);
    storageEvent(target, drafts, ownKey);
    assert.ok(reads > 0);
    assert.equal(attached, 1);
    server.value = storeFixture(undefined, 'someone-else');
    await assert.rejects(a.sync(a.feed('legacy'), 'legacy'), /account changed/);
    reads = 0;
    storageEvent(target, drafts, ownKey);
    storageEvent(target, drafts);
    assert.match(a.getSaveStatus().message, /account changed/);
    assert.equal(reads, 0, 'a stopped client never rereads the previous account drafts');
    await a.dispose();
    assert.equal(attached, 0);
    storageEvent(target, drafts, ownKey);
    assert.equal(reads, 0);
});
