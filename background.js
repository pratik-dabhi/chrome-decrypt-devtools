// Registers capture on the sites the user chose, and keeps captured requests in memory
// (chrome.storage.session), where they disappear when Chrome closes.
//
// storage.local    sites: ["https://app.example.com/*"], keys, preferences
// storage.session  req|<tabId>|<id>: one request; index: [{key, tabId, size}] oldest first;
//                  paused: {<tabId>: true}
const MAX_PER_TAB = 200;
const MAX_TOTAL_BYTES = 8_000_000; // Chrome allows 10 MB.
const MAX_BODY = 1_000_000;
const SCRIPTS = [
  { id: "capture-page", js: ["capture-page.js"], world: "MAIN" },
  { id: "capture-bridge", js: ["capture-bridge.js"], world: "ISOLATED" },
];

// Content scripts run next to page code and never need the keys.
chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

// Storage updates are read-then-write, so run them one at a time.
let queue = Promise.resolve();
function enqueue(task) {
  const run = queue.then(task);
  queue = run.catch((error) => console.warn("Decrypt DevTools:", error));
  return run;
}

async function getSites() {
  return (await chrome.storage.local.get({ sites: [] })).sites;
}

// Makes registered scripts match the saved sites that still have permission.
async function syncSites() {
  const saved = await getSites();
  const sites = [];
  for (const site of saved) {
    if (await chrome.permissions.contains({ origins: [site] })) sites.push(site);
  }
  if (sites.length !== saved.length) await chrome.storage.local.set({ sites });

  const ids = SCRIPTS.map((script) => script.id);
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids });
  if (registered.length) await chrome.scripting.unregisterContentScripts({ ids: registered.map((s) => s.id) });
  if (sites.length) {
    await chrome.scripting.registerContentScripts(
      SCRIPTS.map((script) => ({ ...script, matches: sites, runAt: "document_start", allFrames: true })),
    );
  }
}

// Starts capturing in tabs that are already open, so no reload is needed.
async function injectOpenTabs(site) {
  for (const tab of await chrome.tabs.query({ url: site })) {
    for (const { js, world } of SCRIPTS) {
      await chrome.scripting
        .executeScript({ target: { tabId: tab.id, allFrames: true }, files: js, world })
        .catch(() => {}); // Discarded or restricted tab. It is captured on its next load.
    }
  }
}

async function trackSite(site) {
  if (!/^https?:\/\/[^/*]+\/\*$/.test(site)) throw new Error("This page cannot be tracked.");
  if (!(await chrome.permissions.contains({ origins: [site] }))) throw new Error("Access was not granted.");
  const sites = await getSites();
  if (!sites.includes(site)) await chrome.storage.local.set({ sites: [...sites, site] });
  await syncSites();
  await injectOpenTabs(site);
}

async function stopCapture(site) {
  for (const tab of await chrome.tabs.query({})) {
    chrome.tabs.sendMessage(tab.id, { type: "stop-capture", site }).catch(() => {});
  }
}

async function untrackSite(site) {
  await chrome.storage.local.set({ sites: (await getSites()).filter((item) => item !== site) });
  await syncSites();
  await stopCapture(site);
  await chrome.permissions.remove({ origins: [site] }).catch(() => {});
}

// ---- Captured requests ----

const text = (value, max = 2000) => (typeof value === "string" ? value.slice(0, max) : "");
const number = (value) => (Number.isFinite(value) ? value : 0);
const headerList = (list) =>
  (Array.isArray(list) ? list : [])
    .slice(0, 200)
    .map((header) => ({ name: text(header?.name, 500), value: text(header?.value, 100_000) }));

// Page code can send fake captures, so keep only known fields with the right types.
function cleanEntry(raw, id) {
  if (!/^https?:/.test(raw?.url) || !URL.canParse(raw.url)) return null;
  return {
    id,
    url: text(raw.url, 100_000),
    method: text(raw.method, 20) || "GET",
    status: number(raw.status),
    statusText: text(raw.statusText, 200),
    error: text(raw.error, 200),
    startedAt: number(raw.startedAt),
    duration: number(raw.duration),
    requestHeaders: headerList(raw.requestHeaders),
    requestMime: text(raw.requestMime, 200),
    requestBody: text(raw.requestBody, MAX_BODY),
    requestNote: text(raw.requestNote, 200),
    requestTruncated: raw.requestTruncated === true,
    responseHeaders: headerList(raw.responseHeaders),
    responseMime: text(raw.responseMime, 200),
    responseBody: text(raw.responseBody, MAX_BODY),
    responseNote: text(raw.responseNote, 200),
    responseTruncated: raw.responseTruncated === true,
  };
}

async function storeCapture(detail, sender) {
  const tabId = sender.tab?.id;
  if (tabId === undefined || typeof detail !== "string") return;
  const origin = new URL(sender.origin || sender.url);
  if (!(await getSites()).includes(`${origin.protocol}//${origin.hostname}/*`)) return;

  let { index, paused } = await chrome.storage.session.get({ index: [], paused: {} });
  if (paused[tabId]) return;

  const id = crypto.randomUUID();
  const entry = cleanEntry(JSON.parse(detail), id);
  if (!entry) return;
  const key = `req|${tabId}|${id}`;
  const size = new TextEncoder().encode(JSON.stringify(entry)).length;

  index.push({ key, tabId, size });
  const dropped = [];
  const drop = (at) => dropped.push(index.splice(at, 1)[0].key);
  while (index.filter((item) => item.tabId === tabId).length > MAX_PER_TAB) {
    drop(index.findIndex((item) => item.tabId === tabId));
  }
  let total = index.reduce((sum, item) => sum + item.size, 0);
  while (total > MAX_TOTAL_BYTES && index.length > 1) {
    total -= index[0].size;
    drop(0);
  }
  if (dropped.length) await chrome.storage.session.remove(dropped);
  await chrome.storage.session.set({ [key]: entry, index });
}

async function clearTab(tabId) {
  const { index } = await chrome.storage.session.get({ index: [] });
  const keys = index.filter((item) => item.tabId === tabId).map((item) => item.key);
  await chrome.storage.session.set({ index: index.filter((item) => item.tabId !== tabId) });
  if (keys.length) await chrome.storage.session.remove(keys);
}

async function setPaused(tabId, value) {
  const { paused } = await chrome.storage.session.get({ paused: {} });
  if (value) paused[tabId] = true;
  else delete paused[tabId];
  await chrome.storage.session.set({ paused });
}

const COMMANDS = {
  track: (message) => trackSite(message.site),
  untrack: (message) => untrackSite(message.site),
  clear: (message) => clearTab(message.tabId),
  pause: (message) => setPaused(message.tabId, message.value),
};

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "captured") {
    enqueue(() => storeCapture(message.detail, sender)).catch(() => {});
    return false;
  }
  // Everything else must come from the extension's own pages.
  if (sender.origin !== location.origin || !Object.hasOwn(COMMANDS, message?.type)) return false;
  enqueue(() => COMMANDS[message.type](message)).then(
    () => respond({ ok: true }),
    (error) => respond({ ok: false, error: error.message }),
  );
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(async () => {
    await clearTab(tabId);
    await setPaused(tabId, false);
  });
});

chrome.permissions.onRemoved.addListener(({ origins = [] }) => {
  enqueue(async () => {
    await syncSites();
    for (const site of origins) await stopCapture(site);
  });
});

// Chrome drops registered scripts when the extension updates.
chrome.runtime.onInstalled.addListener(() => {
  enqueue(async () => {
    await syncSites();
    for (const site of await getSites()) await injectOpenTabs(site);
  });
});
