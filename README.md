# SF↔JIRA SyncAgent — Chrome Extension

An AI-powered Chrome extension that keeps Salesforce and JIRA in sync automatically. **Claude (`claude-sonnet-4-20250514`)** acts as the decision-making brain on every sync cycle — it reads your data, reasons about what needs to change, and emits a structured action plan. The extension executes that plan directly against the Salesforce REST API and JIRA REST API v3 with no backend server required.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                   Chrome Extension (MV3)                    │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │          Background Service Worker                   │   │
│  │  • chrome.alarms scheduler (every N minutes)         │   │
│  │  • Unified message bus (all popup ↔ SW comms)        │   │
│  │  • Port-based streaming chat (chat-stream port)      │   │
│  │  • Connection health checker (every 15 min)          │   │
│  │  • Escalation + auto-close notifications             │   │
│  └──────────────────────────────────────────────────────┘   │
│                          │                                  │
│  ┌───────────────────────▼──────────────────────────────┐   │
│  │                  Agent Layer                         │   │
│  │                                                      │   │
│  │  claude-agent.js      Anthropic API client           │   │
│  │    decide(context) → JSON action plan                │   │
│  │    chatStream()    → streaming token generator       │   │
│  │    chat()          → non-streaming fallback          │   │
│  │                                                      │   │
│  │  salesforce-client.js  SF REST API (OAuth password)  │   │
│  │  jira-client.js        JIRA REST API v3              │   │
│  │  sync-engine.js        Executes Claude's decisions   │   │
│  │  storage.js            chrome.storage.local wrapper  │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │          Popup UI  (384 × 600 px)                    │   │
│  │                                                      │   │
│  │  Onboarding screen (first install)                   │   │
│  │  ├── Dashboard   stats · rules · agent summary       │   │
│  │  ├── Records     all SF↔JIRA pairs · escalation      │   │
│  │  ├── Logs        sync history · rule breakdown       │   │
│  │  └── AI Chat     streaming chat with Claude          │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │  Options Page  (full settings)                       │   │
│  │  Anthropic key · SF creds · JIRA creds               │   │
│  │  Rule toggles · status mappings · SOQL/JQL filters   │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                             │
│  Content Scripts                                            │
│  ├── salesforce-detector.js  injects ⟲ badge on SF pages   │
│  └── jira-detector.js        injects ⟲ badge on JIRA pages │
└─────────────────────────────────────────────────────────────┘
         │                              │
   Salesforce REST API          JIRA REST API v3
   (direct from browser)        (direct from browser)
         │                              │
   api.anthropic.com  ←────────────────┘
   (Claude decides actions)
```

---

## How the AI agent works

Each sync cycle:

1. **Gather** — fetch SF records modified since last sync + JIRA issues modified since last sync
2. **Collect comments** — fetch new CaseComments and JIRA comments (1-hour window per pair)
3. **Ask Claude** — send all data to `claude-sonnet-4-20250514` with the system prompt enforcing all 5 rules. Claude returns a JSON action plan:
   ```json
   {
     "actions": [
       { "type": "TRANSITION_JIRA", "jiraKey": "PROJ-42", "data": { "status": "In Progress" }, "reason": "SF status changed to In Progress" },
       { "type": "CLOSE_SF",        "sfId": "5003xxx",    "reason": "JIRA marked Done" },
       { "type": "COMMENT_JIRA",    "jiraKey": "PROJ-44", "data": { "text": "[SF] Alice: Can we get an update?", "sfCommentId": "00..." } }
     ],
     "summary": "Synced 2 status changes, mirrored 1 comment, auto-closed 1 case",
     "escalations": [{ "sfId": "5003yyy", "reason": "Open 71h, JIRA still To Do" }]
   }
   ```
4. **Execute** — SyncEngine runs each action against the live APIs
5. **Create pairs** — any SF record with no linked JIRA issue gets one created automatically
6. **Notify** — escalation and auto-close Chrome notifications fire if needed
7. **Log** — everything persisted to `chrome.storage.local`

---

## Agent rules

| Rule | Trigger | What Claude does |
|------|---------|-----------------|
| **Status Sync** | Any run | Maps SF status → JIRA transition via your status mappings; reverse-syncs JIRA status → SF if bidirectional |
| **Priority Sync** | Any run | SF Critical/Urgent → JIRA Highest; SF High → JIRA High; posts escalation comment when bumped to Highest |
| **Comment Mirror** | Any run | SF CaseComments → JIRA comments; JIRA comments → SF CaseComments; deduped by ID, 1-hour window |
| **Auto-Close** | Any run | When JIRA status is Done, SF case set to Closed; confirmation comments posted both sides; fires once per pair |
| **Escalation** | Any run | SF records open longer than threshold (default 48h) with JIRA still in To Do/Open/Backlog → flagged, priority bumped to Highest, comments on both sides |

All rules are individually toggleable per configuration.

---

## Installation

### 1. Load in Chrome

1. Open `chrome://extensions`
2. Enable **Developer mode** (toggle, top right)
3. Click **Load unpacked**
4. Select the `sf-jira-extension/` folder
5. The Settings page opens automatically on first install

### 2. Configure in Settings (⚙)

| Field | Where to find it |
|-------|-----------------|
| Anthropic API Key | [console.anthropic.com](https://console.anthropic.com) → API Keys |
| SF Username / Password | Your Salesforce credentials |
| SF Security Token | SF Profile → Reset My Security Token |
| JIRA Base URL | `https://yourcompany.atlassian.net` |
| JIRA Email | Your Atlassian account email |
| JIRA API Token | [id.atlassian.com](https://id.atlassian.com) → Security → API Tokens → Create |
| JIRA Project Key | e.g. `PROJ` (the prefix before issue numbers) |

### 3. Click "Test Connections" → "Save Settings"

The agent runs its first sync cycle within 12 seconds.

---

## Popup tabs

| Tab | Contents |
|-----|----------|
| **Dashboard** | 4 stat cards (pairs, active, escalated, auto-closed) · Agent rules table with live action counts · Claude's last decision summary · last-sync time · error banner |
| **Records** | All SF↔JIRA pairs · search by ID · escalated-only filter · delete (unlink) per record · escalation/auto-close badges |
| **Logs** | Sync history · per-log rule breakdown chips · agent summary per run |
| **AI Chat** | Stream chat directly with Claude about your sync state · persistent history across popup opens · clear button |

---

## File structure

```
sf-jira-extension/
├── manifest.json                  MV3 manifest
│
├── background/
│   └── service-worker.js          Scheduler · message bus · streaming port
│
├── agent/
│   ├── claude-agent.js            Anthropic API: decide() + chatStream()
│   ├── salesforce-client.js       SF REST API v59 (OAuth password flow)
│   ├── jira-client.js             JIRA REST API v3
│   ├── sync-engine.js             Executes agent decisions + pair creation
│   └── storage.js                 chrome.storage.local typed wrapper
│
├── popup/
│   ├── popup.html                 Popup shell (onboarding + 4 tabs)
│   ├── popup.css                  IBM Plex Mono dark theme
│   ├── popup.js                   Popup controller (streaming, auto-refresh)
│   └── options.html               Full settings page
│
├── content/
│   ├── salesforce-detector.js     Injects ⟲ badge on SF record pages
│   └── jira-detector.js           Injects ⟲ badge on JIRA issue pages
│
└── icons/
    ├── icon16.png
    ├── icon32.png
    ├── icon48.png
    └── icon128.png
```

---

## Permissions

| Permission | Purpose |
|-----------|---------|
| `storage` | Persist records, logs, config, chat history |
| `alarms` | Schedule sync every N minutes |
| `notifications` | Escalation and auto-close alerts |
| `tabs` / `scripting` / `activeTab` | Inject ⟲ badge into SF/JIRA pages |
| `https://*.salesforce.com/*` | Salesforce REST API calls |
| `https://*.atlassian.net/*` | JIRA REST API calls |
| `https://api.anthropic.com/*` | Claude API calls |

---

## Environment variables → Settings fields

```
Anthropic API Key       → Settings → Anthropic API Key
SF_LOGIN_URL            → Settings → Salesforce → Login URL
SF_USERNAME             → Settings → Salesforce → Username
SF_PASSWORD             → Settings → Salesforce → Password
SF_SECURITY_TOKEN       → Settings → Salesforce → Security Token
JIRA_BASE_URL           → Settings → JIRA → Base URL
JIRA_EMAIL              → Settings → JIRA → Email
JIRA_API_TOKEN          → Settings → JIRA → API Token
JIRA_PROJECT_KEY        → Settings → JIRA → Project Key
SYNC_INTERVAL_MINUTES   → Settings → Sync Interval
ESCALATION_THRESHOLD_H  → Settings → Agent Rules → Escalation Threshold
```

No `.env` file needed — all config lives in `chrome.storage.local`.
