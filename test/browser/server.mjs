import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { account, fixtureStore, imageBase64 } from './fixtures.mjs';
import { storeServer } from '../storage-fixtures.js';

// Explicit allowlist: never serve the checkout, host files or a user's data directory.
const files = new Map([
    ['/', ['test/browser/host.html', 'text/html']],
    ...['host.mjs', 'fixtures.mjs', 'host.css'].map(name => [`/test/browser/${name}`, [`test/browser/${name}`, name.endsWith('.css') ? 'text/css' : 'text/javascript']]),
    ...['ui', 'api', 'core', 'storage', 'storage-client', 'storage-transport', 'storage-format', 'recovery'].map(name => [`/src/${name}.js`, [`src/${name}.js`, 'text/javascript']]),
    ['/style.css', ['style.css', 'text/css']],
]);

export async function startHarness({ port = 0, pluginAvailable = true } = {}) {
    const store = storeServer(fixtureStore());
    const hostFiles = new Map([['/user/files/hopper-store.json', JSON.stringify(store.value)]]);
    const control = { pluginAvailable, legacySettings: structuredClone(store.value.settings), failReads: false, failWrites: false, uploadGate: null, requests: [], rejected: [] };
    let origin;
    const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
        const send = (status, value, type = 'application/json') => {
            res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8` });
            res.end(type === 'application/json' ? JSON.stringify(value) : value);
        };
        try {
            if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
                return send(403, { error: 'Harness origin only.' });
            }
            const url = new URL(req.url, origin);
            control.requests.push({ method: req.method, path: url.pathname });
            const jsonBody = async () => {
                const chunks = [];
                let size = 0;
                for await (const chunk of req) {
                    size += chunk.length;
                    if (size > 16 * 1024 * 1024) throw new Error('Harness request too large.');
                    chunks.push(chunk);
                }
                return JSON.parse(Buffer.concat(chunks).toString());
            };
            if (url.pathname === '/api/plugins/hopper/store' && ['GET', 'POST'].includes(req.method)) {
                if (!control.pluginAvailable) return send(404, { error: 'Synthetic optional plugin is absent.' });
                if ((req.method === 'GET' && control.failReads) || (req.method === 'POST' && control.failWrites)) {
                    return send(503, { error: 'Synthetic storage outage.' });
                }
                const revision = url.searchParams.get('revision');
                const body = req.method === 'POST' ? await jsonBody() : undefined;
                const value = await store.request(req.method, body, revision === null ? undefined : Number(revision));
                return send(value.conflict ? 409 : 200, value);
            }
            if (req.method === 'GET' && url.pathname === '/api/users/me') return send(200, { handle: account });
            if (req.method === 'GET' && /^\/user\/files\/(?:hopper-store|hopper-server-storage|twitterlike-feed(?:-[a-zA-Z0-9_-]+)?)\.json$/.test(url.pathname)) {
                if (control.failReads) return send(503, { error: 'Synthetic storage outage.' });
                return hostFiles.has(url.pathname)
                    ? send(200, hostFiles.get(url.pathname), 'text/plain')
                    : send(404, { error: 'Synthetic file is absent.' });
            }
            if (req.method === 'POST' && url.pathname === '/api/settings/get') {
                await jsonBody();
                if (control.failReads) return send(503, { error: 'Synthetic storage outage.' });
                return send(200, { settings: JSON.stringify({ extension_settings: { 'SillyBunny-TwitterLike': control.legacySettings } }) });
            }
            if (req.method === 'POST' && url.pathname === '/api/files/upload') {
                const body = await jsonBody();
                if (body.name === 'hopper-store.json') {
                    if (control.failWrites) return send(503, { error: 'Synthetic storage outage.' });
                    const bytes = Buffer.from(body.data, 'base64');
                    if (bytes.toString('base64') !== body.data) throw new Error('Expected base64 file data.');
                    const contents = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                    JSON.parse(contents);
                    hostFiles.set('/user/files/hopper-store.json', contents);
                    return send(200, { path: '/user/files/hopper-store.json' });
                }
                await control.uploadGate;
                return send(200, { path: '/fixture.png' });
            }
            if (req.method === 'GET' && url.pathname === '/fixture.png') {
                return send(200, Buffer.from(imageBase64, 'base64'), 'image/png');
            }
            if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
            const file = req.method === 'GET' && files.get(url.pathname);
            if (file) return send(200, await readFile(new URL(`../../${file[0]}`, import.meta.url)), file[1]);
            control.rejected.push({ method: req.method, path: url.pathname });
            send(404, { error: 'Not a synthetic harness endpoint.' });
        } catch (error) {
            send(400, { error: error.message });
        }
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });
    origin = `http://127.0.0.1:${server.address().port}`;
    return { origin, store, hostFiles, control, async close() {
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } };
}

// node --test discovers helper modules too. Importing this one must never open a port.
if (!process.env.NODE_TEST_CONTEXT && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv.includes('--serve')) {
    const harness = await startHarness({ port: Number(process.env.HOPPER_BROWSER_PORT || 0) });
    console.log(`Synthetic Hopper only: ${harness.origin}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void harness.close());
}
