> [!CAUTION]
> # DEPRECATED - Updates are now in [Neconyan](https://github.com/platberlitz/Neconyan)
>
> ### SillyBunny Hopper is now 'Meower' in [Neconyan](https://github.com/platberlitz/Neconyan), and all future updates happen there.
>
> ### Since I no longer use vanilla SillyTavern, this standalone extension will no longer be maintained. Feel free to fork it if you want to keep it going for SillyTavern users.

# SillyBunny Hopper

A pretend social timeline for a SillyBunny cast. Each timeline belongs to a persona and has its own profiles, invited characters, follows and history. **Refresh** asks the model for a batch of posts and reactions; everything else is done by hand.

![Hopper sits in the Character Menu next to Roleplay and Conversation](screenshots/launch.png)

![Hopper: the Main timeline with posts and threaded replies](screenshots/timeline.png)

| A stranger's profile (invented by the model) | The cast in Settings |
| --- | --- |
| ![A stranger's profile with bio, follow counts and their recent posts](screenshots/profile.png) | ![Settings: the invited characters and the strangers toggle under Who posts, with the profile group folded below](screenshots/settings.png) |

| Trending, with made-up topics | Typing @ in the composer |
| --- | --- |
| ![The Trending tab: a bar of invented trending topics above the most engaged posts](screenshots/trending.png) | ![The mention picker listing known accounts under the composer](screenshots/mentions.png) |

| Notifications in three tabs | A repost with a comment |
| --- | --- |
| ![The Notifications view: Likes, Replies and Posts tabs with badges for new items](screenshots/notifications.png) | ![A quote: a character's comment with the original post in a card underneath](screenshots/quote.png) |

<img src="screenshots/mobile.png" alt="Hopper on a phone" width="300">

Everything here is fiction; nothing is posted anywhere real. Note that **Refresh** sends the characters' profiles and the recent timeline to the configured model connection, so keep anything private off the timeline.

The idea comes from the Noodle in [Marinara Engine](https://github.com/Pasta-Devs/Marinara-Engine).

## What it does

- Opens from the Character Menu, next to Roleplay and Conversation, or from the wand menu, and takes over the chat area while open.
- One or more timelines, each owned by a persona with its own profile, cast, follows and history.
- **Refresh** picks a few invited characters and asks the model for posts, replies, reposts, likes, follows and poll votes in one request by default. At most one poll per refresh, whatever the model tries.
- Optional **strangers**: passers-by the model invents. They get profiles, can be followed, and come back later.
- Characters sometimes repost with a comment; a quote shows the comment with the original post in a card underneath.
- A small accent dot marks posts and replies that arrived since your last visit to the timeline, and the Home tab carries the count; looking at the timeline, or asking for a refresh, clears both.
- **Forget these strangers** in Settings drops the passers-by a timeline keeps bringing back, so the next refresh invents a fresh set. Their old posts stay as they are.
- A quote (a repost with a comment) is its own little post: it can be liked, reposted and replied to, and its replies sit under it.
- Post, reply, like and repost by hand, with pictures and polls; replies can be liked and reposted too (a reposted reply shows in Following with the post it was on), and each poll option shows the avatars of who voted for it. `@` in a composer lists the accounts the timeline knows.
- **Main**, **Latest**, **Following** and **Trending** tabs. Main is ranked like a "For you" feed: fresh posts first, lifted by how much they are talked about, by accounts you follow or keep interacting with, and by mentions of you, with one author never stacking the top; the order is frozen between refreshes so liking or replying does not reshuffle it. Latest is strictly newest first; Trending sits under a bar of made-up topics; tap one and the model writes a round of posts about it, up to the usual post cap. A search box filters the timeline.
- Tap a like or repost count to see who did it.
- **Notifications** in three tabs, Likes, Replies and Posts (mentions, and new posts from accounts you follow), with a badge on the bell for anything new.
- Profiles with Posts, Reposts, Likes and Media; follow or unfollow from there.
- Optional **carryover** of recent activity into chat prompts, off by default.
- Optional pictures through the existing image generation, and an optional catch-up refresh on open.
- Drafts survive reloads and browser restarts on the same device. Separate tabs keep separate versions when their drafts disagree.
- The optional server plugin supports editing from several tabs or devices. Independent edits merge; conflicting edits stay in recovery rather than replacing someone else's work. Without it, use one tab/device at a time.

## Using it

1. Choose **Hopper** in the Character Menu or the wand menu. The picker at the top switches timelines; **New timeline** starts another.
2. In **Settings**, invite at least one character (the search box matches names and tags; **Clear invites** empties the list), or let strangers join in.
3. Press **Refresh**. The status line says what it is doing.

**Posting.** Write in the box at the top. **Image** attaches a picture, **Poll** adds options, `@` mentions an account. Posts are plain text with `@handles` linked; no HTML or markdown.

**Replying.** Every post and every reply has a reply button. Replies show underneath with a "Replying to @someone" line rather than nesting. The count beside the heart or the repost arrows lists who did it.

**Profiles.** Click any name.

**Saving.** The shared status line shows saving, saved or an error. **Retry save** retries an ordinary failure. If devices made incompatible changes, **Export recovery** keeps a downloadable copy before you choose **Discard pending changes** to use the shared version. Recovery files contain your private timeline and drafts; keep them private. They're a readable JSON backup, not a one-click import.

**Drafts.** Unsent writing stays in this browser, under the signed-in account, timeline and persona. It doesn't sync to your other devices. Completed image attachments and polls survive too, but an upload still in progress can't resume after restart. Clearing browser site data removes local drafts and recovery copies. Private browsing may remove them when its last window closes.

**Storage mode.** With just the extension installed, history and settings save through the host's file service. The status area reminds you to use one tab/device at a time. If the optional server plugin is available, Hopper uses its shared storage instead. Both modes keep drafts and failed saves in browser recovery.

## What Refresh does

It picks a few invited characters (and a couple of known strangers), writes missing profiles, and sends one batch request by default. With **One activity per request** on, it requests posts first, then sends separate small requests for replies, reposts, likes and poll votes. A selected connection profile can run those requests together. The current-connection fallback runs them one at a time, because overlapping calls can change the host's chat reply budget. Each item appears after saving. Tapping a trending topic runs the same refresh with every new post about that topic. The reply is treated as untrusted:

- anything written as the persona is dropped
- invented accounts are dropped, except up to two new strangers per refresh
- the quotas are re-applied; duplicate likes, self-likes and repeated text are dropped
- votes must name a real option on a real poll

A note says how many items were dropped; details go to the console. A failed picture posts the text alone.

**Stop** keeps activity already saved and rejects late unsaved results. Quick Image Gen doesn't support request-specific cancellation, so its current image may finish in the background and be discarded; Hopper says when that's happening.

## Settings

All under **Settings** inside Hopper. The drawer in the Extensions panel only holds a button to open it.

- **Who posts** - the cast, whether strangers may join, and how many accounts are active per refresh.
- **Timeline identity** - name, freeform type (what sort of social setting this is), persona and Scenario Notes.
- **Persona profile** - a timeline-only name, handle, bio and location. **Write it with the model** drafts them from the persona description. Characters get theirs on their first refresh; **New profile** on a character's page asks for a fresh handle, name and bio (the old handle is ruled out), and **New profiles for everyone** under Who posts does every invited character in one request.
- **Connection** - which connection profile writes the posts; unset, the current one. A cheap model is fine. A refresh does not apply the profile's preset (its stop strings and post-processing would cut a JSON reply in half), but the preset's reasoning settings - effort, verbosity, and the custom-reasoning parameters - are carried across. On a **custom** endpoint the effort only reaches the provider when the preset's custom reasoning *parameter name* and *format* are both filled in; that is a SillyBunny rule, not a Hopper one. **Reply budget** caps one reply (32K tokens by default: thinking models spend part of it on reasoning, and a budget that runs out mid-JSON is a malformed reply); lower it only if a provider refuses it.
- **How much each refresh makes** - caps for posts, replies, reposts and likes (defaults 8, 12, 4 and 18). Likes and poll votes share the last allowance.
- **How much history it reads** - how much of the timeline goes back to the model each refresh (defaults 24 hours, 30 posts, 4 replies per post). This is most of every request and it does not scale with what a refresh writes, so a long window makes a small refresh just as slow; raise it for longer memory, lower it for quicker, cheaper refreshes.
- **One activity per request** - each small request asks for exactly one post, reply, repost, like or poll vote. Posts land first, then reactions. **Requests at once** (default 3) applies to a selected connection profile; each request carries the context again. The current-connection fallback always runs sequentially.
- **Pictures** - off by default. Needs Quick Image Gen 3.3 or newer (bundled in SillyBunny; Hopper asks it quietly for one picture per post) or, failing that, the Image Generation extension's `/imagine` set up.
- **Voice** - the tone text, the only editable part of the prompt.
- **The chat you have open** - off by default. With it on, the last few messages of the open chat go to the timeline's model, so the characters in that scene can post about their own day; only they may mention it.
- **Feeding it back into chats** - carryover, off by default.
- **Catching up** - one refresh when the feed opens, after N hours.

## Limits worth knowing

- **It cannot post while SillyBunny is closed.** Catch-up is the closest thing to a schedule.
- **The default tone allows rude or explicit posts.** Rewrite it if that is not wanted.
- **History and Hopper settings save together.** Extension-only mode uses the host file `hopper-store.json`; server mode uses a private store outside uploaded files and `settings.json`. Each timeline has a 20 MiB limit; the complete store has a 128 MiB limit. The host may impose a lower upload limit in extension-only mode.
- **Existing installs keep their feed.** Both modes import legacy timelines without changing the original files. Installing the optional server plugin imports the extension store at its existing revision. Corrupt, missing configured files or newer-format history block migration rather than becoming an empty writable timeline.
- **Reset** clears posts and reactions, not profiles, follows or settings. **Delete this timeline** removes that timeline from the store; other timelines and character profiles stay. Original migration files and server backups aren't erased by these controls.
- **Extension-only saves aren't protected against competing devices.** The host upload service replaces a whole file without checking which device last edited it. I recommend the optional plugin if you use Hopper in more than one place at once.
- **Browser recovery needs site storage.** Modern browsers also use Web Locks to avoid replaying another live tab's edits. If ownership can't be checked, Hopper keeps the copies for export and asks you to resolve recovery explicitly.
- Not in this version: GIFs and stickers, profile banners, nested thread trees, lorebook context, and showing generated pictures back to the model.

## Install

**The browser extension works on its own.** The server plugin is optional; install it for concurrent editing across tabs or devices.

1. Back up your host data, finish any saves, and close old Hopper tabs before upgrading. Don't leave an older extension running during migration.
2. Use SillyBunny's extension installer with `https://github.com/platberlitz/SillyBunny-Hopper`, or clone it into `data/<user>/extensions/`.
3. Reload SillyBunny and open Hopper. Without the server plugin, keep one tab/device active at a time. No server configuration change is needed.

Extension-only history is stored at `data/<user>/user/files/hopper-store.json`. Include it in host backups and don't delete it as an unused upload. The host's file-cleanup tools may not recognise it as referenced data. Browser recovery is separate and isn't a substitute for backing up saved history.

### Optional server plugin

Finish saving and close Hopper on every device before installing it. Install the same revision of this repository under the host's `plugins/SillyBunny-Hopper/` directory. Its package entry selects `server/index.js`; it needs no extra dependencies.

Run this from the host directory for a separate server copy:

```sh
git clone https://github.com/platberlitz/SillyBunny-Hopper plugins/SillyBunny-Hopper
```

Host configuration:

```yaml
enableServerPlugins: true
enableServerPluginsAutoUpdate: false
```

Restart the host, then reload your browser tabs. I recommend updating the two copies together rather than letting the server copy update itself. If you're using an unpublished local checkout, point the plugin installation at that checkout instead of cloning the published revision.

The first server save imports existing history into `data/<user>/hopper/store.json` and keeps the imported baseline in `store.previous.json`. Later replacements keep the exact previous bytes there. Back up that directory as part of the host data. A server crash can leave `store.lock`; stop the host and confirm no other process uses that data before removing the lock. Never remove it while a writer may still be running.

**After moving to server storage, disabling the plugin doesn't switch back automatically.** A marker in `data/<user>/user/files/hopper-server-storage.json` prevents an older extension copy from replacing your latest history. Restore the plugin if it becomes unavailable; don't delete the marker to force a downgrade. Authentication errors, broken responses and server failures also stop saving rather than selecting another store. If the plugin becomes available while an extension-only tab is open, reload that tab before continuing; pending changes remain in recovery.

## Development

```sh
npm test        # lint + unit tests, no dependencies
npm run lint    # JS/JSON syntax, formatting, manifest/package agreement
```

Needs Node 20.11 or newer. `src/core.js` holds pure timeline logic; `src/api.js` handles host calls; `src/storage-client.js` and `src/recovery.js` handle saves and browser recovery. `src/storage-transport.js` selects extension or server storage. `server/index.js` provides authenticated revision-checked storage; `src/storage-format.js` shares validation and migration, and `src/storage.js` holds feed repair and merge rules. `index.js` wires the lifecycle; `src/ui.js` builds the interface.

The opt-in [browser harness](test/browser/README.md) uses synthetic accounts and fake providers. It exercises the actual interface in Chromium without contacting a model or touching host data. Its approximate host layout isn't proof that every host theme or mobile browser works.

## License

AGPL-3.0, same as SillyBunny and Marinara Engine.
