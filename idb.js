// Shared IndexedDB helper for storing media blobs (chrome.storage.local is
// capped too low for images/video). Used by both popup.js and background.js.

const MEDIA_DB_NAME = "x-post-queue-media";
const MEDIA_STORE = "media";

function openMediaDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MEDIA_DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(MEDIA_STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveMedia(id, blob, name, type) {
  const db = await openMediaDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE, "readwrite");
    tx.objectStore(MEDIA_STORE).put({ id, blob, name, type });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getMedia(id) {
  const db = await openMediaDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE, "readonly");
    const req = tx.objectStore(MEDIA_STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function deleteMedia(id) {
  const db = await openMediaDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE, "readwrite");
    tx.objectStore(MEDIA_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Separate IndexedDB for Watcher Mode tweets so scraped timelines persist
// locally in the browser even when the Termux SQLite bridge is offline.
const TWEETS_DB_NAME = "x-post-queue-tweets";
const TWEETS_STORE = "tweets";

function openTweetsDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TWEETS_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(TWEETS_STORE)) {
        const store = db.createObjectStore(TWEETS_STORE, { keyPath: "tweetId" });
        store.createIndex("lastSeenAt", "lastSeenAt", { unique: false });
        store.createIndex("handle", "handle", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function upsertLocalTweets(tweets) {
  const db = await openTweetsDb();
  const now = Date.now();
  let inserted = 0;
  let updated = 0;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TWEETS_STORE, "readwrite");
    const store = tx.objectStore(TWEETS_STORE);
    for (const item of tweets || []) {
      if (!item || !item.tweetId || !item.statusUrl) continue;
      const getReq = store.get(item.tweetId);
      getReq.onsuccess = () => {
        const prev = getReq.result;
        const seenAt = item.capturedAt || now;
        if (prev) {
          const merged = {
            ...prev,
            text: (item.text || "").length > (prev.text || "").length ? item.text : prev.text,
            createdAt: prev.createdAt || item.createdAt || "",
            metrics: {
              replies: Math.max(prev.metrics?.replies || 0, item.metrics?.replies || 0),
              reposts: Math.max(prev.metrics?.reposts || 0, item.metrics?.reposts || 0),
              likes: Math.max(prev.metrics?.likes || 0, item.metrics?.likes || 0),
              views: Math.max(prev.metrics?.views || 0, item.metrics?.views || 0),
            },
            mediaUrls: (prev.mediaUrls && prev.mediaUrls.length) ? prev.mediaUrls : (item.mediaUrls || []),
            links: (prev.links && prev.links.length) ? prev.links : (item.links || []),
            lastSeenAt: Math.max(prev.lastSeenAt || 0, seenAt),
          };
          store.put(merged);
          updated++;
        } else {
          store.put({
            tweetId: String(item.tweetId),
            statusUrl: String(item.statusUrl),
            handle: String(item.handle || ""),
            author: String(item.author || item.handle || ""),
            text: String(item.text || ""),
            createdAt: String(item.createdAt || ""),
            isReply: !!item.isReply,
            isRetweet: !!item.isRetweet,
            metrics: {
              replies: Number(item.metrics?.replies || 0),
              reposts: Number(item.metrics?.reposts || 0),
              likes: Number(item.metrics?.likes || 0),
              views: Number(item.metrics?.views || 0),
            },
            mediaUrls: Array.isArray(item.mediaUrls) ? item.mediaUrls : [],
            links: Array.isArray(item.links) ? item.links : [],
            sourceUrl: String(item.sourceUrl || ""),
            query: String(item.query || ""),
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
          });
          inserted++;
        }
      };
    }
    tx.oncomplete = async () => {
      const total = await countLocalTweets();
      resolve({ inserted, updated, total });
    };
    tx.onerror = () => reject(tx.error);
  });
}

async function countLocalTweets() {
  const db = await openTweetsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TWEETS_STORE, "readonly");
    const req = tx.objectStore(TWEETS_STORE).count();
    req.onsuccess = () => resolve(req.result || 0);
    req.onerror = () => reject(req.error);
  });
}

async function getAllLocalTweets() {
  const db = await openTweetsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TWEETS_STORE, "readonly");
    const req = tx.objectStore(TWEETS_STORE).getAll();
    req.onsuccess = () => {
      const list = req.result || [];
      list.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

async function clearLocalTweets() {
  const db = await openTweetsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TWEETS_STORE, "readwrite");
    tx.objectStore(TWEETS_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
