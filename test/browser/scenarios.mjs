import assert from 'node:assert/strict';
import { account, sessionId, imageBase64 } from './fixtures.mjs';

const composer = page => page.locator('[data-focus-key="post-composer"]');
const key = (page, value) => page.locator(`[data-focus-key="${value}"]`);
const feed = harness => (harness.control.pluginAvailable ? harness.store.value : JSON.parse(harness.hostFiles.get('/user/files/hopper-store.json'))).feeds[sessionId];
const saved = page => page.waitForFunction(() => (document.querySelector('.sbtw-save-status')?.dataset.state ?? document.querySelector('.sbtw-shell')?.dataset.saveState ?? window.hopperHarness?.api?.getSaveStatus()?.state) === 'saved');
const flush = async page => { await page.evaluate(() => hopperHarness.api.flushFeed()); await saved(page); };
const text = async (locator, pattern) => assert.match(await locator.innerText(), pattern);
const focus = async locator => assert.equal(await locator.evaluate(node => node === document.activeElement), true);

async function exportRecovery(page) {
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Export recovery', exact: true }).click(),
    ]);
    const stream = await download.createReadStream();
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks));
}

async function overlappingWrites(harness, action) {
    const arrivals = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    // Hold the first POST until the second arrives, proving a stale-revision race, not sequential saves.
    harness.store.before = async (method, body) => {
        if (method !== 'POST' || arrivals.length >= 2) return;
        arrivals.push(body);
        if (arrivals.length === 2) release();
        await gate;
    };
    let timer;
    try {
        const result = await Promise.race([
            action(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Overlapping writes timed out; ${arrivals.length} POSTs arrived`)), 8000); }),
        ]);
        assert.equal(arrivals.length, 2, 'both tabs must submit a write');
        assert.equal(arrivals[0].revision, arrivals[1].revision, 'both writes must race on the same server revision');
        return result;
    } finally {
        clearTimeout(timer);
        harness.store.before = null;
        release();
    }
}

export async function open(page, origin) {
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.locator('#sbtw-launch-button').click();
    await composer(page).waitFor();
    await flush(page);
}

export const scenarios = [
    ['layout-and-host-navigation', async (page, harness, width) => {
        await open(page, harness.origin);
        assert.equal(await page.locator('#send_form').isVisible(), false);
        assert.equal(await page.locator('#sb-home-toggle').isVisible(), true);
        assert.equal(await page.locator('#sb_character_mode_toggle #sbtw-launch-button').count(), 0);
        assert.equal(await page.locator('#sbtw-launch-button').getAttribute('aria-pressed'), 'true');
        const geometry = await page.evaluate(() => {
            const shell = document.querySelector('.sbtw-shell');
            const main = document.querySelector('.sbtw-main');
            return { document: document.documentElement.scrollWidth, shell: shell.getBoundingClientRect().toJSON(), main: main.getBoundingClientRect().toJSON(), mainScroll: main.scrollWidth, mainWidth: main.clientWidth, display: getComputedStyle(shell).display };
        });
        assert.equal(geometry.display, 'grid', 'actual Hopper stylesheet loaded');
        assert.ok(geometry.document <= width + 1, `document overflow: ${JSON.stringify(geometry)}`);
        assert.ok(geometry.shell.right <= width + 1 && geometry.shell.left >= -1);
        assert.ok(geometry.main.height > 100 && geometry.main.width > 200);
        assert.ok(geometry.mainScroll <= geometry.mainWidth + 1, `timeline horizontal overflow: ${geometry.mainScroll}px content in ${geometry.mainWidth}px viewport`);
        await key(page, 'nav:settings').click();
        await focus(page.locator('.sbtw-main'));
        await key(page, 'nav:timeline').click();
        await page.locator('#sb-home-toggle').click();
        await page.locator('.sbtw-shell').waitFor({ state: 'detached' });
        assert.equal(await page.locator('#send_form').isVisible(), true);
        assert.equal(await page.locator('#sbtw-launch-button').getAttribute('aria-pressed'), 'false');
    }],
    ['draft-publish-reload', async (page, harness) => {
        await open(page, harness.origin);
        await composer(page).fill('A synthetic draft that survives reload.');
        assert.ok(await page.evaluate(() => Object.keys(localStorage).some(name => name.startsWith('hopper:draft:'))));
        await open(page, harness.origin);
        assert.equal(await composer(page).inputValue(), 'A synthetic draft that survives reload.');
        const initialPosts = feed(harness).posts.length;
        await composer(page).press('Control+Enter');
        assert.equal(await composer(page).inputValue(), '');
        await flush(page);
        assert.equal(feed(harness).posts.length, initialPosts + 1);
        assert.equal(await page.evaluate(() => hopperHarness.provider.calls.length), 0);
        await open(page, harness.origin);
        assert.equal(await composer(page).inputValue(), '');
        await text(page.locator('.sbtw-main'), /A synthetic draft that survives reload\./);
    }],
    ['two-tabs-independent-posts', async (page, harness) => {
        const other = await page.context().newPage();
        const tabs = [page, other];
        for (const tab of tabs) await open(tab, harness.origin);
        const initial = structuredClone(feed(harness));
        const bodies = ['Synthetic independent post from tab A.', 'Synthetic independent post from tab B.'];
        await Promise.all(tabs.map((tab, index) => composer(tab).fill(bodies[index])));
        assert.deepEqual(await Promise.all(tabs.map(tab => composer(tab).inputValue())), bodies, 'each tab keeps its own input');
        await overlappingWrites(harness, async () => {
            await Promise.all(tabs.map(tab => composer(tab).press('Control+Enter')));
            await Promise.all(tabs.map(tab => tab.evaluate(() => hopperHarness.api.flushFeed())));
        });
        assert.equal(feed(harness).posts.length, initial.posts.length + 2);
        for (const body of bodies) assert.equal(feed(harness).posts.filter(post => post.body === body).length, 1);
        assert.deepEqual(feed(harness).posts.filter(post => initial.posts.some(old => old.id === post.id)), initial.posts);
        assert.deepEqual(feed(harness).interactions, initial.interactions);
        for (const tab of tabs) assert.equal(await tab.evaluate(() => hopperHarness.provider.calls.length), 0);
        const statuses = await Promise.all(tabs.map(tab => tab.evaluate(() => ({
            ...hopperHarness.api.getSaveStatus(),
            visible: document.querySelector('.sbtw-save-status')?.textContent,
            drafts: Object.entries(localStorage).filter(([key]) => key.startsWith('hopper:draft:'))
                .map(([, value]) => JSON.parse(value).value),
        }))));
        assert.deepEqual(statuses.map(status => status.state), ['saved', 'saved'], `Both posts survived, but save status remained stale: ${JSON.stringify(statuses)}`);
        for (const tab of tabs) {
            await open(tab, harness.origin);
            assert.equal(await composer(tab).inputValue(), '');
            for (const body of bodies) await tab.getByText(body, { exact: true }).waitFor();
            assert.equal(await tab.evaluate(() => hopperHarness.provider.calls.length), 0);
        }
    }],
    ['two-tabs-independent-edits', async (page, harness) => {
        const tabs = [page, await page.context().newPage()];
        for (const tab of tabs) {
            await open(tab, harness.origin);
            await key(tab, 'nav:settings').click();
            await key(tab, 'group:Your profile').click();
        }
        const initial = structuredClone(harness.store.value);
        const edits = [['Bio', 'Synthetic bio edited in tab A.'], ['Location', 'Synthetic location edited in tab B.']];
        await overlappingWrites(harness, async () => {
            await Promise.all(tabs.map((tab, index) => key(tab, `field:${edits[index][0]}`).fill(edits[index][1])));
            await Promise.all(tabs.map((tab, index) => key(tab, `field:${edits[index][0]}`).press('Tab')));
            await Promise.all(tabs.map(flush));
        });
        const expected = { ...initial.settings.sessions[sessionId].personaProfile, bio: edits[0][1], location: edits[1][1] };
        assert.deepEqual(harness.store.value.settings.sessions[sessionId].personaProfile, expected);
        assert.deepEqual(harness.store.value.feeds, initial.feeds, 'editing settings must not lose timeline data');
        for (const tab of tabs) {
            assert.equal(await tab.evaluate(() => hopperHarness.provider.calls.length), 0);
            await open(tab, harness.origin);
            await key(tab, 'nav:settings').click();
            await key(tab, 'group:Your profile').click();
            for (const [field, value] of edits) assert.equal(await key(tab, `field:${field}`).inputValue(), value);
        }
    }],
    ['two-tabs-same-field-recovery', async (page, harness) => {
        const tabs = [page, await page.context().newPage()];
        for (const tab of tabs) {
            await open(tab, harness.origin);
            await key(tab, 'nav:settings').click();
            await key(tab, 'group:Your profile').click();
        }
        const initial = structuredClone(harness.store.value);
        const values = ['Synthetic conflicting bio from tab A.', 'Synthetic conflicting bio from tab B.'];
        const results = await overlappingWrites(harness, async () => {
            await Promise.all(tabs.map((tab, index) => key(tab, 'field:Bio').fill(values[index])));
            await Promise.all(tabs.map(tab => key(tab, 'field:Bio').press('Tab')));
            return Promise.all(tabs.map(tab => tab.evaluate(async () => {
                try { await hopperHarness.api.flushFeed(); return null; }
                catch (error) { return error.message; }
            })));
        });
        assert.equal(results.filter(result => result === null).length, 1, JSON.stringify(results));
        const loser = results.findIndex(result => result !== null);
        const winner = 1 - loser;
        assert.match(results[loser], /settings\.sessions\.fixture-timeline\.personaProfile\.bio changed on another device/);
        await saved(tabs[winner]);
        const recoveryTab = tabs[loser];
        await text(recoveryTab.locator('.sbtw-save-status'), /changed on another device.*kept/);
        assert.equal(await recoveryTab.locator('.sbtw-save-status').getAttribute('data-state'), 'error');
        assert.equal(await key(recoveryTab, 'retry-save').isVisible(), true);
        assert.equal(await key(recoveryTab, 'field:Bio').inputValue(), values[loser]);
        assert.equal(harness.store.value.settings.sessions[sessionId].personaProfile.bio, values[winner]);
        assert.deepEqual(harness.store.value.feeds, initial.feeds);
        await key(recoveryTab, 'recovery').click();
        const exported = await exportRecovery(recoveryTab);
        assert.equal(exported.account, account);
        const pending = exported.pending.filter(entry => !entry.archived);
        assert.ok(pending.some(entry => entry.local.settings.sessions[sessionId].personaProfile.bio === values[loser]), 'IndexedDB export retains the rejected edit');
        assert.equal(exported.current.local.settings.sessions[sessionId].personaProfile.bio, values[loser]);
        // Reopen the losing tab while its peer stays alive: recovery must still expose both versions.
        await recoveryTab.reload({ waitUntil: 'networkidle' });
        await recoveryTab.locator('#sbtw-launch-button').click();
        await key(recoveryTab, 'retry-save').waitFor();
        await text(recoveryTab.locator('.sbtw-save-status'), /changed on another device.*kept/);
        await key(recoveryTab, 'nav:settings').click();
        await key(recoveryTab, 'recovery').click();
        const reopened = await exportRecovery(recoveryTab);
        assert.equal(reopened.current.base.settings.sessions[sessionId].personaProfile.bio, values[winner]);
        assert.ok(reopened.pending.some(entry => !entry.archived && entry.local.settings.sessions[sessionId].personaProfile.bio === values[loser]));
        assert.equal(harness.store.value.settings.sessions[sessionId].personaProfile.bio, values[winner]);
        for (const tab of tabs) assert.equal(await tab.evaluate(() => hopperHarness.provider.calls.length), 0);
    }],
    ['draft-browser-restart', async (page, harness, _width, restart) => {
        await open(page, harness.origin);
        const initial = structuredClone(feed(harness));
        const draft = 'Synthetic post draft surviving a complete browser restart.';
        const replyDraft = 'Synthetic nested reply draft surviving a complete browser restart.';
        await composer(page).fill(draft);
        await page.locator('[data-reply-id="fixture-reply"]').getByRole('button', { name: /^Reply/ }).click();
        await page.locator('.sbtw-reply-composer textarea').fill(replyDraft);
        const stored = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('hopper:draft:')));
        assert.ok(stored.some(([, value]) => JSON.parse(value).value?.draft.text === draft));
        assert.equal(await page.evaluate(() => hopperHarness.provider.calls.length), 0);
        const previous = page;
        page = await restart();
        assert.equal(previous.isClosed(), true);
        await open(page, harness.origin);
        assert.equal(await composer(page).inputValue(), draft);
        assert.deepEqual(await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('hopper:draft:'))), stored, 'draft records survive on disk without reinjection');
        await page.locator('[data-reply-id="fixture-reply"]').getByRole('button', { name: /^Reply/ }).click();
        assert.equal(await page.locator('.sbtw-reply-composer textarea').inputValue(), replyDraft);
        assert.deepEqual(feed(harness), initial, 'restart must not silently publish drafts');
        await page.locator('.sbtw-reply-composer textarea').press('Control+Enter');
        await composer(page).press('Control+Enter');
        await flush(page);
        assert.equal(feed(harness).posts.filter(post => post.body === draft).length, 1);
        const replies = feed(harness).interactions.filter(reply => reply.content === replyDraft);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].postId, 'fixture-post');
        assert.equal(replies[0].parentInteractionId, 'fixture-reply');
        assert.equal(await page.evaluate(() => hopperHarness.provider.calls.length), 0);
        page = await restart();
        await open(page, harness.origin);
        assert.equal(await composer(page).inputValue(), '');
        await page.locator('[data-reply-id="fixture-reply"]').getByRole('button', { name: /^Reply/ }).click();
        assert.equal(await page.locator('.sbtw-reply-composer textarea').inputValue(), '', 'published reply draft must not return after another process restart');
        await page.getByText(draft, { exact: true }).waitFor();
        await page.getByText(replyDraft, { exact: true }).waitFor();
        assert.equal(feed(harness).posts.length, initial.posts.length + 1);
        assert.equal(feed(harness).interactions.length, initial.interactions.length + 1);
        assert.equal(await page.evaluate(() => hopperHarness.provider.calls.length), 0);
    }, { restart: true }],
    ['reply-target-and-reply-draft', async (page, harness) => {
        await open(page, harness.origin);
        const reply = page.locator('[data-reply-id="fixture-reply"]');
        await reply.getByRole('button', { name: /^Reply/ }).click();
        const field = page.locator('.sbtw-reply-composer textarea');
        await focus(field);
        await field.fill('Synthetic nested reply draft.');
        await open(page, harness.origin);
        await reply.getByRole('button', { name: /^Reply/ }).click();
        assert.equal(await field.inputValue(), 'Synthetic nested reply draft.');
        await field.press('Control+Enter');
        await flush(page);
        const sent = feed(harness).interactions.find(item => item.content === 'Synthetic nested reply draft.');
        assert.equal(sent?.postId, 'fixture-post');
        assert.equal(sent?.parentInteractionId, 'fixture-reply');
        await open(page, harness.origin);
        await text(page.locator('.sbtw-main'), /Synthetic nested reply draft\./);
    }],
    ['keyboard-mention-and-focus', async (page, harness) => {
        await open(page, harness.origin);
        await composer(page).fill('@ada');
        await page.getByRole('listbox', { name: 'Accounts to mention' }).waitFor();
        await composer(page).press('Shift+Tab');
        assert.equal(await composer(page).inputValue(), '@ada', 'Shift+Tab must not insert a mention');
        assert.equal(await composer(page).evaluate(node => node === document.activeElement), false);
        await composer(page).fill('@ada');
        await composer(page).press('Tab');
        assert.equal(await composer(page).inputValue(), '@ada_fixture ');
        await focus(composer(page));
        await composer(page).fill('@bo');
        await composer(page).press('Escape');
        assert.equal(await composer(page).getAttribute('aria-expanded'), 'false');
        await key(page, 'nav:settings').click();
        await focus(page.locator('.sbtw-main'));
        // Opening a settings group and changing a native checkbox must keep keyboard focus.
        const invite = page.locator('[data-focus-key="invite:fixture-bo.png"]');
        await invite.waitFor();
        await invite.focus();
        await invite.press('Space');
        await focus(invite);
        await flush(page);
        assert.equal(harness.store.value.settings.sessions[sessionId].invited.includes('fixture-bo.png'), false);
    }],
    ['pending-upload', async (page, harness) => {
        await open(page, harness.origin);
        let release;
        harness.control.uploadGate = new Promise(resolve => { release = resolve; });
        try {
            await composer(page).fill('Synthetic post waiting for its image.');
            await page.locator('.sbtw-composer input[type="file"]').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from(imageBase64, 'base64') });
            await page.getByText('Uploading image. Wait or cancel before posting.', { exact: true }).waitFor();
            assert.equal(await key(page, 'publish').isDisabled(), true);
            const count = feed(harness).posts.length;
            await composer(page).press('Control+Enter');
            await text(page.locator('.sbtw-status'), /Wait for the image upload/);
            assert.equal(feed(harness).posts.length, count);
            await page.getByRole('button', { name: 'Cancel image', exact: true }).click();
            assert.equal(await key(page, 'publish').isEnabled(), true);
            const response = page.waitForResponse(url => url.url().endsWith('/api/files/upload'));
            release();
            await response;
            await page.waitForLoadState('networkidle');
            assert.equal(await page.locator('.sbtw-attachment').count(), 0, 'late upload must not return after cancellation');
            await key(page, 'publish').click();
            await flush(page);
            assert.equal(feed(harness).posts.at(-1).image, null);
        } finally { release(); }
    }],
    ['offline-recovery-and-save-status', async (page, harness) => {
        await open(page, harness.origin);
        harness.control.failWrites = true;
        await composer(page).fill('Synthetic post recovered after an outage.');
        await key(page, 'publish').click();
        await page.waitForFunction(() => document.querySelector('.sbtw-save-status')?.dataset.state === 'saving');
        await page.evaluate(() => hopperHarness.api.flushFeed().catch(() => {}));
        await text(page.locator('.sbtw-save-status'), /Synthetic storage outage/);
        assert.equal(await key(page, 'retry-save').isVisible(), true);
        assert.equal(feed(harness).posts.some(item => item.body.includes('recovered after an outage')), false);
        const pending = await page.evaluate(async account => (await import('/src/recovery.js')).browserRecovery().list(account), account);
        assert.ok(pending.some(item => item.local.feeds['fixture-timeline'].posts.some(post => post.body.includes('recovered after an outage'))), 'real IndexedDB contains recovery');
        harness.control.failWrites = false;
        await open(page, harness.origin);
        assert.equal(feed(harness).posts.filter(item => item.body.includes('recovered after an outage')).length, 1);
        await text(page.locator('.sbtw-main'), /Synthetic post recovered after an outage/);
        await saved(page);
        assert.equal((await page.evaluate(async account => (await import('/src/recovery.js')).browserRecovery().list(account), account)).filter(item => !item.archived).length, 0);
    }],
    ['read-failure-retry', async (page, harness) => {
        harness.control.failReads = true;
        await page.goto(harness.origin, { waitUntil: 'networkidle' });
        await page.locator('#sbtw-launch-button').click();
        await page.getByRole('button', { name: 'Try again', exact: true }).waitFor();
        assert.equal(await composer(page).count(), 0);
        await text(page.locator('.sbtw-shell'), /Synthetic storage outage/);
        harness.control.failReads = false;
        await page.getByRole('button', { name: 'Try again', exact: true }).click();
        await composer(page).waitFor();
        await flush(page);
        assert.equal(feed(harness).posts.length, 2);
    }],
    ['retry-save-and-discard-pending', async (page, harness) => {
        await open(page, harness.origin);
        harness.control.failWrites = true;
        await composer(page).fill('Synthetic post saved by Retry.');
        await key(page, 'publish').click();
        await page.evaluate(() => hopperHarness.api.flushFeed().catch(() => {}));
        await key(page, 'retry-save').waitFor();
        harness.control.failWrites = false;
        await key(page, 'retry-save').click();
        await saved(page);
        assert.equal(feed(harness).posts.filter(item => item.body === 'Synthetic post saved by Retry.').length, 1);
        harness.control.failWrites = true;
        await composer(page).fill('Synthetic pending post to discard.');
        await key(page, 'publish').click();
        await page.evaluate(() => hopperHarness.api.flushFeed().catch(() => {}));
        await composer(page).fill('Synthetic draft kept after discarding pending changes.');
        await key(page, 'nav:settings').click();
        await key(page, 'recovery').click();
        harness.control.failWrites = false;
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Discard pending changes and reload', exact: true }).click();
        await page.waitForFunction(() => !document.querySelector('.sbtw-main')?.textContent.includes('Synthetic pending post to discard.'));
        await composer(page).waitFor();
        await flush(page);
        assert.equal(feed(harness).posts.some(item => item.body === 'Synthetic pending post to discard.'), false);
        assert.equal(await composer(page).inputValue(), 'Synthetic draft kept after discarding pending changes.');
    }],
    ['draft-conflict-export-discard', async (page, harness) => {
        await open(page, harness.origin);
        await composer(page).fill('Synthetic draft version one.');
        await page.evaluate(() => {
            const key = Object.keys(localStorage).find(key => key.startsWith('hopper:draft:'));
            const entry = JSON.parse(localStorage.getItem(key));
            entry.owner = 'synthetic-other-tab';
            entry.token = 'synthetic-conflicting-token';
            entry.key = `${key}:synthetic-other-tab`;
            entry.value.draft.text = 'Synthetic draft version two.';
            localStorage.setItem(entry.key, JSON.stringify(entry));
        });
        await page.reload({ waitUntil: 'networkidle' });
        await page.locator('#sbtw-launch-button').click();
        await key(page, 'nav:settings').click();
        await page.getByRole('button', { name: 'Discard draft versions', exact: true }).waitFor();
        await key(page, 'nav:timeline').click();
        assert.equal(await composer(page).count(), 0, 'conflicting drafts must block editing');
        await text(page.locator('.sbtw-save-status'), /different drafts/);
        await key(page, 'nav:settings').click();
        const exported = await exportRecovery(page);
        assert.equal(exported.account, account);
        assert.ok(exported.drafts.some(item => item.value?.draft.text === 'Synthetic draft version one.'));
        assert.ok(exported.drafts.some(item => item.value?.draft.text === 'Synthetic draft version two.'));
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Discard draft versions', exact: true }).click();
        await key(page, 'nav:timeline').click();
        await composer(page).waitFor();
        assert.equal(await composer(page).inputValue(), '');
        await saved(page);
    }],
    ['reset-invalidates-undo', async (page, harness) => {
        await open(page, harness.origin);
        page.once('dialog', dialog => dialog.accept());
        await key(page, 'delete-post:fixture-own-post').click();
        const undo = page.getByRole('button', { name: 'Undo', exact: true });
        await undo.waitFor();
        await focus(undo);
        await undo.click();
        await key(page, 'delete-post:fixture-own-post').waitFor();
        page.once('dialog', dialog => dialog.accept());
        await key(page, 'delete-post:fixture-own-post').click();
        await undo.waitFor();
        await page.evaluate(() => { window.staleUndo = document.querySelector('.sbtw-undo-button'); });
        await composer(page).fill('Synthetic draft retained by reset.');
        await key(page, 'nav:settings').click();
        page.once('dialog', dialog => dialog.accept());
        await page.getByRole('button', { name: 'Reset the timeline', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.sbtw-status')?.textContent.startsWith('Timeline reset:'));
        assert.equal(await undo.count(), 0);
        await page.evaluate(() => staleUndo.click());
        await flush(page);
        assert.equal(feed(harness).posts.length, 0);
        assert.equal(feed(harness).interactions.length, 0);
        assert.ok(feed(harness).epoch);
        await open(page, harness.origin);
        assert.equal(await composer(page).inputValue(), 'Synthetic draft retained by reset.');
        assert.equal(await page.locator('[data-post-id]').count(), 0);
    }],
    ['provider-status-stop-and-success', async (page, harness) => {
        await open(page, harness.origin);
        await page.evaluate(() => { hopperHarness.provider.gate = new Promise(resolve => { hopperHarness.provider.release = resolve; }); });
        const count = feed(harness).posts.length;
        await page.getByRole('button', { name: 'Refresh timeline', exact: true }).click();
        await page.waitForFunction(() => hopperHarness.provider.calls.length === 1);
        await page.getByRole('button', { name: 'Stop', exact: true }).click();
        await text(page.locator('.sbtw-status'), /Stopping/);
        await page.evaluate(() => { hopperHarness.provider.release(); hopperHarness.provider.gate = null; });
        await page.waitForFunction(() => document.querySelector('.sbtw-status')?.textContent === 'Refresh stopped.');
        assert.equal(feed(harness).posts.length, count);
        await page.getByRole('button', { name: 'Refresh timeline', exact: true }).click();
        await page.getByText('A fresh synthetic provider post.', { exact: true }).waitFor();
        await saved(page);
        assert.equal(feed(harness).posts.length, count + 1);
        assert.equal(await page.evaluate(() => hopperHarness.provider.calls.length), 2);
        await page.evaluate(() => { hopperHarness.provider.error = 'Synthetic provider failure.'; });
        await page.getByRole('button', { name: 'Refresh timeline', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('.sbtw-status')?.textContent === 'Synthetic provider failure.');
        assert.equal(await page.getByRole('button', { name: 'Refresh timeline', exact: true }).isEnabled(), true);
        assert.equal(feed(harness).posts.length, count + 1);
    }],
];

// Exercise the same UI assertions against host-file storage, including real process restarts.
for (const name of ['draft-publish-reload', 'reply-target-and-reply-draft', 'pending-upload', 'draft-browser-restart']) {
    const [, scenario, options] = scenarios.find(([candidate]) => candidate === name);
    scenarios.push([`standalone-${name}`, scenario, { ...options, mode: 'extension' }]);
}

scenarios.push(
    ['standalone-first-launch', async (page, harness) => {
        const original = harness.hostFiles.get('/user/files/hopper-store.json');
        await open(page, harness.origin);
        await key(page, 'nav:settings').click();
        await text(page.locator('.sbtw-storage-mode'), /Extension storage: use one tab\/device at a time.*Server plugin optional/);
        assert.equal(await page.locator('.sbtw-storage-mode').isVisible(), true);
        await key(page, 'nav:timeline').click();
        assert.equal(await key(page, 'retry-save').isVisible(), false, 'the information hint is not a save failure');
        assert.equal(feed(harness).posts.length, 2);
        assert.deepEqual(feed(harness), JSON.parse(original).feeds[sessionId], 'marking the timeline seen must preserve its posts and replies');
        assert.deepEqual(harness.store.value, JSON.parse(original), 'standalone mode must not write the server store');
        const paths = harness.control.requests.map(request => request.path);
        const probe = paths.indexOf('/api/plugins/hopper/store');
        const identity = paths.indexOf('/api/users/me');
        const marker = paths.indexOf('/user/files/hopper-server-storage.json');
        const file = paths.indexOf('/user/files/hopper-store.json');
        assert.ok(probe >= 0 && identity > probe && marker > identity && file > marker, 'probe plugin, identify account, check marker, then read file');
        assert.equal(paths.includes('/api/settings/get'), false, 'an existing file must not import legacy settings');
        assert.equal(await page.evaluate(() => hopperHarness.provider.calls.length), 0);
    }, { mode: 'extension' }],
    ['standalone-upload-failure-recovery', async (page, harness) => {
        await open(page, harness.origin);
        const original = harness.hostFiles.get('/user/files/hopper-store.json');
        const body = 'Synthetic recovered UTF-8 post: caf\u00e9 \u65e5\u672c\u8a9e \ud83d\udc07';
        harness.control.failWrites = true;
        await composer(page).fill(body);
        await key(page, 'publish').click();
        await page.evaluate(() => hopperHarness.api.flushFeed().catch(() => {}));
        await text(page.locator('.sbtw-save-status'), /file could not be saved \(503\).*kept for recovery/);
        assert.equal(harness.hostFiles.get('/user/files/hopper-store.json'), original);
        await key(page, 'nav:settings').click();
        await key(page, 'recovery').click();
        const recovery = await exportRecovery(page);
        assert.equal(recovery.account, account);
        assert.ok(recovery.pending.some(entry => !entry.archived && entry.local.feeds[sessionId].posts.some(post => post.body === body)));
        harness.control.failWrites = false;
        const requests = harness.control.requests.length;
        await open(page, harness.origin);
        assert.equal(feed(harness).posts.filter(post => post.body === body).length, 1);
        const writes = harness.control.requests.slice(requests);
        const upload = writes.findIndex(request => request.method === 'POST' && request.path === '/api/files/upload');
        assert.ok(upload >= 0, 'recovery uploads the whole store');
        assert.ok(writes.slice(upload + 1).some(request => request.method === 'GET' && request.path === '/user/files/hopper-store.json'), 'upload must be read back before saved status');
        assert.equal(writes.some(request => request.method === 'POST' && request.path === '/api/plugins/hopper/store'), false);
        await page.getByText(body, { exact: true }).waitFor();
        await open(page, harness.origin);
        assert.equal(feed(harness).posts.filter(post => post.body === body).length, 1);
        assert.equal(await composer(page).inputValue(), '');
    }, { mode: 'extension' }],
    ['plugin-503-never-falls-back', async (page, harness) => {
        harness.control.failReads = true;
        const files = [...harness.hostFiles];
        await page.goto(harness.origin, { waitUntil: 'networkidle' });
        await page.locator('#sbtw-launch-button').click();
        await page.getByRole('button', { name: 'Try again', exact: true }).waitFor();
        await text(page.locator('.sbtw-shell'), /Synthetic storage outage/);
        assert.equal(await composer(page).count(), 0);
        assert.equal(harness.control.requests.some(request => request.path.startsWith('/user/files/') || ['/api/users/me', '/api/settings/get', '/api/files/upload'].includes(request.path)), false);
        assert.deepEqual([...harness.hostFiles], files);
        harness.control.failReads = false;
        await page.getByRole('button', { name: 'Try again', exact: true }).click();
        await composer(page).waitFor();
        await flush(page);
        assert.equal(await page.locator('.sbtw-storage-mode').count(), 0);
    }],
    ['standalone-migration-marker-blocks-stale-view', async (page, harness) => {
        harness.hostFiles.set('/user/files/hopper-server-storage.json', JSON.stringify({ migrated: true }));
        const files = [...harness.hostFiles];
        await page.goto(harness.origin, { waitUntil: 'networkidle' });
        await page.locator('#sbtw-launch-button').click();
        await page.getByRole('button', { name: 'Try again', exact: true }).waitFor();
        await text(page.locator('.sbtw-shell'), /moved to server storage.*Re-enable the Hopper server plugin/);
        assert.equal(await composer(page).count(), 0);
        assert.equal(await page.locator('[data-post-id]').count(), 0);
        assert.equal(harness.control.requests.some(request => ['/user/files/hopper-store.json', '/api/settings/get', '/api/files/upload'].includes(request.path)), false);
        assert.deepEqual([...harness.hostFiles], files);
        harness.control.pluginAvailable = true;
        await open(page, harness.origin);
        assert.equal(feed(harness).posts.length, 2);
        assert.equal(await page.locator('.sbtw-storage-mode').count(), 0);
    }, { mode: 'extension' }],
    ['standalone-server-transition-requires-reload', async (page, harness) => {
        await open(page, harness.origin);
        const original = harness.hostFiles.get('/user/files/hopper-store.json');
        const body = 'Synthetic pending post during server availability transition.';
        const initialPosts = harness.store.value.feeds[sessionId].posts.length;
        const requests = harness.control.requests.length;
        // A newly enabled server imports the latest extension copy, including its read markers.
        harness.store.value = JSON.parse(original);
        harness.control.pluginAvailable = true;
        await composer(page).fill(body);
        await key(page, 'publish').click();
        await page.evaluate(() => hopperHarness.api.flushFeed().catch(() => {}));
        await text(page.locator('.sbtw-save-status'), /server plugin is now available.*Reload Hopper.*kept for recovery/);
        assert.equal(harness.hostFiles.get('/user/files/hopper-store.json'), original);
        assert.equal(harness.store.value.feeds[sessionId].posts.length, initialPosts);
        assert.ok(harness.control.requests.slice(requests).some(request => request.method === 'GET' && request.path === '/api/plugins/hopper/store'));
        assert.equal(harness.control.requests.slice(requests).some(request => request.method === 'POST'), false, 'transition must not write to either storage mode');
        await key(page, 'retry-save').click();
        await page.evaluate(() => hopperHarness.api.flushFeed().catch(() => {}));
        await text(page.locator('.sbtw-save-status'), /Reload Hopper/);
        await page.goto(harness.origin, { waitUntil: 'networkidle' });
        await page.locator('#sbtw-launch-button').click();
        await composer(page).waitFor();
        const status = await page.evaluate(() => hopperHarness.api.getSaveStatus());
        assert.equal(status.state, 'saved', `pending changes should recover after switching to server storage: ${status.message}`);
        await flush(page);
        assert.equal(await page.locator('.sbtw-storage-mode').count(), 0);
        assert.equal(feed(harness).posts.filter(post => post.body === body).length, 1);
        assert.equal(harness.hostFiles.get('/user/files/hopper-store.json'), original);
    }, { mode: 'extension' }],
);
