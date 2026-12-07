# X Post Queue with local AI drafts

This project contains a Manifest V3 browser extension and a small Termux HTTP bridge. The extension asks the existing `agy` CLI for an X post draft through Termux. It uses the AGY/Gemini session already configured for `agy`, so no separate Gemini API key is needed. The draft appears in the editor for review.

## Start the Termux bridge

Make sure `agy` is installed and signed in on the device. Then start the X post bridge in Termux:

```sh
python3 "$HOME/projects/x-auto-poster/server/queue_server.py" 8090
```

The bridge uses the model configured for the Agy Screen Pilot bridge (`PILOT_MODEL`, or `gemini-4-hydrogen-medium` by default). You can override the model or CLI path if needed:

```sh
export PILOT_MODEL="gemini-4-hydrogen-medium"
# Optional if the agy executable is not on PATH:
export PILOT_AGY_BIN="$HOME/path/to/agy"
python3 "$HOME/projects/x-auto-poster/server/queue_server.py" 8090
```

On first start, copy the printed bearer token. The bridge binds to `127.0.0.1`; it is intended for the browser and Termux on the same device. It calls `agy` in sandboxed print mode and does not store any AI credential.

## Load the extension

1. Open the browser's extensions page and enable developer mode.
2. Choose **Load unpacked** and select `~/projects/x-auto-poster`.
3. Open the extension's **Safety limits** settings. Set **Local AI bridge URL** to `http://127.0.0.1:8090` and paste the bridge token into the token field under **Remote inbox**.
4. Enter a prompt under **Draft a post or reply with agy** to write a new post. To reply, open a tweet's detail page and use **Read open tweet and draft a reply**. Review/edit the text, then add it to the queue.

The **Remote inbox URL** is only needed for the separate remote queue/tunnel feature. It can stay blank for local AI drafting.

## In-page X overlay & Explore auto-reply

You don't need to open the separate extension popup screen to run auto-replies:

- **Floating overlay on X**: Open any page on `https://x.com` and tap the floating **X Auto** pill in the bottom-right corner. It opens a dark overlay directly over X (isolated via Shadow DOM) with all controls, bridge token settings, live status, scanned tweets, and queue history.
- **Explore search & reply**: Enter a search query (or comma-separated queries to randomize topics) in **Search on Explore**, pick **Latest** or **Top**, and tap **Search & Reply now** (or enable **Auto-reply loop**). The extension navigates your current X tab to `https://x.com/explore`, types the search query into the Explore search box, switches to **Latest** (if selected), scrolls through the search results, skips ads/own tweets/already-replied tweets, picks a random eligible tweet, generates a reply via your local `agy` bridge, and posts the reply in the same tab.
- **Scan & pick**: Tap **Scan** in the overlay to run the Explore search + scroll and list the collected tweets right inside the overlay, each with a one-tap **Reply** button.
- **Safety stops**: The bridge itself never contacts X. Background loops strictly obey your randomized interval and 24-hour cap, deduplicate previously replied tweets, and pause immediately if X shows a verification/challenge screen or fails 3 times in a row.

## Watcher mode (continuous scroll & tweet DB)

Switch the in-page **X Auto** overlay to the **Watcher** tab to continuously scroll X and collect every visible tweet into a database:

- **Watch any feed or topic**: Leave the topic blank to watch whichever X page you are on (Home, Following, a profile, a list, or Search), or enter a topic to jump straight to live search results and keep scrolling.
- **Dual storage (SQLite + browser IndexedDB)**: Tweets are deduplicated by `tweet_id` and saved locally in browser IndexedDB (`x-post-queue-tweets`, exportable via **Export JSON**) and synced in batches to SQLite at `~/.local/share/x-post-queue/tweets.db` whenever `queue_server.py` is running with your bridge token configured.
- **Captured fields**: `tweet_id`, `status_url`, `handle`, `author`, `text`, `created_at`, `is_reply`, `is_retweet`, engagement counts (`replies`, `reposts`, `likes`, `views`), `media_urls`, `links`, `source_url`, `query`, `first_seen_at`, and `last_seen_at`.
- **Query / export from Termux**:
  - `GET /tweets/stats` (with `Authorization: Bearer <token>`) for total tweets, unique authors, and DB path.
  - `GET /tweets?q=solana&limit=100&format=json|jsonl|csv` to search and export collected tweets.
  - Or query `~/.local/share/x-post-queue/tweets.db` directly with `sqlite3`.
