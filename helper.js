// Shared helpers: reading requests, and drawing values as text or a tree.
(function (root) {
  const D = root.Decryptor || (typeof require === "function" ? require("./decrypt.js") : null);
  // Rows opened up front in a tree. Later branches start closed so big responses stay fast.
  const OPEN_NODE_BUDGET = 1500;

  // Adds a name/value pair, turning repeated names into an array.
  function addPair(target, name, value) {
    if (Object.hasOwn(target, name)) {
      target[name] = [].concat(target[name], value);
    } else {
      Object.defineProperty(target, name, { value, enumerable: true, configurable: true, writable: true });
    }
  }

  function headersToObject(headers) {
    const result = {};
    for (const header of headers || []) {
      if (header?.name) addPair(result, header.name, header.value ?? "");
    }
    return result;
  }

  function decodePart(text, plusIsSpace) {
    const source = plusIsSpace ? text.replace(/\+/g, " ") : text;
    try {
      return decodeURIComponent(source);
    } catch {
      return source;
    }
  }

  // Reads "a=1&b=2". Keeps "+" when the value is encrypted text, where it is real data.
  function parsePairs(text) {
    const result = {};
    for (const part of String(text || "").split("&")) {
      if (!part) continue;
      const split = part.indexOf("=");
      const name = decodePart(split < 0 ? part : part.slice(0, split), true);
      const rawValue = split < 0 ? "" : part.slice(split + 1);
      const literal = decodePart(rawValue, false);
      addPair(result, name, D.looksEncrypted(literal) ? literal : decodePart(rawValue, true));
    }
    return result;
  }

  function parseQuery(url) {
    const query = String(url || "").split("#")[0];
    const start = query.indexOf("?");
    return start < 0 ? {} : parsePairs(query.slice(start + 1));
  }

  function parseBody(text, mimeType) {
    if (text == null || text === "") return "";
    const json = D.parseContainer(text);
    if (json !== undefined) return json;
    if (/x-www-form-urlencoded/i.test(mimeType || "")) {
      // Some clients label a bare encrypted string as a form.
      return D.looksEncrypted(text) ? text : parsePairs(text);
    }
    return text;
  }

  // The four sections shown for a request.
  function getSections(entry) {
    return {
      headers: {
        request: headersToObject(entry.requestHeaders),
        response: headersToObject(entry.responseHeaders),
      },
      params: parseQuery(entry.url),
      payload: parseBody(entry.requestBody, entry.requestMime),
      response: parseBody(entry.responseBody, entry.responseMime),
    };
  }

  function hasContent(value) {
    if (value === null || value === undefined) return false;
    if (typeof value === "string") return value.trim().length > 0;
    if (D.isRawNumber(value)) return true;
    if (typeof value === "object") return Object.keys(value).length > 0;
    return true;
  }

  function toText(value) {
    if (value === null || value === undefined) return "";
    return typeof value === "string" ? value : JSON.stringify(value, null, 2);
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function describePrimitive(value) {
    if (D.isRawNumber(value)) return ["json-number", value.rawJSON];
    if (value === null) return ["json-null", "null"];
    if (typeof value === "string") return ["json-string", JSON.stringify(value)];
    if (typeof value === "number") return ["json-number", String(value)];
    if (typeof value === "boolean") return ["json-boolean", String(value)];
    return ["", String(value)];
  }

  function buildJsonNode(value, key, context, path) {
    const label = [];
    if (key !== undefined) {
      label.push(element("span", typeof key === "number" ? "json-index" : "json-key", String(key)), ": ");
    }
    const mark = context.marks?.get(JSON.stringify(path));
    const badge = mark ? [" ", element("span", "json-mark", "decrypted")] : [];

    const isContainer = value !== null && typeof value === "object" && !D.isRawNumber(value);
    if (!isContainer) {
      const line = element("div", "json-primitive");
      const [className, text] = describePrimitive(value);
      line.append(...label, element("span", className, text), ...badge);
      return line;
    }

    const entries = Array.isArray(value) ? [...value.entries()] : Object.entries(value);
    const size = Array.isArray(value)
      ? `[ ${entries.length} ${entries.length === 1 ? "item" : "items"} ]`
      : `{ ${entries.length} ${entries.length === 1 ? "field" : "fields"} }`;
    const details = element("details");
    const summary = element("summary");
    summary.append(...label, element("span", "json-size", size), ...badge);
    details.append(summary);

    let filled = false;
    const fill = () => {
      if (filled) return;
      filled = true;
      for (const [k, item] of entries) details.append(buildJsonNode(item, k, context, [...path, k]));
    };
    if (context.budget >= entries.length) {
      context.budget -= entries.length;
      fill();
      details.open = true;
    } else {
      details.addEventListener("toggle", fill, { once: true });
    }
    return details;
  }

  function renderJsonTree(container, value, marks) {
    container.replaceChildren(buildJsonNode(value, undefined, { marks, budget: OPEN_NODE_BUDGET }, []));
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // The clipboard API is blocked inside DevTools panels, so use the older command.
    }
    const area = element("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    if (!copied) throw new Error("Copy was blocked");
  }

  const api = { copyText, element, getSections, hasContent, parseBody, parseQuery, renderJsonTree, toText };
  root.Helper = api;
  if (typeof module !== "undefined") module.exports = api;
})(globalThis);
