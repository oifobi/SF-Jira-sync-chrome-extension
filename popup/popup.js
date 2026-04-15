// ── SF↔JIRA SyncAgent — Popup controller ─────────────────────────────────────

// ── Messaging ─────────────────────────────────────────────────────────────────
function send(type, extra = {}) {
  return new Promise(res =>
    chrome.runtime.sendMessage({ type, ...extra }, r => res(r ?? {}))
  );
}

// ── DOM shortcuts ─────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);

// App shells
const onboardingEl = $('onboarding');
const mainAppEl    = $('main-app');

// Header
const logoMark   = $('logo-mark');
const statusDot  = $('sync-status-dot');
const btnSync    = $('btn-sync');
const btnSettings = $('btn-settings');
const connSf     = $('conn-sf');
const connJira   = $('conn-jira');
const lastSyncEl = $('last-sync');

// Stats
const statTotal     = $('stat-total');
const statActive    = $('stat-active');
const statEscalated = $('stat-escalated');
const statClosed    = $('stat-closed');

// Agent summary + error
const agentWrap   = $('agent-summary-wrap');
const agentText   = $('agent-summary-text');
const errorBanner = $('error-banner');
const errorText   = $('error-banner-text');

// Badges
const badgeEscalated = $('badge-escalated');

// Records
const recordsSearch  = $('records-search');
const recordsEscOnly = $('records-esc-only');
const recordsList    = $('records-list');
const btnClearRecords = $('btn-clear-records');

// Logs
const logsList    = $('logs-list');
const btnClearLogs = $('btn-clear-logs');

// Chat
const chatMessages = $('chat-messages');
const chatInput    = $('chat-input');
const chatSend     = $('chat-send');
const chatClear    = $('chat-clear');

// ── State ─────────────────────────────────────────────────────────────────────
let chatHistory = []; // { role, content } persisted via storage
let isStreaming = false;

// ── Utilities ─────────────────────────────────────────────────────────────────
function timeAgo(ts) {
  if (!ts) return '—';
  const diff = Date.now() - ts;
  if (diff < 5000)    return 'just now';
  if (diff < 60000)   return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3600000) return `${Math.round(diff / 60000)}m ago`;
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const RULE_COLORS = {
  STATUS_SYNC:    '#4f8cff',
  PRIORITY_SYNC:  '#ffc840',
  COMMENT_MIRROR: '#1fd08a',
  AUTO_CLOSE:     '#9b7fff',
  ESCALATION:     '#ff4d5a',
};
const RULE_ICONS = {
  STATUS_SYNC: '⇄', PRIORITY_SYNC: '↑', COMMENT_MIRROR: '💬',
  AUTO_CLOSE: '✓', ESCALATION: '⚠',
};

// ── Onboarding / main-app toggle ──────────────────────────────────────────────
function showOnboarding() {
  onboardingEl.classList.remove('hidden');
  mainAppEl.classList.add('hidden');
}
function showMainApp() {
  onboardingEl.classList.add('hidden');
  mainAppEl.classList.remove('hidden');
}

$('onboarding-setup-btn').addEventListener('click', () => chrome.runtime.openOptionsPage());

// ── Tab switching ─────────────────────────────────────────────────────────────
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $(`tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'records') loadRecords();
    if (btn.dataset.tab === 'logs')    loadLogs();
  });
});

// ── Status rendering ──────────────────────────────────────────────────────────
function applyStatus({ state = {}, config = {} }) {
  if (config.isConfigured === false) { showOnboarding(); return; }
  showMainApp();

  // Sync dot + logo
  const cls = state.syncing ? 'syncing' : state.lastError ? 'error' : 'idle';
  statusDot.className = `status-dot ${cls}`;
  logoMark.classList.toggle('syncing', state.syncing);

  btnSync.disabled    = state.syncing;
  btnSync.textContent = state.syncing ? '…' : '⟳';

  // Last sync
  lastSyncEl.textContent = state.lastSyncEnd ? timeAgo(state.lastSyncEnd) : 'Never synced';

  // Error banner
  if (state.lastError) {
    errorText.textContent = state.lastError;
    errorBanner.classList.remove('hidden');
  } else {
    errorBanner.classList.add('hidden');
  }

  // Connections
  const sf   = state.connected?.salesforce;
  const jira = state.connected?.jira;
  connSf.className   = `conn-badge ${sf   === true ? 'ok' : sf   === false ? 'err' : 'loading'}`;
  connJira.className = `conn-badge ${jira === true ? 'ok' : jira === false ? 'err' : 'loading'}`;
}

function applyRecordStats(records) {
  const escalated  = records.filter(r => r.escalated).length;
  const autoClosed = records.filter(r => r.autoClosedAt).length;
  statTotal.textContent     = records.length;
  statActive.textContent    = records.filter(r => !r.escalated && !r.autoClosedAt).length;
  statEscalated.textContent = escalated;
  statClosed.textContent    = autoClosed;

  // Escalated badge on Records tab
  if (escalated > 0) {
    badgeEscalated.textContent = escalated;
    badgeEscalated.classList.remove('hidden');
  } else {
    badgeEscalated.classList.add('hidden');
  }
}

function applyLogRuleStats(log) {
  if (!log) return;
  const rs = log.ruleStats || {};
  Object.entries(rs).forEach(([rule, count]) => {
    const el = $(`rule-${rule}`);
    if (el) el.textContent = count > 0 ? `×${count}` : '—';
  });
  if (log.agentSummary) {
    agentText.textContent = log.agentSummary;
    agentWrap.classList.remove('hidden');
  }
}

// ── Records tab ───────────────────────────────────────────────────────────────
async function loadRecords() {
  const filter = {};
  if (recordsEscOnly.checked) filter.escalated = true;
  if (recordsSearch.value.trim()) filter.search = recordsSearch.value.trim();

  const { records = [] } = await send('GET_RECORDS', { filter });
  applyRecordStats(records);

  if (!records.length) {
    recordsList.innerHTML = `<div class="empty-state"><div class="empty-icon">≋</div>${
      recordsEscOnly.checked ? 'No escalated records — all clear!' : 'No records yet. Run a sync first.'
    }</div>`;
    return;
  }

  recordsList.innerHTML = records.map(r => `
    <div class="record-item ${r.escalated ? 'escalated' : ''} ${r.autoClosedAt ? 'auto-closed' : ''}">
      <div class="record-header">
        <span class="record-sfid">${r.sfId}</span>
        <span class="record-jira">${r.jiraKey}</span>
        <div class="record-flags">
          ${r.escalated    ? '<span class="badge badge-red">⚠ ESC</span>' : ''}
          ${r.autoClosedAt ? '<span class="badge badge-green">✓ DONE</span>' : ''}
        </div>
        <button class="record-del" data-sfid="${r.sfId}" title="Unlink record">×</button>
      </div>
      <div class="record-meta">
        <span>${r.sfType || 'Case'}</span>
        <span style="color:${r.lastSyncDirection === 'SF_TO_JIRA' ? 'var(--accent)' : 'var(--purple)'}">
          ${r.lastSyncDirection === 'SF_TO_JIRA' ? 'SF→JIRA' : r.lastSyncDirection === 'JIRA_TO_SF' ? 'JIRA→SF' : '—'}
        </span>
        <span>${timeAgo(r.lastSyncedAt)}</span>
        <span>${r.jiraProjectKey || ''}</span>
      </div>
    </div>
  `).join('');

  // Delete buttons
  recordsList.querySelectorAll('.record-del').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      if (!confirm('Unlink this record? (Does not delete from SF or JIRA)')) return;
      await send('DELETE_RECORD', { sfId: btn.dataset.sfid });
      loadRecords();
    });
  });
}

recordsSearch.addEventListener('input',   () => loadRecords());
recordsEscOnly.addEventListener('change', () => loadRecords());

btnClearRecords.addEventListener('click', async () => {
  if (!confirm('Clear all sync records from local storage? (Does not affect SF or JIRA)')) return;
  await send('CLEAR_RECORDS');
  loadRecords();
});

// ── Logs tab ──────────────────────────────────────────────────────────────────
async function loadLogs() {
  const { logs = [] } = await send('GET_LOGS', { limit: 30 });

  if (!logs.length) {
    logsList.innerHTML = '<div class="empty-state"><div class="empty-icon">▦</div>No logs yet.</div>';
    return;
  }

  applyLogRuleStats(logs[0]);

  logsList.innerHTML = logs.map(log => {
    const dir = log.direction === 'SF_TO_JIRA' ? 'SF → JIRA'
              : log.direction === 'JIRA_TO_SF' ? 'JIRA → SF' : '↔ Bi';
    const statusCls = log.status === 'SUCCESS' ? 'badge-green'
                    : log.status === 'FAILED'  ? 'badge-red' : 'badge-blue';

    // Rule chips for active rules
    const ruleChips = Object.entries(log.ruleStats || {})
      .filter(([, count]) => count > 0)
      .map(([rule, count]) => {
        const col = RULE_COLORS[rule] || '#7a879e';
        return `<span class="rule-chip" style="color:${col};border-color:${col}30;background:${col}12">
          ${RULE_ICONS[rule] || '•'} ${rule.replace('_', ' ')} ×${count}
        </span>`;
      }).join('');

    return `
      <div class="log-item">
        <div class="log-header">
          <span class="badge ${statusCls}">${log.status}</span>
          <span class="log-dir">${dir}</span>
          <span class="log-time">${timeAgo(log.timestamp)}</span>
        </div>
        <div class="log-stats">
          <span>proc: <b>${log.processed || 0}</b></span>
          <span class="ok">✓${log.succeeded || 0}</span>
          ${(log.failed  || 0) > 0 ? `<span class="bad">✕${log.failed}</span>` : ''}
          ${(log.created || 0) > 0 ? `<span style="color:var(--accent)">+${log.created} new</span>` : ''}
        </div>
        ${ruleChips ? `<div class="log-rules">${ruleChips}</div>` : ''}
        ${log.agentSummary ? `<div class="log-summary">🤖 ${log.agentSummary}</div>` : ''}
      </div>`;
  }).join('');
}

btnClearLogs.addEventListener('click', async () => {
  if (!confirm('Clear all sync logs?')) return;
  await send('CLEAR_LOGS');
  loadLogs();
});

// ── Error banner dismiss ──────────────────────────────────────────────────────
$('error-banner-dismiss').addEventListener('click', () => {
  errorBanner.classList.add('hidden');
});

// ── Sync button ───────────────────────────────────────────────────────────────
btnSync.addEventListener('click', async () => {
  btnSync.disabled = true;
  statusDot.className = 'status-dot syncing';
  await send('TRIGGER_SYNC');
  // Results will come in via STATUS_UPDATE broadcast
  setTimeout(refreshDashboard, 2000);
});

// ── Settings button ───────────────────────────────────────────────────────────
btnSettings.addEventListener('click', () => chrome.runtime.openOptionsPage());

// ── Chat ──────────────────────────────────────────────────────────────────────
function appendMsg(role, text, streaming = false) {
  const div = document.createElement('div');
  div.className = `chat-msg ${role}${streaming ? ' stream-cursor' : ''}`;

  const avatar = document.createElement('span');
  avatar.className = 'chat-avatar';
  avatar.textContent = role === 'user' ? '👤' : '🤖';

  const bubble = document.createElement('div');
  bubble.className = 'chat-bubble';
  bubble.textContent = text;

  div.append(role === 'user' ? bubble : avatar, role === 'user' ? avatar : bubble);
  if (role === 'user') div.insertBefore(bubble, div.firstChild);

  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return bubble;
}

async function doChat() {
  const msg = chatInput.value.trim();
  if (!msg || isStreaming) return;

  chatInput.value = '';
  chatSend.disabled = true;
  isStreaming = true;

  // User message
  appendMsg('user', msg);

  // Save to history
  chatHistory.push({ role: 'user', content: msg });
  await send('SAVE_CHAT_MSG', { role: 'user', content: msg });

  // Streaming assistant bubble
  const assistantBubble = appendMsg('assistant', '', true);
  assistantBubble.parentElement.classList.add('stream-cursor'); // cursor on wrapper

  let fullReply = '';

  try {
    // We can't natively stream from service worker to popup via sendMessage,
    // but we pass the message and get the full reply back.
    // For a real streaming UX, we use port-based messaging.
    const port = chrome.runtime.connect({ name: 'chat-stream' });

    await new Promise((resolve, reject) => {
      port.onMessage.addListener(data => {
        if (data.type === 'CHUNK') {
          fullReply += data.text;
          assistantBubble.textContent = fullReply;
          chatMessages.scrollTop = chatMessages.scrollHeight;
        } else if (data.type === 'DONE') {
          resolve();
        } else if (data.type === 'ERROR') {
          reject(new Error(data.message));
        }
      });

      port.onDisconnect.addListener(resolve);

      port.postMessage({
        type:    'CHAT',
        message: msg,
        history: chatHistory.slice(-20),
      });
    });

    port.disconnect();
  } catch (err) {
    // Fallback: non-streaming
    try {
      const { reply } = await send('AGENT_CHAT', {
        message: msg,
        history: chatHistory.slice(-20),
      });
      fullReply = reply || 'I had trouble responding — please try again.';
      assistantBubble.textContent = fullReply;
    } catch (e2) {
      fullReply = `Error: ${e2.message}`;
      assistantBubble.textContent = fullReply;
    }
  }

  // Remove streaming cursor
  assistantBubble.parentElement.classList.remove('stream-cursor');

  // Save assistant reply
  chatHistory.push({ role: 'assistant', content: fullReply });
  await send('SAVE_CHAT_MSG', { role: 'assistant', content: fullReply });

  chatSend.disabled = false;
  isStreaming = false;
  chatInput.focus();
}

chatSend.addEventListener('click', doChat);
chatInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doChat(); }
});

chatClear.addEventListener('click', async () => {
  chatHistory = [];
  await send('CLEAR_CHAT_HISTORY');
  chatMessages.innerHTML = `
    <div class="chat-msg assistant">
      <span class="chat-avatar">🤖</span>
      <div class="chat-bubble">History cleared. What would you like to know about your sync?</div>
    </div>`;
});

// ── Load persisted chat history ───────────────────────────────────────────────
async function loadChatHistory() {
  const { history = [] } = await send('GET_CHAT_HISTORY');
  chatHistory = history;
  if (!history.length) return;
  // Render past messages (skip first assistant greeting replacement)
  history.slice(-12).forEach(h => appendMsg(h.role, h.content));
}

// ── Live status updates from background ──────────────────────────────────────
chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'STATUS_UPDATE') {
    applyStatus(msg.payload);
  }
});

// ── Background port for streaming chat ───────────────────────────────────────
// The service worker handles 'chat-stream' port connections for streaming
// (see service-worker.js handlePort)

// ── Dashboard refresh ─────────────────────────────────────────────────────────
async function refreshDashboard() {
  const [{ state = {}, config = {} }, { records = [] }, { logs = [] }] =
    await Promise.all([
      send('GET_STATUS'),
      send('GET_RECORDS', { filter: {} }),
      send('GET_LOGS', { limit: 1 }),
    ]);

  applyStatus({ state, config });
  applyRecordStats(records);
  if (logs[0]) applyLogRuleStats(logs[0]);
}

// ── Init ───────────────────────────────────────────────────────────────────────
async function init() {
  await refreshDashboard();
  await loadChatHistory();

  // Auto-refresh every 10s
  setInterval(refreshDashboard, 10000);
}

// Add GET_CHAT_HISTORY / SAVE_CHAT_MSG to service worker messages
// (handled below via the existing message switch — add to handleMessage)
Object.assign(window, { send }); // expose for debugging

init();
