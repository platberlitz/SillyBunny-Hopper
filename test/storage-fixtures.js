import { normalizeSettings } from '../src/core.js';
import { normalizeFeed } from '../src/storage.js';

export function memoryRecovery() {
    const records = new Map();
    const owners = new Set();
    return {
        records,
        async claimOwner(owner) {
            if (owners.has(owner)) return null;
            owners.add(owner);
            return () => owners.delete(owner);
        },
        async list(account) { return structuredClone([...records.values()].filter(item => item.account === account)); },
        async put(entry) { records.set(entry.id, structuredClone(entry)); },
        async remove(entry) { if (records.get(entry.id)?.token === entry.token) records.delete(entry.id); },
    };
}

export function memoryDrafts() {
    const data = new Map();
    return {
        get length() { return data.size; },
        key: index => [...data.keys()][index] ?? null,
        getItem: key => data.get(key) ?? null,
        setItem: (key, value) => { data.set(key, String(value)); },
        removeItem: key => { data.delete(key); },
    };
}

export function storeFixture(settings = { invited: ['ada.png', 'bo.png'] }, account = 'test-account') {
    const normal = normalizeSettings(settings);
    return { format: 1, account, revision: 0, settings: normal,
        feeds: Object.fromEntries(Object.keys(normal.sessions).map(key => [key, { version: 1, posts: [], interactions: [] }])) };
}

export function storeServer(initial = storeFixture()) {
    const server = { value: structuredClone(initial), calls: [], before: null };
    server.request = async (method, body, revision) => {
        server.calls.push({ method, body: structuredClone(body), revision });
        await server.before?.(method, body);
        if (method === 'GET') return structuredClone(revision === server.value.revision
            ? { account: server.value.account, revision, unchanged: true } : server.value);
        if (body.account !== server.value.account) throw new Error('account changed');
        if (body.revision !== server.value.revision) return { ...structuredClone(server.value), conflict: true };
        server.value = { ...structuredClone(body), revision: body.revision + 1,
            feeds: Object.fromEntries(Object.entries(body.feeds).map(([key, feed]) => [key, normalizeFeed(feed)])) };
        return structuredClone(server.value);
    };
    return server;
}

// The API tests exercise the production IndexedDB adapter without adding a dependency.
export function memoryIndexedDB() {
    const rows = new Map();
    const db = {
        createObjectStore() {},
        transaction() {
            const tx = { pending: 0 };
            const run = action => {
                const request = {};
                tx.pending += 1;
                queueMicrotask(() => {
                    try { request.result = action(); request.onsuccess?.(); }
                    catch (error) { tx.error = error; tx.onerror?.(); return; }
                    tx.pending -= 1;
                    if (!tx.pending) queueMicrotask(() => { if (!tx.pending) tx.oncomplete?.(); });
                });
                return request;
            };
            tx.objectStore = () => ({
                getAll: () => run(() => structuredClone([...rows.values()])),
                get: key => run(() => structuredClone(rows.get(key))),
                put: entry => run(() => rows.set(entry.id, structuredClone(entry))),
                delete: key => run(() => rows.delete(key)),
            });
            return tx;
        },
    };
    return { open() {
        const request = { result: db };
        queueMicrotask(() => { request.onupgradeneeded?.(); request.onsuccess?.(); });
        return request;
    } };
}
