// Minimal service worker (spec 5.1): the toolbar button asks the page to open a local XSD file.
chrome.action.onClicked.addListener(tab => {
  if (tab.id !== undefined) chrome.tabs.sendMessage(tab.id, { type: 'open-local-file' }).catch(() => {
    // Not on a supported page (no content script): nothing to do.
  });
});
