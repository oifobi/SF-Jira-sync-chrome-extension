// ── JIRA content script — detects the current issue ──────────────────────────

(function () {
  // JIRA URL pattern: /browse/PROJ-123
  const match = location.pathname.match(/\/browse\/([A-Z]+-\d+)/);
  if (!match) return;

  const issueKey = match[1];
  chrome.runtime.sendMessage({ type: 'JIRA_ISSUE_VIEWED', issueKey, url: location.href });

  // Inject badge into JIRA issue header
  function injectBadge() {
    const header = document.querySelector('#summary-val, h1[data-testid="issue.views.issue-base.foundation.summary.heading"]');
    if (!header || document.getElementById('sf-jira-badge')) return;

    const badge = document.createElement('span');
    badge.id = 'sf-jira-badge';
    badge.style.cssText = `
      display: inline-flex; align-items: center; gap: 5px;
      background: rgba(79,140,255,0.1); border: 1px solid rgba(79,140,255,0.3);
      border-radius: 100px; padding: 2px 10px;
      font-size: 11px; font-weight: 600; color: #4f8cff;
      margin-left: 12px; font-family: monospace; cursor: pointer;
      vertical-align: middle;
    `;
    badge.textContent = `⟲ SyncAgent`;
    badge.title       = `${issueKey} is tracked by SF↔JIRA SyncAgent`;
    badge.addEventListener('click', () => chrome.runtime.sendMessage({ type: 'OPEN_POPUP' }));
    header.parentNode.insertBefore(badge, header.nextSibling);
  }

  setTimeout(injectBadge, 1500);
  new MutationObserver(injectBadge).observe(document.body, { childList: true, subtree: true });
})();
