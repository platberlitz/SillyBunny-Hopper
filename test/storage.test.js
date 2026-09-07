import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/core.js';
import { mergeStore, normalizeFeed } from '../src/storage.js';

const post = (id = 'p', patch = {}) => ({ id, authorKey: 'persona:me', body: 'Original', createdAt: 1, ...patch });
const reaction = (id, patch = {}) => ({ id, postId: 'p', actorKey: 'persona:me', type: 'like', createdAt: 2, ...patch });
const feed = (posts = [post()], interactions = []) => normalizeFeed({ version: 1, posts, interactions });
function store() {
    return {
        format: 1, revision: 1, account: 'alice',
        settings: normalizeSettings({ version: 2, sessions: { main: { name: 'Main', personaId: 'me' } } }),
        feeds: { main: feed() },
    };
}

test('normalise saved rows without object coercion, invalid dates, duplicate ids or lost descriptions', () => {
    let coerced = false;
    const poison = { valueOf() { coerced = true; throw new Error('must not run'); }, toString() { coerced = true; throw new Error('must not run'); } };
    const result = normalizeFeed({ version: 1, epoch: 'reset-1', posts: [
        null, { id: poison, authorKey: 'x' }, { id: 'missing-author' },
        post('p', { body: 'x'.repeat(5000), createdAt: poison, image: { url: '/user/files/picture.png', prompt: 'The existing description', width: 50, height: 60 } }),
        post('p', { body: 'A duplicate must not replace the first' }),
        post('old', { createdAt: Infinity }), post('future', { createdAt: 1e300 }),
        post('string-time', { createdAt: '123' }),
    ], interactions: [
        reaction('bad', { actorKey: poison }), reaction('missing', { postId: 'gone' }),
        reaction('reply', { type: 'reply', content: 'y'.repeat(3000), createdAt: -Infinity }),
        reaction('reply', { type: 'reply', content: 'duplicate' }),
        reaction('invalid-parent', { parentInteractionId: {} }),
    ] });
    assert.equal(coerced, false);
    assert.deepEqual(result.posts.map(item => item.id), ['p', 'old', 'future', 'string-time']);
    assert.equal(result.posts[0].body.length, 4000);
    assert.deepEqual(result.posts.map(item => item.createdAt), [0, 0, 0, 123]);
    assert.equal(result.posts[0].image.prompt, 'The existing description');
    assert.equal(result.posts[0].image.width, 50);
    assert.deepEqual(result.interactions.map(item => item.id), ['reply']);
    assert.equal(result.interactions[0].content.length, 2000);
    assert.equal(result.interactions[0].createdAt, 0);
    assert.equal(result.epoch, 'reset-1');
    assert.deepEqual(normalizeFeed(result), result);
});

test('image URLs allow local paths, credential-free web images and raster data only', () => {
    const accepted = ['', '/user/files/photo.png', 'images/photo.png', '../images/photo.png', 'https://example.org/photo.png', 'http://example.org/photo.png',
        ...['png', 'jpeg', 'webp', 'gif'].map(type => `data:image/${type};base64,aGVsbG8=`),
        'data:image/png,%89PNG%0D%0A%1A%0A',
        `data:image/png;base64,${'a'.repeat(6000)}`];
    const rejected = ['//example.org/photo.png', '/\\example.org/photo.png', 'javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html;base64,aGVsbG8=',
        'data:image/svg+xml;base64,aGVsbG8=', 'https://user:secret@example.org/photo.png', 'https://user@example.org/photo.png', 'https:example.org/photo.png', 'file:///secret'];
    for (const url of accepted) {
        assert.equal(feed([post('p', { image: { url, prompt: 'Description' } })]).posts[0].image.url, url);
    }
    for (const url of rejected) assert.equal(feed([post('p', { image: { url } })]).posts[0].image, null, url);
});

test('filtered poll options remap votes without limiting legitimate saved polls to four options', () => {
    const source = { version: 1, posts: [post('p', { poll: { question: 'Choose', options: [
        { id: 'tea', text: 'Tea' }, { text: '' }, { id: 'coffee', text: 'Coffee' }, null,
        'Juice', { text: 'Milk' }, { text: 'Water' },
    ] } })], interactions: [
        reaction('coffee-vote', { type: 'vote', pollOptionIndex: 2 }),
        reaction('removed-vote', { actorKey: 'other', type: 'vote', pollOptionIndex: 1 }),
        reaction('water-vote', { actorKey: 'historical', type: 'vote', pollOptionIndex: 6 }),
        reaction('string-vote', { actorKey: 'bad', type: 'vote', pollOptionIndex: '0' }),
    ] };
    const before = structuredClone(source);
    const result = normalizeFeed(source);
    assert.equal(result.posts[0].poll.options.length, 5);
    assert.deepEqual(result.interactions.map(item => [item.id, item.pollOptionIndex]), [['coffee-vote', 1], ['water-vote', 4]]);
    assert.deepEqual(source, before);
    assert.deepEqual(normalizeFeed(result), result);
});

test('saved relationship repair retains repeated human comments and self-reactions', () => {
    const result = feed([post()], [
        reaction('self'), reaction('duplicate'),
        reaction('reply', { type: 'reply', content: 'Again', parentInteractionId: 'missing' }),
        reaction('repeat', { type: 'reply', content: 'Again', parentInteractionId: 'reply' }),
        reaction('orphan', { parentInteractionId: 'missing' }),
    ]);
    assert.deepEqual(result.interactions.map(item => item.id), ['self', 'reply', 'repeat']);
    assert.equal(result.interactions[1].parentInteractionId, null);
    assert.equal(result.interactions[2].parentInteractionId, 'reply');
});

test('bad or newer feed envelopes fail closed rather than becoming writable empty history', () => {
    for (const raw of [null, [], {}, { posts: [], interactions: {} }, { version: 2, posts: [], interactions: [] }, { version: {}, posts: [], interactions: [] }, { posts: [], interactions: [], epoch: 1 }]) {
        assert.throws(() => normalizeFeed(raw));
    }
    assert.deepEqual(normalizeFeed({ posts: [], interactions: [] }), { version: 1, posts: [], interactions: [] });
});

test('three-way merge retains independent posts, comments, likes, follows and metadata without mutating inputs', () => {
    const base = store();
    base.settings.sessions.main.strangers = [{ id: 's', name: 'Sam', handle: 'sam', bio: 'Before', createdAt: 1 }];
    base.settings.sessions.main.follows = { me: ['old', 'stay'] };
    base.settings.sessions.main.invited = ['old', 'stay'];
    base.settings.sessions.main.scenarioNoteIds = ['old', 'stay'];
    const local = structuredClone(base);
    const remote = structuredClone(base);
    local.feeds.main.posts.push(...feed([post('local')]).posts);
    remote.feeds.main.posts.push(...feed([post('remote')]).posts);
    local.feeds.main.posts[0].body = 'Edited locally';
    remote.feeds.main.posts[0].image = { url: '/image.png', prompt: 'Remote description' };
    local.feeds.main.interactions.push(reaction('like'));
    remote.feeds.main.interactions.push(reaction('comment', { type: 'reply', content: 'Hello' }));
    for (const key of ['invited', 'scenarioNoteIds']) {
        local.settings.sessions.main[key] = ['stay', 'local'];
        remote.settings.sessions.main[key].push('remote');
    }
    local.settings.sessions.main.follows.me = ['stay', 'local'];
    remote.settings.sessions.main.follows.me.push('remote');
    local.settings.sessions.main.strangers[0].bio = 'Local bio';
    remote.settings.sessions.main.strangers[0].name = 'Remote name';
    remote.settings.sessions.main.strangers.push({ id: 'new', name: 'New', handle: 'new' });
    local.settings.sessions.main.lastRefreshAt = 10;
    remote.settings.sessions.main.lastRefreshAt = 20;
    local.settings.quotas.posts = 1;
    remote.settings.quotas.likes = 2;
    remote.revision = 2;
    const originals = structuredClone([base, local, remote]);
    const merged = mergeStore(base, local, remote);
    assert.equal(merged.revision, 2);
    assert.equal(merged.account, 'alice');
    assert.deepEqual(merged.feeds.main.posts.map(item => item.id), ['p', 'remote', 'local']);
    assert.equal(merged.feeds.main.posts[0].body, 'Edited locally');
    assert.equal(merged.feeds.main.posts[0].image.prompt, 'Remote description');
    assert.deepEqual(merged.feeds.main.interactions.map(item => item.id), ['comment', 'like']);
    for (const list of [merged.settings.sessions.main.invited, merged.settings.sessions.main.scenarioNoteIds, merged.settings.sessions.main.follows.me]) {
        assert.deepEqual(list, ['stay', 'remote', 'local']);
    }
    assert.equal(merged.settings.sessions.main.strangers[0].bio, 'Local bio');
    assert.equal(merged.settings.sessions.main.strangers[0].name, 'Remote name');
    assert.equal(merged.settings.sessions.main.strangers[1].id, 'new');
    assert.equal(merged.settings.sessions.main.lastRefreshAt, 20);
    assert.equal(merged.settings.quotas.posts, 1);
    assert.equal(merged.settings.quotas.likes, 2);
    assert.deepEqual([base, local, remote], originals);
    assert.deepEqual(mergeStore(base, merged, { ...merged, revision: 3 }).feeds, merged.feeds, 'retrying does not duplicate rows');
});

test('own record properties, absent base fields and deletions merge safely, including constructor and __proto__', () => {
    const base = store();
    base.settings.custom = { remove: 'old', unchanged: null };
    const local = structuredClone(base);
    const remote = structuredClone(base);
    delete local.settings.custom.remove;
    local.settings.custom = { ...local.settings.custom, ...JSON.parse('{"__proto__":{"left":1},"constructor":{"left":2}}') };
    remote.settings.custom = { ...remote.settings.custom, ...JSON.parse('{"__proto__":{"right":3},"constructor":{"right":4}}') };
    local.settings.added = { mine: 1 };
    remote.settings.added = { theirs: 2 };
    const merged = mergeStore(base, local, remote);
    assert.equal(Object.hasOwn(merged.settings.custom, 'remove'), false);
    assert.equal(merged.settings.custom.unchanged, null);
    assert.equal(Object.hasOwn(merged.settings.custom, '__proto__'), true);
    assert.deepEqual(merged.settings.custom.__proto__, { right: 3, left: 1 });
    assert.deepEqual(merged.settings.custom.constructor, { right: 4, left: 2 });
    assert.deepEqual(merged.settings.added, { theirs: 2, mine: 1 });
    assert.equal({}.left, undefined);
    assert.equal(Object.getPrototypeOf(merged.settings.custom), Object.prototype);
});

test('deleting a follow key is a set removal, not a conflict with an independent follow addition', () => {
    const base = store();
    base.settings.sessions.main.follows = { constructor: ['old'] };
    const local = structuredClone(base);
    const remote = structuredClone(base);
    delete local.settings.sessions.main.follows.constructor;
    remote.settings.sessions.main.follows.constructor.push('new');
    assert.deepEqual(mergeStore(base, local, remote).settings.sessions.main.follows, { constructor: ['new'] });
    base.settings.sessions.main.follows = { me: ['a', 'b'] };
    local.settings.sessions.main.follows = { me: ['a'] };
    remote.settings.sessions.main.follows = { me: ['b'] };
    assert.deepEqual(mergeStore(base, local, remote).settings.sessions.main.follows, {}, 'independent unfollows leave a canonical empty map');
});

test('same-field edits, changed deletions and arbitrary array replacements report a useful conflict path', () => {
    for (const change of [
        (local, remote) => { local.feeds.main.posts[0].body = 'Mine'; remote.feeds.main.posts[0].body = 'Theirs'; },
        (local, remote) => { local.feeds.main.posts = []; remote.feeds.main.posts[0].body = 'Theirs'; },
        (local, remote) => { local.settings.sessions.main.trends = ['mine']; remote.settings.sessions.main.trends = ['theirs']; },
    ]) {
        const base = store();
        const local = structuredClone(base);
        const remote = structuredClone(base);
        change(local, remote);
        const originals = structuredClone([base, local, remote]);
        assert.throws(() => mergeStore(base, local, remote), /(?:feeds\.main\.posts\.p|settings\.sessions\.main\.trends).*changed on another device/);
        assert.deepEqual([base, local, remote], originals, 'a conflict leaves local content available for recovery');
    }
});

test('new ids stay distinct, equivalent reactions deduplicate, and incompatible new votes or quotes conflict', () => {
    const base = store();
    base.feeds.main = feed([post('p', { poll: { question: '?', options: [{ text: 'A' }, { text: 'B' }] } })]);
    const local = structuredClone(base);
    const remote = structuredClone(base);
    local.feeds.main.interactions = [reaction('local-like'), reaction('local-reply', { type: 'reply', content: 'Same words' })];
    remote.feeds.main.interactions = [reaction('remote-like'), reaction('remote-reply', { type: 'reply', content: 'Same words' })];
    assert.deepEqual(mergeStore(base, local, remote).feeds.main.interactions.map(item => item.id), ['remote-like', 'remote-reply', 'local-reply']);
    local.feeds.main.interactions = [reaction('local-vote', { type: 'vote', pollOptionIndex: 0 })];
    remote.feeds.main.interactions = [reaction('remote-vote', { type: 'vote', pollOptionIndex: 1 })];
    assert.throws(() => mergeStore(base, local, remote), /vote changed on another device/);
    remote.feeds.main.interactions[0].pollOptionIndex = 0;
    assert.deepEqual(mergeStore(base, local, remote).feeds.main.interactions.map(item => item.id), ['remote-vote']);
    local.feeds.main.interactions = [reaction('local-quote', { type: 'repost', content: 'Mine' })];
    remote.feeds.main.interactions = [reaction('remote-quote', { type: 'repost', content: 'Theirs' })];
    assert.throws(() => mergeStore(base, local, remote), /repost changed on another device/);
    local.feeds.main.posts.push(post('same-new-id', { body: 'Mine' }));
    remote.feeds.main.posts.push(post('same-new-id', { body: 'Theirs' }));
    assert.throws(() => mergeStore(base, local, remote), /same-new-id\.body changed on another device/);
});

test('post, reaction and stranger deletions survive unrelated edits and cannot revive dependent reactions', () => {
    const base = store();
    base.feeds.main = feed([post(), post('other')], [reaction('old-like')]);
    base.settings.sessions.main.strangers = [{ id: 'old', name: 'Old' }];
    const local = structuredClone(base);
    const remote = structuredClone(base);
    local.feeds.main.posts = local.feeds.main.posts.filter(item => item.id !== 'p');
    local.feeds.main.interactions = [];
    local.settings.sessions.main.strangers = [];
    remote.feeds.main.interactions.push(reaction('new-like', { actorKey: 'other' }), reaction('elsewhere', { postId: 'other' }));
    remote.settings.tone = 'Remote setting';
    const merged = mergeStore(base, local, remote);
    assert.deepEqual(merged.feeds.main.posts.map(item => item.id), ['other']);
    assert.deepEqual(merged.feeds.main.interactions.map(item => item.id), ['elsewhere']);
    assert.deepEqual(merged.settings.sessions.main.strangers, []);
    assert.equal(merged.settings.tone, 'Remote setting');
});

test('session deletion conflicts with concurrent feed or session edits but not with an unchanged session', () => {
    const base = store();
    const local = structuredClone(base);
    delete local.settings.sessions.main;
    delete local.feeds.main;
    assert.deepEqual(mergeStore(base, local, base).feeds, {});
    const remote = structuredClone(base);
    remote.feeds.main.posts.push(post('during-deletion'));
    assert.throws(() => mergeStore(base, local, remote), /settings\.sessions\.main changed on another device/);
    assert.throws(() => mergeStore(base, remote, local), /changed on another device/);
    remote.feeds = structuredClone(base.feeds);
    remote.settings.sessions.main.name = 'Renamed';
    assert.throws(() => mergeStore(base, local, remote), /changed on another device/);
});

test('reset epochs conflict with concurrent timeline changes and accept only equivalent resets', () => {
    const base = store();
    base.feeds.main.epoch = 'old';
    const local = structuredClone(base);
    local.feeds.main = { ...feed([]), epoch: 'mine' };
    assert.equal(mergeStore(base, local, base).feeds.main.epoch, 'mine');
    const remote = structuredClone(base);
    remote.feeds.main.posts.push(post('during-reset'));
    assert.throws(() => mergeStore(base, local, remote), /feeds\.main\.reset changed on another device/);
    assert.throws(() => mergeStore(base, remote, local), /changed on another device/);
    remote.feeds = structuredClone(base.feeds);
    remote.settings.sessions.main.follows = { me: ['new'] };
    assert.throws(() => mergeStore(base, local, remote), /changed on another device/);
    remote.settings = structuredClone(base.settings);
    remote.feeds.main = { ...feed([]), epoch: 'theirs' };
    assert.equal(mergeStore(base, local, remote).feeds.main.epoch, 'theirs');
    local.feeds.main.posts.push(post('after-reset'));
    assert.throws(() => mergeStore(base, local, remote), /changed on another device/);
    local.feeds.main.posts = [];
    local.settings.sessions.main.name = 'Also edited';
    assert.throws(() => mergeStore(base, local, remote), /changed on another device/);
});

test('unrelated timelines can change during a reset, and timeline selection remains device-local', () => {
    const base = store();
    base.settings.sessions.second = { ...base.settings.sessions.main, id: 'second', name: 'Second' };
    base.feeds.second = feed([]);
    base.settings.activeSessionId = 'main';
    const local = structuredClone(base);
    const remote = structuredClone(base);
    local.feeds.main = { ...feed([]), epoch: 'reset' };
    remote.feeds.second.posts.push(post('independent'));
    local.settings.activeSessionByPersona = { me: 'main' };
    remote.settings.activeSessionByPersona = { me: 'second' };
    remote.settings.activeSessionId = 'second';
    const merged = mergeStore(base, local, remote);
    assert.equal(merged.feeds.main.epoch, 'reset');
    assert.equal(merged.feeds.second.posts[0].id, 'independent');
    assert.equal(merged.settings.activeSessionId, 'main');
    assert.deepEqual(merged.settings.activeSessionByPersona, { me: 'main' });
    assert.equal(mergeStore(base, base, remote).settings.activeSessionId, 'main', 'even an otherwise unchanged local store keeps its selection');
});

test('merge refuses cross-account, missing-feed and newer-format stores', () => {
    const base = store();
    assert.throws(() => mergeStore(base, base, { ...base, account: 'someone-else' }), /account changed/);
    assert.throws(() => mergeStore(base, base, { ...base, format: 2 }), /newer/);
    assert.throws(() => mergeStore(base, base, { ...base, feeds: {} }), /do not match/);
});

test('new human replies and quotes conflict with concurrent root or parent deletion in either direction', () => {
    for (const type of ['reply', 'repost']) {
        for (const target of ['post', 'parent']) {
            const base = store();
            base.feeds.main = feed([post()], [reaction('parent', { type: 'reply', content: 'Parent' })]);
            const local = structuredClone(base);
            const remote = structuredClone(base);
            local.feeds.main.interactions.push(reaction('human', { type, content: 'Human words', parentInteractionId: target === 'parent' ? 'parent' : null }));
            if (target === 'post') remote.feeds.main = feed([]);
            else remote.feeds.main.interactions = [];
            const originals = structuredClone([base, local, remote]);
            assert.throws(() => mergeStore(base, local, remote), /human\.deleted-target/);
            assert.throws(() => mergeStore(base, remote, local), /human\.deleted-target/);
            assert.deepEqual([base, local, remote], originals);
            const generated = mergeStore(base, local, remote, { discardableInteractions: { main: ['human'] } });
            assert.ok(!generated.feeds.main.interactions.some(item => item.id === 'human'));
        }
    }
});

test('edited existing answerable rows cannot be discarded by the generated-id exception', () => {
    for (const type of ['reply', 'repost']) {
        const base = store();
        base.feeds.main = feed([post()], [reaction('human', { type, content: 'Original words' })]);
        const local = structuredClone(base);
        const remote = structuredClone(base);
        local.feeds.main.interactions[0].content = 'Edited human words';
        remote.feeds.main.posts = [];
        assert.throws(() => mergeStore(base, local, remote, { discardableInteractions: { main: ['human'] } }), /human\.deleted-target/);
        assert.throws(() => mergeStore(base, remote, local), /human\.deleted-target/);
    }
});
