// Service worker: periodically checks the local queue and auto-posts anything due.
// NOTE: on Android/Kiwi this only runs while the browser is open/foregrounded —
// there is no true background execution while the app is fully closed.

importScripts("idb.js");

const ALARM_NAME = "check-queue";
const LOOP_ALARM_NAME = "human-loop-step";
const TARGET_URL = "https://x.com/home";
const EXPLORE_URL = "https://x.com/explore";
let isProcessing = false;

// Now that posting is confirmed working, run quietly in the background instead
// of stealing focus. Flip back to true if you need to watch a run again.
const DEBUG_VISIBLE_TAB = false;

const DEFAULT_SETTINGS = {
  intervalMinutes: 60,
  intervalJitterPercent: 35,
  maxPostsPerDay: 25,
  loopDelaySeconds: 45,
  remoteUrl: "",
  remoteToken: "",
  aiBridgeUrl: "http://127.0.0.1:8090",
  autoModeEnabled: false,
  autoModeMediaType: "photo",
  autoModeQuery: "",
  autoModeApiKey: "",
  autoModeCaption: "",
  autoModeCredit: true,
  autoReplyEnabled: false,
  autoReplyFeedUrl: "https://x.com/explore",
  autoReplySearchQuery: "",
  autoReplySearchTab: "live",
  autoReplyScrolls: 4,
  autoReplyInstructions: "",
  autoReplySkipReplies: false,
  watcherScrollSeconds: 3.5,
};

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    runCycle();
  } else if (alarm.name === LOOP_ALARM_NAME) {
    handleLoopTick();
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const senderTabId = sender?.tab?.id || null;
  if (msg?.type === "CHECK_NOW") {
    runCycle(senderTabId).then(() => sendResponse({ ok: true }));
    return true; // keep channel open for async response
  }
  if (msg?.type === "RESUME_AUTOMATION") {
    chrome.storage.local
      .set({ automationPaused: false, pauseReason: null, consecutiveFailures: 0 })
      .then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "START_LOOP") {
    handleStartLoop(msg, senderTabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "STOP_LOOP") {
    handleStopLoop().then(sendResponse);
    return true;
  }
  if (msg?.type === "LOOP_TICK") {
    handleLoopTick(senderTabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "SCAN_FEED") {
    handleScanFeed(msg, senderTabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "RUN_AUTO_REPLY_NOW") {
    handleRunAutoReplyNow(msg, senderTabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "REPLY_TO_TWEET") {
    handleReplyToTweet(msg, senderTabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "DUMP_DOM") {
    handleDumpDom(senderTabId).then(sendResponse);
    return true;
  }
  if (msg?.type === "WATCHER_TWEETS") {
    handleWatcherTweets(msg).then(sendResponse);
    return true;
  }
  if (msg?.type === "WATCHER_STATS") {
    handleWatcherStats().then(sendResponse);
    return true;
  }
  if (msg?.type === "WATCHER_EXPORT") {
    handleWatcherExport().then(sendResponse);
    return true;
  }
  if (msg?.type === "WATCHER_CLEAR_LOCAL") {
    handleWatcherClearLocal().then(sendResponse);
    return true;
  }
});

// Plain fetch() has no built-in timeout — a stalled mobile connection would
// otherwise hang a poll cycle indefinitely instead of surfacing an error.
async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getQueue() {
  const { queue } = await chrome.storage.local.get("queue");
  return Array.isArray(queue) ? queue : [];
}

async function setQueue(queue) {
  await chrome.storage.local.set({ queue });
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return Object.assign({}, DEFAULT_SETTINGS, settings || {});
}

async function getPostLog() {
  const { postLog } = await chrome.storage.local.get("postLog");
  return Array.isArray(postLog) ? postLog : [];
}

async function recordPosted() {
  const log = await getPostLog();
  log.push(Date.now());
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  await chrome.storage.local.set({ postLog: log.filter((ts) => ts > cutoff).slice(-500) });
}

function base64ToBlob(base64, mimeType) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType || "application/octet-stream" });
}

async function getProcessedRemoteIds() {
  const { processedRemoteIds } = await chrome.storage.local.get("processedRemoteIds");
  return Array.isArray(processedRemoteIds) ? processedRemoteIds : [];
}

// Pulls new items from the remote inbox server (if configured) into the local
// queue, so posts can be submitted from any device without touching Kiwi.
// The remote server never talks to X directly — it only hands off drafts here.
async function pollRemoteInbox() {
  const settings = await getSettings();
  if (!settings.remoteUrl || !settings.remoteToken) return;

  try {
    const res = await fetchWithTimeout(settings.remoteUrl + "/pending", {
      headers: { Authorization: "Bearer " + settings.remoteToken },
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    const items = Array.isArray(data.items) ? data.items : [];

    if (items.length === 0) {
      await chrome.storage.local.set({ lastRemotePoll: { at: Date.now(), pulled: 0, error: null } });
      return;
    }

    const processed = new Set(await getProcessedRemoteIds());
    const queue = await getQueue();
    const ackIds = [];
    let addedCount = 0;

    for (const remote of items) {
      ackIds.push(remote.id);
      if (processed.has(remote.id)) continue; // already imported in a prior poll; just clean it up server-side

      let media = null;
      if (remote.media && remote.media.base64) {
        const mediaId = crypto.randomUUID();
        const blob = base64ToBlob(remote.media.base64, remote.media.type);
        await saveMedia(mediaId, blob, remote.media.name || "upload", remote.media.type || "");
        media = { id: mediaId, name: remote.media.name || "upload", type: remote.media.type || "" };
      }

      queue.push({
        id: crypto.randomUUID(),
        text: (remote.text || "").trim(),
        media,
        scheduledAt: remote.scheduledAt || null,
        dueJitterMs: remote.scheduledAt ? Math.floor(Math.random() * 3 * 60 * 1000) : 0,
        status: "pending",
        error: null,
        postedAt: null,
        createdAt: Date.now(),
        source: "remote",
      });
      processed.add(remote.id);
      addedCount++;
    }

    await setQueue(queue);
    await chrome.storage.local.set({ processedRemoteIds: Array.from(processed).slice(-1000) });

    // Best-effort cleanup; a failed ack just means these get skipped (dedup'd) next poll.
    fetchWithTimeout(settings.remoteUrl + "/ack", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + settings.remoteToken },
      body: JSON.stringify({ ids: ackIds }),
    }, 10000).catch(() => {});

    await chrome.storage.local.set({
      lastRemotePoll: { at: Date.now(), pulled: addedCount, error: null },
    });
  } catch (e) {
    await chrome.storage.local.set({ lastRemotePoll: { at: Date.now(), pulled: 0, error: e.message } });
  }
}

// Picks a Pexels photo or video (per settings.autoModeMediaType) to top up
// with. Kept separate from the queueing logic below so both media kinds
// share one code path for saving/queueing.
async function fetchAutoModeMedia(settings) {
  const query = (settings.autoModeQuery || "").trim();

  if (settings.autoModeMediaType === "video") {
    const url = query
      ? `https://api.pexels.com/v1/videos/search?query=${encodeURIComponent(query)}&per_page=1&page=${
          1 + Math.floor(Math.random() * 50)
        }`
      : `https://api.pexels.com/v1/videos/popular?per_page=1&page=${1 + Math.floor(Math.random() * 40)}`;

    const res = await fetchWithTimeout(url, { headers: { Authorization: settings.autoModeApiKey } });
    if (!res.ok) throw new Error("Pexels Video API HTTP " + res.status);
    const data = await res.json();
    const video = (data.videos || [])[0];
    if (!video) throw new Error(query ? `No video results for "${query}"` : "No popular video returned");

    const files = (video.video_files || []).filter((f) => f.file_type === "video/mp4" && f.link);
    files.sort((a, b) => (a.width || 9999) - (b.width || 9999));
    const chosen = files.find((f) => f.quality === "sd") || files[0];
    if (!chosen) throw new Error("That video has no usable mp4 file");

    const fileRes = await fetchWithTimeout(chosen.link, {}, 60000);
    if (!fileRes.ok) throw new Error("Video download HTTP " + fileRes.status);
    const blob = await fileRes.blob();

    return {
      blob,
      filename: `pexels-${video.id}.mp4`,
      mimeType: "video/mp4",
      credit: `🎬 ${video.user?.name || "unknown"} / Pexels`,
      query,
    };
  }

  const url = query
    ? `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=1&page=${
        1 + Math.floor(Math.random() * 100)
      }`
    : `https://api.pexels.com/v1/curated?per_page=1&page=${1 + Math.floor(Math.random() * 500)}`;

  const res = await fetchWithTimeout(url, { headers: { Authorization: settings.autoModeApiKey } });
  if (!res.ok) throw new Error("Pexels API HTTP " + res.status);
  const data = await res.json();
  const photo = (data.photos || [])[0];
  if (!photo) throw new Error(query ? `No results for "${query}"` : "No curated photo returned");

  const imgRes = await fetchWithTimeout(photo.src.large || photo.src.original, {}, 30000);
  if (!imgRes.ok) throw new Error("Image download HTTP " + imgRes.status);
  const blob = await imgRes.blob();

  return {
    blob,
    filename: `pexels-${photo.id}.jpg`,
    mimeType: blob.type || "image/jpeg",
    credit: `📷 ${photo.photographer} / Pexels`,
    query,
  };
}

// If auto mode is on, keeps exactly one stock photo/video queued up at a time
// (never stockpiles ahead) so there's always something ready when the
// existing interval/daily-cap gate in runQueueCheck next allows a post.
// Media comes from Pexels' API, which licenses both for reuse — this does
// NOT scrape or repost arbitrary media found via a search engine.
async function maybeTopUpAutoMode() {
  const settings = await getSettings();
  if (!settings.autoModeEnabled || !settings.autoModeApiKey) return;

  const queue = await getQueue();
  const alreadyQueued = queue.some((i) => i.status === "pending" && i.source === "auto-image");
  if (alreadyQueued) return;

  try {
    const { blob, filename, mimeType, credit, query } = await fetchAutoModeMedia(settings);

    const mediaId = crypto.randomUUID();
    await saveMedia(mediaId, blob, filename, mimeType);

    let caption = (settings.autoModeCaption || "").trim();
    if (settings.autoModeCredit !== false) {
      caption = caption ? `${caption}\n\n${credit}` : credit;
    }

    const fresh = await getQueue();
    fresh.push({
      id: crypto.randomUUID(),
      text: caption,
      media: { id: mediaId, name: filename, type: mimeType },
      scheduledAt: null,
      dueJitterMs: 0,
      status: "pending",
      error: null,
      postedAt: null,
      createdAt: Date.now(),
      source: "auto-image",
    });
    await setQueue(fresh);
    await chrome.storage.local.set({
      lastAutoModeFetch: { at: Date.now(), query, mediaKind: settings.autoModeMediaType, error: null },
    });
  } catch (e) {
    await chrome.storage.local.set({ lastAutoModeFetch: { at: Date.now(), error: e.message } });
  }
}

function jitter(min, max) {
  return min + Math.random() * (max - min);
}

// A fixed gap (even a generous one) is itself a machine-like fingerprint —
// identical spacing between every post. Instead we pick a fresh randomized
// delay after each post, centered on the target interval, so the cadence is
// "roughly every N minutes" without ever being exactly N minutes twice in a row.
function computeNextEligibleDelay(settings) {
  const baseMs = settings.intervalMinutes * 60 * 1000;
  const jitterFrac = Math.max(0, Math.min(0.9, (settings.intervalJitterPercent || 0) / 100));
  return jitter(baseMs * (1 - jitterFrac), baseMs * (1 + jitterFrac));
}

// Gate on safety limits + pause state. Does NOT gate on whether anything is
// actually due — callers check that separately.
async function checkCanPost({ skipIntervalGate = false } = {}) {
  const { automationPaused, pauseReason, nextEligibleAt, lastPostedAt } = await chrome.storage.local.get([
    "automationPaused",
    "pauseReason",
    "nextEligibleAt",
    "lastPostedAt",
  ]);
  if (automationPaused) return { ok: false, reason: pauseReason || "Automation is paused" };

  const now = Date.now();
  const settings = await getSettings();

  if (!skipIntervalGate) {
    // nextEligibleAt is set right after every successful post and survives
    // restarts (chrome.storage.local, not session). If it's ever missing —
    // e.g. a partial storage wipe — but we still have a record of when we
    // last actually posted, rebuild the gate from that instead of treating
    // "no record found" as "safe to post immediately."
    let gateUntil = nextEligibleAt;
    if (!gateUntil && lastPostedAt) {
      gateUntil = lastPostedAt + computeNextEligibleDelay(settings);
      await chrome.storage.local.set({ nextEligibleAt: gateUntil });
    }

    if (gateUntil && now < gateUntil) {
      const waitMin = Math.ceil((gateUntil - now) / 60000);
      return {
        ok: false,
        reason: `Throttled: next post eligible ~${new Date(gateUntil).toLocaleTimeString()} (${waitMin}m)`,
      };
    }
  }

  const log = await getPostLog();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const last24h = log.filter((ts) => ts > dayAgo).length;
  if (last24h >= settings.maxPostsPerDay) {
    return { ok: false, reason: `Throttled: daily cap of ${settings.maxPostsPerDay} posts reached` };
  }

  return { ok: true };
}

async function pauseAutomation(reason) {
  await chrome.storage.local.set({ automationPaused: true, pauseReason: reason });
}

async function setLiveStatus(busy, text, error = null) {
  await chrome.storage.local.set({
    liveOverlayStatus: { busy: !!busy, text: text || "", error: error || null, at: Date.now() },
  });
}

function pickSearchQuery(raw) {
  const list = (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return "";
  return list[Math.floor(Math.random() * list.length)];
}

async function getRepliedTweetUrls() {
  const { repliedTweetUrls } = await chrome.storage.local.get("repliedTweetUrls");
  return Array.isArray(repliedTweetUrls) ? repliedTweetUrls : [];
}

async function recordRepliedTweet(url) {
  const normalized = normalizeReplyTarget(url);
  if (!normalized) return;
  const list = await getRepliedTweetUrls();
  if (!list.includes(normalized)) {
    list.push(normalized);
    await chrome.storage.local.set({ repliedTweetUrls: list.slice(-1000) });
  }
}

function normalizeFeedUrl(value) {
  const raw = (value || "").trim();
  if (!raw) return EXPLORE_URL;
  try {
    const url = new URL(raw);
    if (!["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname)) {
      return EXPLORE_URL;
    }
    if (url.protocol !== "https:") return EXPLORE_URL;
    return url.toString();
  } catch {
    return EXPLORE_URL;
  }
}

async function requestAiReply(settings, tweet) {
  const baseUrl = (settings.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
  if (!settings.remoteToken) {
    throw new Error("Paste the Termux bridge token in Settings first.");
  }
  const res = await fetchWithTimeout(
    `${baseUrl}/reply`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.remoteToken}`,
      },
      body: JSON.stringify({
        tweetText: tweet.text,
        author: tweet.author || tweet.handle || "",
        instructions: (settings.autoReplyInstructions || "").trim(),
      }),
    },
    135000
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.text) {
    throw new Error(data.error || `AI bridge returned HTTP ${res.status}`);
  }
  return data.text.trim();
}

async function waitForSearchUrl(tabId, timeout = 9000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab?.url && /https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/search\b/i.test(tab.url)) {
        if (tab.status === "complete") return true;
      }
    } catch {
      return false;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

let learnedDomSyncedFromBridge = false;

async function getLearnedDom(settings = null) {
  const { learnedDomMap } = await chrome.storage.local.get("learnedDomMap");
  let localMap = learnedDomMap && typeof learnedDomMap === "object" ? { ...learnedDomMap } : {};

  if (!learnedDomSyncedFromBridge) {
    const cfg = settings || (await getSettings());
    if (cfg?.remoteToken) {
      try {
        const baseUrl = (cfg.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
        const res = await fetchWithTimeout(
          `${baseUrl}/learned-dom`,
          { headers: { Authorization: `Bearer ${cfg.remoteToken}` } },
          5000
        );
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data?.learned && typeof data.learned === "object") {
            localMap = Object.assign({}, data.learned, localMap);
            await chrome.storage.local.set({ learnedDomMap: localMap });
          }
          learnedDomSyncedFromBridge = true;
        }
      } catch {
        // Bridge unreachable right now; keep local map.
      }
    }
  }
  return localMap;
}

async function saveLearnedDomUpdates(settings, updates) {
  if (!updates || typeof updates !== "object") return;
  const keys = Object.keys(updates).filter((k) => updates[k]?.selector);
  if (keys.length === 0) return;

  const { learnedDomMap } = await chrome.storage.local.get("learnedDomMap");
  const merged = learnedDomMap && typeof learnedDomMap === "object" ? { ...learnedDomMap } : {};
  const now = Date.now();
  for (const k of keys) {
    const prev = merged[k] || {};
    const next = updates[k];
    const same = prev.selector === next.selector && (prev.textExact || "") === (next.textExact || "");
    merged[k] = {
      selector: next.selector,
      textExact: next.textExact || "",
      hits: same ? (prev.hits || 0) + 1 : 1,
      updatedAt: now,
    };
  }
  await chrome.storage.local.set({ learnedDomMap: merged });

  const cfg = settings || (await getSettings());
  if (cfg?.remoteToken) {
    const baseUrl = (cfg.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
    fetchWithTimeout(
      `${baseUrl}/learned-dom`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.remoteToken}`,
        },
        body: JSON.stringify({ learned: merged }),
      },
      6000
    ).catch(() => {});
  }
}

function buildDescriptorFromTaggedEl(el) {
  if (!el || !el.tag) return null;
  const tag = String(el.tag).toLowerCase();
  const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  if (el.testId) {
    return { selector: `${tag}[data-testid="${esc(el.testId)}"]`, textExact: "" };
  }
  if (el.aria) {
    // Normalize dynamic counters like "3 Replies. Reply" -> button[aria-label*="Reply"]
    if (/\d/.test(el.aria)) {
      const m = el.aria.match(/\b(Reply|Repost|Like|Bookmark|Share|Search|Back|Close|Post|Explore)\b/i);
      if (m) return { selector: `${tag}[aria-label*="${esc(m[1])}" i]`, textExact: "" };
    } else if (el.aria.length <= 60) {
      return { selector: `${tag}[aria-label="${esc(el.aria)}"]`, textExact: "" };
    }
  }
  if (tag === "a" && el.href && /^\/[a-z0-9_/-]+$/i.test(el.href) && !el.href.includes("/status/")) {
    return { selector: `a[href="${esc(el.href)}"]`, textExact: "" };
  }
  const shortTxt = (el.text || "").trim();
  if (shortTxt && shortTxt.length <= 24 && !/\d/.test(shortTxt)) {
    const sel = el.role ? `${tag}[role="${esc(el.role)}"]` : tag;
    return { selector: sel, textExact: shortTxt };
  }
  if (el.role) {
    return { selector: `${tag}[role="${esc(el.role)}"]`, textExact: "" };
  }
  return null;
}

async function navigateExploreAndSearch(tabId, query, searchTab = "live") {
  const settings = await getSettings();
  const learnedDom = await getLearnedDom(settings);
  await setLiveStatus(true, `Opening Explore…`);
  let existing;
  try {
    existing = await chrome.tabs.get(tabId);
  } catch {
    existing = null;
  }
  const onX = existing?.url && /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(existing.url);
  const alreadyOnExplore =
    existing?.url && /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/explore(?:[/?#]|$)/i.test(existing.url);
  if (!alreadyOnExplore) {
    let routedViaSpa = false;
    if (onX) {
      try {
        const navRes = await chrome.scripting.executeScript({
          target: { tabId },
          func: xClickExploreLinkInjected,
          args: [learnedDom],
        });
        const navOut = navRes?.[0]?.result;
        routedViaSpa = !!navOut?.ok;
        if (navOut?.learnedUpdates) saveLearnedDomUpdates(settings, navOut.learnedUpdates);
      } catch {
        routedViaSpa = false;
      }
    }
    if (!routedViaSpa) {
      await chrome.tabs.update(tabId, { url: EXPLORE_URL });
      await waitForTabComplete(tabId);
      await new Promise((r) => setTimeout(r, jitter(1800, 3000)));
    } else {
      await new Promise((r) => setTimeout(r, jitter(1000, 1800)));
    }
  } else {
    await new Promise((r) => setTimeout(r, jitter(500, 1000)));
  }

  await setLiveStatus(true, `Searching "${query}" on Explore…`);
  const searchRes = await chrome.scripting.executeScript({
    target: { tabId },
    func: xExploreSearchInjected,
    args: [query, learnedDom],
  });
  const payload = searchRes?.[0]?.result || { ok: false, error: "No result from Explore search" };
  if (payload.ok && payload.learnedUpdates) {
    saveLearnedDomUpdates(settings, payload.learnedUpdates);
  }
  if (!payload.ok) {
    if (/^CHALLENGE_DETECTED/.test(payload.error || "")) {
      await pauseAutomation(
        "X showed a verification/challenge screen on Explore — stopped to avoid making it worse. Resolve manually, then resume."
      );
      throw new Error(payload.error);
    }
    // AI DOM fallback: ask Termux agy bridge to locate the Explore search input and learn it!
    await aiLocateAndAct(
      tabId,
      settings,
      "Find the search input box on X Explore where a user types a search query",
      "type-and-enter",
      query,
      "searchInput"
    ).catch(() => {});
  }

  const reachedSearch = await waitForSearchUrl(tabId, 7500);
  if (!reachedSearch) {
    const fallback = `https://x.com/search?q=${encodeURIComponent(query)}&src=typed_query${
      searchTab === "live" ? "&f=live" : ""
    }`;
    await chrome.tabs.update(tabId, { url: fallback });
    await waitForTabComplete(tabId);
  }
  await new Promise((r) => setTimeout(r, jitter(1800, 3000)));
}

async function scrollAndCollectTweets({
  tabId = null,
  preferredTabId = null,
  feedUrl = EXPLORE_URL,
  searchQuery = "",
  searchTab = "live",
  scrollPasses = 4,
  skipReplies = true,
} = {}) {
  const clampedPasses = Math.max(1, Math.min(15, parseInt(scrollPasses, 10) || 4));
  const query = pickSearchQuery(searchQuery);
  let targetTabId = tabId;

  if (query) {
    if (!targetTabId) {
      const { tabId: managedId, fresh } = await getOrCreateManagedTab(EXPLORE_URL, preferredTabId);
      targetTabId = managedId;
      if (fresh) {
        await new Promise((r) => setTimeout(r, jitter(3000, 5500)));
      }
    } else {
      await chrome.storage.session.set({ managedTabId: targetTabId }).catch(() => {});
    }
    await navigateExploreAndSearch(targetTabId, query, searchTab);
  } else if (!targetTabId) {
    await setLiveStatus(true, "Opening X feed…");
    const { tabId: managedId, fresh } = await getOrCreateManagedTab(normalizeFeedUrl(feedUrl), preferredTabId);
    targetTabId = managedId;
    const settleRange = fresh ? [3500, 6500] : [1500, 3000];
    await new Promise((r) => setTimeout(r, jitter(settleRange[0], settleRange[1])));
  }

  await setLiveStatus(true, query ? `Scrolling "${query}" results…` : "Scrolling X feed…");
  const results = await chrome.scripting.executeScript({
    target: { tabId: targetTabId },
    func: xScrollAndCollectTweetsInjected,
    args: [clampedPasses, !!skipReplies, query ? searchTab : null],
  });

  const payload = results?.[0]?.result || { ok: false, error: "No result from feed scanner" };
  if (!payload.ok && /^CHALLENGE_DETECTED/.test(payload.error || "")) {
    await pauseAutomation(
      "X showed a verification/challenge screen while scrolling — stopped to avoid making it worse. Resolve manually in the app, then resume."
    );
  }
  if (payload.ok && (!payload.tweets || payload.tweets.length === 0)) {
    captureAndSendDomSnapshot(targetTabId).catch(() => {});
  }
  return { ...payload, usedQuery: query, tabId: targetTabId };
}

async function captureAndSendDomSnapshot(tabId) {
  const settings = await getSettings();
  if (!settings.remoteToken) throw new Error("Bridge token not set.");
  const baseUrl = (settings.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
  const res = await chrome.scripting.executeScript({
    target: { tabId },
    func: xCaptureDomSnapshotInjected,
  });
  const snap = res?.[0]?.result;
  if (!snap) throw new Error("Failed to capture DOM snapshot.");
  const httpRes = await fetchWithTimeout(
    `${baseUrl}/debug-dom`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.remoteToken}`,
      },
      body: JSON.stringify(snap),
    },
    15000
  );
  const data = await httpRes.json().catch(() => ({}));
  if (!httpRes.ok) throw new Error(data.error || `HTTP ${httpRes.status}`);
  return { ok: true, bytes: data.bytes || 0, url: snap.url };
}

async function handleDumpDom(senderTabId = null) {
  try {
    let tabId = senderTabId;
    if (!tabId) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      tabId = active?.id || null;
    }
    if (!tabId) return { ok: false, error: "No active X tab found." };
    const sent = await captureAndSendDomSnapshot(tabId);
    await setLiveStatus(false, `Sent DOM snapshot (${Math.round(sent.bytes / 1024)}KB) to Termux.`);
    return sent;
  } catch (e) {
    const err = e.message || String(e);
    await setLiveStatus(false, `DOM dump error: ${err}`, err);
    return { ok: false, error: err };
  }
}

function pickRandomEligibleTweet(tweets, repliedSet, queuedSet) {
  const eligible = (tweets || []).filter((t) => {
    const norm = normalizeReplyTarget(t.statusUrl);
    if (!norm) return false;
    if (repliedSet.has(norm) || queuedSet.has(norm)) return false;
    return true;
  });
  if (eligible.length === 0) return null;
  const visible = eligible.filter((t) => t.visibleAtEnd);
  const pool = visible.length > 0 ? visible : eligible;
  return pool[Math.floor(Math.random() * pool.length)];
}

function formatZeroScanMessage(scanned) {
  const q = scanned?.usedQuery ? ` for "${scanned.usedQuery}"` : "";
  const st = scanned?.stats;
  if (!st) {
    return `Scanned ${scanned?.tweets?.length || 0} tweets${q}, but no new eligible tweets found.`;
  }
  const bits = [];
  bits.push(`${st.rawArticles} containers`);
  if (st.domCounts) bits.push(st.domCounts);
  if (st.replies) bits.push(`${st.replies} replies`);
  if (st.noLink) bits.push(`${st.noLink} noLink`);
  if (st.noText) bits.push(`${st.noText} noText`);
  if (st.ads) bits.push(`${st.ads} ads`);
  if (st.pagePath) bits.push(`path=${st.pagePath}`);
  return `Scanned ${scanned?.tweets?.length || 0} tweets${q} (${bits.join(", ")}), no new eligible tweets found.`;
}

async function setAutoReplyStatus(status) {
  await chrome.storage.local.set({
    lastAutoReplyStatus: { at: Date.now(), ...status },
  });
}

// Goes to Explore (if search query set) or feed URL, scrolls tweets, picks a
// random un-replied tweet, asks the local agy bridge to draft a reply, and
// queues one reply when eligible.
async function maybeTopUpAutoReply(preferredTabId = null) {
  const settings = await getSettings();
  if (!settings.autoReplyEnabled) return;

  const queue = await getQueue();
  const now = Date.now();
  const hasDuePending = queue.some(
    (i) =>
      i.status === "pending" &&
      (i.scheduledAt === null || i.scheduledAt + (i.dueJitterMs || 0) <= now)
  );
  if (hasDuePending) return;

  const gate = await checkCanPost();
  if (!gate.ok) return;

  if (!settings.remoteToken) {
    await setAutoReplyStatus({ error: "Set the Termux bridge token in Settings." });
    await setLiveStatus(false, "Missing bridge token", "Set the Termux bridge token in Settings.");
    return;
  }

  try {
    const scanned = await scrollAndCollectTweets({
      preferredTabId,
      feedUrl: settings.autoReplyFeedUrl,
      searchQuery: settings.autoReplySearchQuery,
      searchTab: settings.autoReplySearchTab || "live",
      scrollPasses: settings.autoReplyScrolls,
      skipReplies: !!settings.autoReplySkipReplies,
    });
    if (!scanned.ok) throw new Error(scanned.error || "Failed to scroll X");

    const repliedSet = new Set(await getRepliedTweetUrls());
    const queuedSet = new Set(queue.map((i) => normalizeReplyTarget(i.replyToUrl)).filter(Boolean));
    const chosen = pickRandomEligibleTweet(scanned.tweets, repliedSet, queuedSet);
    if (!chosen) {
      const msg = formatZeroScanMessage(scanned);
      await setAutoReplyStatus({ error: msg });
      await setLiveStatus(false, msg, msg);
      return;
    }

    await setLiveStatus(true, `Drafting reply to ${chosen.handle || chosen.author}…`);
    const replyText = await requestAiReply(settings, chosen);
    const freshQueue = await getQueue();
    freshQueue.push({
      id: crypto.randomUUID(),
      text: replyText,
      replyToUrl: normalizeReplyTarget(chosen.statusUrl),
      replyToAuthor: chosen.author || chosen.handle || "",
      replyToSnippet: chosen.text.slice(0, 140),
      media: null,
      scheduledAt: null,
      dueJitterMs: 0,
      status: "pending",
      error: null,
      postedAt: null,
      createdAt: Date.now(),
      source: "auto-reply",
    });
    await setQueue(freshQueue);
    await setAutoReplyStatus({
      action: "queued",
      tweetUrl: chosen.statusUrl,
      author: chosen.author || chosen.handle || "",
      tweetSnippet: chosen.text.slice(0, 100),
      replyText,
      query: scanned.usedQuery || "",
      error: null,
    });
  } catch (e) {
    const errMsg = e.message || String(e);
    await setAutoReplyStatus({ error: errMsg });
    await setLiveStatus(false, errMsg, errMsg);
  }
}

async function handleScanFeed(msg, senderTabId = null) {
  if (isProcessing) {
    return { ok: false, error: "Background worker is busy — wait a moment and retry." };
  }
  isProcessing = true;
  try {
    const settings = await getSettings();
    const searchQuery =
      typeof msg?.searchQuery === "string" ? msg.searchQuery : settings.autoReplySearchQuery;
    const searchTab = msg?.searchTab || settings.autoReplySearchTab || "live";
    let tabId = senderTabId;
    if (!tabId && msg?.useActiveTab) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active?.id && /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(active.url || "")) {
        tabId = active.id;
      }
    }
    const scanned = await scrollAndCollectTweets({
      tabId: searchQuery.trim() ? tabId : msg?.useActiveTab ? tabId : null,
      preferredTabId: tabId,
      feedUrl: settings.autoReplyFeedUrl,
      searchQuery,
      searchTab,
      scrollPasses: msg?.scrollPasses || settings.autoReplyScrolls,
      skipReplies: !!settings.autoReplySkipReplies,
    });
    if (!scanned.ok) {
      await setLiveStatus(false, scanned.error || "Scan failed", scanned.error || "Scan failed");
      return scanned;
    }

    const repliedSet = new Set(await getRepliedTweetUrls());
    const queue = await getQueue();
    const queuedSet = new Set(queue.map((i) => normalizeReplyTarget(i.replyToUrl)).filter(Boolean));
    const tweets = (scanned.tweets || []).map((t) => {
      const norm = normalizeReplyTarget(t.statusUrl);
      return {
        ...t,
        alreadyReplied: !!(norm && (repliedSet.has(norm) || queuedSet.has(norm))),
      };
    });
    const freshCount = tweets.filter((t) => !t.alreadyReplied).length;
    await chrome.storage.local.set({
      lastScannedTweets: {
        at: Date.now(),
        query: scanned.usedQuery || "",
        tweets: tweets.slice(0, 40),
      },
    });
    await setLiveStatus(
      false,
      `Found ${tweets.length} tweets (${freshCount} new)${
        scanned.usedQuery ? ` for "${scanned.usedQuery}"` : ""
      }.`
    );
    return { ok: true, tweets, usedQuery: scanned.usedQuery || "" };
  } catch (e) {
    const errMsg = e.message || String(e);
    await setLiveStatus(false, errMsg, errMsg);
    return { ok: false, error: errMsg };
  } finally {
    isProcessing = false;
  }
}

async function handleRunAutoReplyNow(msg, senderTabId = null) {
  if (isProcessing) {
    return { ok: false, error: "Background worker is busy — wait a moment and retry." };
  }
  isProcessing = true;
  try {
    const settings = await getSettings();
    if (!settings.remoteToken) {
      return { ok: false, error: "Paste the Termux bridge token in Settings first." };
    }
    const { automationPaused, pauseReason } = await chrome.storage.local.get([
      "automationPaused",
      "pauseReason",
    ]);
    if (automationPaused && !msg?.draftOnly) {
      return { ok: false, error: pauseReason || "Automation is paused. Resume first." };
    }

    if (!msg?.draftOnly) {
      const preGate = await checkCanPost({ skipIntervalGate: !!msg?.skipIntervalGate });
      if (!preGate.ok) {
        return { ok: false, error: preGate.reason };
      }
    }

    let tabId = senderTabId;
    if (!tabId && msg?.useActiveTab) {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active?.id && /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(active.url || "")) {
        tabId = active.id;
      }
    }

    const searchQuery =
      typeof msg?.searchQuery === "string" ? msg.searchQuery : settings.autoReplySearchQuery;
    const searchTab = msg?.searchTab || settings.autoReplySearchTab || "live";

    const scanned = await scrollAndCollectTweets({
      tabId: searchQuery.trim() ? tabId : msg?.useActiveTab ? tabId : null,
      preferredTabId: tabId,
      feedUrl: settings.autoReplyFeedUrl,
      searchQuery,
      searchTab,
      scrollPasses: msg?.scrollPasses || settings.autoReplyScrolls,
      skipReplies: !!settings.autoReplySkipReplies,
    });
    if (!scanned.ok) {
      await setLiveStatus(false, scanned.error || "Failed to scroll X", scanned.error);
      return { ok: false, error: scanned.error || "Failed to scroll X" };
    }

    const repliedSet = new Set(await getRepliedTweetUrls());
    const queue = await getQueue();
    const queuedSet = new Set(queue.map((i) => normalizeReplyTarget(i.replyToUrl)).filter(Boolean));
    const chosen = pickRandomEligibleTweet(scanned.tweets, repliedSet, queuedSet);
    if (!chosen) {
      const err = formatZeroScanMessage(scanned);
      await setLiveStatus(false, err, err);
      return { ok: false, error: err };
    }

    await setLiveStatus(true, `Drafting reply to ${chosen.handle || chosen.author}…`);
    const replyText = await requestAiReply(settings, chosen);
    if (msg?.draftOnly) {
      await setLiveStatus(false, `Draft ready for ${chosen.handle || chosen.author}.`);
      return { ok: true, tweet: chosen, replyText };
    }

    const freshQueue = await getQueue();
    const itemId = crypto.randomUUID();
    freshQueue.push({
      id: itemId,
      text: replyText,
      replyToUrl: normalizeReplyTarget(chosen.statusUrl),
      replyToAuthor: chosen.author || chosen.handle || "",
      replyToSnippet: chosen.text.slice(0, 140),
      media: null,
      scheduledAt: null,
      dueJitterMs: 0,
      status: "pending",
      error: null,
      postedAt: null,
      createdAt: Date.now(),
      source: "auto-reply",
    });
    await setQueue(freshQueue);
    await setAutoReplyStatus({
      action: "queued",
      tweetUrl: chosen.statusUrl,
      author: chosen.author || chosen.handle || "",
      tweetSnippet: chosen.text.slice(0, 100),
      replyText,
      query: scanned.usedQuery || "",
      error: null,
    });

    const gate = await checkCanPost({ skipIntervalGate: !!msg?.skipIntervalGate });
    if (!gate.ok) {
      await setLiveStatus(false, `Queued reply to ${chosen.handle || chosen.author} (${gate.reason})`);
      return {
        ok: true,
        queuedOnly: true,
        reason: gate.reason,
        tweet: chosen,
        replyText,
      };
    }

    await runQueueCheckInternal({
      preferredTabId: scanned.tabId || tabId,
      targetItemId: itemId,
      skipIntervalGate: !!msg?.skipIntervalGate,
    });
    const afterQueue = await getQueue();
    const afterItem = afterQueue.find((i) => i.id === itemId);
    const posted = afterItem?.status === "posted";
    await setLiveStatus(
      false,
      posted
        ? `Replied to ${chosen.handle || chosen.author}!`
        : afterItem?.error || "Queued but did not post yet",
      posted ? null : afterItem?.error || "Failed"
    );
    return {
      ok: posted,
      posted,
      error: !posted ? afterItem?.error || "Queued but did not post yet" : null,
      tweet: chosen,
      replyText,
    };
  } catch (e) {
    const errMsg = e.message || String(e);
    await setAutoReplyStatus({ error: errMsg });
    await setLiveStatus(false, errMsg, errMsg);
    return { ok: false, error: errMsg };
  } finally {
    isProcessing = false;
  }
}

async function handleReplyToTweet(msg, senderTabId = null) {
  if (isProcessing) {
    return { ok: false, error: "Background worker is busy — wait a moment and retry." };
  }
  const tweet = msg?.tweet;
  if (!tweet?.statusUrl || !tweet?.text) {
    return { ok: false, error: "Missing tweet data" };
  }
  isProcessing = true;
  try {
    const settings = await getSettings();
    if (!settings.remoteToken) {
      return { ok: false, error: "Paste the Termux bridge token in Settings first." };
    }
    const gate = await checkCanPost({ skipIntervalGate: !!msg?.skipIntervalGate });
    if (!gate.ok && !msg?.draftOnly) {
      return { ok: false, error: gate.reason };
    }

    await setLiveStatus(true, `Drafting reply to ${tweet.handle || tweet.author}…`);
    const replyText = msg?.customReplyText
      ? String(msg.customReplyText).trim()
      : await requestAiReply(settings, tweet);

    if (msg?.draftOnly) {
      await setLiveStatus(false, `Draft ready for ${tweet.handle || tweet.author}.`);
      return { ok: true, tweet, replyText };
    }

    const freshQueue = await getQueue();
    const itemId = crypto.randomUUID();
    freshQueue.push({
      id: itemId,
      text: replyText,
      replyToUrl: normalizeReplyTarget(tweet.statusUrl),
      replyToAuthor: tweet.author || tweet.handle || "",
      replyToSnippet: tweet.text.slice(0, 140),
      media: null,
      scheduledAt: null,
      dueJitterMs: 0,
      status: "pending",
      error: null,
      postedAt: null,
      createdAt: Date.now(),
      source: "auto-reply",
    });
    await setQueue(freshQueue);

    await runQueueCheckInternal({
      preferredTabId: senderTabId,
      targetItemId: itemId,
      skipIntervalGate: !!msg?.skipIntervalGate,
    });
    const afterQueue = await getQueue();
    const afterItem = afterQueue.find((i) => i.id === itemId);
    const posted = afterItem?.status === "posted";
    await setLiveStatus(
      false,
      posted
        ? `Replied to ${tweet.handle || tweet.author}!`
        : afterItem?.error || "Reply failed",
      posted ? null : afterItem?.error || "Reply failed"
    );
    return {
      ok: posted,
      posted,
      error: !posted ? afterItem?.error || "Reply failed" : null,
      tweet,
      replyText,
    };
  } catch (e) {
    const errMsg = e.message || String(e);
    await setLiveStatus(false, errMsg, errMsg);
    return { ok: false, error: errMsg };
  } finally {
    isProcessing = false;
  }
}

async function runCycle(preferredTabId = null) {
  if (isProcessing) return;
  isProcessing = true;
  try {
    await Promise.all([pollRemoteInbox(), maybeTopUpAutoMode()]);
    await maybeTopUpAutoReply(preferredTabId);
    await runQueueCheckInternal({ preferredTabId });
  } finally {
    isProcessing = false;
  }
}

async function runQueueCheckInternal({ preferredTabId = null, targetItemId = null, skipIntervalGate = false } = {}) {
  const queue = await getQueue();
  const now = Date.now();
  const due = targetItemId
    ? queue.find((item) => item.id === targetItemId && item.status === "pending")
    : queue.find(
        (item) =>
          item.status === "pending" &&
          (item.scheduledAt === null || item.scheduledAt + (item.dueJitterMs || 0) <= now)
      );
  if (!due) return;

  const gate = await checkCanPost({ skipIntervalGate });
  if (!gate.ok) return; // leave item pending, just not its turn yet

  await setLiveStatus(
    true,
    due.replyToUrl
      ? `Replying to ${due.replyToAuthor || "tweet"}…`
      : "Posting queued tweet…"
  );

  const result = await postOne(due.text, due.media || null, due.replyToUrl || null, preferredTabId);

  const fresh = await getQueue();
  const idx = fresh.findIndex((i) => i.id === due.id);
  const { consecutiveFailures } = await chrome.storage.local.get("consecutiveFailures");

  if (result.success) {
    await recordPosted();
    if (due.replyToUrl) {
      await recordRepliedTweet(due.replyToUrl);
    }
    const settings = await getSettings();
    const postedAt = Date.now();
    await chrome.storage.local.set({
      consecutiveFailures: 0,
      lastPostedAt: postedAt,
      nextEligibleAt: postedAt + computeNextEligibleDelay(settings),
    });
    if (idx !== -1) {
      fresh[idx].status = "posted";
      fresh[idx].postedAt = Date.now();
      fresh[idx].error = null;
      if (due.media) await deleteMedia(due.media.id).catch(() => {});
    }
    if (due.source === "auto-reply") {
      await setAutoReplyStatus({
        action: "replied",
        tweetUrl: due.replyToUrl,
        author: due.replyToAuthor || "",
        tweetSnippet: due.replyToSnippet || "",
        replyText: due.text,
        error: null,
      });
    }
    await setLiveStatus(
      false,
      due.replyToUrl
        ? `Replied to ${due.replyToAuthor || "tweet"}!`
        : "Posted queued tweet!"
    );
  } else {
    const isChallenge = /^CHALLENGE_DETECTED/.test(result.error || "");
    const failures = (consecutiveFailures || 0) + 1;
    await chrome.storage.local.set({ consecutiveFailures: failures });

    if (idx !== -1) {
      const attempts = (fresh[idx].attempts || 0) + 1;
      fresh[idx].attempts = attempts;
      fresh[idx].error = result.error || "Unknown error";
      // Transient failures (network blip, X being slow) get a few automatic
      // retries at the normal cadence instead of dying and needing a manual
      // "Post now". Challenge/captcha failures never auto-retry — see below.
      const MAX_ATTEMPTS = 3;
      fresh[idx].status = !isChallenge && attempts < MAX_ATTEMPTS ? "pending" : "failed";
    }

    if (isChallenge) {
      await pauseAutomation(
        "X showed a verification/challenge screen — stopped to avoid making it worse. Resolve manually in the app, then resume."
      );
    } else if (failures >= 3) {
      await pauseAutomation(
        `${failures} posts failed in a row — pausing so we don't hammer X. Check what's happening, then resume.`
      );
    }
    await setLiveStatus(false, result.error || "Post failed", result.error || "Post failed");
  }
  if (idx !== -1) await setQueue(fresh);
}

function waitForTabComplete(tabId, timeout = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("Timed out waiting for tab to load"));
    }, timeout);
    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// One tab, reused across every post/search, instead of opening extra tabs.
// Prefers the caller's active X tab (e.g. from the in-page overlay), then the
// remembered managed tab, then any already-open X tab, creating a new tab only
// if no X tab exists.
async function getOrCreateManagedTab(targetUrl = TARGET_URL, preferredTabId = null) {
  const candidates = [];
  if (preferredTabId) candidates.push(preferredTabId);
  const { managedTabId } = await chrome.storage.session.get("managedTabId");
  if (managedTabId && managedTabId !== preferredTabId) candidates.push(managedTabId);

  for (const id of candidates) {
    try {
      const existing = await chrome.tabs.get(id);
      if (existing) {
        await chrome.storage.session.set({ managedTabId: existing.id });
        if (existing.url !== targetUrl) {
          await chrome.tabs.update(existing.id, { url: targetUrl });
          await waitForTabComplete(existing.id);
        }
        return { tabId: existing.id, fresh: false };
      }
    } catch {
      // Tab gone, try next candidate.
    }
  }

  try {
    const xTabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
    const existingX = xTabs.find((t) => t.active) || xTabs[0];
    if (existingX?.id) {
      await chrome.storage.session.set({ managedTabId: existingX.id });
      if (existingX.url !== targetUrl) {
        await chrome.tabs.update(existingX.id, { url: targetUrl });
        await waitForTabComplete(existingX.id);
      }
      return { tabId: existingX.id, fresh: false };
    }
  } catch {
    // Fall through to creating a new tab.
  }

  const tab = await chrome.tabs.create({ url: targetUrl, active: DEBUG_VISIBLE_TAB });
  await waitForTabComplete(tab.id);
  await chrome.storage.session.set({ managedTabId: tab.id });
  return { tabId: tab.id, fresh: true };
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function normalizeReplyTarget(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname)) return null;
    if (!/^\/(?:[^/]+\/status\/\d+|i\/status\/\d+)$/.test(url.pathname)) return null;
    return `${url.origin}${url.pathname}`;
  } catch {
    return null;
  }
}

async function postOne(text, media, replyToUrl = null, preferredTabId = null) {
  try {
    const replyTarget = replyToUrl ? normalizeReplyTarget(replyToUrl) : null;
    if (replyToUrl && !replyTarget) return { success: false, error: "Invalid X reply target URL" };
    let mediaBase64 = null;
    let mediaType = null;
    let mediaName = null;
    if (media) {
      const record = await getMedia(media.id);
      if (!record) throw new Error("Attached media not found (was it deleted?)");
      const buffer = await record.blob.arrayBuffer();
      mediaBase64 = arrayBufferToBase64(buffer);
      mediaType = record.type;
      mediaName = record.name;
    }

    let tabId = null;
    let fresh = false;

    // When replying, first try clicking the tweet directly on the current X
    // search/feed page so X opens it naturally via SPA tap instead of a full reload.
    if (replyTarget) {
      const candidateTabId =
        preferredTabId || (await chrome.storage.session.get("managedTabId")).managedTabId || null;
      if (candidateTabId) {
        try {
          const existing = await chrome.tabs.get(candidateTabId);
          if (existing?.url && /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(existing.url)) {
            const clickRes = await chrome.scripting.executeScript({
              target: { tabId: existing.id },
              func: xClickTweetOnPageInjected,
              args: [replyTarget],
            });
            if (clickRes?.[0]?.result?.onStatusPage) {
              tabId = existing.id;
              fresh = false;
              await chrome.storage.session.set({ managedTabId: existing.id }).catch(() => {});
            }
          }
        } catch {
          // Fall back to direct navigation below.
        }
      }
    }

    if (!tabId) {
      const managed = await getOrCreateManagedTab(replyTarget || TARGET_URL, preferredTabId);
      tabId = managed.tabId;
      fresh = managed.fresh;
    }

    // Give the SPA a moment to hydrate after navigation/click — jittered so
    // every run doesn't take an identical, machine-like amount of time.
    const settleRange = fresh ? [3500, 7000] : [1200, 2600];
    await new Promise((r) => setTimeout(r, jitter(settleRange[0], settleRange[1])));

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: xAutoPostInjected,
      args: [text, mediaBase64, mediaType, mediaName, replyTarget || null],
    });

    return (
      results?.[0]?.result || {
        success: false,
        error: "No result from injected script",
      }
    );
  } catch (e) {
    return { success: false, error: e.message };
  }
}

// Injected on the current X search/feed page to scroll the chosen tweet into
// view and click on it directly so X opens the tweet naturally.
function xClickTweetOnPageInjected(replyTarget) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  return (async () => {
    try {
      const match = String(replyTarget || "").match(/\/status\/(\d+)/);
      if (!match) return { clicked: false, onStatusPage: false };
      const statusId = match[1];
      if (location.pathname.includes(`/status/${statusId}`)) {
        return { clicked: false, onStatusPage: true };
      }

      const directLink =
        document.querySelector(`a[href*="/status/${statusId}"] time`)?.closest("a") ||
        document.querySelector(`a[href*="/status/${statusId}"]`);
      const targetArticle =
        directLink?.closest('[data-testid="tweet"], article, [role="article"], [data-testid="cellInnerDiv"]') ||
        directLink?.parentElement ||
        null;
      if (!targetArticle) return { clicked: false, onStatusPage: false };

      targetArticle.scrollIntoView({ behavior: "smooth", block: "center" });
      await sleep(jitter(600, 1100));

      // Click the tweet's timestamp/status link (or tweetText) to open the tweet page cleanly.
      const statusLink =
        directLink ||
        targetArticle.querySelector('[data-testid="tweetText"]') ||
        targetArticle;
      clickRealistic(statusLink);

      const deadline = Date.now() + 7000;
      while (Date.now() < deadline) {
        if (location.pathname.includes(`/status/${statusId}`)) {
          await sleep(jitter(700, 1200));
          return { clicked: true, onStatusPage: true };
        }
        await sleep(200);
      }
      return { clicked: true, onStatusPage: false };
    } catch {
      return { clicked: false, onStatusPage: false };
    }
  })();
}

// Injected into the x.com page. Must be fully self-contained (no outer-scope refs).
function xAutoPostInjected(text, mediaBase64, mediaType, mediaName, replyTarget) {
  const isReply = !!replyTarget;
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function waitFor(selectors, timeout, interval, root = document) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      (function tick() {
        for (const sel of selectors) {
          const el = root.querySelector(sel);
          if (el) return resolve(el);
        }
        if (Date.now() - start > timeout) {
          return reject(new Error("Timed out waiting for: " + selectors.join(", ")));
        }
        setTimeout(tick, interval);
      })();
    });
  }

  function base64ToFile(base64, mimeType, name) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type: mimeType });
  }

  function detectChallenge() {
    if (/^\/(?:account\/access|i\/flow\/(?:login|challenge)|account\/begin_password_reset)/i.test(location.pathname)) {
      return "X navigated to a verification/access flow (" + location.pathname + ")";
    }
    const arkose = document.querySelector(
      'iframe[src*="arkoselabs"], #arkose-iframe, [id*="arkose"]'
    );
    if (arkose) {
      const r = arkose.getBoundingClientRect();
      if (r.width > 50 && r.height > 50) return "Arkose/FunCaptcha challenge iframe visible";
    }
    // Check modal dialogs (excluding reply composers) or non-timeline pages so a random
    // tweet containing words like "suspended" or "unusual activity" never false-triggers!
    const challengeRe = /your account (?:has been |is )?(?:locked|suspended)|verify you.?re human|confirm your identity|authenticate your account|unusual login activity/i;
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
    for (const d of dialogs) {
      if (d.querySelector('textarea, [contenteditable="true"]')) continue;
      if (challengeRe.test((d.textContent || "").slice(0, 2000))) {
        return "Verification/lock dialog detected";
      }
    }
    if (document.querySelectorAll('article, [data-testid="tweet"]').length === 0) {
      const bodyText = (document.body.textContent || "").slice(0, 3000);
      if (challengeRe.test(bodyText)) {
        return "Page text suggests an account verification/lock screen";
      }
    }
    return null;
  }

  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }

  function findFocalTweetReplyButton(statusId) {
    const containers = Array.from(
      document.querySelectorAll('main [data-testid="tweet"], main article, [data-testid="tweet"], article')
    );
    if (statusId) {
      for (const art of containers) {
        const directLink = art.querySelector(`a[href*="/status/${statusId}"]`);
        if (directLink) {
          const btn = art.querySelector('[data-testid="reply"]');
          if (btn) return btn;
        }
      }
      const focal = containers.find((art) => art.getAttribute("tabindex") === "-1");
      if (focal) {
        const btn = focal.querySelector('[data-testid="reply"]');
        if (btn) return btn;
      }
    }
    if (containers.length > 0) {
      const btn = containers[0].querySelector('[data-testid="reply"]');
      if (btn) return btn;
    }
    return document.querySelector('main [data-testid="reply"], [data-testid="reply"]');
  }

  function keyInfoForChar(ch) {
    if (ch === "\n") return { key: "Enter", code: "Enter", keyCode: 13, shiftKey: false };
    if (ch === " ") return { key: " ", code: "Space", keyCode: 32, shiftKey: false };
    if (/^[a-z]$/.test(ch)) {
      const upper = ch.toUpperCase();
      return { key: ch, code: "Key" + upper, keyCode: upper.charCodeAt(0), shiftKey: false };
    }
    if (/^[A-Z]$/.test(ch)) {
      return { key: ch, code: "Key" + ch, keyCode: ch.charCodeAt(0), shiftKey: true };
    }
    if (/^[0-9]$/.test(ch)) {
      return { key: ch, code: "Digit" + ch, keyCode: ch.charCodeAt(0), shiftKey: false };
    }
    const punct = {
      ".": ["Period", 190, false],
      ",": ["Comma", 188, false],
      "?": ["Slash", 191, true],
      "/": ["Slash", 191, false],
      "!": ["Digit1", 49, true],
      "@": ["Digit2", 50, true],
      "#": ["Digit3", 51, true],
      "-": ["Minus", 189, false],
      "_": ["Minus", 189, true],
      "'": ["Quote", 222, false],
      '"': ["Quote", 222, true],
      ":": ["Semicolon", 186, true],
      ";": ["Semicolon", 186, false],
    };
    if (punct[ch]) {
      return { key: ch, code: punct[ch][0], keyCode: punct[ch][1], shiftKey: punct[ch][2] };
    }
    return { key: ch, code: "", keyCode: ch.charCodeAt(0) || 0, shiftKey: false };
  }

  async function humanType(editor, text) {
    clickRealistic(editor);
    editor.focus();
    await sleep(jitter(120, 260));
    document.execCommand("selectAll", false, null);
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", keyCode: 8, which: 8, bubbles: true, cancelable: true, composed: true })
    );
    document.execCommand("delete", false, null);
    editor.dispatchEvent(
      new KeyboardEvent("keyup", { key: "Backspace", code: "Backspace", keyCode: 8, which: 8, bubbles: true, cancelable: true, composed: true })
    );
    await sleep(jitter(100, 220));

    const chars = Array.from(text);
    for (const ch of chars) {
      const info = keyInfoForChar(ch);
      const evtInit = {
        key: info.key,
        code: info.code,
        keyCode: info.keyCode,
        which: info.keyCode,
        shiftKey: info.shiftKey,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      editor.dispatchEvent(new KeyboardEvent("keydown", evtInit));
      editor.dispatchEvent(new KeyboardEvent("keypress", evtInit));

      // execCommand("insertText") dispatches native beforeinput + input in Chromium
      // so X's Draft.js editor updates state without double-inserting characters.
      const inserted = document.execCommand("insertText", false, ch);
      if (!inserted) {
        editor.textContent = (editor.textContent || "") + ch;
        editor.dispatchEvent(
          new InputEvent("input", { bubbles: true, composed: true, data: ch, inputType: "insertText" })
        );
      }

      await sleep(jitter(16, 48));
      editor.dispatchEvent(new KeyboardEvent("keyup", evtInit));

      let delay = jitter(42, 120);
      if (ch === " ") delay += jitter(20, 75);
      else if (/[.,!?;:\n]/.test(ch)) delay += jitter(75, 210);
      if (Math.random() < 0.06) delay += jitter(200, 520);
      await sleep(delay);
    }
  }

  return (async () => {
    try {
      const challengeAtStart = detectChallenge();
      if (challengeAtStart) throw new Error("CHALLENGE_DETECTED: " + challengeAtStart);

      let composerRoot = document;
      let usedDialog = false;

      if (isReply) {
        const statusMatch = String(replyTarget).match(/\/status\/(\d+)/);
        const statusId = statusMatch ? statusMatch[1] : null;
        await waitFor(
          [
            'main [data-testid="tweet"] [data-testid="reply"]',
            'main article [data-testid="reply"]',
            'main [data-testid="reply"]',
            '[data-testid="reply"]',
          ],
          20000,
          250
        );
        const replyButton = findFocalTweetReplyButton(statusId);
        if (!replyButton) throw new Error("Could not find reply button on target tweet");
        await sleep(jitter(500, 1200));
        clickRealistic(replyButton);
        await sleep(jitter(600, 1200));

        const dialog = document.querySelector('div[role="dialog"]');
        if (dialog && dialog.querySelector('[data-testid="tweetTextarea_0"], div[role="textbox"][contenteditable="true"]')) {
          composerRoot = dialog;
          usedDialog = true;
        }
      }

      const editorSelectors = [
        '[data-testid="tweetTextarea_0"]',
        'div[aria-label="Post text"]',
        'div[role="textbox"][contenteditable="true"]',
      ];
      const editor = await waitFor(editorSelectors, 20000, 250, composerRoot);

      // Brief human-like pause before starting to type, as if reading the screen.
      await sleep(jitter(400, 1300));

      if (text) {
        await humanType(editor, text);
        await sleep(jitter(500, 1400));
      }

      if (mediaBase64) {
        await sleep(jitter(300, 900));
        const fileInputSelectors = [
          'input[data-testid="fileInput"]',
          'input[type="file"][accept*="video"]',
          'input[type="file"][accept*="image"]',
          'input[type="file"]',
        ];
        // Same 20s patience as the editor — on a cold Kiwi start the compose
        // toolbar (which the file input lives in) can mount well after the
        // textarea does, and 10s wasn't always enough for it to show up.
        const fileInput = await waitFor(fileInputSelectors, 20000, 250, composerRoot);
        const file = base64ToFile(mediaBase64, mediaType, mediaName || "upload");
        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));

        // The compose button's aria-disabled flips to enabled as soon as
        // *something* is attached — not once the upload to X's media
        // servers has actually finished. Relying on that alone posts a
        // video-less tweet if you click while the upload is still running.
        // So: wait for the attachment chip to mount, hold for a minimum
        // time scaled to file size, then also poll for any visible
        // progress indicator to clear before ever touching Post.
        const mediaChipSelectors = ['[data-testid="removeMediaButton"]', '[data-testid="attachments"]'];
        await waitFor(mediaChipSelectors, 15000, 250, composerRoot).catch(() => {});

        const isVideo = !!mediaType?.startsWith("video");
        const sizeMB = (file.size || 0) / (1024 * 1024);
        const minUploadWaitMs = isVideo
          ? Math.min(60000, Math.max(6000, sizeMB * 4000))
          : Math.min(15000, Math.max(2000, sizeMB * 1500));
        await sleep(minUploadWaitMs);

        const progressDeadline = Date.now() + (isVideo ? 60000 : 15000);
        while (Date.now() < progressDeadline) {
          const progressEl = composerRoot.querySelector(
            '[role="progressbar"], [data-testid="mediaUploadProgress"]'
          );
          if (!progressEl) break;
          await sleep(300);
        }
      }

      const buttonSelectors = usedDialog
        ? ['[data-testid="tweetButton"]', '[data-testid="tweetButtonInline"]']
        : ['[data-testid="tweetButtonInline"]', '[data-testid="tweetButton"]'];
      const button = await waitFor(buttonSelectors, 10000, 250, composerRoot);

      // Media upload can take a while (esp. video) and X keeps the post
      // button disabled until it finishes, so give it much longer than text-only.
      const buttonTimeout = mediaBase64 ? (mediaType?.startsWith("video") ? 90000 : 30000) : 10000;
      const start = Date.now();
      while (button.getAttribute("aria-disabled") === "true") {
        if (Date.now() - start > buttonTimeout) {
          const mid = detectChallenge();
          if (mid) throw new Error("CHALLENGE_DETECTED: " + mid);
          throw new Error(
            mediaBase64
              ? "Post button stayed disabled — media may still be uploading/processing or was rejected"
              : "Post button stayed disabled (empty text or blocked?)"
          );
        }
        await sleep(200);
      }

      // Human-like pause before submitting, as if reviewing the post.
      await sleep(jitter(800, 2600));
      if (button.getAttribute("aria-disabled") === "true") {
        throw new Error("Post button re-disabled right before click — media likely still processing");
      }

      // Belt-and-suspenders: if a progress indicator reappeared or is still
      // there right before we click, wait it out rather than posting text-only.
      if (mediaBase64) {
        const finalCheckDeadline = Date.now() + (mediaType?.startsWith("video") ? 30000 : 10000);
        while (Date.now() < finalCheckDeadline) {
          const stillUploading = composerRoot.querySelector(
            '[role="progressbar"], [data-testid="mediaUploadProgress"]'
          );
          if (!stillUploading) break;
          await sleep(300);
        }
      }

      // Plain .click() alone sometimes doesn't register with X's handlers reliably;
      // fire a full pointer/mouse sequence to match a real tap.
      clickRealistic(button);

      // Verify the post actually went through: either an error toast appears,
      // or the composer closes/clears (X's normal post-success behavior).
      const verifyDeadline = Date.now() + 8000;
      let toastError = null;
      let cleared = false;
      while (Date.now() < verifyDeadline) {
        const challenge = detectChallenge();
        if (challenge) throw new Error("CHALLENGE_DETECTED: " + challenge);

        const toast = document.querySelector('[data-testid="toast"]');
        if (toast && /wrong|failed|error|try again|limit/i.test(toast.textContent || "")) {
          toastError = toast.textContent.trim();
          break;
        }
        if (usedDialog && !document.body.contains(composerRoot)) {
          cleared = true;
          break;
        }
        const stillEditor = composerRoot.querySelector(editorSelectors.join(","));
        if (!stillEditor || (stillEditor.textContent || "").trim() === "") {
          cleared = true;
          break;
        }
        await sleep(250);
      }

      if (toastError) throw new Error("X reported an error: " + toastError);
      if (!cleared) {
        throw new Error(
          "Clicked Post but the composer never cleared — post likely did not submit (button click may not have registered)"
        );
      }

      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  })();
}

// Injected into https://x.com/explore to type the search query into the search
// input and submit it cleanly. Must be fully self-contained (no outer refs).
function xExploreSearchInjected(query, learnedDom = {}) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function detectChallenge() {
    if (/^\/(?:account\/access|i\/flow\/(?:login|challenge)|account\/begin_password_reset)/i.test(location.pathname)) {
      return "X navigated to a verification/access flow (" + location.pathname + ")";
    }
    const arkose = document.querySelector(
      'iframe[src*="arkoselabs"], #arkose-iframe, [id*="arkose"]'
    );
    if (arkose) {
      const r = arkose.getBoundingClientRect();
      if (r.width > 50 && r.height > 50) return "Arkose/FunCaptcha challenge iframe visible";
    }
    // Check modal dialogs (excluding reply composers) or non-timeline pages so a random
    // tweet containing words like "suspended" or "unusual activity" never false-triggers!
    const challengeRe = /your account (?:has been |is )?(?:locked|suspended)|verify you.?re human|confirm your identity|authenticate your account|unusual login activity/i;
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
    for (const d of dialogs) {
      if (d.querySelector('textarea, [contenteditable="true"]')) continue;
      if (challengeRe.test((d.textContent || "").slice(0, 2000))) {
        return "Verification/lock dialog detected";
      }
    }
    if (document.querySelectorAll('article, [data-testid="tweet"]').length === 0) {
      const bodyText = (document.body.textContent || "").slice(0, 3000);
      if (challengeRe.test(bodyText)) {
        return "Page text suggests an account verification/lock screen";
      }
    }
    return null;
  }
  function waitFor(selectors, timeout, interval) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      (function tick() {
        for (const sel of selectors) {
          const el = document.querySelector(sel);
          if (el) return resolve(el);
        }
        if (Date.now() - start > timeout) {
          return reject(new Error("Timed out waiting for: " + selectors.join(", ")));
        }
        setTimeout(tick, interval);
      })();
    });
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  function setNativeValue(input, value) {
    const proto = window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(input, value);
    } else {
      input.value = value;
    }
  }
  function keyInfoForChar(ch) {
    if (ch === " ") return { key: " ", code: "Space", keyCode: 32, shiftKey: false };
    if (/^[a-z]$/.test(ch)) {
      const upper = ch.toUpperCase();
      return { key: ch, code: "Key" + upper, keyCode: upper.charCodeAt(0), shiftKey: false };
    }
    if (/^[A-Z]$/.test(ch)) {
      return { key: ch, code: "Key" + ch, keyCode: ch.charCodeAt(0), shiftKey: true };
    }
    if (/^[0-9]$/.test(ch)) {
      return { key: ch, code: "Digit" + ch, keyCode: ch.charCodeAt(0), shiftKey: false };
    }
    const punct = {
      ".": ["Period", 190, false],
      ",": ["Comma", 188, false],
      "#": ["Digit3", 51, true],
      "@": ["Digit2", 50, true],
      "-": ["Minus", 189, false],
      "_": ["Minus", 189, true],
      '"': ["Quote", 222, true],
      ":": ["Semicolon", 186, true],
    };
    if (punct[ch]) {
      return { key: ch, code: punct[ch][0], keyCode: punct[ch][1], shiftKey: punct[ch][2] };
    }
    return { key: ch, code: "", keyCode: ch.charCodeAt(0) || 0, shiftKey: false };
  }
  async function humanTypeSearchInput(input, value) {
    clickRealistic(input);
    input.focus();
    await sleep(jitter(140, 300));

    if (input.value) {
      input.select?.();
      const bsOpts = { key: "Backspace", code: "Backspace", keyCode: 8, which: 8, bubbles: true, cancelable: true, composed: true };
      input.dispatchEvent(new KeyboardEvent("keydown", bsOpts));
      input.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true, composed: true }));
      setNativeValue(input, "");
      input.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward", bubbles: true, composed: true }));
      await sleep(jitter(20, 45));
      input.dispatchEvent(new KeyboardEvent("keyup", bsOpts));
      await sleep(jitter(120, 260));
    }

    let typed = "";
    for (const ch of Array.from(value)) {
      const info = keyInfoForChar(ch);
      const evtInit = {
        key: info.key,
        code: info.code,
        keyCode: info.keyCode,
        which: info.keyCode,
        shiftKey: info.shiftKey,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      input.dispatchEvent(new KeyboardEvent("keydown", evtInit));
      input.dispatchEvent(new KeyboardEvent("keypress", evtInit));
      input.dispatchEvent(
        new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, data: ch, inputType: "insertText" })
      );
      typed += ch;
      setNativeValue(input, typed);
      try {
        input.setSelectionRange(typed.length, typed.length);
      } catch {
        // Some input types don't support selection range.
      }
      input.dispatchEvent(
        new InputEvent("input", { bubbles: true, composed: true, data: ch, inputType: "insertText" })
      );
      await sleep(jitter(18, 50));
      input.dispatchEvent(new KeyboardEvent("keyup", evtInit));

      let delay = jitter(45, 130);
      if (ch === " ") delay += jitter(25, 85);
      if (Math.random() < 0.07) delay += jitter(180, 420);
      await sleep(delay);
    }
  }

  return (async () => {
    try {
      const challengeAtStart = detectChallenge();
      if (challengeAtStart) return { ok: false, error: "CHALLENGE_DETECTED: " + challengeAtStart };

      const inputSelectors = [];
      if (learnedDom?.searchInput?.selector) inputSelectors.push(learnedDom.searchInput.selector);
      inputSelectors.push(
        'input[data-testid="SearchBox_Search_Input"]',
        'input[aria-label="Search query"]',
        'input[enterkeyhint="search"]',
        'input[placeholder*="Search"]'
      );

      let input = null;
      try {
        input = await waitFor(inputSelectors, 8000, 250);
      } catch {
        // On some mobile layouts, tap the search wrapper/button to reveal the input.
        const trigger = document.querySelector(
          '[data-testid="SearchBox_Search_Input_label"], [aria-label="Search"], a[href="/explore"]'
        );
        if (trigger) {
          clickRealistic(trigger);
          await sleep(jitter(500, 1000));
        }
        input = await waitFor(inputSelectors, 12000, 250);
      }

      const learnedUpdates = {};
      const aria = input.getAttribute("aria-label") || "";
      const tid = input.getAttribute("data-testid") || "";
      const ph = input.getAttribute("placeholder") || "";
      if (tid) learnedUpdates.searchInput = { selector: `input[data-testid="${tid}"]`, textExact: "" };
      else if (aria) learnedUpdates.searchInput = { selector: `input[aria-label="${aria}"]`, textExact: "" };
      else if (ph) learnedUpdates.searchInput = { selector: `input[placeholder="${ph}"]`, textExact: "" };

      await sleep(jitter(350, 800));
      await humanTypeSearchInput(input, query);
      await sleep(jitter(450, 950));

      const enterOpts = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      input.dispatchEvent(new KeyboardEvent("keydown", enterOpts));
      input.dispatchEvent(new KeyboardEvent("keypress", enterOpts));
      await sleep(jitter(25, 55));
      input.dispatchEvent(new KeyboardEvent("keyup", enterOpts));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      if (input.form && typeof input.form.requestSubmit === "function") {
        try {
          input.form.requestSubmit();
        } catch {
          // Ignore if form has no submit handler.
        }
      }

      // Give X's SPA a moment to route to /search; if not yet routed, try tapping
      // the "Search for ..." typeahead option that X shows under the search input.
      const routeDeadline = Date.now() + 2600;
      while (Date.now() < routeDeadline) {
        if (location.pathname.startsWith("/search")) return { ok: true, navigated: true, learnedUpdates };
        await sleep(200);
      }

      const typeahead = Array.from(
        document.querySelectorAll('[data-testid="typeaheadResult"], [role="option"]')
      ).find((el) => /search for/i.test(el.textContent || ""));
      if (typeahead) {
        clickRealistic(typeahead);
        await sleep(800);
      }

      return { ok: true, navigated: location.pathname.startsWith("/search"), learnedUpdates };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  })();
}

// Injected into an x.com feed or search page to scroll smoothly and collect eligible tweets.
// Must be fully self-contained (no outer-scope refs).
function xScrollAndCollectTweetsInjected(scrollPasses, skipReplies, searchTab = null) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  function detectChallenge() {
    if (/^\/(?:account\/access|i\/flow\/(?:login|challenge)|account\/begin_password_reset)/i.test(location.pathname)) {
      return "X navigated to a verification/access flow (" + location.pathname + ")";
    }
    const arkose = document.querySelector(
      'iframe[src*="arkoselabs"], #arkose-iframe, [id*="arkose"]'
    );
    if (arkose) {
      const r = arkose.getBoundingClientRect();
      if (r.width > 50 && r.height > 50) return "Arkose/FunCaptcha challenge iframe visible";
    }
    // Check modal dialogs (excluding reply composers) or non-timeline pages so a random
    // tweet containing words like "suspended" or "unusual activity" never false-triggers!
    const challengeRe = /your account (?:has been |is )?(?:locked|suspended)|verify you.?re human|confirm your identity|authenticate your account|unusual login activity/i;
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
    for (const d of dialogs) {
      if (d.querySelector('textarea, [contenteditable="true"]')) continue;
      if (challengeRe.test((d.textContent || "").slice(0, 2000))) {
        return "Verification/lock dialog detected";
      }
    }
    if (document.querySelectorAll('article, [data-testid="tweet"]').length === 0) {
      const bodyText = (document.body.textContent || "").slice(0, 3000);
      if (challengeRe.test(bodyText)) {
        return "Page text suggests an account verification/lock screen";
      }
    }
    return null;
  }
  function getSelfHandle() {
    const profileLink = document.querySelector(
      'a[data-testid="AppTabBar_Profile_Link"], a[aria-label="Profile"]'
    );
    const href = profileLink?.getAttribute("href") || "";
    const m = href.match(/^\/([A-Za-z0-9_]{1,30})$/);
    return m ? m[1].toLowerCase() : null;
  }
  function isAdArticle(article) {
    const spans = article.querySelectorAll("span");
    for (const span of spans) {
      if (span.closest('[data-testid="tweetText"]')) continue;
      const t = (span.textContent || "").trim();
      if (t === "Ad" || t === "Promoted" || /^Promoted by\b/i.test(t)) return true;
    }
    return false;
  }
  function isReplyArticle(article) {
    const divs = article.querySelectorAll("div");
    for (const div of divs) {
      if (div.closest('[data-testid="tweetText"]')) continue;
      const t = (div.textContent || "").trim();
      if (t.length > 0 && t.length < 140 && /^Replying to\s+@/i.test(t)) return true;
    }
    return false;
  }
  function extractTweet(article, selfHandle, stats) {
    if (isAdArticle(article)) {
      stats.ads++;
      return null;
    }
    const isReply = isReplyArticle(article);

    const links = Array.from(article.querySelectorAll('a[href*="/status/"]'));
    let chosenLink =
      links.find((a) => a.querySelector("time")) ||
      links.find((a) => /^\/[^/]+\/status\/\d+$/.test((() => { try { return new URL(a.href).pathname; } catch { return ""; } })())) ||
      links[0];
    if (!chosenLink) {
      stats.noLink++;
      return null;
    }

    let parsed;
    try {
      parsed = new URL(chosenLink.href);
    } catch {
      stats.noLink++;
      return null;
    }
    const match = parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
    if (!match) {
      stats.noLink++;
      return null;
    }
    const handle = match[1];
    const id = match[2];
    if (handle.toLowerCase() === "i") {
      stats.noLink++;
      return null;
    }
    if (selfHandle && handle.toLowerCase() === selfHandle) {
      stats.self++;
      return null;
    }

    const textEl =
      article.querySelector('[data-testid="tweetText"]') ||
      article.querySelector('[lang]:not([data-testid="User-Name"])');
    let text = (textEl?.innerText || "").trim();
    if (text.length < 4) {
      text = (article.innerText || "").replace(/\s+/g, " ").trim().slice(0, 400);
    }
    if (text.length < 4) {
      stats.noText++;
      return null;
    }

    const userNameEl = article.querySelector('[data-testid="User-Name"]');
    const authorLines = (userNameEl?.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
    const author = authorLines[0] || `@${handle}`;

    return {
      statusUrl: `https://x.com/${handle}/status/${id}`,
      handle: `@${handle}`,
      author,
      text: text.slice(0, 2000),
      isReply,
    };
  }

  function getTweetContainers() {
    const byTestId = document.querySelectorAll('[data-testid="tweet"]');
    if (byTestId.length > 0) return Array.from(byTestId);
    const byArticle = document.querySelectorAll('article, [role="article"]');
    if (byArticle.length > 0) return Array.from(byArticle);
    const byCell = Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]')).filter((c) =>
      c.querySelector('a[href*="/status/"]')
    );
    if (byCell.length > 0) return byCell;
    const seen = new Set();
    const fallback = [];
    for (const a of document.querySelectorAll('a[href*="/status/"]')) {
      const box =
        a.closest('[data-testid="cellInnerDiv"], [role="article"], article, section > div > div > div') ||
        a.parentElement?.parentElement?.parentElement ||
        a.parentElement;
      if (box && !seen.has(box)) {
        seen.add(box);
        fallback.push(box);
      }
    }
    return fallback;
  }

  function getDomCountsString() {
    const t = document.querySelectorAll('[data-testid="tweet"]').length;
    const a = document.querySelectorAll("article").length;
    const c = document.querySelectorAll('[data-testid="cellInnerDiv"]').length;
    const s = document.querySelectorAll('a[href*="/status/"]').length;
    const txt = document.querySelectorAll('[data-testid="tweetText"]').length;
    return `tweet=${t}/art=${a}/cell=${c}/links=${s}/txt=${txt}`;
  }

  return (async () => {
    try {
      const challengeAtStart = detectChallenge();
      if (challengeAtStart) return { ok: false, error: "CHALLENGE_DETECTED: " + challengeAtStart };

      if (searchTab === "live" && location.pathname.startsWith("/search") && !/[?&]f=live\b/.test(location.search)) {
        const tabDeadline = Date.now() + 6000;
        let latestTab = null;
        while (Date.now() < tabDeadline) {
          latestTab = Array.from(document.querySelectorAll('a[role="tab"], div[role="tab"]')).find((el) => {
            const txt = (el.textContent || "").trim().toLowerCase();
            const href = el.getAttribute("href") || "";
            return txt === "latest" || /[?&]f=live\b/.test(href);
          });
          if (latestTab) break;
          await sleep(250);
        }
        if (latestTab) {
          clickRealistic(latestTab);
          await sleep(jitter(1800, 2800));
        }
      }

      const waitForTweets = async (ms) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const challenge = detectChallenge();
          if (challenge) return { challenge };
          if (getTweetContainers().length > 0) return { found: true };
          await sleep(300);
        }
        return { found: false };
      };

      let waited = await waitForTweets(12000);
      if (waited.challenge) return { ok: false, error: "CHALLENGE_DETECTED: " + waited.challenge };

      // If Latest search tab yielded 0 tweets, fall back to Top tab automatically.
      if (!waited.found && location.pathname.startsWith("/search")) {
        const topTab = Array.from(document.querySelectorAll('a[role="tab"], div[role="tab"]')).find((el) => {
          const txt = (el.textContent || "").trim().toLowerCase();
          return txt === "top";
        });
        if (topTab) {
          clickRealistic(topTab);
          await sleep(jitter(1600, 2400));
          waited = await waitForTweets(10000);
          if (waited.challenge) return { ok: false, error: "CHALLENGE_DETECTED: " + waited.challenge };
        }
      }

      const selfHandle = getSelfHandle();
      const nonReplies = new Map();
      const replyTweets = new Map();
      const stats = {
        rawArticles: 0,
        ads: 0,
        replies: 0,
        noLink: 0,
        noText: 0,
        self: 0,
        domCounts: "",
        pagePath: location.pathname + location.search.slice(0, 60),
      };
      const passes = Math.max(1, Math.min(15, scrollPasses || 4));
      let lastVisibleUrls = new Set();

      for (let step = 0; step <= passes; step++) {
        const challenge = detectChallenge();
        if (challenge) return { ok: false, error: "CHALLENGE_DETECTED: " + challenge };

        const containers = getTweetContainers();
        const stepVisible = new Set();
        for (const container of containers) {
          stats.rawArticles++;
          const tweet = extractTweet(container, selfHandle, stats);
          if (!tweet) continue;
          stepVisible.add(tweet.statusUrl);
          if (tweet.isReply) {
            stats.replies++;
            if (!replyTweets.has(tweet.statusUrl)) replyTweets.set(tweet.statusUrl, tweet);
          } else {
            if (!nonReplies.has(tweet.statusUrl)) nonReplies.set(tweet.statusUrl, tweet);
          }
        }
        lastVisibleUrls = stepVisible;
        stats.domCounts = getDomCountsString();

        if (step < passes) {
          const delta = Math.round(Math.max(400, window.innerHeight * jitter(0.75, 1.25)));
          window.scrollBy({ top: delta, behavior: "smooth" });
          await sleep(jitter(1400, 2600));
        }
      }

      // Prefer non-replies if skipReplies is enabled, but never return 0 if
      // replies were found on the search page.
      let merged;
      if (skipReplies && nonReplies.size > 0) {
        merged = Array.from(nonReplies.values());
      } else {
        const combined = new Map(nonReplies);
        for (const [k, v] of replyTweets) {
          if (!combined.has(k)) combined.set(k, v);
        }
        merged = Array.from(combined.values());
      }

      const tweets = merged.map((t) => ({
        statusUrl: t.statusUrl,
        handle: t.handle,
        author: t.author,
        text: t.text,
        visibleAtEnd: lastVisibleUrls.has(t.statusUrl),
      }));

      return {
        ok: true,
        tweets,
        selfHandle,
        stats,
      };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  })();
}

// Captures a lightweight selector snapshot of the active X page without cloning
// the DOM or serializing innerHTML (avoids OOM / "Aw, Snap!" crashes on mobile).
function xCaptureDomSnapshotInjected() {
  const root = document.querySelector("main") || document.body;

  const testIds = Array.from(
    new Set(
      Array.from(document.querySelectorAll("[data-testid]"))
        .slice(0, 200)
        .map((el) => el.getAttribute("data-testid"))
        .filter(Boolean)
    )
  ).slice(0, 80);

  const statusLinks = Array.from(document.querySelectorAll('a[href*="/status/"]'))
    .slice(0, 15)
    .map((a) => ({
      href: a.getAttribute("href"),
      text: (a.textContent || "").trim().slice(0, 80),
      parentTags: [
        a.parentElement?.tagName,
        a.parentElement?.getAttribute?.("data-testid"),
        a.closest("article")?.tagName,
        a.closest('[data-testid="tweet"]')?.tagName,
      ],
    }));

  const tabs = Array.from(document.querySelectorAll('[role="tab"]'))
    .slice(0, 12)
    .map((el) => ({
      tag: el.tagName,
      text: (el.textContent || "").trim(),
      href: el.getAttribute("href"),
      selected: el.getAttribute("aria-selected"),
    }));

  const inputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]'))
    .slice(0, 15)
    .map((el) => ({
      tag: el.tagName,
      testId: el.getAttribute("data-testid"),
      ariaLabel: el.getAttribute("aria-label"),
      placeholder: el.getAttribute("placeholder"),
      role: el.getAttribute("role"),
    }));

  return {
    url: location.href,
    title: document.title,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    counts: {
      article: document.querySelectorAll("article").length,
      tweetTestId: document.querySelectorAll('[data-testid="tweet"]').length,
      cellInnerDiv: document.querySelectorAll('[data-testid="cellInnerDiv"]').length,
      tweetText: document.querySelectorAll('[data-testid="tweetText"]').length,
      replyBtn: document.querySelectorAll('[data-testid="reply"]').length,
      statusLinks: document.querySelectorAll('a[href*="/status/"]').length,
      allLinksInMain: root.querySelectorAll("a[href]").length,
    },
    testIds,
    tabs,
    inputs,
    statusLinks,
  };
}

// ============================================================================
// Continuous human-like search -> read -> click -> reply -> scroll-to-next loop
// ============================================================================

async function getRepliedTextKeys() {
  const { repliedTextKeys } = await chrome.storage.local.get("repliedTextKeys");
  return Array.isArray(repliedTextKeys) ? repliedTextKeys : [];
}

async function recordRepliedTextKey(key) {
  if (!key) return;
  const list = await getRepliedTextKeys();
  if (!list.includes(key)) {
    list.push(key);
    await chrome.storage.local.set({ repliedTextKeys: list.slice(-1000) });
  }
}

async function scheduleNextLoopStep(delayMs) {
  const safeMs = Math.max(12000, delayMs);
  const nextAt = Date.now() + safeMs;
  await chrome.storage.local.set({ loopNextStepAt: nextAt });
  chrome.alarms.create(LOOP_ALARM_NAME, { delayInMinutes: Math.max(0.5, safeMs / 60000) });
  return nextAt;
}

async function handleStartLoop(msg, senderTabId = null) {
  const settings = await getSettings();
  const query = typeof msg?.searchQuery === "string" ? msg.searchQuery.trim() : (settings.autoReplySearchQuery || "").trim();
  if (!settings.remoteToken) {
    const err = "Paste your Termux bridge token first.";
    await setLiveStatus(false, err, err);
    return { ok: false, error: err };
  }
  const { automationPaused, pauseReason } = await chrome.storage.local.get([
    "automationPaused",
    "pauseReason",
  ]);
  if (automationPaused) {
    const err = pauseReason || "Paused — resolve and tap Resume first.";
    await setLiveStatus(false, err, err);
    return { ok: false, error: err };
  }

  await chrome.storage.local.set({
    loopRunning: true,
    loopQuery: query,
    loopNextStepAt: 0,
    loopEmptyStreak: 0,
  });
  if (senderTabId) {
    await chrome.storage.session.set({ managedTabId: senderTabId }).catch(() => {});
  }
  // Fire the first step asynchronously so the click returns immediately.
  runHumanLoopStep(senderTabId).catch(() => {});
  return { ok: true };
}

async function handleStopLoop() {
  await chrome.storage.local.set({
    loopRunning: false,
    loopNextStepAt: 0,
    loopEmptyStreak: 0,
  });
  chrome.alarms.clear(LOOP_ALARM_NAME);
  await setLiveStatus(false, "Stopped.");
  return { ok: true };
}

async function handleLoopTick(senderTabId = null) {
  const { loopRunning, loopNextStepAt } = await chrome.storage.local.get([
    "loopRunning",
    "loopNextStepAt",
  ]);
  if (!loopRunning) return { ok: false, idle: true };
  if (isProcessing) return { ok: true, busy: true };
  if (loopNextStepAt && Date.now() < loopNextStepAt) {
    return { ok: true, waiting: true, waitMs: loopNextStepAt - Date.now() };
  }
  await runHumanLoopStep(senderTabId);
  return { ok: true };
}

async function resolveActiveXTab(preferredTabId = null) {
  const ids = [];
  if (preferredTabId) ids.push(preferredTabId);
  const { managedTabId } = await chrome.storage.session.get("managedTabId");
  if (managedTabId && managedTabId !== preferredTabId) ids.push(managedTabId);

  for (const id of ids) {
    try {
      const t = await chrome.tabs.get(id);
      if (t?.id) {
        await chrome.storage.session.set({ managedTabId: t.id }).catch(() => {});
        return t;
      }
    } catch {
      // Tab closed.
    }
  }
  const xTabs = await chrome.tabs.query({ url: ["https://x.com/*", "https://twitter.com/*"] });
  const existing = xTabs.find((t) => t.active) || xTabs[0];
  if (existing?.id) {
    await chrome.storage.session.set({ managedTabId: existing.id }).catch(() => {});
    return existing;
  }
  const created = await chrome.tabs.create({ url: EXPLORE_URL, active: true });
  await waitForTabComplete(created.id);
  await chrome.storage.session.set({ managedTabId: created.id }).catch(() => {});
  return created;
}

function isTabOnSearchForQuery(tabUrl, query) {
  if (!tabUrl || !query) return false;
  try {
    const u = new URL(tabUrl);
    if (!["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(u.hostname)) return false;
    if (!u.pathname.startsWith("/search")) return false;
    const q = (u.searchParams.get("q") || "").trim().toLowerCase();
    return q === query.trim().toLowerCase();
  } catch {
    return false;
  }
}

async function runHumanLoopStep(preferredTabId = null) {
  if (isProcessing) return;
  isProcessing = true;
  try {
    const state = await chrome.storage.local.get([
      "loopRunning",
      "loopQuery",
      "loopEmptyStreak",
      "consecutiveFailures",
    ]);
    if (!state.loopRunning) return;

    const gate = await checkCanPost({ skipIntervalGate: true });
    if (!gate.ok) {
      await chrome.storage.local.set({ loopRunning: false, loopNextStepAt: 0 });
      chrome.alarms.clear(LOOP_ALARM_NAME);
      await setLiveStatus(false, gate.reason, gate.reason);
      return;
    }

    const settings = await getSettings();
    if (!settings.remoteToken) {
      await chrome.storage.local.set({ loopRunning: false, loopNextStepAt: 0 });
      await setLiveStatus(false, "Missing Termux bridge token.", "Missing Termux bridge token.");
      return;
    }

    const rawQuery = (state.loopQuery || settings.autoReplySearchQuery || "").trim();
    const chosenQuery = pickSearchQuery(rawQuery);
    const searchTab = settings.autoReplySearchTab || "live";
    let tab = await resolveActiveXTab(preferredTabId);

    // If we're sitting on a tweet detail or compose overlay after a previous reply,
    // click X's own Back/Close button in the DOM to glide back to /search without refreshing!
    const learnedDom = await getLearnedDom(settings);
    if (tab?.url && /^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/(?:compose\/|[^/]+\/status\/)/i.test(tab.url)) {
      await setLiveStatus(true, "Clicking Back to search results…");
      const backRes = await chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          func: xReturnToSearchInjected,
          args: [learnedDom],
        })
        .catch(() => null);
      if (backRes?.[0]?.result?.learnedUpdates) {
        saveLearnedDomUpdates(settings, backRes[0].result.learnedUpdates);
      }
      await new Promise((r) => setTimeout(r, jitter(900, 1500)));
      tab = await chrome.tabs.get(tab.id);
    }

    // If we have a search topic and aren't on its /search page yet, tap Explore
    // inside X's SPA, type the query like a user, and land on /search.
    if (chosenQuery) {
      const multipleTopics = rawQuery.includes(",");
      const alreadyThere = !multipleTopics && isTabOnSearchForQuery(tab.url, chosenQuery);
      if (!alreadyThere) {
        await navigateExploreAndSearch(tab.id, chosenQuery, searchTab);
        tab = await chrome.tabs.get(tab.id);
      }
    } else if (!/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(tab.url || "")) {
      await setLiveStatus(true, "Opening X…");
      await chrome.tabs.update(tab.id, { url: EXPLORE_URL });
      await waitForTabComplete(tab.id);
      await new Promise((r) => setTimeout(r, jitter(1800, 3000)));
    }

    // Check stop flag before reading
    if (!(await chrome.storage.local.get("loopRunning")).loopRunning) return;

    await setLiveStatus(
      true,
      chosenQuery ? `Reading "${chosenQuery}" tweets…` : "Reading tweets on X…"
    );

    const repliedUrls = await getRepliedTweetUrls();
    const repliedKeys = await getRepliedTextKeys();
    const pickRes = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: xPickNextVisibleTweetInjected,
      args: [repliedUrls, repliedKeys, chosenQuery ? searchTab : null],
    });
    const picked = pickRes?.[0]?.result || { ok: false, error: "Could not read page" };

    if (!picked.ok) {
      if (/^CHALLENGE_DETECTED/.test(picked.error || "")) {
        await pauseAutomation(
          "X showed a verification/challenge screen — stopped immediately. Resolve manually, then resume."
        );
        await chrome.storage.local.set({ loopRunning: false, loopNextStepAt: 0 });
        await setLiveStatus(false, picked.error, picked.error);
        return;
      }
      throw new Error(picked.error || "Failed to read tweets");
    }

    let tweet = picked.tweet;

    // If fast 6-layer selector found nothing, automatically ask local agy bridge
    // to inspect the live tagged DOM and pick a tweet card.
    if (!tweet) {
      await setLiveStatus(true, "Inspecting page DOM to find a tweet…");
      const aiPicked = await aiLocateAndAct(
        tab.id,
        settings,
        "Pick one visible organic tweet card or post on this X search/feed page to reply to (not an ad, not navigation, not a search box)",
        "pick-tweet"
      ).catch(() => null);
      if (aiPicked?.ok && aiPicked.tweet) {
        const dupUrl = aiPicked.tweet.statusUrl && repliedUrls.includes(aiPicked.tweet.statusUrl);
        const dupKey = aiPicked.tweet.textKey && repliedKeys.includes(aiPicked.tweet.textKey);
        if (!dupUrl && !dupKey) {
          tweet = aiPicked.tweet;
        }
      }
    }

    if (!tweet) {
      const emptyStreak = (state.loopEmptyStreak || 0) + 1;
      await chrome.storage.local.set({ loopEmptyStreak: emptyStreak });

      if (emptyStreak >= 3) {
        await chrome.storage.local.set({ loopRunning: false, loopNextStepAt: 0, loopEmptyStreak: 0 });
        const msg = `No new tweets found (${picked.hint || "end of feed"}). Stopped.`;
        await setLiveStatus(false, msg, msg);
        return;
      }

      // Refresh search via Explore on next attempt
      if (chosenQuery) {
        await setLiveStatus(true, "End of list — refreshing Explore search…");
        await navigateExploreAndSearch(tab.id, chosenQuery, searchTab);
      }
      await scheduleNextLoopStep(jitter(12000, 20000));
      await setLiveStatus(false, `No unseen tweet yet (${picked.hint || "retrying"}) — retrying shortly…`);
      return;
    }

    await chrome.storage.local.set({ loopEmptyStreak: 0 });

    // Check stop flag before calling agy
    if (!(await chrome.storage.local.get("loopRunning")).loopRunning) return;

    await setLiveStatus(true, `Thinking of reply for ${tweet.handle || tweet.author}…`);
    const replyText = await requestAiReply(settings, tweet);

    // Check stop flag right before clicking & typing
    if (!(await chrome.storage.local.get("loopRunning")).loopRunning) return;

    await setLiveStatus(true, `Replying to ${tweet.handle || tweet.author}…`);
    const freshLearned = await getLearnedDom(settings);
    const replyRes = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: xClickAndReplyOnPageInjected,
      args: [tweet, replyText, freshLearned],
    });
    let outcome = replyRes?.[0]?.result || { ok: false, error: "No result from reply step" };
    if (outcome.ok && outcome.learnedUpdates) {
      saveLearnedDomUpdates(settings, outcome.learnedUpdates);
    }

    // If fast selectors missed a button/composer on this X layout, automatically
    // run AI-guided DOM clicking/typing via the Termux bridge.
    if (!outcome.ok && !/^CHALLENGE_DETECTED/.test(outcome.error || "")) {
      await setLiveStatus(true, "Using DOM reader to click Reply & send…");
      const fallbackOutcome = await aiReplyFallback(tab.id, settings, tweet, replyText).catch((err) => ({
        ok: false,
        error: err.message || String(err),
      }));
      if (fallbackOutcome.ok) outcome = fallbackOutcome;
    }

    if (outcome.ok) {
      await recordPosted();
      if (tweet.statusUrl) await recordRepliedTweet(tweet.statusUrl);
      if (tweet.textKey) await recordRepliedTextKey(tweet.textKey);
      const now = Date.now();
      await chrome.storage.local.set({
        consecutiveFailures: 0,
        lastPostedAt: now,
      });

      const queue = await getQueue();
      queue.push({
        id: crypto.randomUUID(),
        text: replyText,
        replyToUrl: tweet.statusUrl || null,
        replyToAuthor: tweet.author || tweet.handle || "",
        replyToSnippet: (tweet.text || "").slice(0, 120),
        media: null,
        scheduledAt: null,
        dueJitterMs: 0,
        status: "posted",
        error: null,
        postedAt: now,
        createdAt: now,
        source: "auto-reply",
      });
      await setQueue(queue.slice(-100));

      const stillRunning = (await chrome.storage.local.get("loopRunning")).loopRunning;
      if (stillRunning) {
        const baseSec = Math.max(15, parseInt(settings.loopDelaySeconds, 10) || 45);
        // Non-uniform pacing: wide spread (0.55x..1.65x) plus an occasional
        // longer natural breather (1.8x..2.6x) so intervals never look uniform.
        const takeBreather = Math.random() < 0.18;
        const mult = takeBreather ? jitter(1.8, 2.6) : jitter(0.55, 1.65);
        const delayMs = Math.max(14000, baseSec * mult * 1000);
        const waitSec = Math.round(delayMs / 1000);
        await scheduleNextLoopStep(delayMs);
        await setLiveStatus(false, `Replied to ${tweet.handle || tweet.author}! Browsing for next (~${waitSec}s)…`);
      } else {
        await setLiveStatus(false, `Replied to ${tweet.handle || tweet.author}. Stopped.`);
      }
    } else {
      const isChallenge = /^CHALLENGE_DETECTED/.test(outcome.error || "");
      const failures = (state.consecutiveFailures || 0) + 1;
      await chrome.storage.local.set({ consecutiveFailures: failures });
      // Mark this tweet skipped so we don't get stuck retrying a locked/reply-limited tweet.
      if (tweet.statusUrl) await recordRepliedTweet(tweet.statusUrl);
      if (tweet.textKey) await recordRepliedTextKey(tweet.textKey);

      if (isChallenge) {
        await pauseAutomation(
          "X showed a verification/challenge screen — stopped to protect your account. Resolve manually, then resume."
        );
        await chrome.storage.local.set({ loopRunning: false, loopNextStepAt: 0 });
        await setLiveStatus(false, outcome.error, outcome.error);
      } else if (failures >= 3) {
        await pauseAutomation(
          `${failures} replies failed in a row — paused so we don't hammer X.`
        );
        await chrome.storage.local.set({ loopRunning: false, loopNextStepAt: 0 });
        await setLiveStatus(false, outcome.error || "Paused after 3 failures", outcome.error);
      } else {
        const stillRunning = (await chrome.storage.local.get("loopRunning")).loopRunning;
        if (stillRunning) {
          await scheduleNextLoopStep(jitter(18000, 30000));
          await setLiveStatus(
            false,
            `Skipped (${outcome.error || "could not reply"}) — moving to next tweet…`,
            outcome.error
          );
        }
      }
    }
  } catch (e) {
    const err = e.message || String(e);
    const { loopRunning } = await chrome.storage.local.get("loopRunning");
    if (loopRunning) {
      await scheduleNextLoopStep(jitter(20000, 35000));
    }
    await setLiveStatus(false, err, err);
  } finally {
    isProcessing = false;
  }
}

// Injected on the live X page: finds an unseen tweet visible on screen (scrolling
// smoothly if needed), scrolls it to center like a human reading it, tags the DOM
// element with data-xauto-picked="1", and returns its text & metadata.
function xPickNextVisibleTweetInjected(repliedUrlsList, repliedKeysList, searchTab = null) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  function detectChallenge() {
    if (/^\/(?:account\/access|i\/flow\/(?:login|challenge)|account\/begin_password_reset)/i.test(location.pathname)) {
      return "X navigated to a verification/access flow (" + location.pathname + ")";
    }
    const arkose = document.querySelector(
      'iframe[src*="arkoselabs"], #arkose-iframe, [id*="arkose"]'
    );
    if (arkose) {
      const r = arkose.getBoundingClientRect();
      if (r.width > 50 && r.height > 50) return "Arkose/FunCaptcha challenge iframe visible";
    }
    // Check modal dialogs (excluding reply composers) or non-timeline pages so a random
    // tweet containing words like "suspended" or "unusual activity" never false-triggers!
    const challengeRe = /your account (?:has been |is )?(?:locked|suspended)|verify you.?re human|confirm your identity|authenticate your account|unusual login activity/i;
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
    for (const d of dialogs) {
      if (d.querySelector('textarea, [contenteditable="true"]')) continue;
      if (challengeRe.test((d.textContent || "").slice(0, 2000))) {
        return "Verification/lock dialog detected";
      }
    }
    if (document.querySelectorAll('article, [data-testid="tweet"]').length === 0) {
      const bodyText = (document.body.textContent || "").slice(0, 3000);
      if (challengeRe.test(bodyText)) {
        return "Page text suggests an account verification/lock screen";
      }
    }
    return null;
  }
  function getSelfHandle() {
    const profileLink = document.querySelector(
      'a[data-testid="AppTabBar_Profile_Link"], a[aria-label="Profile"]'
    );
    const href = profileLink?.getAttribute("href") || "";
    const m = href.match(/^\/([A-Za-z0-9_]{1,30})$/);
    return m ? m[1].toLowerCase() : null;
  }
  function isAd(el) {
    const spans = el.querySelectorAll("span");
    for (const span of spans) {
      if (span.closest('[data-testid="tweetText"]')) continue;
      const t = (span.textContent || "").trim();
      if (t === "Ad" || t === "Promoted" || /^Promoted by\b/i.test(t)) return true;
    }
    return false;
  }
  function makeTextKey(text) {
    return (text || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
  }
  function findReplyButtonIn(el) {
    return (
      el.querySelector('[data-testid="reply"]') ||
      el.querySelector('button[aria-label*="Reply" i]') ||
      el.querySelector('[role="button"][aria-label*="Reply" i]')
    );
  }
  function getContainers() {
    const byTestId = document.querySelectorAll('[data-testid="tweet"]');
    if (byTestId.length > 0) return Array.from(byTestId);
    const byArt = document.querySelectorAll('article, [role="article"]');
    if (byArt.length > 0) return Array.from(byArt);
    const byCell = Array.from(document.querySelectorAll('[data-testid="cellInnerDiv"]')).filter(
      (c) => findReplyButtonIn(c) || c.querySelector('a[href*="/status/"], time')
    );
    if (byCell.length > 0) return byCell;

    const seen = new Set();
    const out = [];
    const anchors = document.querySelectorAll(
      '[data-testid="reply"], button[aria-label*="Reply" i], [role="button"][aria-label*="Reply" i], a[href*="/status/"]'
    );
    for (const a of anchors) {
      let cur = a.parentElement;
      for (let d = 0; d < 7 && cur && cur !== document.body; d++) {
        const txt = (cur.innerText || "").trim();
        if (txt.length >= 15 && cur.querySelector("a, time, [data-testid='tweetText']")) {
          if (!seen.has(cur)) {
            seen.add(cur);
            out.push(cur);
          }
          break;
        }
        cur = cur.parentElement;
      }
    }
    return out;
  }
  function extract(container, selfHandle) {
    if (isAd(container)) return null;
    const rect = container.getBoundingClientRect();
    if (rect.height < 30 || rect.width < 100) return null;

    let statusUrl = null;
    let handle = "";
    const links = Array.from(container.querySelectorAll('a[href*="/status/"]'));
    const bestLink = links.find((a) => a.querySelector("time")) || links[0];
    if (bestLink) {
      try {
        const parsed = new URL(bestLink.href);
        const m = parsed.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
        if (m && m[1].toLowerCase() !== "i") {
          handle = m[1];
          statusUrl = `https://x.com/${m[1]}/status/${m[2]}`;
        }
      } catch {
        // Ignore malformed URL.
      }
    }
    if (selfHandle && handle && handle.toLowerCase() === selfHandle) return null;

    const hasReplyBtn = !!findReplyButtonIn(container);
    if (!statusUrl && !hasReplyBtn) return null;

    const textEl =
      container.querySelector('[data-testid="tweetText"]') ||
      container.querySelector('[lang]:not([data-testid="User-Name"])');
    let text = (textEl?.innerText || "").trim();
    if (text.length < 4) {
      text = (container.innerText || "").replace(/\s+/g, " ").trim().slice(0, 350);
    }
    if (text.length < 4) return null;

    const userNameEl = container.querySelector('[data-testid="User-Name"]');
    const lines = (userNameEl?.innerText || "").split("\n").map((s) => s.trim()).filter(Boolean);
    const author = lines[0] || (handle ? `@${handle}` : "");
    const atLine = lines.find((l) => l.startsWith("@"));
    const displayHandle = handle ? `@${handle}` : atLine || "";
    if (selfHandle && displayHandle.toLowerCase() === "@" + selfHandle) return null;

    return {
      container,
      statusUrl,
      handle: displayHandle,
      author: author || displayHandle || "user",
      text: text.slice(0, 1800),
      textKey: makeTextKey(text),
      top: rect.top,
    };
  }

  return (async () => {
    try {
      const ch0 = detectChallenge();
      if (ch0) return { ok: false, error: "CHALLENGE_DETECTED: " + ch0 };

      // Never scan replies under a single tweet's /status/ page — click Back first!
      for (let backTry = 0; backTry < 2 && /\/status\/\d+/.test(location.pathname); backTry++) {
        const backBtn =
          document.querySelector('button[aria-label="Back"]') ||
          document.querySelector('[data-testid="app-bar-back"]');
        if (backBtn) clickRealistic(backBtn);
        else history.back();
        await sleep(jitter(1000, 1600));
      }
      if (/\/status\/\d+/.test(location.pathname)) {
        return { ok: true, tweet: null, hint: "still on tweet detail page" };
      }

      // Clear any previous picked marker
      document.querySelectorAll('[data-xauto-picked="1"]').forEach((el) => el.removeAttribute("data-xauto-picked"));

      // On /search, if Latest requested, click Latest once if not already live
      if (searchTab === "live" && location.pathname.startsWith("/search") && !/[?&]f=live\b/.test(location.search)) {
        const latestTab = Array.from(document.querySelectorAll('a[role="tab"], div[role="tab"]')).find((el) => {
          const txt = (el.textContent || "").trim().toLowerCase();
          const href = el.getAttribute("href") || "";
          return txt === "latest" || /[?&]f=live\b/.test(href);
        });
        if (latestTab) {
          clickRealistic(latestTab);
          await sleep(jitter(1600, 2600));
        }
      }

      // Wait briefly for tweets to render on fresh page load
      const waitEnd = Date.now() + 10000;
      while (Date.now() < waitEnd) {
        const ch = detectChallenge();
        if (ch) return { ok: false, error: "CHALLENGE_DETECTED: " + ch };
        if (getContainers().length > 0) break;
        await sleep(300);
      }

      // If Latest showed nothing, try Top tab
      if (getContainers().length === 0 && location.pathname.startsWith("/search")) {
        const topTab = Array.from(document.querySelectorAll('a[role="tab"], div[role="tab"]')).find(
          (el) => (el.textContent || "").trim().toLowerCase() === "top"
        );
        if (topTab) {
          clickRealistic(topTab);
          await sleep(jitter(1600, 2400));
        }
      }

      const repliedUrls = new Set(repliedUrlsList || []);
      const repliedKeys = new Set(repliedKeysList || []);
      const selfHandle = getSelfHandle();

      // Vary how far down we skim before choosing a tweet so we don't always hit the very first one.
      const extraSkims = Math.random() < 0.35 ? 1 + Math.floor(Math.random() * 2) : 0;
      let skimsDone = 0;

      for (let scrollAttempt = 0; scrollAttempt < 7; scrollAttempt++) {
        const ch = detectChallenge();
        if (ch) return { ok: false, error: "CHALLENGE_DETECTED: " + ch };

        const candidates = [];
        for (const c of getContainers()) {
          const info = extract(c, selfHandle);
          if (!info) continue;
          if (info.statusUrl && repliedUrls.has(info.statusUrl)) continue;
          if (info.textKey && repliedKeys.has(info.textKey)) continue;
          candidates.push(info);
        }

        if (candidates.length > 0) {
          // If casual browsing already lined up a fresh tweet on screen, pick it immediately!
          const prePicked = candidates.find((c) => c.container.getAttribute("data-xauto-next") === "1");
          if (!prePicked && skimsDone < extraSkims) {
            skimsDone++;
          } else {
            const onScreen = candidates.filter((c) => c.top >= -80 && c.top <= window.innerHeight * 1.4);
            const pool = onScreen.length > 0 ? onScreen : candidates;
            const chosen = prePicked || pool[Math.floor(Math.random() * Math.min(pool.length, 5))];

            document.querySelectorAll('[data-xauto-next="1"]').forEach((n) => n.removeAttribute("data-xauto-next"));
            chosen.container.setAttribute("data-xauto-picked", "1");
            chosen.container.scrollIntoView({
              behavior: "smooth",
              block: Math.random() < 0.65 ? "center" : "nearest",
            });
            await sleep(jitter(450, 1400));

            return {
              ok: true,
              tweet: {
                statusUrl: chosen.statusUrl,
                handle: chosen.handle,
                author: chosen.author,
                text: chosen.text,
                textKey: chosen.textKey,
              },
            };
          }
        }

        // Vary scroll distance and speed each swipe
        const swipeRoll = Math.random();
        const mult = swipeRoll < 0.3 ? jitter(0.4, 0.65) : swipeRoll < 0.8 ? jitter(0.7, 1.1) : jitter(1.1, 1.5);
        const delta = Math.round(Math.max(260, window.innerHeight * mult));
        window.scrollBy({ top: delta, behavior: "smooth" });
        await sleep(jitter(1100, 2900));
      }

      const hint = `containers=${getContainers().length}, path=${location.pathname}`;
      return { ok: true, tweet: null, hint };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  })();
}

// Injected on the live X page: clicks Reply on the picked tweet (or opens the
// tweet first if needed), types the reply with realistic per-key keyboard events,
// submits, verifies, and gently scrolls down toward the next tweet.
function xClickAndReplyOnPageInjected(tweet, replyText, learnedDom = {}) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function detectChallenge() {
    if (/^\/(?:account\/access|i\/flow\/(?:login|challenge)|account\/begin_password_reset)/i.test(location.pathname)) {
      return "X navigated to a verification/access flow (" + location.pathname + ")";
    }
    const arkose = document.querySelector(
      'iframe[src*="arkoselabs"], #arkose-iframe, [id*="arkose"]'
    );
    if (arkose) {
      const r = arkose.getBoundingClientRect();
      if (r.width > 50 && r.height > 50) return "Arkose/FunCaptcha challenge iframe visible";
    }
    // Check modal dialogs (excluding reply composers) or non-timeline pages so a random
    // tweet containing words like "suspended" or "unusual activity" never false-triggers!
    const challengeRe = /your account (?:has been |is )?(?:locked|suspended)|verify you.?re human|confirm your identity|authenticate your account|unusual login activity/i;
    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]'));
    for (const d of dialogs) {
      if (d.querySelector('textarea, [contenteditable="true"]')) continue;
      if (challengeRe.test((d.textContent || "").slice(0, 2000))) {
        return "Verification/lock dialog detected";
      }
    }
    if (document.querySelectorAll('article, [data-testid="tweet"]').length === 0) {
      const bodyText = (document.body.textContent || "").slice(0, 3000);
      if (challengeRe.test(bodyText)) {
        return "Page text suggests an account verification/lock screen";
      }
    }
    return null;
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  function matchLearned(root, desc, preferLast = false) {
    if (!desc?.selector) return null;
    let matches = [];
    try {
      matches = Array.from(root.querySelectorAll(desc.selector)).filter(isVisible);
    } catch {
      return null;
    }
    if (desc.textExact) {
      const want = desc.textExact.toLowerCase();
      matches = matches.filter((el) => {
        const aria = (el.getAttribute("aria-label") || "").trim();
        if (/^add reply$/i.test(aria)) return false;
        return (el.textContent || "").trim().toLowerCase() === want;
      });
    }
    if (matches.length === 0) return null;
    return preferLast ? matches[matches.length - 1] : matches[0];
  }
  function describeEl(el) {
    if (!el) return null;
    const tag = el.tagName.toLowerCase();
    const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const tid = el.getAttribute("data-testid") || "";
    if (tid) return { selector: `${tag}[data-testid="${esc(tid)}"]`, textExact: "" };
    const aria = (el.getAttribute("aria-label") || "").trim();
    if (aria) {
      if (/\d/.test(aria)) {
        const m = aria.match(/\b(Reply|Repost|Like|Bookmark|Share|Search|Back|Close|Post|Explore)\b/i);
        if (m) return { selector: `${tag}[aria-label*="${esc(m[1])}" i]`, textExact: "" };
      } else if (aria.length <= 60) {
        return { selector: `${tag}[aria-label="${esc(aria)}"]`, textExact: "" };
      }
    }
    const txt = (el.textContent || "").trim();
    if (txt && txt.length <= 24 && !/\d/.test(txt)) {
      return { selector: tag, textExact: txt };
    }
    return null;
  }
  function findReplyButton(root) {
    const learned = matchLearned(root, learnedDom?.replyButton, false);
    if (learned) return learned;
    return (
      root.querySelector('[data-testid="reply"]') ||
      root.querySelector('button[aria-label*="Reply" i]') ||
      root.querySelector('[role="button"][aria-label*="Reply" i]')
    );
  }
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return false;
    const st = window.getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0";
  }
  function isForbiddenNewPostBox(el) {
    if (!el) return true;
    const aria = (el.getAttribute("aria-label") || "").trim();
    const ph = (el.getAttribute("placeholder") || "").trim();
    const combined = `${aria} ${ph}`;
    // NEVER type a reply into the Home feed's "What's happening?" composer!
    if (/what.?s happening/i.test(combined)) return true;
    const inReplyModal =
      !!el.closest('div[role="dialog"]') ||
      /[?&]in_reply_to=\d+/.test(location.search) ||
      location.pathname.startsWith("/compose");
    const onStatusPage = /\/status\/\d+/.test(location.pathname);
    // If not explicitly labeled as a reply box, only allow inside a reply modal or /status/ page!
    if (!/reply/i.test(combined) && !inReplyModal && !onStatusPage) return true;
    return false;
  }
  function findComposer() {
    const replySpecificSels = [];
    if (learnedDom?.replyComposer?.selector && !/what.?s happening/i.test(learnedDom.replyComposer.selector)) {
      replySpecificSels.push(learnedDom.replyComposer.selector);
    }
    replySpecificSels.push(
      'textarea[aria-label*="Post your reply" i]',
      'textarea[aria-label*="reply" i]',
      'textarea[placeholder*="reply" i]',
      'div[aria-label*="Reply" i][contenteditable="true"]'
    );
    const modalFallbackSels = [
      ...replySpecificSels,
      '[data-testid="tweetTextarea_0"]',
      'div[role="textbox"][contenteditable="true"]',
      "textarea",
    ];

    const dialogs = Array.from(document.querySelectorAll('div[role="dialog"]')).filter(isVisible);
    const topDialog = dialogs[dialogs.length - 1] || null;
    if (topDialog) {
      for (const s of modalFallbackSels) {
        const matches = Array.from(topDialog.querySelectorAll(s)).filter(
          (el) => isVisible(el) && !isForbiddenNewPostBox(el)
        );
        if (matches.length > 0) {
          return { editor: matches[matches.length - 1], root: topDialog, usedDialog: true };
        }
      }
    }

    // Outside role="dialog": check reply-specific selectors first (e.g. X 2026
    // <textarea aria-label="Post your reply"> in modal or on /status/ page).
    const closeBtn = document.querySelector('button[aria-label="Close"]');
    const inReplyRoute = /[?&]in_reply_to=\d+/.test(location.search) || /\/status\/\d+/.test(location.pathname);
    const searchSels = inReplyRoute ? modalFallbackSels : replySpecificSels;
    for (const s of searchSels) {
      let matches = [];
      try {
        matches = Array.from(document.querySelectorAll(s)).filter(
          (el) => isVisible(el) && !isForbiddenNewPostBox(el)
        );
      } catch {
        continue;
      }
      if (matches.length > 0) {
        const editor = matches[matches.length - 1];
        const modalRoot =
          editor.closest('div[role="dialog"]') ||
          (closeBtn && closeBtn.closest("div")?.parentElement?.contains(editor)
            ? closeBtn.closest("div").parentElement
            : null) ||
          editor.closest("form") ||
          document;
        const usedDialog =
          modalRoot !== document || !!closeBtn || location.pathname.startsWith("/compose");
        return { editor, root: modalRoot, usedDialog };
      }
    }
    return null;
  }
  async function waitForComposer(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const ch = detectChallenge();
      if (ch) throw new Error("CHALLENGE_DETECTED: " + ch);
      const found = findComposer();
      if (found) return found;
      await sleep(220);
    }
    return null;
  }
  function findSubmitButton(root, usedDialog, editor) {
    const learnedNear = editor?.parentElement
      ? (() => {
          let sc = editor.parentElement;
          for (let d = 0; d < 8 && sc && sc !== document.body; d++) {
            const hit = matchLearned(sc, learnedDom?.replySubmit, true);
            if (hit) return hit;
            sc = sc.parentElement;
          }
          return null;
        })()
      : null;
    if (learnedNear) return learnedNear;
    const learnedRoot = matchLearned(root, learnedDom?.replySubmit, true);
    if (learnedRoot) return learnedRoot;
    const sels = ['[data-testid="tweetButton"]', '[data-testid="tweetButtonInline"]'];
    for (const s of sels) {
      const matches = Array.from(root.querySelectorAll(s)).filter(isVisible);
      if (matches.length > 0) return matches[matches.length - 1];
    }
    const allowPostLabel =
      usedDialog || /[?&]in_reply_to=\d+/.test(location.search) || /\/status\/\d+/.test(location.pathname);
    const labelRe = allowPostLabel ? /^(reply|post)$/i : /^reply$/i;
    // Walk up from editor to find its own Reply button first (never click the Home feed's Post button!).
    let scope = editor?.parentElement;
    for (let depth = 0; depth < 8 && scope && scope !== document.body; depth++) {
      const btns = Array.from(scope.querySelectorAll('button, [role="button"]')).filter((b) => {
        if (!isVisible(b)) return false;
        const txt = (b.textContent || "").trim();
        const aria = (b.getAttribute("aria-label") || "").trim();
        if (/^add reply$/i.test(aria)) return false;
        return labelRe.test(txt);
      });
      if (btns.length > 0) return btns[btns.length - 1];
      scope = scope.parentElement;
    }
    const allBtns = Array.from(root.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isVisible(b)) return false;
      const aria = (b.getAttribute("aria-label") || "").trim();
      if (/^add reply$/i.test(aria)) return false;
      return labelRe.test((b.textContent || "").trim());
    });
    return allBtns.length > 0 ? allBtns[allBtns.length - 1] : null;
  }
  function clickBackButton(learnedUpdates = null) {
    const backBtn =
      matchLearned(document, learnedDom?.backButton, false) ||
      document.querySelector('button[aria-label="Back"]') ||
      document.querySelector('[data-testid="app-bar-back"]');
    if (backBtn && isVisible(backBtn)) {
      if (learnedUpdates) {
        const d = describeEl(backBtn);
        if (d) learnedUpdates.backButton = d;
      }
      clickRealistic(backBtn);
      return true;
    }
    return false;
  }
  function getEditorText(editor) {
    if (!editor) return "";
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      return (editor.value || "").trim();
    }
    return (editor.textContent || "").trim();
  }
  function keyInfoForChar(ch) {
    if (ch === "\n") return { key: "Enter", code: "Enter", keyCode: 13, shiftKey: false };
    if (ch === " ") return { key: " ", code: "Space", keyCode: 32, shiftKey: false };
    if (/^[a-z]$/.test(ch)) {
      const u = ch.toUpperCase();
      return { key: ch, code: "Key" + u, keyCode: u.charCodeAt(0), shiftKey: false };
    }
    if (/^[A-Z]$/.test(ch)) {
      return { key: ch, code: "Key" + ch, keyCode: ch.charCodeAt(0), shiftKey: true };
    }
    if (/^[0-9]$/.test(ch)) {
      return { key: ch, code: "Digit" + ch, keyCode: ch.charCodeAt(0), shiftKey: false };
    }
    const punct = {
      ".": ["Period", 190, false],
      ",": ["Comma", 188, false],
      "?": ["Slash", 191, true],
      "/": ["Slash", 191, false],
      "!": ["Digit1", 49, true],
      "@": ["Digit2", 50, true],
      "#": ["Digit3", 51, true],
      "-": ["Minus", 189, false],
      "_": ["Minus", 189, true],
      "'": ["Quote", 222, false],
      '"': ["Quote", 222, true],
      ":": ["Semicolon", 186, true],
      ";": ["Semicolon", 186, false],
    };
    if (punct[ch]) {
      return { key: ch, code: punct[ch][0], keyCode: punct[ch][1], shiftKey: punct[ch][2] };
    }
    return { key: ch, code: "", keyCode: ch.charCodeAt(0) || 0, shiftKey: false };
  }
  async function humanType(editor, text) {
    clickRealistic(editor);
    editor.focus();
    await sleep(jitter(160, 420));

    const isField = editor.tagName === "TEXTAREA" || editor.tagName === "INPUT";
    const proto =
      editor.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const nativeSetter = isField ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;

    if (isField) {
      if (editor.value) {
        if (nativeSetter) nativeSetter.call(editor, "");
        else editor.value = "";
        editor.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" }));
      }
    } else {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    }
    await sleep(jitter(90, 260));

    // Pick a fresh random typing speed profile per reply (fast, medium, relaxed, bursty)
    const profiles = [
      { min: 26, max: 72, thinkChance: 0.04, bursty: false },
      { min: 45, max: 115, thinkChance: 0.07, bursty: false },
      { min: 72, max: 165, thinkChance: 0.09, bursty: false },
      { min: 30, max: 140, thinkChance: 0.11, bursty: true },
    ];
    const profile = profiles[Math.floor(Math.random() * profiles.length)];
    const neighbors = {
      a: "sq", b: "vn", c: "xv", d: "sf", e: "wr", f: "dg", g: "fh", h: "gj",
      i: "uo", j: "hk", k: "jl", l: "k", m: "n", n: "bm", o: "ip", p: "o",
      r: "et", s: "ad", t: "ry", u: "yi", v: "cb", w: "qe", y: "tu",
    };
    let didTypo = Math.random() >= 0.16; // ~16% chance of 1 tiny human typo + Backspace per reply

    let typed = "";
    const pressChar = async (ch) => {
      const info = keyInfoForChar(ch);
      const evtInit = {
        key: info.key,
        code: info.code,
        keyCode: info.keyCode,
        which: info.keyCode,
        shiftKey: info.shiftKey,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      editor.dispatchEvent(new KeyboardEvent("keydown", evtInit));
      editor.dispatchEvent(new KeyboardEvent("keypress", evtInit));
      if (isField) {
        editor.dispatchEvent(
          new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, data: ch, inputType: "insertText" })
        );
        typed += ch;
        if (nativeSetter) nativeSetter.call(editor, typed);
        else editor.value = typed;
        try {
          editor.setSelectionRange(typed.length, typed.length);
        } catch {}
        editor.dispatchEvent(
          new InputEvent("input", { bubbles: true, composed: true, data: ch, inputType: "insertText" })
        );
      } else {
        const inserted = document.execCommand("insertText", false, ch);
        if (!inserted) {
          editor.textContent = (editor.textContent || "") + ch;
          editor.dispatchEvent(
            new InputEvent("input", { bubbles: true, composed: true, data: ch, inputType: "insertText" })
          );
        }
      }
      await sleep(jitter(14, 52));
      editor.dispatchEvent(new KeyboardEvent("keyup", evtInit));
    };

    const pressBackspace = async () => {
      const bsInit = { key: "Backspace", code: "Backspace", keyCode: 8, which: 8, bubbles: true, cancelable: true, composed: true };
      editor.dispatchEvent(new KeyboardEvent("keydown", bsInit));
      if (isField) {
        editor.dispatchEvent(
          new InputEvent("beforeinput", { bubbles: true, cancelable: true, composed: true, inputType: "deleteContentBackward" })
        );
        typed = typed.slice(0, -1);
        if (nativeSetter) nativeSetter.call(editor, typed);
        else editor.value = typed;
        try {
          editor.setSelectionRange(typed.length, typed.length);
        } catch {}
        editor.dispatchEvent(
          new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" })
        );
      } else {
        document.execCommand("delete", false, null);
      }
      await sleep(jitter(18, 45));
      editor.dispatchEvent(new KeyboardEvent("keyup", bsInit));
    };

    const chars = Array.from(text);
    for (let idx = 0; idx < chars.length; idx++) {
      const ch = chars[idx];
      // Occasional single-character typo + immediate Backspace correction
      if (!didTypo && idx > 4 && idx < chars.length - 4 && neighbors[ch] && Math.random() < 0.04) {
        didTypo = true;
        const pool = neighbors[ch];
        const wrong = pool[Math.floor(Math.random() * pool.length)];
        await pressChar(wrong);
        await sleep(jitter(130, 290));
        await pressBackspace();
        await sleep(jitter(85, 200));
      }

      await pressChar(ch);

      let delay = jitter(profile.min, profile.max);
      if (profile.bursty && ch !== " " && Math.random() < 0.45) delay *= 0.55;
      if (ch === " ") delay += jitter(15, 95);
      else if (/[.,!?;:\n]/.test(ch)) delay += jitter(70, 260);
      if (Math.random() < profile.thinkChance) delay += jitter(220, 680);
      await sleep(delay);
    }
  }

  return (async () => {
    try {
      const ch0 = detectChallenge();
      if (ch0) return { ok: false, error: "CHALLENGE_DETECTED: " + ch0 };

      const startPath = location.pathname;
      let target = document.querySelector('[data-xauto-picked="1"]');
      if (!target && tweet?.statusUrl) {
        const m = String(tweet.statusUrl).match(/\/status\/(\d+)/);
        if (m) {
          const link = document.querySelector(`a[href*="/status/${m[1]}"]`);
          target = link?.closest('[data-testid="tweet"], article, [role="article"], [data-testid="cellInnerDiv"]') || link?.parentElement;
        }
      }
      if (!target) return { ok: false, error: "Picked tweet scrolled off page" };

      target.scrollIntoView({ behavior: "smooth", block: Math.random() < 0.65 ? "center" : "nearest" });
      await sleep(jitter(450, 1450));

      const learnedUpdates = {};
      let openedStatusPage = false;
      const cardReplyBtn = findReplyButton(target);
      const statusClickable =
        target.querySelector('a[href*="/status/"]') ||
        target.querySelector('[data-testid="tweetText"]') ||
        target;

      // Randomly alternate WHERE/HOW we reply like a real user:
      // ~55% tap Reply directly on the search card (opens reply modal)
      // ~45% tap into the tweet first to "read" it, then reply inline/via Reply button!
      const openTweetFirst = !cardReplyBtn || (statusClickable && Math.random() < 0.45);
      if (openTweetFirst) {
        clickRealistic(statusClickable);
        openedStatusPage = true;
        await sleep(jitter(1400, 3200));
        // On tweet detail page, sometimes glance slightly down at existing replies
        if (Math.random() < 0.4) {
          window.scrollBy({ top: Math.round(jitter(100, 260)), behavior: "smooth" });
          await sleep(jitter(600, 1300));
        }
      } else {
        const d = describeEl(cardReplyBtn);
        if (d) learnedUpdates.replyButton = d;
        clickRealistic(cardReplyBtn);
        await sleep(jitter(400, 750));
      }

      let composer = await waitForComposer(4500);

      // If composer isn't open yet (e.g. mobile tweet page needs Reply tap, or card reply didn't open),
      // click the focal tweet's Reply button or open the tweet detail page.
      if (!composer) {
        if (!openedStatusPage) {
          clickRealistic(statusClickable);
          openedStatusPage = true;
          await sleep(jitter(1200, 2200));
        }
        const detailReplyBtn = findReplyButton(document.querySelector("main") || document);
        if (detailReplyBtn) {
          const d = describeEl(detailReplyBtn);
          if (d) learnedUpdates.replyButton = d;
          clickRealistic(detailReplyBtn);
        }
        composer = await waitForComposer(8000);
      }

      if (!composer) {
        return { ok: false, error: "Reply composer did not open" };
      }

      const compDesc = describeEl(composer.editor);
      if (compDesc) learnedUpdates.replyComposer = compDesc;

      await sleep(jitter(350, 850));
      await humanType(composer.editor, replyText);
      await sleep(jitter(650, 1500));

      const submitBtn = findSubmitButton(composer.root, composer.usedDialog, composer.editor);
      if (!submitBtn) return { ok: false, error: "Reply submit button not found" };
      const subDesc = describeEl(submitBtn);
      if (subDesc) learnedUpdates.replySubmit = subDesc;

      const btnWaitEnd = Date.now() + 8000;
      while (submitBtn.getAttribute("aria-disabled") === "true" || submitBtn.disabled) {
        if (Date.now() > btnWaitEnd) {
          return { ok: false, error: "Reply button stayed disabled" };
        }
        await sleep(200);
      }

      await sleep(jitter(500, 1200));
      clickRealistic(submitBtn);

      const verifyEnd = Date.now() + 9000;
      let toastError = null;
      let submitted = false;
      while (Date.now() < verifyEnd) {
        const ch = detectChallenge();
        if (ch) return { ok: false, error: "CHALLENGE_DETECTED: " + ch };

        const toast = document.querySelector('[data-testid="toast"]');
        if (toast && /wrong|failed|error|try again|limit|who can reply/i.test(toast.textContent || "")) {
          toastError = toast.textContent.trim();
          break;
        }
        if (composer.usedDialog && composer.root !== document && !document.body.contains(composer.root)) {
          submitted = true;
          break;
        }
        if (!document.body.contains(composer.editor) || getEditorText(composer.editor) === "") {
          submitted = true;
          break;
        }
        if (location.pathname !== "/compose/post" && startPath.startsWith("/search") && location.pathname.startsWith("/search")) {
          if (!document.querySelector('button[aria-label="Close"]')) {
            submitted = true;
            break;
          }
        }
        await sleep(250);
      }

      document.querySelectorAll('[data-xauto-picked="1"]').forEach((el) => el.removeAttribute("data-xauto-picked"));

      if (toastError) return { ok: false, error: "X error: " + toastError };
      if (!submitted) return { ok: false, error: "Clicked Reply but composer did not clear" };

      // Always leave any /status/ or /compose/ page after replying (whether we
      // started on /search, /home, or /explore) so we NEVER scroll through the
      // tweet's replies and reply to them!
      const isFeedPath = (p) => /^\/(?:search|home|explore)(?:[/?#]|$)/.test(p);
      await sleep(jitter(700, 1200));
      if (!isFeedPath(location.pathname) || openedStatusPage) {
        for (let step = 0; step < 3 && !isFeedPath(location.pathname); step++) {
          if (location.pathname.startsWith("/compose")) {
            await sleep(jitter(600, 1000));
            if (isFeedPath(location.pathname)) break;
          }
          if (!clickBackButton(learnedUpdates)) {
            history.back();
          }
          const backDeadline = Date.now() + 4000;
          while (Date.now() < backDeadline) {
            if (isFeedPath(location.pathname)) break;
            await sleep(200);
          }
        }
      }

      // Only scroll down toward the next tweet once we're confirmed back on the feed/search!
      if (isFeedPath(location.pathname)) {
        await sleep(jitter(500, 1100));
        const nextDelta = Math.round(Math.max(320, window.innerHeight * jitter(0.45, 0.85)));
        window.scrollBy({ top: nextDelta, behavior: "smooth" });
      }

      return { ok: true, learnedUpdates };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  })();
}

// ============================================================================
// Automatic AI-guided DOM locator fallback (when fast selectors miss)
// ============================================================================

async function aiLocateAndAct(tabId, settings, goal, mode, textToType = "", learnKey = null) {
  if (!settings?.remoteToken) return { ok: false, error: "No bridge token" };
  const baseUrl = (settings.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");

  const tagRes = await chrome.scripting.executeScript({
    target: { tabId },
    func: xTagVisibleElementsInjected,
  });
  const tagged = tagRes?.[0]?.result;
  if (!tagged || !Array.isArray(tagged.elements) || tagged.elements.length === 0) {
    return { ok: false, error: "No visible DOM elements to inspect" };
  }

  const httpRes = await fetchWithTimeout(
    `${baseUrl}/locate`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.remoteToken}`,
      },
      body: JSON.stringify({
        goal,
        url: tagged.url,
        elements: tagged.elements,
      }),
    },
    130000
  );
  const data = await httpRes.json().catch(() => ({}));
  if (!httpRes.ok || !data.ok || typeof data.idx !== "number" || data.idx < 0) {
    return { ok: false, error: data.error || data.reason || "Element not located" };
  }

  const chosenEl = tagged.elements.find((e) => e.idx === data.idx) || null;
  let actionResult = { ok: true, idx: data.idx };

  if (mode === "pick-tweet") {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: xMarkIndexedAsTweetInjected,
      args: [data.idx],
    });
    actionResult = res?.[0]?.result || { ok: false };
  } else if (mode === "click") {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: xClickIndexedElementInjected,
      args: [data.idx],
    });
    actionResult = res?.[0]?.result || { ok: false };
  } else if (mode === "type-and-enter" || mode === "type-only") {
    const res = await chrome.scripting.executeScript({
      target: { tabId },
      func: xTypeIndexedElementInjected,
      args: [data.idx, textToType, mode === "type-and-enter"],
    });
    actionResult = res?.[0]?.result || { ok: false };
  }

  // Self-learn: remember the located UI element's selector for next time!
  if (actionResult.ok && learnKey && chosenEl) {
    const desc = buildDescriptorFromTaggedEl(chosenEl);
    if (desc) {
      saveLearnedDomUpdates(settings, { [learnKey]: desc }).catch(() => {});
    }
  }

  return actionResult;
}

async function aiReplyFallback(tabId, settings, tweet, replyText) {
  // 1. Click Reply button (or open tweet) & learn its selector
  const snippet = (tweet.text || "").slice(0, 80);
  const replyClick = await aiLocateAndAct(
    tabId,
    settings,
    `Find and click the Reply button (or tweet card if Reply button is not shown) for the tweet by ${
      tweet.author || tweet.handle || "user"
    } saying: "${snippet}"`,
    "click",
    "",
    "replyButton"
  );
  if (!replyClick.ok) return replyClick;
  await new Promise((r) => setTimeout(r, jitter(1400, 2200)));

  // 2. Locate composer textbox, type reply like a user & learn its selector
  const typed = await aiLocateAndAct(
    tabId,
    settings,
    'Find ONLY the "Post your reply" textarea/textbox inside the open reply modal or tweet detail page. NEVER select the "What\'s happening?" new-post box on the Home feed (return -1 if no reply box is open).',
    "type-only",
    replyText,
    "replyComposer"
  );
  if (!typed.ok) return typed;
  await new Promise((r) => setTimeout(r, jitter(900, 1600)));

  // 3. Locate and click the Reply submit button & learn its selector
  const submitted = await aiLocateAndAct(
    tabId,
    settings,
    'Find and click ONLY the "Reply" submit button next to the typed reply (NEVER the Home feed "Post" button or "Add Reply" icon).',
    "click",
    "",
    "replySubmit"
  );
  if (!submitted.ok) return submitted;
  await new Promise((r) => setTimeout(r, jitter(2000, 3000)));

  // Click X's Back button in the DOM if we're on a /status/ page so we don't refresh!
  const learnedDom = await getLearnedDom(settings);
  const backRes = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: xReturnToSearchInjected,
      args: [learnedDom],
    })
    .catch(() => null);
  if (backRes?.[0]?.result?.learnedUpdates) {
    saveLearnedDomUpdates(settings, backRes[0].result.learnedUpdates);
  }

  return { ok: true };
}

// Clicks X's own Explore nav link inside the SPA (no full page refresh).
function xClickExploreLinkInjected(learnedDom = {}) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  return (async () => {
    let link = null;
    if (learnedDom?.exploreLink?.selector) {
      try {
        link = document.querySelector(learnedDom.exploreLink.selector);
      } catch {}
    }
    if (!link) {
      link =
        document.querySelector('a[href="/explore"]') ||
        document.querySelector('a[aria-label*="Explore" i]') ||
        document.querySelector('[data-testid="AppTabBar_Explore_Link"]');
    }
    if (!link) return { ok: false };
    const learnedUpdates = {};
    const href = link.getAttribute("href") || "";
    const aria = link.getAttribute("aria-label") || "";
    if (href === "/explore") learnedUpdates.exploreLink = { selector: 'a[href="/explore"]', textExact: "" };
    else if (aria) learnedUpdates.exploreLink = { selector: `a[aria-label="${aria}"]`, textExact: "" };

    clickRealistic(link);
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      if (location.pathname.startsWith("/explore")) return { ok: true, learnedUpdates };
      await sleep(180);
    }
    return { ok: location.pathname.startsWith("/explore"), learnedUpdates };
  })();
}

// Clicks X's own Close / Back buttons in the DOM to slide back to /search
// without ever triggering a full page refresh, then scrolls down slightly.
function xReturnToSearchInjected(learnedDom = {}) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  function isVisible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  }
  function clickRealistic(el) {
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
  }
  return (async () => {
    const learnedUpdates = {};
    const isFeedPath = (p) => /^\/(?:search|home|explore)(?:[/?#]|$)/.test(p);
    for (let step = 0; step < 3; step++) {
      if (isFeedPath(location.pathname)) break;
      if (location.pathname.startsWith("/compose")) {
        const closeBtn = document.querySelector('button[aria-label="Close"]');
        if (closeBtn && isVisible(closeBtn)) {
          clickRealistic(closeBtn);
          await sleep(jitter(600, 1000));
          continue;
        }
      }
      let backBtn = null;
      if (learnedDom?.backButton?.selector) {
        try {
          backBtn = document.querySelector(learnedDom.backButton.selector);
        } catch {}
      }
      if (!backBtn) {
        backBtn =
          document.querySelector('button[aria-label="Back"]') ||
          document.querySelector('[data-testid="app-bar-back"]');
      }
      if (backBtn && isVisible(backBtn)) {
        const aria = backBtn.getAttribute("aria-label") || "";
        if (aria) learnedUpdates.backButton = { selector: `button[aria-label="${aria}"]`, textExact: "" };
        clickRealistic(backBtn);
        await sleep(jitter(900, 1500));
      } else {
        history.back();
        await sleep(jitter(900, 1500));
      }
    }
    if (isFeedPath(location.pathname)) {
      const delta = Math.round(Math.max(320, window.innerHeight * jitter(0.5, 0.85)));
      window.scrollBy({ top: delta, behavior: "smooth" });
    }
    return { ok: true, path: location.pathname, learnedUpdates };
  })();
}

function xTagVisibleElementsInjected() {
  document.querySelectorAll("[data-xauto-idx]").forEach((el) => el.removeAttribute("data-xauto-idx"));
  const selector =
    'input, textarea, [contenteditable="true"], button, a[href], [role="button"], [role="textbox"], [role="tab"], article, [role="article"], [data-testid="tweet"], [data-testid="cellInnerDiv"]';
  const nodes = Array.from(document.querySelectorAll(selector));
  const elements = [];
  let idx = 0;

  for (const el of nodes) {
    if (idx >= 115) break;
    const rect = el.getBoundingClientRect();
    if (rect.width < 12 || rect.height < 12) continue;
    if (rect.bottom < -120 || rect.top > window.innerHeight + 350) continue;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;

    el.setAttribute("data-xauto-idx", String(idx));
    elements.push({
      idx,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || "",
      testId: el.getAttribute("data-testid") || "",
      aria: el.getAttribute("aria-label") || el.getAttribute("placeholder") || "",
      href: el.getAttribute("href") || "",
      text: (el.innerText || el.value || "").replace(/\s+/g, " ").trim().slice(0, 160),
    });
    idx++;
  }

  return { url: location.href, elements };
}

function xMarkIndexedAsTweetInjected(idx) {
  const el = document.querySelector(`[data-xauto-idx="${idx}"]`);
  if (!el) return { ok: false, error: "Indexed tweet disappeared" };
  document.querySelectorAll('[data-xauto-picked="1"]').forEach((n) => n.removeAttribute("data-xauto-picked"));
  el.setAttribute("data-xauto-picked", "1");
  el.scrollIntoView({ behavior: "smooth", block: "center" });

  let statusUrl = null;
  let handle = "";
  const link = el.querySelector('a[href*="/status/"]') || (el.matches('a[href*="/status/"]') ? el : null);
  if (link) {
    try {
      const u = new URL(link.href);
      const m = u.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
      if (m) {
        handle = m[1];
        statusUrl = `https://x.com/${m[1]}/status/${m[2]}`;
      }
    } catch {
      // Ignore malformed link.
    }
  }
  const textEl = el.querySelector('[data-testid="tweetText"]') || el;
  const text = (textEl.innerText || "").replace(/\s+/g, " ").trim().slice(0, 1500);
  if (text.length < 4) return { ok: false, error: "Located element had no tweet text" };
  const textKey = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
  return {
    ok: true,
    tweet: {
      statusUrl,
      handle: handle ? `@${handle}` : "",
      author: handle ? `@${handle}` : "user",
      text,
      textKey,
    },
  };
}

function xClickIndexedElementInjected(idx) {
  const el = document.querySelector(`[data-xauto-idx="${idx}"]`);
  if (!el) return { ok: false, error: "Indexed element not found" };
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  const evtOpts = { bubbles: true, cancelable: true, view: window };
  el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
  el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
  el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
  el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
  el.click();
  return { ok: true };
}

function xTypeIndexedElementInjected(idx, text, pressEnter) {
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }
  function jitter(min, max) {
    return min + Math.random() * (max - min);
  }
  return (async () => {
    const el = document.querySelector(`[data-xauto-idx="${idx}"]`);
    if (!el) return { ok: false, error: "Indexed input not found" };
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const evtOpts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", evtOpts));
    el.dispatchEvent(new MouseEvent("mousedown", evtOpts));
    el.focus();
    el.dispatchEvent(new PointerEvent("pointerup", evtOpts));
    el.dispatchEvent(new MouseEvent("mouseup", evtOpts));
    el.click();
    await sleep(jitter(150, 300));

    const isInput = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const setter = isInput ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
    let typed = "";

    for (const ch of Array.from(text)) {
      const code = /^[a-zA-Z]$/.test(ch) ? "Key" + ch.toUpperCase() : ch === " " ? "Space" : "";
      const keyInit = {
        key: ch,
        code,
        keyCode: ch.charCodeAt(0) || 0,
        which: ch.charCodeAt(0) || 0,
        bubbles: true,
        cancelable: true,
        composed: true,
      };
      el.dispatchEvent(new KeyboardEvent("keydown", keyInit));
      el.dispatchEvent(new KeyboardEvent("keypress", keyInit));
      if (isInput) {
        typed += ch;
        if (setter) setter.call(el, typed);
        else el.value = typed;
        el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: ch, inputType: "insertText" }));
      } else {
        const ok = document.execCommand("insertText", false, ch);
        if (!ok) {
          el.textContent = (el.textContent || "") + ch;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: ch, inputType: "insertText" }));
        }
      }
      await sleep(jitter(18, 48));
      el.dispatchEvent(new KeyboardEvent("keyup", keyInit));
      await sleep(jitter(42, 115));
    }

    if (pressEnter) {
      await sleep(jitter(350, 750));
      const enterInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
      el.dispatchEvent(new KeyboardEvent("keydown", enterInit));
      el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
      await sleep(jitter(25, 55));
      el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      if (el.form && typeof el.form.requestSubmit === "function") {
        try { el.form.requestSubmit(); } catch {}
      }
    }
    return { ok: true };
  })();
}

// ---------- Watcher Mode (continuous scroll & tweet DB collection) ----------

async function handleWatcherTweets(msg) {
  try {
    const tweets = Array.isArray(msg?.tweets) ? msg.tweets : [];
    const sourceUrl = String(msg?.sourceUrl || "");
    const query = String(msg?.query || "");

    const localRes = await upsertLocalTweets(tweets);
    const { settings } = await chrome.storage.local.get("settings");
    const cfg = Object.assign({}, DEFAULT_SETTINGS, settings || {});

    let bridgeSynced = false;
    let dbTotal = null;
    let bridgeError = "";

    if (cfg.remoteToken && tweets.length > 0) {
      const baseUrl = (cfg.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
      try {
        const res = await fetchWithTimeout(
          `${baseUrl}/tweets`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${cfg.remoteToken}`,
            },
            body: JSON.stringify({ tweets, sourceUrl, query }),
          },
          10000
        );
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok) {
            bridgeSynced = true;
            dbTotal = typeof data.total === "number" ? data.total : null;
          } else {
            bridgeError = data?.error || "Bridge rejected batch";
          }
        } else {
          bridgeError = `Bridge HTTP ${res.status}`;
        }
      } catch (err) {
        bridgeError = err?.message || "Bridge offline";
      }
    } else if (!cfg.remoteToken) {
      bridgeError = "No bridge token (saving to browser DB only)";
    }

    const watcherStats = {
      localTotal: localRes.total,
      dbTotal,
      bridgeSynced,
      bridgeError,
      lastSyncAt: Date.now(),
    };
    await chrome.storage.local.set({ watcherStats });

    return {
      ok: true,
      inserted: localRes.inserted,
      updated: localRes.updated,
      ...watcherStats,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function handleWatcherStats() {
  try {
    const localTotal = await countLocalTweets();
    const { settings } = await chrome.storage.local.get("settings");
    const cfg = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    let bridgeSynced = false;
    let dbTotal = null;
    let uniqueAuthors = null;
    let dbPath = "";
    let bridgeError = "";

    if (cfg.remoteToken) {
      const baseUrl = (cfg.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
      try {
        const res = await fetchWithTimeout(
          `${baseUrl}/tweets/stats`,
          { headers: { Authorization: `Bearer ${cfg.remoteToken}` } },
          5000
        );
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok) {
            bridgeSynced = true;
            dbTotal = data.total;
            uniqueAuthors = data.uniqueAuthors;
            dbPath = data.dbPath || "";
          }
        } else {
          bridgeError = `Bridge HTTP ${res.status}`;
        }
      } catch (err) {
        bridgeError = err?.message || "Bridge offline";
      }
    }

    const watcherStats = {
      localTotal,
      dbTotal,
      uniqueAuthors,
      dbPath,
      bridgeSynced,
      bridgeError,
      lastSyncAt: Date.now(),
    };
    await chrome.storage.local.set({ watcherStats });
    return { ok: true, ...watcherStats };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function handleWatcherExport() {
  try {
    const items = await getAllLocalTweets();
    return { ok: true, items, total: items.length };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function handleWatcherClearLocal() {
  try {
    await clearLocalTweets();
    await chrome.storage.local.set({
      watcherStats: { localTotal: 0, dbTotal: null, bridgeSynced: false, bridgeError: "", lastSyncAt: Date.now() },
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
