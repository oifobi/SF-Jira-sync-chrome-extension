// ── Storage — chrome.storage.local wrapper ────────────────────────────────────

export const KEYS = {
  CONFIG:       'sf_jira_config',
  STATE:        'sf_jira_state',
  LOGS:         'sf_jira_logs',
  RECORDS:      'sf_jira_records',
  CHAT_HISTORY: 'sf_jira_chat_history',
};

export const DEFAULT_CONFIG = {
  anthropicApiKey: '',
  salesforce: {
    loginUrl:      'https://login.salesforce.com',
    username:      '',
    password:      '',
    securityToken: '',
    objectType:    'Case',
    sfFilter:      '',
  },
  jira: {
    baseUrl:    '',
    email:      '',
    apiToken:   '',
    projectKey: '',
    issueType:  'Task',
    jiraFilter: '',
  },
  syncIntervalMinutes: 5,
  syncDirection: 'BIDIRECTIONAL',
  rules: {
    statusSync:               true,
    prioritySync:             true,
    commentMirror:            true,
    autoClose:                true,
    escalation:               true,
    escalationThresholdHours: 48,
  },
  statusMappings: [
    { sfStatus: 'Open',        jiraStatus: 'To Do'       },
    { sfStatus: 'In Progress', jiraStatus: 'In Progress' },
    { sfStatus: 'Closed',      jiraStatus: 'Done'        },
  ],
};

const DEFAULT_STATE = {
  syncing:            false,
  lastSyncStart:      null,
  lastSyncEnd:        null,
  lastSyncResult:     null,
  lastError:          null,
  totalSyncs:         0,
  connected:          { salesforce: false, jira: false },
  lastViewedSfRecord: null,
  lastViewedJiraIssue: null,
};

// ── Low-level helpers ─────────────────────────────────────────────────────────
function get(key) {
  return new Promise(resolve =>
    chrome.storage.local.get(key, r => resolve(r[key] ?? null))
  );
}

function set(key, value) {
  return new Promise(resolve =>
    chrome.storage.local.set({ [key]: value }, resolve)
  );
}

function remove(key) {
  return new Promise(resolve => chrome.storage.local.remove(key, resolve));
}

// ── Public API ────────────────────────────────────────────────────────────────
export const Storage = {

  // ── Bootstrap ──────────────────────────────────────────────────────────────
  async initDefaults() {
    const [existingConfig, existingState] = await Promise.all([
      get(KEYS.CONFIG),
      get(KEYS.STATE),
    ]);
    if (!existingConfig) await set(KEYS.CONFIG, DEFAULT_CONFIG);
    if (!existingState)  await set(KEYS.STATE,  DEFAULT_STATE);
  },

  // ── Config ─────────────────────────────────────────────────────────────────
  async getConfig() {
    const c = await get(KEYS.CONFIG);
    return c ?? DEFAULT_CONFIG;
  },

  async setConfig(partial) {
    const existing = await this.getConfig();
    // Deep-merge top-level sub-objects (salesforce, jira, rules)
    const merged = { ...existing, ...partial };
    if (partial.salesforce) merged.salesforce = { ...existing.salesforce, ...partial.salesforce };
    if (partial.jira)       merged.jira       = { ...existing.jira,       ...partial.jira       };
    if (partial.rules)      merged.rules      = { ...existing.rules,      ...partial.rules      };
    await set(KEYS.CONFIG, merged);
    return merged;
  },

  // ── State ──────────────────────────────────────────────────────────────────
  async getState() {
    const s = await get(KEYS.STATE);
    return s ?? DEFAULT_STATE;
  },

  async setState(partial) {
    const existing = await this.getState();
    await set(KEYS.STATE, { ...existing, ...partial });
  },

  // ── Logs ───────────────────────────────────────────────────────────────────
  async appendLog(entry) {
    const logs = (await get(KEYS.LOGS)) ?? [];
    logs.unshift({ ...entry, timestamp: Date.now(), id: `log-${Date.now()}` });
    if (logs.length > 300) logs.length = 300;
    await set(KEYS.LOGS, logs);
    return logs[0];
  },

  async getLogs(limit = 50) {
    const logs = (await get(KEYS.LOGS)) ?? [];
    return logs.slice(0, limit);
  },

  async clearLogs() {
    await set(KEYS.LOGS, []);
  },

  // ── Records ────────────────────────────────────────────────────────────────
  async getRecords(filter = {}) {
    let records = (await get(KEYS.RECORDS)) ?? [];
    if (filter.escalated === true)  records = records.filter(r => r.escalated);
    if (filter.autoClosed === true) records = records.filter(r => r.autoClosedAt);
    if (filter.status)              records = records.filter(r => r.status === filter.status);
    if (filter.sfId)                records = records.filter(r => r.sfId === filter.sfId);
    if (filter.jiraKey)             records = records.filter(r => r.jiraKey === filter.jiraKey);
    if (filter.search) {
      const q = filter.search.toLowerCase();
      records = records.filter(r =>
        r.sfId?.toLowerCase().includes(q) ||
        r.jiraKey?.toLowerCase().includes(q)
      );
    }
    return records;
  },

  async upsertRecord(record) {
    const records = (await get(KEYS.RECORDS)) ?? [];
    const idx = records.findIndex(r => r.sfId === record.sfId);
    const now = Date.now();
    if (idx >= 0) {
      records[idx] = { ...records[idx], ...record, updatedAt: now };
    } else {
      records.unshift({ ...record, createdAt: now, updatedAt: now });
    }
    if (records.length > 2000) records.length = 2000;
    await set(KEYS.RECORDS, records);
    return records[idx >= 0 ? idx : 0];
  },

  async deleteRecord(sfId) {
    const records = (await get(KEYS.RECORDS)) ?? [];
    await set(KEYS.RECORDS, records.filter(r => r.sfId !== sfId));
  },

  async clearRecords() {
    await set(KEYS.RECORDS, []);
  },

  // ── Chat history (persists conversation across popup opens) ────────────────
  async getChatHistory() {
    return (await get(KEYS.CHAT_HISTORY)) ?? [];
  },

  async appendChatMessage(role, content) {
    const history = await this.getChatHistory();
    history.push({ role, content, ts: Date.now() });
    // Keep last 40 messages to stay within context limits
    if (history.length > 40) history.splice(0, history.length - 40);
    await set(KEYS.CHAT_HISTORY, history);
    return history;
  },

  async clearChatHistory() {
    await set(KEYS.CHAT_HISTORY, []);
  },

  // ── Full reset ─────────────────────────────────────────────────────────────
  async resetAll() {
    await chrome.storage.local.clear();
    await this.initDefaults();
  },
};
