import { characters, personaId, providerResponse } from './fixtures.mjs';

export async function boot() {
    if (location.hostname !== '127.0.0.1') throw new Error('The harness is loopback-only.');
    const provider = { calls: [], response: providerResponse, error: '', gate: null };
    const generate = async (...args) => {
        provider.calls.push(args);
        await provider.gate;
        if (provider.error) throw new Error(provider.error);
        return provider.response;
    };
    const context = {
        characters: structuredClone(characters), characterId: 0, groupId: null, groups: [], chat: [], chatId: 'fixture-chat',
        name1: 'Test Reader', userAvatar: personaId, extensionSettings: {}, tags: [], tagMap: {},
        powerUserSettings: { personas: { [personaId]: 'Test Reader' }, persona_descriptions: { [personaId]: { description: 'Synthetic persona.' } } },
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
        uuidv4: () => crypto.randomUUID(), getThumbnailUrl: () => '/fixture.png?avatar=synthetic',
        isMobile: () => innerWidth <= 768, getCharacters: async () => {},
        getTokenCountAsync: async () => 100, setExtensionPrompt() {},
        generateRaw: generate,
        ConnectionManagerRequestService: {
            getSupportedProfiles: () => [{ id: 'fixture-provider', name: 'Synthetic provider (no network)' }],
            sendRequest: generate,
        },
        Popup: { show: { confirm: async (title, message) => confirm(`${title}\n\n${message}`), input: async (title, message, value) => prompt(`${title}\n${message}`, value) } },
    };
    globalThis.SillyTavern = { getContext: () => context };
    globalThis.toastr = {
        ...Object.fromEntries(['info', 'success', 'warning', 'error'].map(type => [type, (message, _title, options = {}) => {
            const node = document.createElement('div');
            node.className = `fixture-toast fixture-${type}`;
            node.append(message instanceof Node ? message : document.createTextNode(String(message)));
            node.onHidden = options.onHidden;
            document.querySelector('#fixture-toasts').append(node);
            // No expiry while Undo has focus, as in the host toast contract.
            setTimeout(() => { if (!node.contains(document.activeElement)) globalThis.toastr.clear(node); }, options.timeOut ?? 4000);
            return node;
        }])),
        clear(node) { node?.remove(); node?.onHidden?.(); },
    };
    document.querySelector('#sb_character_shell_close').onclick = () => { document.querySelector('#right-nav-panel').hidden = true; };
    document.querySelector('#sb-home-toggle').onclick = () => { document.querySelector('#right-nav-panel').hidden = false; };
    const api = await import('/src/api.js');
    const ui = await import('/src/ui.js');
    globalThis.hopperHarness = { api, ui, provider, context };
    ui.mountAll();
}

if (typeof window !== 'undefined') await boot();
