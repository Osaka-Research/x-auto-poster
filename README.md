# X Post Queue (`x-auto-poster`)

**Schedule X posts, run Explore auto-replies, and archive timelines locally—using your logged-in browser session and local `agy` CLI with zero X API keys or separate AI keys.**

[![Chrome Extension Manifest V3](https://img.shields.io/badge/Chrome%20Extension-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](manifest.json)
[![Python 3 Stdlib Server](https://img.shields.io/badge/Server-Python%203%20stdlib-3776AB?logo=python&logoColor=white)](server/queue_server.py)
[![Storage SQLite + IndexedDB](https://img.shields.io/badge/Storage-SQLite%20%2B%20IndexedDB-003B57?logo=sqlite&logoColor=white)](idb.js)
[![GitHub Stars](https://img.shields.io/github/stars/Osaka-Research/x-auto-poster?style=social)](https://github.com/Osaka-Research/x-auto-poster)

[Quick Start](#quick-start) · [How It Works](#how-it-works) · [Features](#features) · [Configuration](#configuration) · [API Reference](#api-reference)

```mermaid
flowchart LR
    X["X / Twitter Tab<br/>(Logged-in Browser)"] <-->|"Shadow DOM Overlay<br/>+ DOM Automation"| EXT["MV3 Extension<br/>background.js + content_overlay.js"]
    EXT -->|"Local Media & Tweets"| IDB["Browser IndexedDB<br/>x-post-queue-media / tweets"]
    EXT <-->|"http://127.0.0.1:8090<br/>Drafts, Replies, DOM, Tweets"| SRV["Python HTTP Bridge<br/>server/queue_server.py"]
    SRV -->|"--sandbox --output-format json"| AGY["Local agy CLI<br/>(Existing Session)"]
    SRV -->|"WAL Mode"| SQL["SQLite DB<br/>~/.local/share/x-post-queue/tweets.db"]
    REM["Any Phone / PC"] -->|"Optional Quick Tunnel"| CF["bin/tunnel-x-post<br/>(*.trycloudflare.com)"] --> SRV
```

---

## Why This Exists

Running scheduled X posts, testing reply loops, or archiving timelines usually means paying for X API tiers, handing OAuth tokens to third-party SaaS dashboards, and managing separate LLM API keys. `x-auto-poster` keeps everything on your own device—acting through your active Chromium or Kiwi Browser session while offloading AI drafts and SQLite persistence to a single dependency-free Python script.

| Capability | Typical Cloud SaaS / API Bot | `x-auto-poster` |
| :--- | :--- | :--- |
| **X Posting & Replies** | Requires paid X API tier or shared OAuth tokens | Runs directly in your logged-in `x.com` tab; server never contacts X |
| **AI Drafting** | Requires separate OpenAI / Gemini API key | Calls your existing local `agy` CLI session in sandboxed print mode |
| **Timeline Archiving** | External scrapers or paid exports | Built-in **Watcher** mode saves to browser IndexedDB + local SQLite |
| **Remote Queueing** | Hosted SaaS web app | Optional `bin/tunnel-x-post` Cloudflare quick tunnel to a local form |
| **Server Dependencies** | Node/Docker/Postgres stacks | Single Python 3 stdlib script (`server/queue_server.py`) |

---

## Features

- **In-Page Shadow DOM Overlay (`X Auto`)**: A floating pill in the bottom-right corner of `https://x.com` and `https://twitter.com` opens an isolated dark panel with **Auto-Reply** and **Watcher** tabs, live status, and inline settings without leaving your feed.
- **Explore Search & Auto-Reply Loop**: Navigates to `x.com/explore`, queries comma-separated topics under **Latest** or **Top**, skips ads, your own posts, and previously replied tweets, generates a conversational reply (<240 chars) via `agy`, and posts with randomized intervals and jitter.
- **Scan & Pick Workflow**: Collects visible tweet candidates into the popup or overlay so you can inspect them and trigger one-tap replies manually.
- **Scheduled Post Queue + Pexels Auto-Mode**: Queue text, images, or video locally (`chrome.storage.local` + IndexedDB) for specific timestamps, or enable **Auto mode** to fetch curated/search photos or videos from `api.pexels.com` on your schedule.
- **Watcher Mode (Dual IndexedDB + SQLite Sync)**: Continuously scrolls Home, Following, profiles, lists, or search results, deduplicating captured tweets by `tweet_id` into IndexedDB (`x-post-queue-tweets`, exportable as JSON) and syncing batches to `~/.local/share/x-post-queue/tweets.db` (queryable via JSON, JSONL, CSV, or `sqlite3`).
- **Safety Stops & Learned DOM Fallback**: Enforces a 24-hour cap (default `25` posts), pauses immediately if X presents a login/verification/Arkose challenge or fails `3` times in a row, and caches resolved selectors via `/locate` and `/learned-dom`.
- **Optional Remote Inbox Tunnel**: `bin/tunnel-x-post` pairs `queue_server.py` with `cloudflared` (via `proot` on Termux) to expose a mobile-friendly web form (`/`) over a temporary `*.trycloudflare.com` URL.

---

## Quick Start

### 1. Clone and start the local bridge

Ensure Python 3 and `agy` (authenticated) are available on your machine or Termux environment:

```bash
git clone https://github.com/Osaka-Research/x-auto-poster.git
cd x-auto-poster
python3 server/queue_server.py 8090
```

Verify the bridge is responding and note the printed bearer token:

```bash
curl -s http://127.0.0.1:8090/health
# {"ok": true}
```

### 2. Load the browser extension

1. Open `chrome://extensions` in Chrome, Chromium, or Kiwi Browser (Android) and enable **Developer mode**.
2. Click **Load unpacked** and select the cloned `x-auto-poster` folder.

### 3. Connect and run

1. Open `https://x.com` while logged in, tap the floating **X Auto** pill (or open the extension popup -> **Safety limits**).
2. Confirm **Bridge URL** is `http://127.0.0.1:8090` and paste the printed token from step 1.
3. Choose **Auto-Reply** (enter a search topic and click **Start**), **Watcher** (click **Start Watching**), or open the popup to draft and schedule queued posts.

---

## How It Works

1. **Extension Service Worker (`background.js`)**: Schedules periodic queue checks (`check-queue` alarm every 1 minute) and auto-reply loop steps (`human-loop-step` alarm), enforces daily rate limits and failure/challenge pauses, and dispatches tab automation scripts.
2. **In-Page Overlay (`content_overlay.js`)**: Renders the isolated Shadow DOM `X Auto` UI on `x.com` / `twitter.com` and runs **Watcher** mode scrolling + `MutationObserver` tweet extraction.
3. **Local IndexedDB (`idb.js`)**: Stores queued media blobs (`x-post-queue-media`) and scraped tweets (`x-post-queue-tweets`) in the browser so media attachments and Watcher captures work even when the local bridge is offline.
4. **Local Python Bridge (`server/queue_server.py`)**: Binds to `127.0.0.1:8090`, calls `agy --sandbox --disable-slash-commands --output-format json` for drafting/replying/DOM lookup, manages `~/.local/share/x-post-queue/inbox.json` and `learned_dom.json`, and persists Watcher tweets in SQLite (`tweets.db`).

### Project Layout

| Path | Role |
| :--- | :--- |
| `manifest.json` | Manifest V3 extension definition (`v1.6.2`), permissions, and host scopes |
| `background.js` | Queue scheduler, auto-reply loop, Pexels auto-mode, safety pauses, DOM actions |
| `content_overlay.js` | Floating `X Auto` Shadow DOM overlay and Watcher timeline scraper |
| `popup.html` / `popup.js` | Extension popup UI for drafting, scheduling, candidate scanning, and settings |
| `idb.js` | IndexedDB wrappers for media blobs and local Watcher tweet storage |
| `server/queue_server.py` | Stdlib Python HTTP bridge for `agy`, remote inbox, learned DOM, and SQLite DB |
| `bin/tunnel-x-post` | Termux helper script launching `queue_server.py` + `cloudflared` quick tunnel |

---

## Configuration

### Environment Variables (`server/queue_server.py` & `bin/tunnel-x-post`)

| Name | Default | Description |
| :--- | :--- | :--- |
| `PILOT_MODEL` | `gemini-4-hydrogen-medium` | Model name passed to `agy --model` for drafts, replies, and `/locate` |
| `PILOT_AGY_BIN` | `agy` | Path or executable name for the `agy` CLI binary |
| `TUNNEL_X_POST_PORT` | `8090` | Local port used by `bin/tunnel-x-post` when starting `queue_server.py` |
| `CLOUDFLARED` | `$HOME/bin/cloudflared` | Path to the `cloudflared` binary used by `bin/tunnel-x-post` |
| `PROOT` | `proot` | `proot` executable used by `bin/tunnel-x-post` on Termux for DNS/TLS binds |

### Extension Defaults (`background.js`)

| Setting | Default | Description |
| :--- | :--- | :--- |
| `aiBridgeUrl` | `http://127.0.0.1:8090` | Local HTTP bridge URL for `agy` drafting and SQLite sync |
| `intervalMinutes` | `60` | Target interval in minutes between scheduled queue posts |
| `intervalJitterPercent` | `35` | Random percentage variation applied to queue posting cadence |
| `maxPostsPerDay` | `25` | Rolling 24-hour cap across queued posts and auto-replies |
| `loopDelaySeconds` | `45` | Base delay in seconds between auto-reply loop iterations (with jitter) |
| `watcherScrollSeconds` | `3.5` | Base scroll interval in seconds during Watcher mode |
| `autoReplySearchTab` | `live` | Explore search tab (`live` for Latest, `top` for Top) |
| `autoReplyScrolls` | `4` | Scroll steps per Explore scan (1–15) |

<details>
<summary>Optional: Remote inbox via Cloudflare Quick Tunnel (Termux)</summary>

Run `bin/tunnel-x-post` (expects `server/queue_server.py` at `$HOME/projects/x-auto-poster/server/queue_server.py`, or adjust `SERVER` inside the script):

```bash
./bin/tunnel-x-post
# Prints the temporary https://*.trycloudflare.com/?token=... URL and token
```

Paste the tunnel URL into **Remote inbox URL** and the token into **Remote inbox token** inside the extension's **Safety limits** panel to poll `/pending` and `/ack` from another device.

</details>

---

## API Reference

`server/queue_server.py` binds to `127.0.0.1` (default port `8090`) and stores state in `~/.local/share/x-post-queue/` (`token`, `inbox.json`, `tweets.db`, `learned_dom.json`, `last_dom.json`).

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/health` | `GET` | Health check returning `{"ok": true}` |
| `/` | `GET` | Mobile-friendly HTML form to submit text, media, and schedule timestamps |
| `/generate` | `POST` | Generates a <=280-char X post draft from `{"prompt": "..."}` via `agy` |
| `/reply` | `POST` | Generates a <240-char reply from `{"tweetText", "author", "instructions"}` |
| `/locate` | `POST` | Saves a DOM snapshot to `last_dom.json` and asks `agy` to pick an element index |
| `/learned-dom` | `GET`, `POST` | Reads or merges cached UI selectors in `learned_dom.json` |
| `/debug-dom` | `POST` | Writes a raw DOM snapshot to `last_dom.json` for inspection |
| `/pending` | `GET` | Returns pending items in `inbox.json` |
| `/add` | `POST` | Appends a queued post (`text`, `media`, `scheduledAt`) to `inbox.json` |
| `/ack` | `POST` | Removes processed item IDs (`{"ids": [...]}`) from `inbox.json` |
| `/tweets` | `POST` | Upserts captured Watcher tweets into SQLite `tweets.db` |
| `/tweets/stats` | `GET` | Returns `total`, `uniqueAuthors`, `latestAt`, and `dbPath` |
| `/tweets` | `GET` | Queries/exports tweets (`?q=...&handle=...&limit=100&offset=0&format=json\|jsonl\|csv`) |

Example SQLite / API export from Termux:

```bash
curl -s "http://127.0.0.1:8090/tweets?q=hardware&limit=50&format=jsonl" > hardware_tweets.jsonl
sqlite3 ~/.local/share/x-post-queue/tweets.db "SELECT handle, likes, text FROM tweets ORDER BY likes DESC LIMIT 10;"
```

---

## Notes & Platform Behavior

- **Android / Kiwi Browser**: Manifest V3 service workers only execute while the browser process is open/foregrounded; Android suspends background alarms when the browser is fully closed.
- **Local Bridge Scope**: `queue_server.py` binds exclusively to loopback (`127.0.0.1`) and restricts browser CORS origins to `chrome-extension://*`, `localhost`, and `127.0.0.1`. Keep the generated token private when exposing `/` over `tunnel-x-post`.
- **Account Safety**: Automated posting and replying operate inside your real X session. Keep conservative daily caps and intervals, and resolve any X verification prompt manually before clicking **Resume**.

---

If this project saved you time, consider starring the repo so others can find it.
