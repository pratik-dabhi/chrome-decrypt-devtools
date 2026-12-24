// Where the panel gets its requests. Both sources call onAdd with the same entry shape.
(function (root) {
  const MAX_DEVTOOLS_BODY = 5_000_000;

  // Requests recorded by background.js for one tab. Returns a function that stops watching.
  function watchCaptured(tabId, { onAdd, onRemove, include = () => true }) {
    const prefix = `req|${tabId}|`;
    let stopped = false;

    function onChanged(changes) {
      for (const [key, { newValue }] of Object.entries(changes)) {
        if (!key.startsWith(prefix)) continue;
        if (newValue === undefined) onRemove(key.slice(prefix.length));
        else if (include(newValue)) onAdd(newValue);
      }
    }
    chrome.storage.session.onChanged.addListener(onChanged);

    chrome.storage.session.get({ index: [] }).then(async ({ index }) => {
      const keys = index.filter((item) => item.tabId === tabId).map((item) => item.key);
      const stored = keys.length ? await chrome.storage.session.get(keys) : {};
      if (stopped) return;
      for (const key of keys) if (stored[key] && include(stored[key])) onAdd(stored[key]);
    });

    return () => {
      stopped = true;
      chrome.storage.session.onChanged.removeListener(onChanged);
    };
  }

  function decodeContent(content, encoding, mimeType) {
    if (encoding !== "base64") return { text: content || "" };
    try {
      const bytes = Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!text.includes("\0")) return { text };
    } catch {
      // Not text.
    }
    return { text: "", note: `Binary data${mimeType ? ` (${mimeType})` : ""}` };
  }

  function requestBody(postData) {
    if (!postData) return "";
    if (postData.text) return postData.text;
    const params = (postData.params || []).map(({ name, value, fileName }) => [name, value ?? fileName ?? ""]);
    return params.length ? JSON.stringify(Object.fromEntries(params)) : "";
  }

  let nextId = 1;

  // Converts a DevTools (HAR) request.
  function fromHar(har, content, encoding) {
    const { request, response } = har;
    const mime = response?.content?.mimeType || "";
    const decoded = decodeContent(content, encoding, mime);
    return {
      id: `devtools-${nextId++}`,
      url: request.url,
      method: request.method,
      status: response?.status || 0,
      statusText: response?.statusText || "",
      error: response?.status ? "" : response?._error || "Failed",
      startedAt: Date.parse(har.startedDateTime) || Date.now(),
      duration: Math.round(har.time) || 0,
      requestHeaders: request.headers || [],
      requestMime: request.postData?.mimeType || "",
      requestBody: requestBody(request.postData),
      requestNote: "",
      requestTruncated: false,
      responseHeaders: response?.headers || [],
      responseMime: mime,
      responseBody: decoded.text.slice(0, MAX_DEVTOOLS_BODY),
      responseNote: decoded.note || "",
      responseTruncated: decoded.text.length > MAX_DEVTOOLS_BODY,
    };
  }

  function isFetchOrXhr(har) {
    return /^https?:/.test(har.request?.url) && /^(fetch|xhr)$/i.test(har._resourceType || "");
  }

  // Everything DevTools sees, plus requests captured before it started recording.
  function watchDevTools(tabId, { onAdd, onRemove }) {
    const seen = new Set();
    let stopHistory;

    function add(har) {
      if (!isFetchOrXhr(har)) return;
      const identity = [har.startedDateTime, har.time, har.request.method, har.request.url].join("|");
      if (seen.has(identity)) return;
      seen.add(identity);
      if (typeof har.getContent !== "function") onAdd(fromHar(har, har.response?.content?.text));
      else har.getContent((content, encoding) => onAdd(fromHar(har, content, encoding)));
    }

    const openedAt = Date.now();
    chrome.devtools.network.onRequestFinished.addListener(add);
    chrome.devtools.network.getHAR(({ entries = [] }) => {
      // The panel loads when first shown, so DevTools may already hold earlier requests.
      const startedAt = Math.min(openedAt, ...entries.map((har) => Date.parse(har.startedDateTime)));
      entries.forEach(add);
      // Two clocks are involved, so allow a few milliseconds.
      stopHistory = watchCaptured(tabId, {
        onAdd,
        onRemove,
        include: (entry) => entry.startedAt < startedAt - 5,
      });
    });

    return () => {
      chrome.devtools.network.onRequestFinished.removeListener(add);
      stopHistory?.();
    };
  }

  root.Sources = { watchCaptured, watchDevTools };
})(globalThis);
