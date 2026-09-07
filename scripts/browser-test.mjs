import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startHarness } from '../test/browser/server.mjs';
import { scenarios } from '../test/browser/scenarios.mjs';

export async function runBrowserTests() {
    const moduleName = process.env.PLAYWRIGHT_MODULE || 'playwright';
    let playwright;
    try { playwright = await import(moduleName.startsWith('/') ? pathToFileURL(moduleName).href : moduleName); }
    catch (error) { throw new Error('No installed Playwright import. Set PLAYWRIGHT_MODULE to an existing Playwright entry point; this script installs nothing.', { cause: error }); }
    const browserName = process.env.HOPPER_BROWSER || 'chromium';
    assert.ok(['chromium', 'firefox'].includes(browserName), 'HOPPER_BROWSER must be chromium or firefox');
    const output = resolve(process.env.HOPPER_BROWSER_OUTPUT || `/tmp/opencode/hopper-browser-${Date.now()}`);
    await mkdir(output, { recursive: true });
    const launchOptions = {
        headless: true,
        ...(process.env.HOPPER_BROWSER_BINARY ? { executablePath: process.env.HOPPER_BROWSER_BINARY } : {}),
        // Fail closed for browser background traffic too; only synthetic loopback bypasses the proxy.
        proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' },
    };
    const browser = await playwright[browserName].launch(launchOptions);
    let passed = 0;
    let failed = 0;
    console.log(`Browser: ${browserName} ${browser.version()}. Screenshots: ${output}`);
    try {
        for (const width of [1280, 320, 390]) {
            for (const [name, scenario, options = {}] of scenarios) {
                if (process.env.HOPPER_BROWSER_CASE && !name.includes(process.env.HOPPER_BROWSER_CASE)) continue;
                if (options.restart && width !== 1280) continue;
                const harness = await startHarness({ pluginAvailable: options.mode !== 'extension' });
                let context;
                let page;
                let profile;
                let pid;
                const blocked = [];
                const errors = [];
                const label = `${width}-${name}`;
                try {
                    if (options.restart) profile = await mkdtemp('/tmp/opencode/hopper-profile-');
                    const openContext = async () => {
                        const settings = { viewport: { width, height: 900 }, serviceWorkers: 'block' };
                        context = profile
                            ? await playwright[browserName].launchPersistentContext(profile, { ...launchOptions, ...settings })
                            : await browser.newContext(settings);
                        if (profile && browserName === 'chromium') {
                            const session = await context.browser().newBrowserCDPSession();
                            const { processInfo } = await session.send('SystemInfo.getProcessInfo');
                            pid = processInfo.find(info => info.type === 'browser').id;
                            assert.ok(Number.isInteger(pid) && pid > 0);
                            await session.detach();
                        }
                        context.setDefaultTimeout(8000);
                        const observe = tab => tab.on('pageerror', error => errors.push(`${tab.url()}: ${error.message}`));
                        context.on('page', observe);
                        context.pages().forEach(observe);
                        await context.route('**/*', route => {
                            if (new URL(route.request().url()).origin !== harness.origin) {
                                blocked.push(route.request().url());
                                return route.abort('blockedbyclient');
                            }
                            return route.continue();
                        });
                        await context.routeWebSocket('**/*', socket => {
                            blocked.push(socket.url());
                            socket.close();
                        });
                        page = context.pages()[0] ?? await context.newPage();
                        return page;
                    };
                    await openContext();
                    const restart = async () => {
                        assert.ok(profile, 'restart requires a temporary persistent profile');
                        const previous = context.browser();
                        const previousPid = pid;
                        const tabs = context.pages();
                        await context.close(); // Closing the persistent context closes its entire browser process.
                        assert.equal(previous.isConnected(), false, 'old browser disconnected before relaunch');
                        assert.ok(tabs.every(tab => tab.isClosed()), 'all old tabs closed before relaunch');
                        if (previousPid) assert.throws(() => process.kill(previousPid, 0), { code: 'ESRCH' }, 'old Chromium process must have exited');
                        await openContext();
                        assert.notEqual(context.browser(), previous, 'a new browser was launched, not a page reload');
                        if (previousPid) assert.notEqual(pid, previousPid, 'new Chromium process ID');
                        console.log(`RESTART ${label}: closed browser ${previousPid ?? ''}, launched ${pid ?? ''} with ${profile}`);
                        return page;
                    };
                    await scenario(page, harness, width, restart);
                    assert.deepEqual(errors, [], 'uncaught browser errors');
                    assert.deepEqual(blocked, [], 'attempted external requests');
                    assert.deepEqual(harness.control.rejected, [], 'unexpected local endpoints');
                    await page.screenshot({ path: `${output}/${label}.png` });
                    passed += 1;
                    console.log(`PASS ${label}`);
                } catch (error) {
                    failed += 1;
                    console.error(`FAIL ${label}\n${error.stack}`);
                    console.error(`Isolation: ${JSON.stringify({ errors, blocked, rejected: harness.control.rejected })}`);
                    for (const [index, tab] of (context?.pages() ?? []).entries()) {
                        console.error(`TAB ${index + 1}: ${await tab.locator('.sbtw-save-status').textContent().catch(() => 'unavailable')}`);
                        await tab.screenshot({ path: `${output}/${label}-tab${index + 1}-failed.png` }).catch(() => {});
                    }
                } finally {
                    try { await context?.close(); }
                    finally {
                        try { await harness.close(); }
                        finally { if (profile) await rm(profile, { recursive: true, force: true }); }
                    }
                }
            }
        }
    } finally { await browser.close(); }
    console.log(`${passed} passed; ${failed} failed. Approximate host scaffold only, not real-host compatibility coverage.`);
    if (failed) process.exitCode = 1;
}

if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await runBrowserTests();
}
