// The toolbar icon opens the control panel in Chrome's side panel, docked to the right of the
// browser window. It stays open while you switch tabs.
function useSidePanel() {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}
chrome.runtime.onInstalled.addListener(useSidePanel);
chrome.runtime.onStartup.addListener(useSidePanel);
useSidePanel();

// Only used by browsers without a side panel: open the control page as a tab instead.
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('dashboard.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

// Chrome doesn't list Dola's non-"secure" cookies to extensions (its login is kept in those),
// though it lets them be read and written by name. So the names are learned from the cookies
// the browser sends to dola.com and the ones dola.com sets. Only names are kept here.
const NAMES_KEY = 'dolaCookieNames';
let names = null, flushTimer = null;
function learn(list) {
  list = list.map((n) => String(n || '').trim()).filter((n) => n && n.length < 80);
  if (!list.length) return;
  (async () => {
    if (!names) names = new Set((await chrome.storage.local.get(NAMES_KEY))[NAMES_KEY] || []);
    let added = false;
    for (const n of list) if (!names.has(n) && names.size < 400) { names.add(n); added = true; }
    if (added && !flushTimer) {
      flushTimer = setTimeout(() => { flushTimer = null; chrome.storage.local.set({ [NAMES_KEY]: [...names] }); }, 300);
    }
  })();
}
if (chrome.webRequest) {
  const filter = { urls: ['https://*.dola.com/*', 'https://dola.com/*'] };
  try {
    chrome.webRequest.onBeforeSendHeaders.addListener((d) => {
      const h = (d.requestHeaders || []).find((x) => x.name.toLowerCase() === 'cookie');
      if (h && h.value) learn(h.value.split(';').map((s) => s.split('=')[0]));
    }, filter, ['requestHeaders', 'extraHeaders']);
    chrome.webRequest.onHeadersReceived.addListener((d) => {
      const set = (d.responseHeaders || []).filter((x) => x.name.toLowerCase() === 'set-cookie');
      learn(set.flatMap((x) => String(x.value || '').split('\n')).map((s) => s.split('=')[0]));
    }, filter, ['responseHeaders', 'extraHeaders']);
  } catch (e) { console.warn('cookie names not learned', e); }
}
