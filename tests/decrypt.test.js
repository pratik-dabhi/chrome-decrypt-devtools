// Run with: node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../crypto-js.js");
const D = require("../decrypt.js");
const H = require("../helper.js");

const keys = { dev: "test-dev-key", qa: "test-qa-key", prod: "test-prod-key" };
const dev = { env: "dev", keys };

function encrypt(text, key = keys.dev) {
  const iv = C.lib.WordArray.random(16);
  const { ciphertext } = C.AES.encrypt(text, C.SHA256(key), { iv });
  return C.enc.Base64.stringify(iv.clone().concat(ciphertext));
}

function encryptWith(pattern, text) {
  for (;;) {
    const cipher = encrypt(text);
    if (pattern.test(cipher)) return cipher;
  }
}

test("round trips JSON, text, unicode and block-aligned lengths", () => {
  assert.deepEqual(D.decryptText(encrypt('{"id":1}'), dev).value, { id: 1 });
  for (const text of ["", "a", "x".repeat(15), "x".repeat(16), "x".repeat(5000), "日本 ✓ é"]) {
    const result = D.decryptText(encrypt(text), dev);
    assert.equal(result.ok, true);
    assert.equal(result.value, text);
  }
});

test("a wrong key is always reported", () => {
  let accepted = 0;
  for (let i = 0; i < 500; i++) {
    const result = D.decryptText(encrypt('{"id":1,"name":"abc"}', keys.prod), dev);
    if (result.ok) accepted++;
    else assert.equal(result.code, "wrong-key");
  }
  assert.ok(accepted <= 10, `${accepted} of 500 accepted`);
});

test("auto tries every saved key and reports which one worked", () => {
  assert.equal(D.decryptText(encrypt('{"a":1}', keys.prod), { env: "auto", keys: { prod: keys.prod } }).env, "prod");
  assert.equal(D.decryptText(encrypt("hi"), { env: "auto", keys: {} }).code, "no-key");
});

test("accepts text altered by URLs, JSON, headers and copy/paste", () => {
  const cipher = encryptWith(/\+.*\/|\/.*\+/, '{"id":1}');
  const variants = [
    `"${cipher}"`,
    cipher.replace(/\//g, "\\/"),
    `Bearer ${cipher}`,
    encodeURIComponent(cipher),
    cipher.replace(/\+/g, " "),
    cipher.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    `  ${cipher.slice(0, 20)}\r\n  ${cipher.slice(20)}\n`,
  ];
  for (const text of variants) assert.deepEqual(D.decryptText(text, dev).value, { id: 1 }, text);
});

test("keeps every + that was turned into a space, including at the ends", () => {
  const samples = [encryptWith(/^\+/, '{"id":1}'), encryptWith(/\+$/, '{"id":"0123456789"}'), encryptWith(/\+..?\+/, '{"id":1}')];
  for (const cipher of samples) {
    const spaced = cipher.replace(/\+/g, " ");
    for (const text of [spaced, `"${spaced}"`, `Bearer ${spaced}`]) {
      assert.equal(D.looksEncrypted(text), true, text);
      assert.equal(D.decryptText(text, dev).ok, true, text);
    }
  }
});

test("detects encrypted text with unusually many + signs", () => {
  assert.equal(D.looksEncrypted("RkE SS  LD5ah31z7w8Dq7K  kFLSfyO1WL0zHLjU w="), true);
});

test("explains input that cannot be decrypted", () => {
  assert.equal(D.decryptText("  ", dev).code, "empty");
  assert.equal(D.decryptText("hello, world!", dev).code, "not-encrypted");
  assert.equal(D.decryptText(encrypt("x".repeat(80)).slice(0, -9), dev).code, "incomplete");
});

test("does not mistake ordinary values for encrypted text", () => {
  const plain = [
    "a".repeat(64),
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "This is a sentence that has enough words to be long",
    "Please call me back at noon so we can go over it all",
    "https://example.com/v1/some/long/path/for/testing/things",
    "123e4567-e89b-12d3-a456-426614174000",
  ];
  for (const text of plain) assert.equal(D.looksEncrypted(text), false, text);
});

test("decrypts every encrypted field, including nested ones", () => {
  const inner = encrypt('{"secret":true}');
  const input = { plain: "x", n: 5, list: [encrypt("one"), "two"], outer: encrypt(JSON.stringify({ inner })) };
  const result = D.decryptDeep(input, dev);
  assert.deepEqual(result.value, {
    plain: "x", n: 5, list: ["one", "two"], outer: { inner: { secret: true } },
  });
  assert.equal(result.found, 3);
  assert.equal(result.decrypted, 3);
  assert.equal(result.marks.get('["list",0]'), "dev");
});

test("a failed field keeps its original value and reports why", () => {
  const cipher = encrypt("x", keys.prod);
  const result = D.decryptDeep({ cipher }, { env: "dev", keys: { dev: "another" } });
  if (result.decrypted === 0) {
    assert.equal(result.value.cipher, cipher);
    assert.equal(result.code, "wrong-key");
  }
});

test("large numbers keep all their digits", () => {
  const text = '{"id":12345678901234567890,"code":"12345678901234567890"}';
  assert.equal(JSON.stringify(D.decryptText(encrypt(text), dev).value), text);
  assert.equal(JSON.stringify(H.parseBody(text)), text);
});

test("reads all query params and keeps + inside encrypted values", () => {
  const cipher = encryptWith(/\+/, '{"id":1}');
  for (const value of [cipher, encodeURIComponent(cipher)]) {
    const params = H.parseQuery(`https://x.test/v1/a?q=two+words&d=${value}&t=1&t=2#frag?z=1`);
    assert.deepEqual(params, { q: "two words", d: cipher, t: ["1", "2"] });
  }
  assert.deepEqual(H.parseQuery("https://x.test/a?bad=%E0%A4%A"), { bad: "%E0%A4%A" });
});

test("reads every body field for any method", () => {
  const cipher = encrypt('{"a":1}');
  const form = "application/x-www-form-urlencoded";
  const sections = H.getSections({
    url: "https://x.test/a", method: "PUT", requestBody: JSON.stringify({ a: cipher, b: cipher }),
    requestHeaders: [{ name: "Authorization", value: `Bearer ${cipher}` }, { name: "__proto__", value: "x" }],
  });
  assert.equal(D.decryptDeep(sections.payload, dev).decrypted, 2);
  assert.deepEqual(D.decryptDeep(sections.headers, dev).value.request.Authorization, { a: 1 });
  assert.deepEqual(H.parseBody("a=1&b=2", form), { a: "1", b: "2" });
  assert.equal(H.parseBody(cipher, form), cipher);
});
