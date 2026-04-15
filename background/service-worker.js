// ── SF↔JIRA SyncAgent — Background Service Worker ────────────────────────────
// Manifest V3 service worker — scheduler, message bus, streaming chat port.

import { ClaudeAgent }      from '../agent/claude-agent.js';
import { SalesforceClient } from '../agent/salesforce-client.js';
import { JiraClient }       from '../agent/jira-client.js';
import { SyncEngine }       from '../agent/sync-engine.js';
import { Storage }          from '../agent/storage.js';

// ── Alarm names ───────────────────────────────────────────────────────────────
const ALARM_SYNC       = 'sf-jira-sync';
const ALARM_HEARTBEAT  = 'sf-jira-heartbeat';
const ALARM_CONN_CHECK = 'sf-jira-conn-check';

// ── Singleton clients (reset when config changes) ─────────────────────────────
let _agent  = null;
let _engine = null;

async function getInstances() {
  if (_agent && _engine) return { agent: _agent, engine: _engine };
  const config  = await Storage.getConfig();
  _agent  = new ClaudeAgent(config.anthropicApiKey);
  _engine = new SyncEngine(
    new SalesforceClient(config.salesforce),
    new JiraClient(config.jira),
    _agent,
    Storage
  );
  return { agent: _agent, engine: _engine };
}

function resetInstances() { _agent = null; _engine = null; }

// ── Helpers ───────────────────────────────────────────────────────────────────
function safeConfig(config) {
  return {
    ...config,
    anthropicApiKey: config.anthropicApiKey ? '***' : '',
    salesforce: { ...config.salesforce, password: '***', securityToken: '***' },
    jira:       { ...config.jira,       apiToken: '***' },
  };
}

async function broadcastStatus() {
  const [state, config] = await Promise.all([Storage.getState(), Storage.getConfig()]);
  const isConfigured = !!(config.anthropicApiKey && config.salesforce?.username && config.jira?.apiToken);
  chrome.runtime.sendMessage({
    type:    'STATUS_UPDATE',
    payload: { state, config: { ...safeConfig(config), isConfigured } },
  }).catch(() => {});
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  console.log('[SyncAgent] onInstalled:', reason);
  await Storage.initDefaults();
  await scheduleAlarms();
  if (reason === 'install') chrome.runtime.openOptionsPage();
});

chrome.runtime.onStartup.addListener(async () => {
  console.log('[SyncAgent] onStartup');
  await scheduleAlarms();
});

// ── Alarm scheduling ──────────────────────────────────────────────────────────
async function scheduleAlarms() {
  const config = await Storage.getConfig();
  const interval = Math.max(1, config.syncIntervalMinutes || 5);
  await chrome.alarms.clearAll();
  chrome.alarms.create(ALARM_SYNC,       { delayInMinutes: 0.2,  periodInMinutes: interval });
  chrome.alarms.create(ALARM_HEARTBEAT,  {                        periodInMinutes: 1        });
  chrome.alarms.create(ALARM_CONN_CHECK, { delayInMinutes: 1,    periodInMinutes: 15       });
  console.log(`[SyncAgent] Sync alarm set — every ${interval}m`);
}

// ── Alarm handler ─────────────────────────────────────────────────────────────
chrome.alarms.onAlarm.addListener(async ({ name }) => {
  if (name === ALARM_SYNC)       await runSyncCycle();
  if (name === ALARM_HEARTBEAT)  await broadcastStatus();
  if (name === ALARM_CONN_CHECK) await refreshConnectionStatus();
});

// ── Sync cycle ────────────────────────────────────────────────────────────────
async function runSyncCycle() {
  const config = await Storage.getConfig();
  if (!config.anthropicApiKey || !config.salesforce?.username || !config.jira?.apiToken) {
    console.log('[SyncAgent] Not configured — skipping sync');
    return;
  }

  const state = await Storage.getState();
  if (state.syncing) { console.log('[SyncAgent] Already syncing'); return; }

  await Storage.setState({ syncing: true, lastSyncStart: Date.now(), lastError: null });
  await broadcastStatus();

  try {
    const { engine } = await getInstances();
    const result = await engine.runSync();

    await Storage.setState({
      syncing:        false,
      lastSyncEnd:    Date.now(),
      lastSyncResult: result,
      lastError:      result.errors?.length ? result.errors[0].message : null,
      totalSyncs:     (state.totalSyncs || 0) + 1,
    });

    if (result.escalated?.length > 0) {
      chrome.notifications.create(`esc-${Date.now()}`, {
        type: 'basic', iconUrl: '../icons/icon48.png',
        title:   `⚠️ ${result.escalated.length} Record${result.escalated.length > 1 ? 's' : ''} Escalated`,
        message: result.escalated.map(r => r.sfId).slice(0, 3).join(', ') +
                 (result.escalated.length > 3 ? ` +${result.escalated.length - 3} more` : ''),
        priority: 2,
      });
    }

    if (result.autoClosed?.length > 0) {
      chrome.notifications.create(`ac-${Date.now()}`, {
        type: 'basic', iconUrl: '../icons/icon48.png',
        title:   `✅ ${result.autoClosed.length} Case${result.autoClosed.length > 1 ? 's' : ''} Auto-Closed`,
        message: result.autoClosed.map(r => r.sfId).slice(0, 3).join(', '),
      });
    }

    console.log(`[SyncAgent] Done — ok:${result.succeeded} fail:${result.failed} new:${result.created}`);
  } catch (err) {
    console.error('[SyncAgent] Sync error:', err.message);
    await Storage.setState({ syncing: false, lastError: err.message });
  }

  await broadcastStatus();
}

// ── Connection status refresh ─────────────────────────────────────────────────
async function refreshConnectionStatus() {
  const config = await Storage.getConfig();
  if (!config.salesforce?.username && !config.jira?.apiToken) return;
  try {
    const { engine } = await getInstances();
    const { salesforce, jira } = await engine.testConnections();
    await Storage.setState({
      connected: {
        salesforce: salesforce.connected, jira: jira.connected,
        sfDetail: salesforce, jiraDetail: jira,
      },
    });
    await broadcastStatus();
  } catch (err) {
    console.warn('[SyncAgent] Connection check failed:', err.message);
  }
}

// ── Message listener ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then(sendResponse)
    .catch(err => sendResponse({ error: err.message }));
  return true;
});

// ── Unified message handler ───────────────────────────────────────────────────
async function handleMessage(msg, _sender) {
  switch (msg.type) {

    // ── Status / data ─────────────────────────────────────────────────────
    case 'GET_STATUS': {
      const [state, config] = await Promise.all([Storage.getState(), Storage.getConfig()]);
      const isConfigured = !!(config.anthropicApiKey && config.salesforce?.username && config.jira?.apiToken);
      return { state, config: { ...safeConfig(config), isConfigured } };
    }

    case 'GET_FULL_CONFIG': {
      // Returns unredacted config — only called from options page
      const config = await Storage.getConfig();
      return { config };
    }

    case 'GET_LOGS': {
      const logs = await Storage.getLogs(msg.limit || 50);
      return { logs };
    }

    case 'GET_RECORDS': {
      const records = await Storage.getRecords(msg.filter || {});
      return { records };
    }

    case 'DELETE_RECORD': {
      await Storage.deleteRecord(msg.sfId);
      return { ok: true };
    }

    // ── Sync control ──────────────────────────────────────────────────────
    case 'TRIGGER_SYNC': {
      runSyncCycle(); // fire-and-forget
      return { ok: true };
    }

    case 'RESCHEDULE': {
      await scheduleAlarms();
      return { ok: true };
    }

    // ── Config ────────────────────────────────────────────────────────────
    case 'SAVE_CONFIG': {
      await Storage.setConfig(msg.payload);
      resetInstances();
      await scheduleAlarms();
      setTimeout(refreshConnectionStatus, 800);
      return { ok: true };
    }

    // ── Connections ───────────────────────────────────────────────────────
    case 'TEST_CONNECTIONS': {
      try {
        const { engine } = await getInstances();
        const result = await engine.testConnections();
        await Storage.setState({
          connected: {
            salesforce: result.salesforce.connected, jira: result.jira.connected,
            sfDetail: result.salesforce, jiraDetail: result.jira,
          },
        });
        await broadcastStatus();
        return result;
      } catch (err) {
        return {
          salesforce: { connected: false, error: err.message },
          jira:       { connected: false, error: err.message },
        };
      }
    }

    // ── AI Chat (non-streaming fallback) ──────────────────────────────────
    case 'AGENT_CHAT': {
      const { agent } = await getInstances();
      const [state, records] = await Promise.all([Storage.getState(), Storage.getRecords({})]);
      const reply = await agent.chat(
        msg.message,
        { state, records: records.slice(0, 30) },
        msg.history || []
      );
      return { reply };
    }

    // ── Chat history persistence ──────────────────────────────────────────
    case 'GET_CHAT_HISTORY': {
      const history = await Storage.getChatHistory();
      return { history };
    }

    case 'SAVE_CHAT_MSG': {
      await Storage.appendChatMessage(msg.role, msg.content);
      return { ok: true };
    }

    case 'CLEAR_CHAT_HISTORY': {
      await Storage.clearChatHistory();
      return { ok: true };
    }

    // ── Clear data ────────────────────────────────────────────────────────
    case 'CLEAR_LOGS': {
      await Storage.clearLogs();
      return { ok: true };
    }

    case 'CLEAR_RECORDS': {
      await Storage.clearRecords();
      return { ok: true };
    }

    case 'RESET_ALL': {
      await Storage.resetAll();
      resetInstances();
      return { ok: true };
    }

    // ── Content script events ─────────────────────────────────────────────
    case 'SF_RECORD_VIEWED': {
      await Storage.setState({ lastViewedSfRecord: { ...msg, seenAt: Date.now() } });
      return { ok: true };
    }

    case 'JIRA_ISSUE_VIEWED': {
      await Storage.setState({ lastViewedJiraIssue: { ...msg, seenAt: Date.now() } });
      return { ok: true };
    }

    case 'OPEN_POPUP': {
      chrome.action.openPopup().catch(() => {});
      return { ok: true };
    }

    default:
      return { error: `Unknown message type: ${msg.type}` };
  }
}

// ── Port-based streaming chat ─────────────────────────────────────────────────
// The popup connects as 'chat-stream' for real-time token streaming.
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'chat-stream') return;

  port.onMessage.addListener(async data => {
    if (data.type !== 'CHAT') return;

    try {
      const { agent } = await getInstances();
      const [state, records] = await Promise.all([
        Storage.getState(),
        Storage.getRecords({}),
      ]);

      for await (const chunk of agent.chatStream(
        data.message,
        { state, records: records.slice(0, 30) },
        data.history || []
      )) {
        try { port.postMessage({ type: 'CHUNK', text: chunk }); }
        catch { break; } // popup closed
      }

      port.postMessage({ type: 'DONE' });
    } catch (err) {
      try { port.postMessage({ type: 'ERROR', message: err.message }); } catch {}
    }
  });
});

// ── Notification click ────────────────────────────────────────────────────────
chrome.notifications.onClicked.addListener(() => {
  chrome.action.openPopup().catch(() => {});
});
