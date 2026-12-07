const textEl = document.getElementById("text");
const whenEl = document.getElementById("when");
const addBtn = document.getElementById("addBtn");
const generateBtn = document.getElementById("generateBtn");
const replyBtn = document.getElementById("replyBtn");
const randomDraftBtn = document.getElementById("randomDraftBtn");
const scanBtn = document.getElementById("scanBtn");
const scanStatusEl = document.getElementById("scanStatus");
const tweetCandidatesEl = document.getElementById("tweetCandidates");
const aiPromptEl = document.getElementById("aiPrompt");
const aiStatusEl = document.getElementById("aiStatus");
const replyTargetBanner = document.getElementById("replyTargetBanner");
const replyTargetText = document.getElementById("replyTargetText");
const clearReplyTargetBtn = document.getElementById("clearReplyTargetBtn");
const autoReplyEnabledEl = document.getElementById("autoReplyEnabled");
const autoReplyNowBtn = document.getElementById("autoReplyNowBtn");
const autoReplyQuickStatusEl = document.getElementById("autoReplyQuickStatus");
const autoReplySearchQueryEl = document.getElementById("autoReplySearchQuery");
const autoReplySearchTabEl = document.getElementById("autoReplySearchTab");
const autoReplyFeedUrlEl = document.getElementById("autoReplyFeedUrl");
const autoReplyScrollsEl = document.getElementById("autoReplyScrolls");
const autoReplyInstructionsEl = document.getElementById("autoReplyInstructions");
const autoReplySkipRepliesEl = document.getElementById("autoReplySkipReplies");
const checkNowBtn = document.getElementById("checkNowBtn");
const listEl = document.getElementById("list");
const mediaEl = document.getElementById("media");
const mediaInfoEl = document.getElementById("mediaInfo");
const pauseBanner = document.getElementById("pauseBanner");
const pauseReasonText = document.getElementById("pauseReasonText");
const resumeBtn = document.getElementById("resumeBtn");
const cadenceStatusEl = document.getElementById("cadenceStatus");
const intervalMinutesEl = document.getElementById("intervalMinutes");
const intervalJitterEl = document.getElementById("intervalJitter");
const intervalPreviewEl = document.getElementById("intervalPreview");
const maxDailyEl = document.getElementById("maxDaily");
const remoteUrlEl = document.getElementById("remoteUrl");
const remoteTokenEl = document.getElementById("remoteToken");
const aiBridgeUrlEl = document.getElementById("aiBridgeUrl");
const remoteStatusEl = document.getElementById("remoteStatus");
const autoModeEnabledEl = document.getElementById("autoModeEnabled");
const autoModeMediaTypeEl = document.getElementById("autoModeMediaType");
const autoModeQueryEl = document.getElementById("autoModeQuery");
const autoModeApiKeyEl = document.getElementById("autoModeApiKey");
const autoModeCaptionEl = document.getElementById("autoModeCaption");
const autoModeCreditEl = document.getElementById("autoModeCredit");
const autoModeStatusEl = document.getElementById("autoModeStatus");

const MAX_MEDIA_BYTES = 100 * 1024 * 1024; // 100MB sanity cap
const DEFAULT_SETTINGS = {
  intervalMinutes: 60,
  intervalJitterPercent: 35,
  maxPostsPerDay: 15,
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
};
const MAX_SCHEDULE_JITTER_MS = 3 * 60 * 1000; // up to 3 min, so posts don't fire on the exact minute

mediaEl.onchange = () => {
  const file = mediaEl.files[0];
  if (!file) {
    mediaInfoEl.textContent = "";
    return;
  }
  if (file.size > MAX_MEDIA_BYTES) {
    mediaInfoEl.textContent = `Too large (${(file.size / 1024 / 1024).toFixed(1)}MB) — pick a smaller file`;
    mediaEl.value = "";
    return;
  }
  mediaInfoEl.textContent = `${file.name} (${(file.size / 1024 / 1024).toFixed(1)}MB)`;
};

async function getQueue() {
  const { queue } = await chrome.storage.local.get("queue");
  return Array.isArray(queue) ? queue : [];
}

async function setQueue(queue) {
  await chrome.storage.local.set({ queue });
}

function fmt(ts) {
  if (!ts) return "ASAP (next check)";
  return new Date(ts).toLocaleString();
}

async function renderPauseBanner() {
  const { automationPaused, pauseReason } = await chrome.storage.local.get([
    "automationPaused",
    "pauseReason",
  ]);
  if (automationPaused) {
    pauseBanner.style.display = "block";
    pauseReasonText.textContent = pauseReason || "Automation is paused.";
  } else {
    pauseBanner.style.display = "none";
  }
}

async function renderCadenceStatus() {
  const { lastPostedAt, nextEligibleAt } = await chrome.storage.local.get([
    "lastPostedAt",
    "nextEligibleAt",
  ]);
  if (!lastPostedAt) {
    cadenceStatusEl.textContent = "No posts yet.";
    return;
  }
  const parts = [`Last posted: ${new Date(lastPostedAt).toLocaleString()}`];
  if (nextEligibleAt) {
    const now = Date.now();
    if (now < nextEligibleAt) {
      const waitMin = Math.ceil((nextEligibleAt - now) / 60000);
      parts.push(`next eligible ~${new Date(nextEligibleAt).toLocaleTimeString()} (${waitMin}m)`);
    } else {
      parts.push("eligible now");
    }
  }
  cadenceStatusEl.textContent = parts.join(" · ");
}

resumeBtn.onclick = () => {
  chrome.runtime.sendMessage({ type: "RESUME_AUTOMATION" }, () => renderPauseBanner());
};

function renderIntervalPreview() {
  const interval = Math.max(1, parseInt(intervalMinutesEl.value, 10) || 1);
  const jitterPct = Math.max(0, Math.min(90, parseInt(intervalJitterEl.value, 10) || 0));
  const jitterFrac = jitterPct / 100;
  const lo = Math.round(interval * (1 - jitterFrac));
  const hi = Math.round(interval * (1 + jitterFrac));
  intervalPreviewEl.textContent = `≈ every ${lo}-${hi} min, randomized each time`;
}

async function loadSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  const merged = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  intervalMinutesEl.value = merged.intervalMinutes;
  intervalJitterEl.value = merged.intervalJitterPercent;
  maxDailyEl.value = merged.maxPostsPerDay;
  remoteUrlEl.value = merged.remoteUrl;
  remoteTokenEl.value = merged.remoteToken;
  aiBridgeUrlEl.value = merged.aiBridgeUrl;
  autoModeEnabledEl.checked = !!merged.autoModeEnabled;
  autoModeMediaTypeEl.value = merged.autoModeMediaType === "video" ? "video" : "photo";
  autoModeQueryEl.value = merged.autoModeQuery;
  autoModeApiKeyEl.value = merged.autoModeApiKey;
  autoModeCaptionEl.value = merged.autoModeCaption;
  autoModeCreditEl.checked = merged.autoModeCredit !== false;
  autoReplyEnabledEl.checked = !!merged.autoReplyEnabled;
  autoReplySearchQueryEl.value = merged.autoReplySearchQuery || "";
  autoReplySearchTabEl.value = merged.autoReplySearchTab === "top" ? "top" : "live";
  autoReplyFeedUrlEl.value = merged.autoReplyFeedUrl || "https://x.com/explore";
  autoReplyScrollsEl.value = merged.autoReplyScrolls || 4;
  autoReplyInstructionsEl.value = merged.autoReplyInstructions || "";
  autoReplySkipRepliesEl.checked = !!merged.autoReplySkipReplies;
  renderIntervalPreview();
}

async function saveSettings() {
  const { settings: existing = {} } = await chrome.storage.local.get("settings");
  const intervalMinutes = Math.max(1, parseInt(intervalMinutesEl.value, 10) || 1);
  const intervalJitterPercent = Math.max(0, Math.min(90, parseInt(intervalJitterEl.value, 10) || 0));
  const maxPostsPerDay = Math.max(1, parseInt(maxDailyEl.value, 10) || 1);
  const remoteUrl = remoteUrlEl.value.trim().replace(/\/+$/, "");
  const remoteToken = remoteTokenEl.value.trim();
  const aiBridgeUrl = aiBridgeUrlEl.value.trim().replace(/\/+$/, "");
  const autoModeEnabled = autoModeEnabledEl.checked;
  const autoModeMediaType = autoModeMediaTypeEl.value === "video" ? "video" : "photo";
  const autoModeQuery = autoModeQueryEl.value.trim();
  const autoModeApiKey = autoModeApiKeyEl.value.trim();
  const autoModeCaption = autoModeCaptionEl.value.trim();
  const autoModeCredit = autoModeCreditEl.checked;
  const autoReplyEnabled = autoReplyEnabledEl.checked;
  const autoReplySearchQuery = autoReplySearchQueryEl.value.trim();
  const autoReplySearchTab = autoReplySearchTabEl.value === "top" ? "top" : "live";
  const autoReplyFeedUrl = autoReplyFeedUrlEl.value.trim() || "https://x.com/explore";
  const autoReplyScrolls = Math.max(1, Math.min(15, parseInt(autoReplyScrollsEl.value, 10) || 4));
  const autoReplyInstructions = autoReplyInstructionsEl.value.trim();
  const autoReplySkipReplies = autoReplySkipRepliesEl.checked;
  await chrome.storage.local.set({
    settings: Object.assign({}, existing, {
      intervalMinutes,
      intervalJitterPercent,
      maxPostsPerDay,
      remoteUrl,
      remoteToken,
      aiBridgeUrl,
      autoModeEnabled,
      autoModeMediaType,
      autoModeQuery,
      autoModeApiKey,
      autoModeCaption,
      autoModeCredit,
      autoReplyEnabled,
      autoReplySearchQuery,
      autoReplySearchTab,
      autoReplyFeedUrl,
      autoReplyScrolls,
      autoReplyInstructions,
      autoReplySkipReplies,
    }),
  });
  renderIntervalPreview();
}

intervalMinutesEl.onchange = saveSettings;
intervalJitterEl.onchange = saveSettings;
maxDailyEl.onchange = saveSettings;
autoModeMediaTypeEl.onchange = saveSettings;
remoteUrlEl.onchange = saveSettings;
remoteTokenEl.onchange = saveSettings;
aiBridgeUrlEl.onchange = saveSettings;
autoModeEnabledEl.onchange = saveSettings;
autoModeQueryEl.onchange = saveSettings;
autoModeApiKeyEl.onchange = saveSettings;
autoModeCaptionEl.onchange = saveSettings;
autoModeCreditEl.onchange = saveSettings;
autoReplyEnabledEl.onchange = saveSettings;
autoReplySearchQueryEl.onchange = saveSettings;
autoReplySearchTabEl.onchange = saveSettings;
autoReplyFeedUrlEl.onchange = saveSettings;
autoReplyScrollsEl.onchange = saveSettings;
autoReplyInstructionsEl.onchange = saveSettings;
autoReplySkipRepliesEl.onchange = saveSettings;

async function renderAutoReplyStatus() {
  const { lastAutoReplyStatus } = await chrome.storage.local.get("lastAutoReplyStatus");
  if (!lastAutoReplyStatus) {
    autoReplyQuickStatusEl.textContent = "";
    return;
  }
  const when = new Date(lastAutoReplyStatus.at).toLocaleTimeString();
  if (lastAutoReplyStatus.error) {
    autoReplyQuickStatusEl.textContent = `Auto-reply ${when}: ${lastAutoReplyStatus.error}`;
    return;
  }
  const who = lastAutoReplyStatus.author ? ` to ${lastAutoReplyStatus.author}` : "";
  const verb = lastAutoReplyStatus.action === "replied" ? "replied" : "queued reply";
  autoReplyQuickStatusEl.textContent = `Auto-reply ${when}: ${verb}${who}`;
}

async function renderPendingReplyTarget() {
  const { pendingReplyToUrl, pendingReplyToAuthor } = await chrome.storage.local.get([
    "pendingReplyToUrl",
    "pendingReplyToAuthor",
  ]);
  if (pendingReplyToUrl) {
    const label = pendingReplyToAuthor ? `${pendingReplyToAuthor} (${pendingReplyToUrl})` : pendingReplyToUrl;
    replyTargetText.textContent = `Replying to ${label}`;
    replyTargetBanner.style.display = "flex";
  } else {
    replyTargetBanner.style.display = "none";
  }
}

clearReplyTargetBtn.onclick = async () => {
  await chrome.storage.local.remove(["pendingReplyToUrl", "pendingReplyToAuthor"]);
  renderPendingReplyTarget();
};

async function renderAutoModeStatus() {
  const { lastAutoModeFetch } = await chrome.storage.local.get("lastAutoModeFetch");
  if (!lastAutoModeFetch) {
    autoModeStatusEl.textContent = "";
    return;
  }
  const when = new Date(lastAutoModeFetch.at).toLocaleTimeString();
  const kind = lastAutoModeFetch.mediaKind === "video" ? "video" : "photo";
  autoModeStatusEl.textContent = lastAutoModeFetch.error
    ? `Last fetch ${when}: error — ${lastAutoModeFetch.error}`
    : `Last fetch ${when}: queued a ${kind}${lastAutoModeFetch.query ? ` for "${lastAutoModeFetch.query}"` : ""}`;
}

async function renderRemoteStatus() {
  const { lastRemotePoll } = await chrome.storage.local.get("lastRemotePoll");
  if (!lastRemotePoll) {
    remoteStatusEl.textContent = "";
    return;
  }
  const when = new Date(lastRemotePoll.at).toLocaleTimeString();
  remoteStatusEl.textContent = lastRemotePoll.error
    ? `Last poll ${when}: error — ${lastRemotePoll.error}`
    : `Last poll ${when}: pulled ${lastRemotePoll.pulled}`;
}

function countdownText(ms) {
  if (ms <= 0) return null;
  const totalMin = Math.ceil(ms / 60000);
  if (totalMin < 60) return `in ${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `in ${h}h${m ? ` ${m}m` : ""}`;
}

async function render() {
  const queue = await getQueue();
  listEl.innerHTML = "";
  if (queue.length === 0) {
    listEl.innerHTML = '<div class="empty">No queued posts yet</div>';
    return;
  }

  const { nextEligibleAt } = await chrome.storage.local.get("nextEligibleAt");
  const now = Date.now();

  // How many pending items are already past their own scheduled time (or have
  // none) — only one of these can actually go out next, the rest are stacked
  // up behind it regardless of what the global gate countdown says.
  const readyCount = queue.filter(
    (i) => i.status === "pending" && (i.scheduledAt === null || i.scheduledAt + (i.dueJitterMs || 0) <= now)
  ).length;

  const sorted = [...queue].sort((a, b) => (a.scheduledAt || 0) - (b.scheduledAt || 0));
  for (const item of sorted) {
    const li = document.createElement("li");

    const text = document.createElement("div");
    text.className = "text";
    if (item.media) {
      const chip = document.createElement("span");
      chip.className = "media-chip";
      chip.textContent = item.media.type?.startsWith("video") ? "🎬" : "🖼️";
      chip.title = item.media.name;
      text.appendChild(chip);
    }
    text.appendChild(document.createTextNode(item.text));

    const meta = document.createElement("div");
    meta.className = "meta";
    const sourceTag =
      item.source === "auto-image"
        ? " · auto"
        : item.source === "auto-reply"
          ? " · auto-reply"
          : item.source === "remote"
            ? " · remote"
            : "";
    const replyTag = item.replyToUrl
      ? ` · reply${item.replyToAuthor ? ` to ${item.replyToAuthor}` : ""}`
      : "";
    const attemptsTag =
      item.attempts > 0 ? ` · attempt ${item.attempts}${item.status === "pending" ? " (retrying)" : ""}` : "";

    let countdownTag = "";
    if (item.status === "pending") {
      const ownDueAt = item.scheduledAt === null ? now : item.scheduledAt + (item.dueJitterMs || 0);
      const eta = Math.max(ownDueAt, nextEligibleAt || 0);
      const cd = countdownText(eta - now);
      if (cd) {
        countdownTag = ` · ${cd}`;
      } else if (readyCount > 1) {
        countdownTag = " · next up (queue has others waiting)";
      } else {
        countdownTag = " · posting on next check";
      }
    }

    const statusSpan = document.createElement("span");
    statusSpan.className = `status ${item.status}`;
    statusSpan.textContent = item.status;
    meta.appendChild(statusSpan);
    meta.appendChild(
      document.createTextNode(
        ` · ${fmt(item.scheduledAt)}${sourceTag}${replyTag}${attemptsTag}${countdownTag}` +
          (item.error ? ` · ${item.error}` : "")
      )
    );

    const actions = document.createElement("div");
    actions.className = "actions";

    if (item.status !== "posted") {
      const postNowBtn = document.createElement("button");
      postNowBtn.textContent = "Post now";
      postNowBtn.onclick = async () => {
        const q = await getQueue();
        const idx = q.findIndex((i) => i.id === item.id);
        if (idx !== -1) {
          q[idx].scheduledAt = null;
          q[idx].status = "pending";
          q[idx].error = null;
          await setQueue(q);
          await render();
          chrome.runtime.sendMessage({ type: "CHECK_NOW" }, () => render());
        }
      };
      actions.appendChild(postNowBtn);
    }

    const delBtn = document.createElement("button");
    delBtn.textContent = "Delete";
    delBtn.onclick = async () => {
      const q = await getQueue();
      await setQueue(q.filter((i) => i.id !== item.id));
      if (item.media) await deleteMedia(item.media.id).catch(() => {});
      render();
    };
    actions.appendChild(delBtn);

    li.appendChild(text);
    li.appendChild(meta);
    li.appendChild(actions);
    listEl.appendChild(li);
  }
}

addBtn.onclick = async () => {
  const text = textEl.value.trim();
  const file = mediaEl.files[0] || null;
  if (!text && !file) return;
  const scheduledAt = whenEl.value ? new Date(whenEl.value).getTime() : null;

  let media = null;
  if (file) {
    const mediaId = crypto.randomUUID();
    await saveMedia(mediaId, file, file.name, file.type);
    media = { id: mediaId, name: file.name, type: file.type };
  }

  const queue = await getQueue();
  const { pendingReplyToUrl, pendingReplyToAuthor } = await chrome.storage.local.get([
    "pendingReplyToUrl",
    "pendingReplyToAuthor",
  ]);
  queue.push({
    id: crypto.randomUUID(),
    text,
    replyToUrl: pendingReplyToUrl || null,
    replyToAuthor: pendingReplyToAuthor || "",
    media,
    scheduledAt,
    // Small random delay added on top of scheduledAt so posts don't fire at
    // an exact, machine-like timestamp. Not applied to ASAP/"Post now" items.
    dueJitterMs: scheduledAt ? Math.floor(Math.random() * MAX_SCHEDULE_JITTER_MS) : 0,
    status: "pending",
    error: null,
    postedAt: null,
    createdAt: Date.now(),
  });
  await setQueue(queue);
  await chrome.storage.local.remove(["pendingReplyToUrl", "pendingReplyToAuthor"]);

  textEl.value = "";
  whenEl.value = "";
  mediaEl.value = "";
  mediaInfoEl.textContent = "";
  renderPendingReplyTarget();
  render();
};

async function draftReplyForTweet(tweet) {
  const { settings = {} } = await chrome.storage.local.get("settings");
  const baseUrl = (settings.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
  if (!settings.remoteToken) {
    throw new Error("Paste the token printed by the Termux bridge in Safety limits.");
  }
  aiStatusEl.textContent = `Asking agy to draft a reply to ${tweet.author || tweet.handle || "tweet"}…`;
  const response = await fetch(`${baseUrl}/reply`, {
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
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Bridge returned HTTP ${response.status}`);
  textEl.value = data.text;
  await chrome.storage.local.set({
    pendingReplyToUrl: tweet.statusUrl,
    pendingReplyToAuthor: tweet.author || tweet.handle || "",
  });
  renderPendingReplyTarget();
  aiStatusEl.textContent = `Reply draft ready (${data.text.length}/280) for ${tweet.author || tweet.handle || tweet.statusUrl}. Review and click Add to queue.`;
}

generateBtn.onclick = async () => {
  const prompt = aiPromptEl.value.trim();
  if (!prompt) {
    aiStatusEl.textContent = "Enter a prompt first.";
    return;
  }
  generateBtn.disabled = true;
  aiStatusEl.textContent = "Generating draft…";
  try {
    const { settings = {} } = await chrome.storage.local.get("settings");
    const baseUrl = (settings.aiBridgeUrl || "http://127.0.0.1:8090").replace(/\/+$/, "");
    if (!settings.remoteToken) throw new Error("Paste the token printed by the Termux bridge in Safety limits.");
    const response = await fetch(`${baseUrl}/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.remoteToken}`,
      },
      body: JSON.stringify({ prompt }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `Bridge returned HTTP ${response.status}`);
    textEl.value = data.text;
    await chrome.storage.local.remove(["pendingReplyToUrl", "pendingReplyToAuthor"]);
    renderPendingReplyTarget();
    aiStatusEl.textContent = `Draft ready (${data.text.length}/280 characters). Review before queueing; queued posts auto-publish when due.`;
  } catch (error) {
    aiStatusEl.textContent = `Could not generate: ${error.message}`;
  } finally {
    generateBtn.disabled = false;
  }
};

replyBtn.onclick = async () => {
  replyBtn.disabled = true;
  aiStatusEl.textContent = "Reading the open X page…";
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id || !/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(tab.url || "")) {
      throw new Error("Open an X tweet page first.");
    }
    const [scraped] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const statusUrl = location.href.match(/^https:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/(?:[^/?#]+\/status\/\d+|i\/status\/\d+)/i)?.[0];
        const article = document.querySelector("main article[data-testid='tweet']");
        const text = article?.querySelector("[data-testid='tweetText']")?.innerText?.trim();
        const author = article?.querySelector("[data-testid='User-Name']")?.innerText?.trim().split("\n")[0] || "";
        return { statusUrl, text: (text || "").slice(0, 4000), author };
      },
    });
    const tweet = scraped?.result;
    if (!tweet?.statusUrl || !tweet.text) {
      throw new Error("Could not find the tweet text. Open the tweet’s detail page and retry.");
    }
    await draftReplyForTweet(tweet);
  } catch (error) {
    aiStatusEl.textContent = `Could not draft reply: ${error.message}`;
  } finally {
    replyBtn.disabled = false;
  }
};

randomDraftBtn.onclick = async () => {
  randomDraftBtn.disabled = true;
  aiStatusEl.textContent = "Scrolling X feed and picking a random tweet…";
  try {
    const res = await chrome.runtime.sendMessage({
      type: "RUN_AUTO_REPLY_NOW",
      draftOnly: true,
      useActiveTab: true,
    });
    if (!res?.ok) throw new Error(res?.error || "Could not draft random reply");
    textEl.value = res.replyText;
    await chrome.storage.local.set({
      pendingReplyToUrl: res.tweet.statusUrl,
      pendingReplyToAuthor: res.tweet.author || res.tweet.handle || "",
    });
    renderPendingReplyTarget();
    aiStatusEl.textContent = `Random reply ready (${res.replyText.length}/280) for ${res.tweet.author || res.tweet.handle}. Review and click Add to queue.`;
  } catch (error) {
    aiStatusEl.textContent = `Could not draft random reply: ${error.message}`;
  } finally {
    randomDraftBtn.disabled = false;
  }
};

autoReplyNowBtn.onclick = async () => {
  autoReplyNowBtn.disabled = true;
  autoReplyQuickStatusEl.textContent = "Scrolling X feed, picking random tweet, and generating reply…";
  try {
    const res = await chrome.runtime.sendMessage({
      type: "RUN_AUTO_REPLY_NOW",
      draftOnly: false,
      useActiveTab: false,
    });
    if (!res?.ok) throw new Error(res?.error || "Auto-reply failed");
    if (res.queuedOnly) {
      autoReplyQuickStatusEl.textContent = `Queued reply to ${res.tweet.author || res.tweet.handle} (${res.reason}).`;
    } else if (res.posted) {
      autoReplyQuickStatusEl.textContent = `Replied to ${res.tweet.author || res.tweet.handle}!`;
    } else {
      autoReplyQuickStatusEl.textContent = res.error || "Queued reply.";
    }
    render();
    renderCadenceStatus();
  } catch (error) {
    autoReplyQuickStatusEl.textContent = `Error: ${error.message}`;
  } finally {
    autoReplyNowBtn.disabled = false;
  }
};

scanBtn.onclick = async () => {
  scanBtn.disabled = true;
  scanStatusEl.textContent = "Scrolling X feed to collect tweets…";
  tweetCandidatesEl.innerHTML = "";
  try {
    const res = await chrome.runtime.sendMessage({
      type: "SCAN_FEED",
      useActiveTab: true,
    });
    if (!res?.ok) throw new Error(res?.error || "Feed scan failed");
    const tweets = res.tweets || [];
    if (tweets.length === 0) {
      scanStatusEl.textContent = "No eligible tweets found while scrolling.";
      return;
    }
    const freshCount = tweets.filter((t) => !t.alreadyReplied).length;
    scanStatusEl.textContent = `Found ${tweets.length} tweets (${freshCount} new). Pick one to draft a reply:`;
    for (const tweet of tweets) {
      const card = document.createElement("div");
      card.className = "tweetCandidate";

      const head = document.createElement("div");
      head.className = "tweetCandidateHead";
      const authorSpan = document.createElement("span");
      authorSpan.textContent = `${tweet.author} (${tweet.handle})`;
      head.appendChild(authorSpan);
      if (tweet.alreadyReplied) {
        const badge = document.createElement("span");
        badge.className = "tweetCandidateReplied";
        badge.textContent = "replied";
        head.appendChild(badge);
      }

      const body = document.createElement("div");
      body.className = "tweetCandidateText";
      body.textContent = tweet.text.length > 180 ? tweet.text.slice(0, 180) + "…" : tweet.text;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Draft reply";
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await draftReplyForTweet(tweet);
        } catch (error) {
          aiStatusEl.textContent = `Could not draft reply: ${error.message}`;
        } finally {
          btn.disabled = false;
        }
      };

      card.appendChild(head);
      card.appendChild(body);
      card.appendChild(btn);
      tweetCandidatesEl.appendChild(card);
    }
  } catch (error) {
    scanStatusEl.textContent = `Scan error: ${error.message}`;
  } finally {
    scanBtn.disabled = false;
  }
};

checkNowBtn.onclick = () => {
  chrome.runtime.sendMessage({ type: "CHECK_NOW" }, () => render());
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.queue || changes.nextEligibleAt) render();
  if (changes.automationPaused || changes.pauseReason) renderPauseBanner();
  if (changes.lastRemotePoll) renderRemoteStatus();
  if (changes.lastAutoModeFetch) renderAutoModeStatus();
  if (changes.lastAutoReplyStatus) renderAutoReplyStatus();
  if (changes.pendingReplyToUrl || changes.pendingReplyToAuthor) renderPendingReplyTarget();
  if (changes.lastPostedAt || changes.nextEligibleAt) renderCadenceStatus();
});

render();
renderPauseBanner();
loadSettings();
renderRemoteStatus();
renderAutoModeStatus();
renderAutoReplyStatus();
renderPendingReplyTarget();
renderCadenceStatus();
// Countdowns tick down purely with elapsed time, not storage changes, so
// they need their own refresh even when nothing in storage has moved.
setInterval(() => {
  render();
  renderCadenceStatus();
}, 30000);
