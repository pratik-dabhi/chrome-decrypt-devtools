// Runs inside tracked pages. Watches fetch and XMLHttpRequest and reports copies of
// finished requests. It must never change what the page sees: every step that is only
// for capturing is wrapped so a failure here cannot reach page code.
(() => {
  const INSTALLED = Symbol.for("decrypt-devtools.capture");
  if (window[INSTALLED]) return;
  Object.defineProperty(window, INSTALLED, { value: true });

  const MAX_BODY = 1_000_000;
  const MAX_READ_MS = 30_000;
  const BINARY = /^(image|audio|video|font)\/|octet-stream|pdf|zip|wasm|protobuf|msgpack/i;
  let active = true;

  document.addEventListener("decrypt-devtools:control", (event) => {
    active = event.detail === "start";
  });

  const attempt = (task) => {
    try {
      return task();
    } catch {
      return undefined;
    }
  };

  const absoluteUrl = (url) => attempt(() => new URL(String(url), document.baseURI).href) ?? String(url);
  const pairs = (headers) => [...headers].map(([name, value]) => ({ name, value }));

  function limit(text) {
    const value = String(text ?? "");
    return value.length > MAX_BODY ? { text: value.slice(0, MAX_BODY), truncated: true } : { text: value };
  }

  function decodeBytes(buffer) {
    const text = attempt(() => new TextDecoder("utf-8", { fatal: true }).decode(buffer));
    return text === undefined || text.includes("\0") ? { note: `Binary data, ${buffer.byteLength} bytes` } : limit(text);
  }

  async function readBlob(blob) {
    if (BINARY.test(blob.type)) return { note: `Binary data, ${blob.size} bytes` };
    if (blob.size > MAX_BODY) return { ...limit(await blob.slice(0, MAX_BODY).text()), truncated: true };
    return decodeBytes(await blob.arrayBuffer());
  }

  // Copies the request body now, because the page may change it after sending.
  function readRequestBody(body) {
    if (body == null) return {};
    if (typeof body === "string") return limit(body);
    if (body instanceof URLSearchParams) {
      return { ...limit(body.toString()), mime: "application/x-www-form-urlencoded" };
    }
    if (body instanceof FormData) {
      const fields = {};
      for (const [name, value] of body) {
        const shown = typeof value === "string" ? value : `[File ${value.name}, ${value.size} bytes]`;
        fields[name] = Object.hasOwn(fields, name) ? [].concat(fields[name], shown) : shown;
      }
      return { ...limit(JSON.stringify(fields)), mime: "multipart/form-data" };
    }
    if (body instanceof Blob) return readBlob(body);
    if (body instanceof ArrayBuffer) return decodeBytes(body);
    if (ArrayBuffer.isView(body)) {
      return decodeBytes(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
    }
    if (body instanceof Document) return limit(new XMLSerializer().serializeToString(body));
    if (body instanceof ReadableStream) return { note: "Streamed body, not captured" };
    return limit(body);
  }

  async function report(entry, requestBody, responseBody) {
    try {
      const request = (await Promise.resolve(requestBody).catch(() => null)) || {};
      const response = (await Promise.resolve(responseBody).catch(() => null)) || {};
      if (!active) return;
      const header = (list, name) => list.find((h) => h.name.toLowerCase() === name)?.value || "";
      const detail = JSON.stringify({
        ...entry,
        requestMime: header(entry.requestHeaders, "content-type") || request.mime || "",
        requestBody: request.text || "",
        requestNote: request.note || "",
        requestTruncated: Boolean(request.truncated),
        responseMime: header(entry.responseHeaders, "content-type"),
        responseBody: response.text || "",
        responseNote: response.note || "",
        responseTruncated: Boolean(response.truncated),
      });
      document.dispatchEvent(new CustomEvent("decrypt-devtools:request", { detail }));
    } catch {
      // Capturing is best effort.
    }
  }

  // ---- fetch ----

  function describeFetch(input, init) {
    const isRequest = input instanceof Request;
    const headerSource = init?.headers ?? (isRequest ? input.headers : undefined);
    // Skip one-shot iterators: reading them here would leave the page's request without headers.
    const readable =
      headerSource instanceof Headers || Array.isArray(headerSource) ||
      (headerSource && typeof headerSource === "object" && !headerSource[Symbol.iterator]);
    let body = {};
    if (init?.body != null) {
      body = readRequestBody(init.body);
    } else if (isRequest && input.body && !input.bodyUsed) {
      const copy = input.clone();
      body = copy.arrayBuffer().then(decodeBytes);
      body.catch(() => {});
    }
    return {
      body,
      entry: {
        url: absoluteUrl(isRequest ? input.url : input),
        method: String(init?.method || (isRequest ? input.method : "GET")).toUpperCase(),
        startedAt: Date.now(),
        requestHeaders: readable ? pairs(new Headers(headerSource)) : [],
        responseHeaders: [],
        status: 0,
        error: "",
      },
    };
  }

  async function readResponseCopy(copy, mime) {
    if (!copy.body) return {};
    if (/event-stream/i.test(mime)) {
      copy.body.cancel().catch(() => {});
      return { note: "Event stream, not captured" };
    }
    if (BINARY.test(mime)) {
      copy.body.cancel().catch(() => {});
      return { note: `Binary data (${mime})` };
    }
    const reader = copy.body.getReader();
    const decoder = new TextDecoder();
    const deadline = Date.now() + MAX_READ_MS;
    let text = "";
    let truncated = false;
    try {
      for (;;) {
        let timer;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), "timeout");
        });
        const chunk = await Promise.race([reader.read(), timeout]);
        clearTimeout(timer);
        if (chunk !== "timeout" && chunk.done) break;
        if (chunk !== "timeout") text += decoder.decode(chunk.value, { stream: true });
        if (chunk === "timeout" || text.length > MAX_BODY) {
          truncated = true;
          reader.cancel().catch(() => {});
          break;
        }
      }
    } catch {
      truncated = true; // The page aborted the download part way.
    }
    return { text: text.slice(0, MAX_BODY), truncated };
  }

  window.fetch = new Proxy(window.fetch, {
    apply(target, thisArg, args) {
      const info = active ? attempt(() => describeFetch(args[0], args[1])) : undefined;
      const pending = Reflect.apply(target, thisArg, args);
      if (!info) return pending;
      return pending.then(
        (response) => {
          attempt(() => {
            const { entry } = info;
            entry.duration = Date.now() - entry.startedAt;
            entry.status = response.status;
            entry.statusText = response.statusText;
            entry.responseHeaders = pairs(response.headers);
            if (response.type === "opaque") entry.error = "Response hidden by the browser (no-cors)";
            const mime = response.headers.get("content-type") || "";
            report(entry, info.body, response.body ? readResponseCopy(response.clone(), mime) : {});
          });
          return response;
        },
        (error) => {
          attempt(() => {
            info.entry.duration = Date.now() - info.entry.startedAt;
            info.entry.error = error?.name === "AbortError" ? "Cancelled" : "Failed";
            report(info.entry, info.body, {});
          });
          throw error;
        },
      );
    },
  });

  // ---- XMLHttpRequest ----

  const xhrState = new WeakMap();

  function readXhrResponse(xhr) {
    const { responseType } = xhr;
    if (responseType === "" || responseType === "text") return limit(xhr.responseText);
    if (responseType === "json") return xhr.response === null ? {} : limit(JSON.stringify(xhr.response));
    if (responseType === "arraybuffer") return xhr.response ? decodeBytes(xhr.response) : {};
    if (responseType === "blob") return xhr.response ? readBlob(xhr.response) : {};
    return { note: `Response type "${responseType}", not captured` };
  }

  function finishXhr(event) {
    attempt(() => {
      const xhr = event.currentTarget;
      const state = xhrState.get(xhr);
      if (!state?.sent || state.done) return;
      state.done = true;
      const { entry } = state;
      entry.duration = Date.now() - entry.startedAt;
      entry.status = xhr.status;
      entry.statusText = xhr.statusText;
      entry.error = { abort: "Cancelled", timeout: "Timed out", error: "Failed" }[event.type] || "";
      entry.responseHeaders = xhr
        .getAllResponseHeaders()
        .split("\r\n")
        .filter(Boolean)
        .map((line) => {
          const at = line.indexOf(":");
          return { name: line.slice(0, at), value: line.slice(at + 1).trim() };
        });
      report(entry, state.body, event.type === "load" ? readXhrResponse(xhr) : {});
    });
  }

  function wrapXhr(name, before) {
    const proto = XMLHttpRequest.prototype;
    proto[name] = new Proxy(proto[name], {
      apply(target, thisArg, args) {
        attempt(() => before(thisArg, args));
        return Reflect.apply(target, thisArg, args);
      },
    });
  }

  wrapXhr("open", (xhr, [method, url]) => {
    if (!xhrState.has(xhr)) {
      for (const type of ["load", "error", "abort", "timeout"]) xhr.addEventListener(type, finishXhr);
    }
    xhrState.set(xhr, {
      sent: false,
      entry: {
        url: absoluteUrl(url), method: String(method).toUpperCase(),
        requestHeaders: [], responseHeaders: [], status: 0, error: "",
      },
    });
  });

  wrapXhr("setRequestHeader", (xhr, [name, value]) => {
    xhrState.get(xhr)?.entry.requestHeaders.push({ name: String(name), value: String(value) });
  });

  wrapXhr("send", (xhr, [body]) => {
    const state = xhrState.get(xhr);
    if (!state || !active) return;
    state.sent = true;
    state.entry.startedAt = Date.now();
    state.body = attempt(() => readRequestBody(body));
  });
})();
