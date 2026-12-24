# Decrypt DevTools (Chrome extension)

Records the fetch and XHR requests a website makes, and decrypts their headers, query
parameters, payloads and responses. Use it from a side panel with DevTools closed, or
from the Decrypt tab inside DevTools. You can also paste any encrypted text to decrypt it.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Click the extension icon, open **Settings**, and add your Dev, QA and Prod keys.

Needs Chrome 123 or later. There is nothing to build.

You can type the keys or use **Import from file** with a JSON file like this:

    { "dev": "...", "qa": "...", "prod": "..." }

`keys.local.json` is ignored by git, so it is a safe name for that file in this folder.

## Track requests without DevTools

1. Open your website and click the extension icon. The side panel opens beside the page.
2. Click **Track this site** and allow access. This is needed once per site.
3. Use the page. Requests appear in the panel. Click one to see it decrypted.

## Use it inside DevTools

Open DevTools and choose the **Decrypt** tab. Every fetch and XHR request is listed,
even on sites you do not track. On tracked sites, requests recorded before DevTools
opened are listed too.

## Decrypt text

Open **Decrypt text**, paste, and click **Decrypt** (or press Ctrl+Enter). It accepts
encrypted text on its own, or JSON that contains encrypted values.

The **Key** menu applies everywhere. **Auto** tries each saved key.

## Encryption format

    base64( 16-byte IV + AES-256-CBC ciphertext ), key = SHA-256( your key text )

Text encrypted any other way cannot be decrypted.

## Privacy

- Nothing is sent to any server.
- Requests recorded by the side panel stay in memory and disappear when Chrome closes.
- Keys are stored unencrypted in your Chrome profile. Do not put real keys in the code.
- The extension has no access to a site until you track it.

## Limits

- The side panel cannot see headers the browser adds itself (such as cookies), requests
  made by service workers, or requests made before tracking started. DevTools can.
- It keeps the latest 200 requests per tab, and up to 1 MB of each body. Larger bodies are
  cut and cannot be decrypted there. Use the DevTools tab for those (up to 5 MB).
- WebSockets and event streams are not recorded.

## Files

- `manifest.json`      permissions and entry points
- `background.js`      tracked sites and captured request storage
- `capture-page.js`    watches fetch and XHR inside tracked pages
- `capture-bridge.js`  passes captured requests to the extension
- `sources.js`         feeds the panel from tracked sites or DevTools
- `panel.*`            the interface, shared by the side panel and DevTools
- `decrypt.js`         decryption
- `helper.js`          request parsing and the JSON tree
- `crypto-js.js`       CryptoJS library

Run the tests with `node --test`.
