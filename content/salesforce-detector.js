// ── Salesforce content script — detects the current record ───────────────────
// Runs on *.salesforce.com pages. Reads the current record ID from the URL
// and notifies the background service worker.

(function () {
  // Lightning URL pattern: /lightning/r/Case/5003.../view
  const match = location.pathname.match(/\/lightning\/r\/(\w+)\/([a-zA-Z0-9]{15,18})\/view/);
  if (!match) return;

  const [, objectType, recordId] = match;
  const supportedTypes = ['Case', 'Opportunity', 'Lead', 'Task'];
  if (!supportedTypes.includes(objectType)) return;

  chrome.runtime.sendMessage({
    type:       'SF_RECORD_VIEWED',
    objectType,
    recordId,
    url: location.href,
  });

  // Inject a subtle "SyncAgent" badge into the record header
  function injectBadge() {
    const header = document.querySelector('.slds-page-header, .oneRecordActionWrapper, h1.slds-page-header__title');
    if (!header || document.getElementById('sf-jira-badge')) return;

    const badge = document.createElement('div');
    badge.id = 'sf-jira-badge';
    badge.style.cssText = `
      display: inline-flex; align-items: center; gap: 5px;
      background: rgba(79,140,255,0.1); border: 1px solid rgba(79,140,255,0.3);
      border-radius: 100px; padding: 2px 10px;
      font-size: 11px; font-weight: 600; color: #4f8cff;
      margin-left: 12px; font-family: monospace; cursor: pointer;
      position: relative; z-index: 1000;
    `;
    badge.innerHTML = `⟲ SyncAgent`;
    badge.title     = 'Click to open SF↔JIRA SyncAgent';
    badge.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'OPEN_POPUP' }));
    header.appendChild(badge);
  }

  // Wait for DOM to settle
  setTimeout(injectBadge, 1500);
  new MutationObserver(injectBadge).observe(document.body, { childList: true, subtree: true });
})();
