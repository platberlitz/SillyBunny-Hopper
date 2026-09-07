# Isolated Browser Harness

I keep these checks separate from the real host. They load the current Hopper UI,
API, storage modules and stylesheet, but every account, post, image and provider
response is synthetic. No host installation, user profile, credentials or model
connection is needed.

## Run

Open the manual harness:

```sh
node test/browser/server.mjs --serve
```

The terminal prints a fresh `http://127.0.0.1:PORT` address. Open it and press
Hopper in the fake character panel. `HOPPER_BROWSER_PORT` optionally sets the port.
The server never binds to another interface and never proxies requests.

Run automated checks with an already-installed Playwright package and browser:

```sh
node scripts/browser-test.mjs
```

If they aren't available through the default import and browser location:

```sh
PLAYWRIGHT_MODULE=/absolute/path/to/playwright/index.mjs \
HOPPER_BROWSER_BINARY=/absolute/path/to/chromium \
node scripts/browser-test.mjs
```

Nothing downloads or installs dependencies. `HOPPER_BROWSER=firefox` selects
Playwright's Firefox support, which normally needs a Playwright-compatible Firefox
binary; a stock Firefox installation isn't enough. `HOPPER_BROWSER_CASE` filters
case names. `HOPPER_BROWSER_OUTPUT` changes the screenshot directory, otherwise
screenshots go into a timestamped directory under `/tmp/opencode/`.

Check the fake HTTP protocol explicitly:

```sh
HOPPER_BROWSER_TEST=1 node --test test/browser/harness.test.js
```

Ordinary `node --test` checks fixture validity and import safety without starting
the harness server or launching a browser. The HTTP check is skipped unless opted
in. Importing any browser helper is also inert.

## Isolation And Coverage

Most automated cases get a fresh server and a non-persistent browser context, at
1280px, 320px and 390px widths. Native IndexedDB and localStorage remain intact
across reloads within that case. The fake plugin keeps revision-checked GET/POST
state in memory. Closing the server drops that state; a manual browser may retain
synthetic recovery records for that origin, especially when you reuse a fixed port.

The desktop restart cases use a temporary persistent browser profile in each storage mode. Each closes
the browser process completely and launches it again twice, checking draft recovery
and that published drafts stay cleared. The temporary profile is removed afterwards.

The server only serves an explicit file and endpoint list. Browser content policy
blocks external resources, and automation separately rejects external requests and
checks for unexpected endpoints and uncaught page errors. Browser contexts close
after each case. No real host services are contacted.

Checks cover layout and host navigation, post and reply drafts across reloads,
publishing, nested reply targets, mention Tab and Shift+Tab behaviour, focus after
navigation and cast toggles, pending upload cancellation, delayed upload results,
save status and retry, failed initial reads, IndexedDB recovery, conflicting draft
export and discard, discarding pending changes, delete/Undo followed by reset, and
fake provider stop, success and failure statuses. Two-tab checks cover independent
posts, independent settings edits and conflicting edits to the same setting.
Extension-only checks cover absent-plugin startup, saving and reloading, legacy
imports, recovery after failed uploads, and blocked fallback after server migration.

For manual fault injection, the page exposes `hopperHarness.api`,
`hopperHarness.ui`, `hopperHarness.context` and `hopperHarness.provider` in the
browser console. Provider `response`, `error` and `gate` control the synthetic
response, failure message and optional pending Promise. Node callers of
`startHarness()` receive `store`, `hostFiles`, `control`, `origin` and `close()`. The control
object offers `pluginAvailable`, `failReads`, `failWrites` and `uploadGate`; set those only in tests.

## Limits

The host scaffold approximates workspace geometry and theme tokens. Icons are
small placeholder marks, not copied fonts. Native browser confirmation dialogues
stand in for host popups. I wouldn't treat a green run as proof that Hopper matches
every host theme, extension combination or screen reader.

The entry-point lifecycle, host login/persona switching, real server plugin, real
providers, actual network failures and mobile touch interaction
aren't covered here. Narrow viewports exercise responsive layout, not mobile device
emulation. Use the real host separately when those details matter.
