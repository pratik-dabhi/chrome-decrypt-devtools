// Decryption only: no DOM, no Chrome APIs. Keys are passed in, never stored here.
// Format: base64( 16-byte IV + AES-256-CBC ciphertext ), AES key = SHA-256(key text).
(function (root) {
  const C = root.CryptoJS || (typeof require === "function" ? require("./crypto-js.js") : null);
  const ENVIRONMENTS = ["dev", "qa", "prod"];
  const MAX_DEPTH = 30;
  const hashedKeys = new Map();

  const MESSAGES = {
    empty: "There is nothing to decrypt.",
    "not-encrypted": "This is not text in the app's encrypted format (base64, AES-256-CBC).",
    incomplete: "This encrypted text is incomplete. Part of it is probably missing.",
    "no-key": "No key is saved for this environment. Add one in Settings.",
    "wrong-key": "Could not decrypt. The key is wrong for this environment, or the text is damaged.",
  };

  const failure = (code) => ({ ok: false, code, error: MESSAGES[code] });

  // JSON.parse that keeps numbers too large for JavaScript exactly as written.
  function parseJson(text) {
    return JSON.parse(text, (_key, value, context) => {
      if (typeof value !== "number" || !context || !JSON.rawJSON) return value;
      const unsafe = !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
      return unsafe ? JSON.rawJSON(context.source) : value;
    });
  }

  function isRawNumber(value) {
    return Boolean(JSON.isRawJSON && JSON.isRawJSON(value));
  }

  // Parses text only when it is clearly a JSON object or array.
  function parseContainer(text) {
    if (typeof text !== "string" || !/^\s*[[{]/.test(text)) return undefined;
    try {
      return parseJson(text);
    } catch {
      return undefined;
    }
  }

  // Undoes the ways encrypted text gets altered in URLs, JSON, headers and copy/paste.
  // Returns the possible readings, most likely first.
  function cleanCipherText(input) {
    let text = String(input ?? "").replace(/^\s*(["'])([\s\S]*)\1\s*$/, "$2");
    text = text.replace(/\\\//g, "/").replace(/\\[nrt]/g, "");
    text = text.replace(/^\s*Bearer\s/i, "");
    if (/%[0-9a-f]{2}/i.test(text)) {
      try {
        text = decodeURIComponent(text);
      } catch {
        // Not URL-encoded after all.
      }
    }
    text = text.replace(/[ \t]*[\r\n]+[ \t]*/g, "").replace(/\t/g, "");

    // A "+" becomes a space when a URL query is decoded as a form. Inside the text that is
    // certain. At either end the space may be stray, so offer both readings.
    const [, before, body, after] = text.match(/^( *)(.*?)( *)$/s);
    return [body, before + body, body + after, before + body + after].map((reading) =>
      reading.replace(/ /g, "+").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, ""),
    );
  }

  function checkCipherText(text) {
    if (!text) return { code: "empty" };
    if (!/^[A-Za-z0-9+/]+$/.test(text)) return { code: "not-encrypted" };
    const bytes = Math.floor((text.length * 3) / 4);
    if (bytes < 32) return { code: "not-encrypted" };
    if (text.length % 4 === 1 || bytes % 16 !== 0) return { code: "incomplete" };
    return { code: null, base64: text + "=".repeat((4 - (text.length % 4)) % 4) };
  }

  function inspectCipherText(input) {
    const checks = cleanCipherText(input).map(checkCipherText);
    return checks.find((check) => check.code === null) || checks[0];
  }

  function looksEncrypted(value) {
    if (typeof value !== "string" || value.length < 43) return false;
    if (/^\s*[[{<]/.test(value)) return false;
    // Hex digests (SHA-256 and similar) have a matching length but are not base64.
    if (/^[0-9a-f]+$/i.test(value.trim())) return false;
    // Sentences have many spaces and plain words. Encrypted text has a space only where a "+"
    // was, and mixes capitals and digits into its "words".
    const manySpaces = value.split(" ").length - 1 > value.length / 8;
    if (manySpaces && !/[a-z][A-Z]|[A-Za-z]\d|\d[A-Za-z]/.test(value)) return false;
    return inspectCipherText(value).code === null;
  }

  function aesKey(keyText) {
    if (!hashedKeys.has(keyText)) hashedKeys.set(keyText, C.SHA256(keyText));
    return hashedKeys.get(keyText);
  }

  function decryptBase64(base64, keyText) {
    const data = C.enc.Base64.parse(base64);
    const iv = C.lib.WordArray.create(data.words.slice(0, 4), 16);
    const ciphertext = C.lib.WordArray.create(data.words.slice(4), data.sigBytes - 16);
    const plain = C.AES.decrypt({ ciphertext }, aesKey(keyText), {
      iv,
      mode: C.mode.CBC,
      padding: C.pad.NoPadding,
    });

    // Check the PKCS#7 padding ourselves: CryptoJS silently accepts bad padding,
    // which is how a wrong key used to look like an empty success.
    const byteAt = (i) => (plain.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
    const pad = byteAt(plain.sigBytes - 1);
    if (pad < 1 || pad > 16) return undefined;
    for (let i = 1; i <= pad; i++) {
      if (byteAt(plain.sigBytes - i) !== pad) return undefined;
    }
    plain.sigBytes -= pad;
    plain.clamp();

    try {
      return plain.toString(C.enc.Utf8);
    } catch {
      return undefined;
    }
  }

  // options: { env: "auto" | "dev" | "qa" | "prod" | "custom", keys: {dev, qa, prod, custom} }
  function decryptText(input, { env = "auto", keys = {} } = {}) {
    const checked = inspectCipherText(input);
    if (checked.code) return failure(checked.code);

    const candidates = (env === "auto" ? ENVIRONMENTS : [env]).filter((name) => keys[name]);
    if (!candidates.length) return failure("no-key");

    const tried = new Set();
    for (const name of candidates) {
      if (tried.has(keys[name])) continue;
      tried.add(keys[name]);
      const text = decryptBase64(checked.base64, keys[name]);
      if (text === undefined) continue;
      let value = parseContainer(text);
      if (value === undefined && /^\s*"/.test(text)) {
        try {
          value = JSON.parse(text);
        } catch {
          // Keep it as text.
        }
      }
      return { ok: true, value: value === undefined ? text : value, env: name };
    }
    return failure("wrong-key");
  }

  // Decrypts every encrypted string inside a value and leaves everything else alone.
  // marks maps a path such as ["data", 0] (as JSON) to the environment that decrypted it.
  function decryptDeep(input, options) {
    const result = { value: input, found: 0, decrypted: 0, code: null, error: null, marks: new Map(), envs: new Set() };

    function walk(value, path, depth) {
      if (depth > MAX_DEPTH || isRawNumber(value)) return value;
      if (typeof value === "string") {
        if (looksEncrypted(value)) {
          result.found++;
          const attempt = decryptText(value, options);
          if (!attempt.ok) {
            result.code ||= attempt.code;
            result.error ||= attempt.error;
            return value;
          }
          result.decrypted++;
          result.marks.set(JSON.stringify(path), attempt.env);
          result.envs.add(attempt.env);
          return walk(attempt.value, path, depth + 1);
        }
        const nested = parseContainer(value);
        return nested === undefined ? value : walk(nested, path, depth + 1);
      }
      if (Array.isArray(value)) return value.map((item, i) => walk(item, [...path, i], depth + 1));
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, walk(item, [...path, key], depth + 1)]),
        );
      }
      return value;
    }

    result.value = walk(input, [], 0);
    return result;
  }

  function containsEncrypted(value, depth = 0) {
    if (depth > MAX_DEPTH || value == null || isRawNumber(value)) return false;
    if (typeof value === "string") {
      if (looksEncrypted(value)) return true;
      const nested = parseContainer(value);
      return nested !== undefined && containsEncrypted(nested, depth + 1);
    }
    if (typeof value !== "object") return false;
    return Object.values(value).some((item) => containsEncrypted(item, depth + 1));
  }

  const api = {
    ENVIRONMENTS,
    containsEncrypted,
    decryptDeep,
    decryptText,
    isRawNumber,
    looksEncrypted,
    parseContainer,
  };
  root.Decryptor = api;
  if (typeof module !== "undefined") module.exports = api;
})(globalThis);
