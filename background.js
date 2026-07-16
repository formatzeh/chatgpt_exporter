// Open the exporter in a dedicated tab when the toolbar icon is clicked.
// We use a tab (not a popup) because exports can run for hours with rate
// limiting, and a popup would close as soon as the user clicks elsewhere.

const EXPORTER_URL = chrome.runtime.getURL("exporter.html");

chrome.action.onClicked.addListener(async () => {
  // If the exporter tab is already open, focus it instead of opening another.
  const tabs = await chrome.tabs.query({ url: EXPORTER_URL });
  if (tabs.length > 0) {
    await chrome.tabs.update(tabs[0].id, { active: true });
    await chrome.windows.update(tabs[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: EXPORTER_URL });
  }
});
