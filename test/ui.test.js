import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { pageItems } from '../src/ui.js';
import * as core from '../src/core.js';
import { createStorageClient } from '../src/storage-client.js';
import { memoryDrafts, memoryRecovery, storeServer } from './storage-fixtures.js';

// Exercise the UI's private lifecycle without a host or a browser dependency.
const source = (await readFile(new URL('../src/ui.js', import.meta.url), 'utf8'))
    .replace(/import \{([\s\S]*?)\} from '\.\/core.js';/, 'const {$1} = core;')
    .replace("import * as api from './api.js';", '')
    .replace(/^export /gm, '');

function uiFixture(overrides = {}) {
    const events = [];
    const timers = new Map();
    const listeners = new Map();
    let timerId = 0;
    const document = { hidden: false, activeElement: null };
    class Node {
        constructor(tag) {
            this.tagName = tag;
            this.children = [];
            this.dataset = {};
            this.attributes = {};
            this.handlers = {};
            this.classList = { add() {}, remove() {}, toggle() {} };
            this.isConnected = true;
        }
        get textContent() {
            if (this._textContent !== undefined) return this._textContent;
            return this.children.map(child => child.textContent ?? '').join('');
        }
        set textContent(value) {
            this._textContent = value;
        }
        setAttribute(key, value) {
            this.attributes[key] = value;
            if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
        }
        hasAttribute(key) { return Object.hasOwn(this.attributes, key); }
        removeAttribute(key) { delete this.attributes[key]; }
        append(...nodes) { for (const node of nodes) { this.children.push(node); node.parentElement = this; } }
        remove() { this.isConnected = false; if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this); }
        addEventListener(name, fn) { this.handlers[name] = fn; }
        click() { events.push(['click', this]); return this.handlers.click?.({ currentTarget: this }); }
        focus() { document.activeElement = this; }
        contains(node) { return this === node || this.children.some(child => child.contains(node)); }
        getClientRects() { return [1]; }
        querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
        querySelectorAll(selector) {
            return this.children.flatMap(node => [
                ...(selector.startsWith('.') ? node.className?.split(' ').includes(selector.slice(1))
                    : selector === `[data-focus-key="${node.dataset.focusKey}"]`) ? [node] : [],
                ...node.querySelectorAll(selector),
            ]);
        }
    }
    document.body = new Node('body');
    const host = new Node('sheld');
    document.body.append(host);
    document.createElement = tag => new Node(tag);
    document.createElementNS = (_, tag) => new Node(tag);
    document.getElementById = id => id === 'sheld' ? host : null;
    document.querySelector = () => null;
    document.addEventListener = (event, fn) => listeners.set(`document:${event}`, fn);
    document.removeEventListener = event => listeners.delete(`document:${event}`);
    const window = {
        dispatchEvent() {},
        addEventListener: (event, fn) => listeners.set(`window:${event}`, fn),
        removeEventListener: event => listeners.delete(`window:${event}`),
    };
    const session = { id: 'legacy', personaId: 'me.png', name: 'Test', follows: {} };
    const settings = core.normalizeSettings({});
    const feed = { version: 1, posts: [], interactions: [] };
    const api = {
        initializeStorage: async () => { events.push(['initialise']); },
        getStorageMode: () => 'server',
        ensureActiveSession: () => { events.push(['session']); return session; },
        getSession: () => session,
        getSettings: () => settings,
        readDraft: () => { events.push(['read-draft']); return null; },
        saveDraft: (...args) => events.push(['save-draft', ...args]),
        clearDraft: (...args) => events.push(['clear-draft', ...args]),
        resolveDraft: (...args) => events.push(['resolve-draft', ...args]),
        getSaveStatus: () => ({ state: 'saved', message: '' }),
        subscribeSaveStatus: () => { events.push(['subscribe']); return () => events.push(['unsubscribe']); },
        flushFeed: async () => { events.push(['flush']); },
        loadFeed: async () => feed,
        currentAccounts: async () => [],
        syncFeed: async target => Object.assign(target, structuredClone(target)),
        saveFeedDebounced: () => {},
        exportRecovery: async () => '{"drafts":[]}',
        discardRecoveryAndReload: async () => { events.push(['discard-recovery']); },
        ...overrides,
    };
    const schedule = (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; };
    const context = {
        api, core: { ...core, needsCatchUp: () => false }, document, window, Blob,
        AbortController, structuredClone, console: { error() {}, warn() {} },
        CSS: { escape: value => value }, CustomEvent: class {}, HTMLElement: Node, HTMLTextAreaElement: Node,
        setTimeout: schedule, setInterval: schedule,
        clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
        URL: {
            createObjectURL: blob => { events.push(['blob', blob]); return 'blob:recovery'; },
            revokeObjectURL: url => events.push(['revoke', url]),
        },
        SillyTavern: { getContext: () => ({ Popup: { show: { confirm: async (...args) => { events.push(['confirm', ...args]); return context.confirmed; } } } }) },
        toastr: {
            error: message => events.push(['error', message]),
            info: node => { events.push(['toast', node]); return node; },
            clear: node => events.push(['clear-toast', node]),
        },
        events, confirmed: false,
    };
    runInNewContext(`${source}
        render = () => events.push(['render', state.opening, Boolean(state.body?.isConnected), state.body ? statusBar() : null]);
        globalThis.ui = { state, startFeed, openFeed, closeFeed, unmountAll, loadDraft, saveDraft,
            downloadRecovery, discardDraft, discardRecovery, recoveryControls, composer, replyComposer,
            publish, addReply, syncVisibleFeed, resetTimeline, deleteReply, deletePost, setAccounts,
            replyDrafts, unsavedDrafts, undoToast, statusBar, patchStatus, render, composerBar, settingsView,
            get undoRevision() { return undoRevision; },
            get mutationTask() { return mutationTask; },
        };`, context);
    const ui = context.ui;
    return { ui, api, events, timers, listeners, document, context, session, feed, host,
        ready() { ui.state.body = new Node('shell'); ui.state.session = session; ui.state.feed = feed; ui.loadDraft(session); },
    };
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

test('UI lists stay bounded and can reveal an exact old entry without dropping the page', () => {
    const items = Array.from({ length: 201 }, (_, id) => ({ id }));
    assert.deepEqual(pageItems(items, 160), items.slice(0, 160));
    assert.deepEqual(pageItems(items, 320), items);
    assert.deepEqual(pageItems([], 160), []);

    const pinned = pageItems(items, 160, items[200]);
    assert.equal(pinned[0], items[200]);
    assert.equal(pinned.length, 161);
    assert.deepEqual(pinned.slice(1), items.slice(0, 160));
    assert.equal(items[0].id, 0, 'paging does not reorder its input');
    assert.equal(pageItems(items, 160, items[0]).length, 160, 'an already visible target is not duplicated');
    assert.equal(pageItems(items, 160, { id: 200 }).length, 160, 'a missing target cannot resurrect a deleted entry');

    const post = { id: 'root' };
    const root = { post, repost: null };
    const quote = { post, repost: { id: 'old-quote' } };
    assert.deepEqual(pageItems([root, quote], 1, quote), [quote, root], 'seeing the root does not count as seeing its quote');
});

test('startup renders its loading shell before storage and never reads drafts before initialisation', async () => {
    const gate = deferred();
    let mode = 'unknown';
    const fixture = uiFixture({
        initializeStorage: async () => { await gate.promise; mode = 'extension'; },
        getStorageMode: () => mode,
    });
    const { ui, events } = fixture;
    const opening = ui.startFeed();
    assert.ok(events.some(([kind, loading, connected]) => kind === 'render' && loading && connected));
    assert.equal(events.find(([kind]) => kind === 'render')[3].querySelector('.sbtw-storage-mode'), null);
    assert.equal(events.some(([kind]) => kind === 'session' || kind === 'read-draft'), false);
    gate.resolve();
    assert.equal(await opening, true);
    assert.match(ui.recoveryControls().querySelector('.sbtw-storage-mode').textContent, /^Extension storage:/);
    assert.equal(events.filter(([kind]) => kind === 'render').at(-1)[3].querySelector('.sbtw-storage-mode'), null);
    assert.ok(events.findIndex(([kind]) => kind === 'session') < events.findIndex(([kind]) => kind === 'read-draft'));
    await ui.closeFeed();
    assert.equal(fixture.listeners.size, 0);
    assert.equal(fixture.timers.size, 0);
    assert.ok(events.some(([kind]) => kind === 'unsubscribe'));

    const late = deferred();
    const stopped = uiFixture({ initializeStorage: () => late.promise });
    const cancelled = stopped.ui.startFeed();
    await stopped.ui.closeFeed();
    late.resolve();
    assert.equal(await cancelled, false);
    assert.equal(stopped.events.some(([kind]) => kind === 'session'), false);
});

test('failed initialisation leaves a retryable shell and never creates a session', async () => {
    const { ui, events } = uiFixture({
        initializeStorage: async () => { throw new Error('plugin unavailable'); },
        getStorageMode: () => 'unknown',
    });
    assert.equal(await ui.startFeed(), false);
    assert.equal(ui.state.loadFailure.error.message, 'plugin unavailable');
    assert.ok(ui.state.body);
    assert.equal(events.filter(([kind]) => kind === 'render').at(-1)[3].querySelector('.sbtw-storage-mode'), null);
    assert.equal(events.some(([kind]) => kind === 'session' || kind === 'read-draft'), false);
    await ui.closeFeed();
});

test('extension guidance stays separate from progress, save errors and recovery controls', () => {
    for (const mode of ['unknown', 'server', 'extension']) {
        const fixture = uiFixture({
            getStorageMode: () => mode,
            getSaveStatus: () => ({ state: 'error', message: 'Pending recovery needs attention.' }),
        });
        fixture.ready();
        const { ui } = fixture;
        const bar = ui.composerBar(false);
        const recovery = ui.recoveryControls();
        ui.state.body.append(bar, recovery);
        const guidance = recovery.querySelector('.sbtw-storage-mode');
        if (mode === 'extension') {
            assert.equal(guidance.textContent, 'Extension storage: use one tab/device at a time. Server plugin optional for concurrent editing.');
            assert.equal(guidance.parentElement, recovery, 'mode guidance stays in recovery controls');
            assert.equal(guidance.hasAttribute('aria-live'), false, 'mode guidance is not a repeated announcement');
        } else {
            assert.equal(guidance, null, `${mode} must not claim extension storage`);
        }
        ui.state.status = 'Writing posts...';
        ui.patchStatus();
        assert.equal(bar.querySelector('.sbtw-status').textContent, 'Writing posts...');
        assert.equal(bar.querySelector('.sbtw-save-status').textContent, 'Pending recovery needs attention.');
        assert.equal(bar.querySelector('.sbtw-save-status').dataset.state, 'error');
        assert.equal(bar.querySelector('[data-focus-key="retry-save"]').hidden, false);
        assert.ok(recovery.querySelector('[data-focus-key="Export recovery"]'));
        ui.state.draftError = 'Your draft could not be saved. Keep this tab open.';
        ui.patchStatus();
        assert.equal(bar.querySelector('.sbtw-save-status').textContent, ui.state.draftError);
        ui.state.draftError = '';
        ui.state.syncError = 'The saved timeline could not be read.';
        ui.patchStatus();
        assert.equal(bar.querySelector('.sbtw-save-status').textContent, ui.state.syncError);
        assert.equal(recovery.querySelector('.sbtw-storage-mode'), guidance);
    }
});

test('conflicting drafts stay locked until export and explicit scoped discard', async () => {
    const drafts = memoryDrafts();
    const recovery = memoryRecovery();
    const server = storeServer();
    const a = createStorageClient({ request: server.request, recovery, drafts: () => drafts });
    const b = createStorageClient({ request: server.request, recovery, drafts: () => drafts });
    await a.initialise();
    await b.initialise();
    const draft = text => ({ draft: { text, image: '', poll: null, imageDescription: '' }, replies: [] });
    a.saveDraft('legacy', 'me.png', draft('first tab'));
    b.saveDraft('legacy', 'me.png', draft('second tab'));
    const fixture = uiFixture({ readDraft: a.readDraft, resolveDraft: a.resolveDraft, exportRecovery: a.exportRecovery });
    const { ui, events, context, timers } = fixture;
    fixture.ready();
    assert.equal(ui.state.draftReady, false);
    assert.match(ui.state.draftError, /different drafts/);
    assert.equal(ui.saveDraft(), false);
    assert.equal(events.some(([kind]) => kind === 'clear-draft' || kind === 'save-draft'), false);
    ui.setAccounts([{ kind: core.KIND_PERSONA, key: 'persona:me', handle: 'me' }]);
    ui.publish('must not replace the saved draft');
    assert.equal(ui.state.feed.posts.length, 0);
    assert.match(ui.composer().textContent, /Recovery/);
    assert.match(ui.replyComposer({ id: 'post' }).textContent, /Recovery/);
    const controls = ui.recoveryControls();
    assert.equal(controls.attributes.open, 'open');
    await ui.downloadRecovery();
    const blob = events.find(([kind]) => kind === 'blob')[1];
    const exported = JSON.parse(await blob.text());
    assert.deepEqual(exported.drafts.map(entry => entry.value.draft.text).sort(), ['first tab', 'second tab']);
    assert.equal(blob.type, 'application/json');
    const link = events.find(([kind, node]) => kind === 'click' && node.tagName === 'a')[1];
    assert.equal(link.attributes.download, 'hopper-recovery.json');
    assert.equal(link.isConnected, false);
    assert.equal(events.some(([kind]) => kind === 'revoke'), false);
    [...timers.values()].find(timer => timer.delay === 1000).fn();
    assert.ok(events.some(([kind, url]) => kind === 'revoke' && url === 'blob:recovery'));
    assert.equal(await ui.discardDraft(), false);
    assert.throws(() => a.readDraft('legacy', 'me.png'), /different drafts/);
    assert.match(events.find(([kind]) => kind === 'confirm')[2], /Export recovery first/);
    context.confirmed = true;
    assert.equal(await ui.discardDraft(), true);
    assert.equal(a.readDraft('legacy', 'me.png'), null);
    assert.equal(ui.state.draftReady, true);
    assert.equal(ui.state.draft.text, '');
});

test('recovery export includes drafts retained only in the UI and reports export failure', async () => {
    const fixture = uiFixture({ saveDraft: () => { throw new Error('quota'); } });
    fixture.ready();
    fixture.ui.state.draft.text = 'keep this';
    assert.equal(fixture.ui.saveDraft(), false);
    await fixture.ui.downloadRecovery();
    const data = JSON.parse(await fixture.events.find(([kind]) => kind === 'blob')[1].text());
    assert.equal(data.tabDrafts[0][1].draft.text, 'keep this');
    fixture.api.exportRecovery = async () => { throw new Error('not ready'); };
    await fixture.ui.downloadRecovery();
    assert.ok(fixture.events.some(([kind, message]) => kind === 'error' && message === 'not ready'));
});

test('pending recovery discard requires confirmation, preserves drafting, and reopens without a mutation deadlock', async () => {
    const fixture = uiFixture();
    fixture.ready();
    const { ui, events, context, api } = fixture;
    ui.state.draft.text = 'manual draft';
    assert.equal(await ui.discardRecovery(), false);
    assert.equal(events.some(([kind]) => kind === 'discard-recovery'), false);
    assert.match(events.find(([kind]) => kind === 'confirm')[2], /Export recovery first/);
    context.confirmed = true;
    api.saveDraft = (_session, _persona, value) => { api.readDraft = () => value; };
    assert.equal(await ui.discardRecovery(), true);
    assert.ok(events.some(([kind]) => kind === 'discard-recovery'));
    assert.equal(ui.mutationTask, null);
    assert.equal(ui.state.draft.text, 'manual draft');
    await ui.closeFeed();
});

test('unchanged sync keeps row identities, Undo, and manual drafts; polling is visible-only and cleaned up', async () => {
    const fixture = uiFixture();
    const { ui, api, events, document, timers, listeners } = fixture;
    await ui.startFeed();
    const post = { id: 'post', body: 'old' };
    ui.state.feed.posts.push(post);
    ui.state.draft.text = 'manual typing';
    ui.replyDrafts.set('["post",null]', 'reply typing');
    const undoRevision = ui.undoRevision;
    const renders = () => events.filter(([kind]) => kind === 'render').length;
    const initialRenders = renders();
    await ui.syncVisibleFeed();
    assert.equal(renders(), initialRenders);
    assert.equal(ui.undoRevision, undoRevision);
    assert.equal(ui.state.feed.posts[0], post);
    assert.equal(ui.state.draft.text, 'manual typing');
    assert.equal(ui.replyDrafts.get('["post",null]'), 'reply typing');
    assert.ok(listeners.has('window:focus'));
    const poll = [...timers.values()].find(timer => timer.delay === 15000);
    let syncs = 0;
    api.syncFeed = async feed => { syncs += 1; feed.posts.push({ id: 'remote', body: 'from another device' }); return feed; };
    document.hidden = true;
    await poll.fn();
    assert.equal(syncs, 0);
    document.hidden = false;
    await listeners.get('window:focus')();
    assert.equal(syncs, 1);
    assert.equal(renders(), initialRenders + 1);
    assert.ok(ui.undoRevision > undoRevision);
    assert.equal(ui.state.draft.text, 'manual typing');
    ui.unmountAll();
    assert.equal(listeners.size, 0);
    assert.equal(timers.size, 0);
    await ui.closeFeed();
});

test('sync errors are quiet and repeated polls do not overlap', async () => {
    const pending = deferred();
    let calls = 0;
    const fixture = uiFixture({ syncFeed: () => { calls += 1; return pending.promise; } });
    fixture.ready();
    const { ui, api, events } = fixture;
    const first = ui.syncVisibleFeed();
    ui.syncVisibleFeed();
    assert.equal(calls, 1);
    pending.reject(new Error('offline'));
    await first;
    api.syncFeed = async () => { throw new Error('offline'); };
    await ui.syncVisibleFeed();
    assert.equal(ui.state.syncError, 'offline');
    assert.equal(events.some(([kind]) => kind === 'error'), false, 'poll failures do not create toasts');
    api.syncFeed = async feed => feed;
    await ui.syncVisibleFeed();
    assert.equal(ui.state.syncError, '');
});

test('reset carries the committed storage epoch onto the visible feed', async () => {
    const fixture = uiFixture({ replaceFeed: async () => ({ version: 1, epoch: 'new-epoch', posts: [], interactions: [] }) });
    fixture.ready();
    fixture.context.confirmed = true;
    fixture.ui.state.feed.epoch = 'old-epoch';
    const oldView = fixture.ui.state.feed;
    assert.equal(await fixture.ui.resetTimeline(), true);
    assert.equal(fixture.ui.state.feed.epoch, 'new-epoch');
    assert.equal(oldView.epoch, 'new-epoch');
});

test('delete and Undo clean up nested quote targets and restore each interaction once', async () => {
    const fixture = uiFixture();
    fixture.ready();
    fixture.context.confirmed = true;
    const { ui, events } = fixture;
    ui.setAccounts([{ kind: core.KIND_PERSONA, key: 'persona:me', handle: 'me' }]);
    const post = { id: 'post', authorKey: 'persona:me' };
    const reply = { id: 'reply', postId: 'post', type: 'reply', actorKey: 'persona:me', content: 'reply', parentInteractionId: null };
    const quote = { id: 'quote', postId: 'post', type: 'repost', actorKey: 'other', content: 'quote', parentInteractionId: 'reply' };
    const child = { id: 'child', postId: 'post', type: 'reply', actorKey: 'other', content: 'child', parentInteractionId: 'quote' };
    ui.state.feed.posts.push(post);
    ui.state.feed.interactions.push(reply, quote, child);
    ui.state.replyingTo = { postId: 'post', parentInteractionId: 'quote' };
    ui.state.revealTarget = { postId: 'post', interactionId: 'quote' };
    ui.state.engagementFor = 'quote:like';
    await ui.deleteReply(reply);
    assert.equal(ui.state.replyingTo, null);
    assert.equal(ui.state.revealTarget, null);
    assert.equal(ui.state.engagementFor, null);
    assert.equal(ui.state.feed.interactions.length, 1);
    const undo = events.find(([kind]) => kind === 'toast')[1].children[1];
    undo.click();
    assert.equal(ui.state.feed.interactions.length, 3);
    assert.equal(ui.state.feed.interactions.find(item => item.id === 'child').parentInteractionId, 'quote');
    ui.state.revealTarget = { postId: 'post', interactionId: 'quote' };
    ui.state.engagementFor = 'quote:like';
    await ui.deletePost(post);
    assert.equal(ui.state.revealTarget, null);
    assert.equal(ui.state.engagementFor, null);
    const postUndo = events.filter(([kind]) => kind === 'toast').at(-1)[1].children[1];
    ui.state.feed.interactions.push(reply);
    postUndo.click();
    assert.equal(ui.state.feed.interactions.filter(item => item.id === 'reply').length, 1);
});
