// Passes captured requests from the page to the extension. Runs in the extension's
// own isolated world, so page code cannot reach chrome.runtime.
(() => {
  globalThis.decryptBridge?.dispose();

  const site = `${location.protocol}//${location.hostname}/*`;
  const control = (action) =>
    document.dispatchEvent(new CustomEvent("decrypt-devtools:control", { detail: action }));

  function forward(event) {
    if (typeof event.detail !== "string") return;
    try {
      chrome.runtime.sendMessage({ type: "captured", detail: event.detail }).catch(() => {});
    } catch {
      dispose(); // The extension was reloaded or removed.
      control("stop");
    }
  }

  function onMessage(message) {
    if (message?.type !== "stop-capture" || message.site !== site) return;
    dispose();
    control("stop");
  }

  function dispose() {
    document.removeEventListener("decrypt-devtools:request", forward);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // Already disconnected.
    }
  }

  document.addEventListener("decrypt-devtools:request", forward);
  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.decryptBridge = { dispose };
  control("start");
})();
