import { normalizeSettings } from '../../src/core.js';
import { normalizeFeed } from '../../src/storage.js';

export const account = 'hopper-browser-synthetic';
export const sessionId = 'fixture-timeline';
export const personaId = 'fixture-me.png';
export const characters = [
    { avatar: 'fixture-ada.png', name: 'Ada Fixture', data: { description: 'A fictional gardener used only for tests.' } },
    { avatar: 'fixture-bo.png', name: 'Bo Fixture', data: { description: 'A fictional baker used only for tests.' } },
];
export const profiles = {
    'persona:fixture-me.png': { name: 'Test Reader', handle: 'test_reader', bio: 'Synthetic test persona.', location: 'Fixture town' },
    'character:fixture-ada.png': { name: 'Ada Fixture', handle: 'ada_fixture', bio: 'Synthetic gardener.', location: 'Fixture garden' },
    'character:fixture-bo.png': { name: 'Bo Fixture', handle: 'bo_fixture', bio: 'Synthetic baker.', location: 'Fixture bakery' },
};

export function fixtureStore() {
    const now = Date.now();
    const settings = normalizeSettings({
        profileId: 'fixture-provider', profiles, active: { mode: 'all' }, catchUpHours: 0,
        quotas: { posts: 1, replies: 0, likes: 0, reposts: 0 },
        activeSessionId: sessionId, activeSessionByPersona: { [personaId]: sessionId },
        sessions: { [sessionId]: {
            name: 'Synthetic timeline', personaId, invited: characters.map(item => item.avatar),
            personaProfile: profiles[`persona:${personaId}`], lastRefreshAt: now,
            trends: [{ topic: '#FixtureGarden', posts: 120, createdAt: now }],
        } },
    });
    const feed = normalizeFeed({ version: 1, posts: [
        { id: 'fixture-post', authorKey: 'character:fixture-ada.png', body: 'Synthetic garden update. @test_reader #FixtureGarden', createdAt: now - 1000, authorSnapshot: profiles['character:fixture-ada.png'] },
        { id: 'fixture-own-post', authorKey: `persona:${personaId}`, body: 'My synthetic post for deletion and Undo.', createdAt: now - 2000, authorSnapshot: profiles[`persona:${personaId}`] },
    ], interactions: [
        { id: 'fixture-reply', postId: 'fixture-post', type: 'reply', actorKey: 'character:fixture-bo.png', content: 'A synthetic reply from Bo.', createdAt: now - 500, actorSnapshot: profiles['character:fixture-bo.png'] },
    ] });
    return { format: 1, account, revision: 0, settings, feeds: { [sessionId]: feed } };
}

export const providerResponse = JSON.stringify({
    posts: [{ tempId: 'fixture-generated', authorHandle: 'ada_fixture', content: 'A fresh synthetic provider post.', minutesAgo: 0 }],
    interactions: [], follows: [], strangers: [], trends: [],
    profiles: Object.entries(profiles).map(([key, value]) => ({ entityId: key.slice(key.indexOf(':') + 1), ...value })),
});

export const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
