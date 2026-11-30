"use strict";
(() => {
  // src/extension/background.ts
  chrome.action.onClicked.addListener((tab) => {
    if (tab.id !== void 0) chrome.tabs.sendMessage(tab.id, { type: "open-local-file" }).catch(() => {
    });
  });
})();
