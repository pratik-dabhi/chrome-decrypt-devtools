// The interface. The same page is used as the side panel and as the DevTools tab.
const { ENVIRONMENTS, containsEncrypted, decryptDeep, decryptText, parseContainer } = Decryptor;
const { copyText, element, getSections, hasContent, renderJsonTree, toText } = Helper;
const $ = (id) => document.getElementById(id);

const IN_DEVTOOLS = Boolean(chrome.devtools?.inspectedWindow);
const MAX_ROWS = 500;
const ENV_NAMES = { dev: "Dev", qa: "QA", prod: "Prod", custom: "custom" };
const EMPTY_TEXT = {
  headers: "No headers were captured.",
  params: "This URL has no query parameters.",
  payload: "This request has no payload.",
  response: "The response is empty.",
};

const state = {
  entries: new Map(), // id -> { entry, sections, encrypted: {tab: bool}, row }
  selectedId: null,
  tab: "response",
  paused: false,
  tabId: null,
  site: null, // Match pattern of the current page, or null when it cannot be tracked.
  sites: [],
  keys: {},
  env: "auto",
  autoDecrypt: true,
  copyValue: "",
};
let stopSource = () => {};

async function command(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (!reply?.ok) throw new Error(reply?.error || "The extension did not respond. Try again.");
}

// ---- Views ----

function showView(name) {
  for (const button of document.querySelectorAll("[data-view]")) {
    const active = button.dataset.view === name;
    button.toggleAttribute("aria-current", active);
    if (active) button.setAttribute("aria-current", "page");
    $(`view-${button.dataset.view}`).hidden = !active;
  }
}

function showNotice(node, text, { error = false, settingsLink = false } = {}) {
  node.replaceChildren(text || "");
  node.classList.toggle("error", error);
  node.hidden = !text;
  if (text && settingsLink) {
    const button = element("button", "", "Open Settings");
    button.type = "button";
    button.addEventListener("click", () => showView("settings"));
    node.append(button);
  }
}

function renderValue(container, value, marks, emptyText) {
  if (!hasContent(value) && value !== null) container.replaceChildren(element("div", "none", emptyText));
  else if (value !== null && typeof value === "object") renderJsonTree(container, value, marks);
  else container.replaceChildren(element("pre", "", String(value)));
  container.scrollTop = 0;
}

function describeKeys(envs) {
  return `${[...envs].map((env) => ENV_NAMES[env]).join(" and ")} key`;
}

async function copyWithFeedback(button, text) {
  try {
    await copyText(text);
    button.textContent = "Copied";
  } catch {
    button.textContent = "Copy failed";
  }
  setTimeout(() => (button.textContent = "Copy"), 1200);
}

// ---- Request list ----

function statusClass({ status }) {
  if (!status || status >= 400) return "status bad";
  return status >= 300 ? "status redirect" : "status good";
}

const statusText = (entry) => (entry.status ? String(entry.status) : entry.error || "Failed");

function formatDuration(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function buildRow({ entry, encrypted }) {
  const url = new URL(entry.url);
  const row = element("button", "row");
  row.title = entry.url;
  row.dataset.id = entry.id;
  const path = element("span", "path");
  path.append(element("bdi", "", url.pathname));
  const time = new Date(entry.startedAt).toLocaleTimeString([], { hour12: false });
  row.append(
    element("span", `method ${entry.method}`, entry.method),
    path,
    element("span", statusClass(entry), statusText(entry)),
    element("span", "sub", `${time}  ${formatDuration(entry.duration)}  ${url.host}`),
  );
  if (Object.values(encrypted).some(Boolean)) row.append(element("span", "lock", "Encrypted"));
  row.addEventListener("click", () => select(entry.id));
  return row;
}

function matchesFilter({ entry, encrypted }) {
  if ($("encrypted-only").checked && !Object.values(encrypted).some(Boolean)) return false;
  const words = $("search").value.toLowerCase().split(/\s+/).filter(Boolean);
  const text = `${entry.method} ${statusText(entry)} ${entry.url}`.toLowerCase();
  return words.every((word) => text.includes(word));
}

function renderListState() {
  let shown = 0;
  for (const item of state.entries.values()) if (!item.row.hidden) shown++;
  const total = state.entries.size;
  $("count").textContent = shown === total ? `${total}` : `${shown} of ${total}`;
  $("clear").disabled = total === 0;

  let message = "";
  if (total && !shown) message = "No requests match this filter.";
  else if (!total && state.paused) message = "Paused. Resume to record new requests.";
  else if (!total && IN_DEVTOOLS) message = "Waiting for requests. Use the page, or reload it to see them here.";
  else if (!total && state.sites.includes(state.site)) message = "Waiting for requests. Use the page and they will appear here.";
  else if (!total && state.site) message = "Track this site to record its requests without opening DevTools.";
  else if (!total) message = "This page cannot be tracked. Open a website to begin.";
  $("list-empty").textContent = message;
  $("list-empty").hidden = !message;
}

function applyFilter() {
  for (const item of state.entries.values()) item.row.hidden = !matchesFilter(item);
  renderListState();
}

function addEntry(entry) {
  if (state.entries.has(entry.id) || (IN_DEVTOOLS && state.paused)) return;
  const sections = getSections(entry);
  const encrypted = Object.fromEntries(
    Object.entries(sections).map(([name, value]) => [name, containsEncrypted(value)]),
  );
  const item = { entry, sections, encrypted };
  item.row = buildRow(item);
  item.row.hidden = !matchesFilter(item);

  // Newest first. Requests can finish out of order.
  let next = $("list").firstElementChild;
  while (next && state.entries.get(next.dataset.id).entry.startedAt > entry.startedAt) next = next.nextElementSibling;
  $("list").insertBefore(item.row, next);
  state.entries.set(entry.id, item);

  if (state.entries.size > MAX_ROWS) {
    const rows = [...$("list").children];
    removeEntry(rows.findLast((row) => row.dataset.id !== state.selectedId).dataset.id);
  }
  renderListState();
}

function removeEntry(id) {
  const item = state.entries.get(id);
  // Keep the request being read, even when older ones are dropped.
  if (!item || id === state.selectedId) return;
  item.row.remove();
  state.entries.delete(id);
  renderListState();
}

function resetEntries() {
  state.entries.clear();
  $("list").replaceChildren();
  select(null);
  renderListState();
}

// ---- Request details ----

function select(id) {
  const previous = state.entries.get(state.selectedId);
  previous?.row.removeAttribute("aria-current");
  state.selectedId = id;
  const item = state.entries.get(id);
  item?.row.setAttribute("aria-current", "true");
  $("view-requests").classList.toggle("open", Boolean(item));
  $("detail").hidden = !item;
  $("detail-empty").hidden = Boolean(item);
  if (!item) return;

  const { entry, encrypted } = item;
  $("detail-method").className = `method ${entry.method}`;
  $("detail-method").textContent = entry.method;
  $("detail-status").className = statusClass(entry);
  $("detail-status").textContent = [statusText(entry), entry.status && entry.statusText].filter(Boolean).join(" ");
  $("detail-time").textContent = formatDuration(entry.duration);
  $("detail-url").textContent = entry.url;
  for (const tab of document.querySelectorAll("[data-tab]")) {
    tab.classList.toggle("encrypted", encrypted[tab.dataset.tab]);
    tab.title = encrypted[tab.dataset.tab] ? "Contains encrypted values" : "";
  }
  renderPane();
}

function renderPane() {
  for (const tab of document.querySelectorAll("[data-tab]")) {
    const active = tab.dataset.tab === state.tab;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
  }
  $("pane").setAttribute("aria-labelledby", `tab-${state.tab}`);
  const item = state.entries.get(state.selectedId);
  if (!item) return;

  const { entry } = item;
  const raw = item.sections[state.tab];
  const side = { payload: "request", response: "response" }[state.tab];
  const truncated = side && entry[`${side}Truncated`];
  const note = side && entry[`${side}Note`];
  let value = raw;
  let marks;
  let status = "";
  let notice = truncated ? "This content was too large or was interrupted, so only part of it was captured." : "";
  let options = {};

  if (state.autoDecrypt) {
    const result = decryptDeep(raw, { env: state.env, keys: state.keys });
    value = result.value;
    marks = result.marks;
    if (!result.found && hasContent(raw)) status = "Nothing encrypted here";
    if (result.error && !truncated) {
      notice = result.error;
      options = { error: true, settingsLink: result.code === "no-key" };
    }
  } else if (item.encrypted[state.tab]) {
    status = "Showing the original encrypted values";
  }

  $("pane-status").textContent = status;
  showNotice($("pane-notice"), notice, options);
  const isEmpty = state.tab === "headers" ? !hasContent(raw.request) && !hasContent(raw.response) : !hasContent(raw);
  if (isEmpty) {
    renderValue($("pane"), "", null, note || EMPTY_TEXT[state.tab]);
  } else if (state.autoDecrypt) {
    renderValue($("pane"), value, marks, "The decrypted text is empty.");
  } else {
    renderValue($("pane"), toText(raw));
  }
  state.copyValue = isEmpty ? "" : toText(value);
  $("copy").disabled = !state.copyValue;
}

// ---- Tracking (side panel) ----

function siteOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return /^https?:$/.test(protocol) ? `${protocol}//${hostname}/*` : null;
  } catch {
    return null;
  }
}

const siteName = (site) => site.replace(/^https?:\/\//, "").replace(/\/\*$/, "");

function renderSite() {
  const tracked = state.sites.includes(state.site);
  $("site-bar").hidden = IN_DEVTOOLS || !state.site;
  $("site-bar").classList.toggle("on", tracked);
  if (state.site) $("site-text").textContent = `${tracked ? "Tracking" : "Not tracking"} ${siteName(state.site)}`;
  $("site-btn").textContent = tracked ? "Stop tracking" : "Track this site";
  $("site-btn").classList.toggle("primary", !tracked);

  $("sites").replaceChildren(
    ...state.sites.map((site) => {
      const item = element("li", "", siteName(site));
      const button = element("button", "", "Stop tracking");
      button.setAttribute("aria-label", `Stop tracking ${siteName(site)}`);
      button.addEventListener("click", () => command({ type: "untrack", site }).catch(console.warn));
      item.append(button);
      return item;
    }),
  );
  if (!state.sites.length) $("sites").append(element("li", "muted", "No sites are tracked yet."));
  renderListState();
}

async function toggleTracking() {
  const { site } = state;
  showNotice($("site-error"), "");
  try {
    if (state.sites.includes(site)) {
      await command({ type: "untrack", site });
    } else if (await chrome.permissions.request({ origins: [site] })) {
      await command({ type: "track", site });
    }
  } catch (error) {
    showNotice($("site-error"), error.message, { error: true });
  }
}

function setPaused(paused) {
  state.paused = paused;
  $("pause").setAttribute("aria-pressed", String(paused));
  $("pause").textContent = paused ? "Resume" : "Pause";
  renderListState();
}

async function watchTab(tab) {
  if (!tab) return;
  state.site = siteOf(tab.url);
  if (tab.id !== state.tabId) {
    state.tabId = tab.id;
    stopSource();
    resetEntries();
    showNotice($("site-error"), "");
    stopSource = Sources.watchCaptured(tab.id, { onAdd: addEntry, onRemove: removeEntry });
    const { paused } = await chrome.storage.session.get({ paused: {} });
    if (tab.id === state.tabId) setPaused(Boolean(paused[tab.id]));
  }
  renderSite();
}

async function followActiveTab() {
  const { id: windowId } = await chrome.windows.getCurrent();
  const refresh = async () => watchTab((await chrome.tabs.query({ active: true, windowId }))[0]);
  chrome.tabs.onActivated.addListener((info) => info.windowId === windowId && refresh());
  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    if (id === state.tabId && change.url) watchTab(tab);
  });
  await refresh();
}

// ---- Decrypt text ----

function decryptInput() {
  const input = $("cipher").value;
  const customKey = $("custom-key").value;
  const options = customKey
    ? { env: "custom", keys: { custom: customKey } }
    : { env: state.env, keys: state.keys };

  // Accept bare encrypted text, or JSON with encrypted values inside.
  let result;
  const container = parseContainer(input);
  if (container === undefined) {
    result = decryptText(input, options);
    if (result.ok) {
      const nested = decryptDeep(result.value, options);
      result = { ...result, value: nested.value, marks: nested.marks, envs: new Set([result.env, ...nested.envs]) };
    }
  } else {
    result = decryptDeep(container, options);
    result.ok = result.decrypted > 0;
    if (!result.found) result.error = "This JSON has no encrypted values in it.";
  }

  const partial = result.ok && result.error;
  showNotice($("decrypt-error"), result.ok && !partial ? "" : result.error, {
    error: true,
    settingsLink: result.code === "no-key",
  });
  $("decrypt-output").hidden = !result.ok;
  $("decrypt-copy").hidden = !result.ok;
  $("decrypt-status").textContent = result.ok ? `Decrypted with ${describeKeys(result.envs)}` : "";
  $("decrypt-status").classList.toggle("prod", Boolean(result.ok && result.envs.has("prod")));
  if (!result.ok) return;
  renderValue($("decrypt-output"), result.value, result.marks, "The decrypted text is empty.");
  $("decrypt-copy").onclick = () => copyWithFeedback($("decrypt-copy"), toText(result.value));
}

function clearDecryptForm() {
  $("decrypt-form").reset();
  showNotice($("decrypt-error"), "");
  $("decrypt-status").textContent = "";
  $("decrypt-output").replaceChildren();
  $("decrypt-output").hidden = true;
  $("decrypt-copy").hidden = true;
  $("cipher").focus();
}

// ---- Settings ----

function cleanKeys(source) {
  const keys = {};
  for (const env of ENVIRONMENTS) {
    const key = typeof source?.[env] === "string" ? source[env].trim() : "";
    if (key && !key.startsWith("PUT_YOUR")) keys[env] = key;
  }
  return keys;
}

function fillKeys() {
  for (const env of ENVIRONMENTS) $(`key-${env}`).value = state.keys[env] || "";
}

async function saveKeys(source, message) {
  await chrome.storage.local.set({ keys: cleanKeys(source) });
  $("keys-status").textContent = message;
  setTimeout(() => ($("keys-status").textContent = ""), 4000);
}

async function importKeys(event) {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  try {
    const keys = cleanKeys(JSON.parse(await file.text()));
    const count = Object.keys(keys).length;
    if (!count) throw new Error("No keys");
    await saveKeys({ ...state.keys, ...keys }, `Imported ${count} ${count === 1 ? "key" : "keys"}`);
  } catch {
    $("keys-status").textContent = 'Import failed. The file must look like {"dev": "...", "qa": "...", "prod": "..."}.';
  }
}

// ---- Start ----

function applyEnv() {
  $("env").value = state.env;
  document.body.dataset.env = state.env;
}

function moveFocus(event, items, axis) {
  const step = { [`Arrow${axis[0]}`]: -1, [`Arrow${axis[1]}`]: 1 }[event.key];
  if (!step) return null;
  event.preventDefault();
  const next = items[items.indexOf(document.activeElement) + step];
  next?.focus();
  return next;
}

function bindEvents() {
  for (const button of document.querySelectorAll("[data-view]")) {
    button.addEventListener("click", () => showView(button.dataset.view));
  }
  $("env").addEventListener("change", (event) => chrome.storage.local.set({ env: event.target.value }));

  $("site-btn").addEventListener("click", toggleTracking);
  $("search").addEventListener("input", applyFilter);
  $("encrypted-only").addEventListener("change", applyFilter);
  $("pause").addEventListener("click", () => {
    setPaused(!state.paused);
    if (!IN_DEVTOOLS) command({ type: "pause", tabId: state.tabId, value: state.paused }).catch(console.warn);
  });
  $("clear").addEventListener("click", () => {
    resetEntries();
    command({ type: "clear", tabId: state.tabId }).catch(console.warn);
  });
  $("list").addEventListener("keydown", (event) => {
    moveFocus(event, [...$("list").children].filter((row) => !row.hidden), ["Up", "Down"]);
  });

  const back = () => {
    const row = state.entries.get(state.selectedId)?.row;
    select(null);
    row?.focus();
  };
  $("back").addEventListener("click", back);
  $("detail").addEventListener("keydown", (event) => event.key === "Escape" && back());
  for (const tab of document.querySelectorAll("[data-tab]")) {
    tab.addEventListener("click", () => {
      state.tab = tab.dataset.tab;
      renderPane();
    });
    tab.addEventListener("keydown", (event) => {
      moveFocus(event, [...document.querySelectorAll("[data-tab]")], ["Left", "Right"])?.click();
    });
  }
  $("auto-decrypt").addEventListener("change", (event) =>
    chrome.storage.local.set({ autoDecrypt: event.target.checked }),
  );
  $("copy").addEventListener("click", () => copyWithFeedback($("copy"), state.copyValue));

  $("decrypt-form").addEventListener("submit", (event) => {
    event.preventDefault();
    decryptInput();
  });
  $("cipher").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) decryptInput();
  });
  $("decrypt-clear").addEventListener("click", clearDecryptForm);

  $("keys-form").addEventListener("submit", (event) => {
    event.preventDefault();
    saveKeys(Object.fromEntries(ENVIRONMENTS.map((env) => [env, $(`key-${env}`).value])), "Saved");
  });
  $("show-keys").addEventListener("change", (event) => {
    for (const env of ENVIRONMENTS) $(`key-${env}`).type = event.target.checked ? "text" : "password";
  });
  $("import-btn").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", importKeys);

  // Settings can change here or in another open panel.
  chrome.storage.local.onChanged.addListener((changes) => {
    if (changes.sites) state.sites = changes.sites.newValue || [];
    if (changes.keys) state.keys = changes.keys.newValue || {};
    if (changes.env) state.env = changes.env.newValue || "auto";
    if (changes.autoDecrypt) state.autoDecrypt = changes.autoDecrypt.newValue ?? true;
    if (changes.sites) renderSite();
    if (changes.keys) fillKeys();
    applyEnv();
    $("auto-decrypt").checked = state.autoDecrypt;
    if (changes.keys || changes.env || changes.autoDecrypt) renderPane();
  });
}

async function start() {
  if (IN_DEVTOOLS) {
    const setTheme = (name) => (document.documentElement.dataset.theme = name === "dark" ? "dark" : "light");
    setTheme(chrome.devtools.panels.themeName);
    chrome.devtools.panels.setThemeChangeHandler?.(setTheme);
  }
  Object.assign(
    state,
    await chrome.storage.local.get({ sites: [], keys: {}, env: "auto", autoDecrypt: true }),
  );
  applyEnv();
  $("auto-decrypt").checked = state.autoDecrypt;
  fillKeys();
  bindEvents();
  renderSite();
  if (IN_DEVTOOLS) {
    state.tabId = chrome.devtools.inspectedWindow.tabId;
    stopSource = Sources.watchDevTools(state.tabId, { onAdd: addEntry, onRemove: removeEntry });
  } else {
    await followActiveTab();
  }
}

start();
