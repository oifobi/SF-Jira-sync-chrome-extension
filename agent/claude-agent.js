// ── ClaudeAgent — Anthropic API client, the brain of the extension ───────────
// Two modes:
//   1. decide(context)            → structured JSON action plan for a sync run
//   2. chat(message, ctx, history) → conversational reply, multi-turn aware

const MODEL   = 'claude-sonnet-4-20250514';
const API_URL = 'https://api.anthropic.com/v1/messages';

// ── System prompts ─────────────────────────────────────────────────────────────
const SYSTEM_SYNC = `You are an intelligent sync agent that keeps Salesforce and JIRA records in sync.
You receive a snapshot of modified records, existing sync pairs, and new comments.
You must return ONLY valid JSON with no markdown fences, no prose — just the raw JSON object.

Response schema (strict):
{
  "actions": [
    {
      "type": "UPDATE_JIRA" | "UPDATE_SF" | "TRANSITION_JIRA" | "CLOSE_SF" |
               "COMMENT_JIRA" | "COMMENT_SF" | "ESCALATE" | "SKIP",
      "sfId":    "<Salesforce record Id>",
      "jiraKey": "<JIRA issue key, e.g. PROJ-42>",
      "reason":  "<one sentence why>",
      "data":    { <key/value fields to apply> },
      "priority": "high" | "medium" | "low"
    }
  ],
  "summary": "<one sentence describing the overall decision>",
  "escalations": [
    { "sfId": "...", "jiraKey": "...", "reason": "...", "ageHours": 0 }
  ]
}

Rules to enforce on every call:
1. STATUS_SYNC     — map SF status → JIRA transition via statusMappings (bidirectional if configured)
2. PRIORITY_SYNC   — SF Critical/Urgent → JIRA Highest; SF High → JIRA High; emit COMMENT_JIRA when bumped to Highest
3. COMMENT_MIRROR  — for each new SF comment not in mirroredSfCommentIds emit COMMENT_JIRA; vice-versa for JIRA→SF
4. AUTO_CLOSE      — if JIRA status name (lowercase) is "done", emit CLOSE_SF for the linked SF record
5. ESCALATION      — if SF record age > escalationThresholdHours AND JIRA status is To Do/Open/Backlog, emit ESCALATE

Constraints:
- Never emit two actions for the same (sfId, type) pair
- SKIP if a pair has autoClosedAt set and JIRA is still Done
- Prefer TRANSITION_JIRA over UPDATE_JIRA for status changes
- Always include sfId AND jiraKey in every action (look them up from syncPairs)
- If syncPairs is empty, only emit CREATE actions (handled by engine separately)`;

const SYSTEM_CHAT = `You are the AI assistant inside the SF↔JIRA SyncAgent Chrome extension.
You have context about the current sync state, record list, and recent logs.
Help the user understand what's happening with their sync, diagnose errors,
and suggest actionable fixes. Be concise — this is a small popup chat window.
Write plain prose. You may use short bullet lists. No markdown headers.
If asked about something you don't know, say so clearly rather than guessing.`;

// ── Helpers ────────────────────────────────────────────────────────────────────
function sanitizeForPrompt(obj, maxLen = 12000) {
  const s = JSON.stringify(obj, null, 2);
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + '\n... [truncated]';
}

export class ClaudeAgent {
  constructor(apiKey) {
    this.apiKey = apiKey;
  }

  // ── Core fetch ────────────────────────────────────────────────────────────
  async _call({ system, messages, maxTokens = 2048 }) {
    if (!this.apiKey) throw new Error('Anthropic API key not configured — open Settings (⚙)');

    const resp = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         this.apiKey,
        'anthropic-version': '2023-06-01',
        // Required for direct browser usage
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages }),
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      const msg = err.error?.message || `HTTP ${resp.status}`;
      throw new Error(`Claude API error: ${msg}`);
    }

    const data = await resp.json();
    return data.content?.[0]?.text?.trim() ?? '';
  }

  // ── Streaming call — yields chunks, used for chat ─────────────────────────
  async *_stream({ system, messages, maxTokens = 1024 }) {
    if (!this.apiKey) throw new Error('Anthropic API key not configured — open Settings (⚙)');

    const resp = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         this.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        stream: true,
        system,
        messages,
      }),
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(`Claude API error: ${err.error?.message || resp.status}`);
    }

    const reader  = resp.body.getReader();
    const decoder = new TextDecoder();
    let   buffer  = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const raw = line.slice(6).trim();
        if (raw === '[DONE]') return;
        try {
          const evt = JSON.parse(raw);
          if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
            yield evt.delta.text;
          }
        } catch {}
      }
    }
  }

  // ── decide() — called each sync run ──────────────────────────────────────
  async decide(context) {
    const prompt = `Sync context — return JSON only:

SF Object Type:    ${context.objectType}
JIRA Project:      ${context.jiraProjectKey}
Sync Direction:    ${context.syncDirection}
Escalation After:  ${context.escalationThresholdHours}h
Status Mappings:   ${JSON.stringify(context.statusMappings)}
Active Rules:      ${JSON.stringify(context.rules)}

Modified SF Records (last window):
${sanitizeForPrompt(context.sfRecords, 4000)}

Modified JIRA Issues (last window):
${sanitizeForPrompt(context.jiraIssues, 4000)}

Existing Sync Pairs:
${sanitizeForPrompt(context.syncPairs, 3000)}

New SF Comments (1h):
${sanitizeForPrompt(context.newSfComments, 1500)}

New JIRA Comments (1h):
${sanitizeForPrompt(context.newJiraComments, 1500)}`;

    const raw = await this._call({
      system:    SYSTEM_SYNC,
      messages:  [{ role: 'user', content: prompt }],
      maxTokens: 4000,
    });

    try {
      const clean = raw
        .replace(/^```(?:json)?\n?/m, '')
        .replace(/\n?```$/m, '')
        .trim();
      return JSON.parse(clean);
    } catch (err) {
      console.error('[ClaudeAgent] Failed to parse decision:', raw.slice(0, 200));
      return { actions: [], summary: `JSON parse error: ${err.message}`, escalations: [] };
    }
  }

  // ── chat() — conversational, multi-turn, streaming ────────────────────────
  // Returns an async generator of text chunks.
  async *chatStream(userMessage, context, history = []) {
    // Build context preamble
    const records    = context.records ?? [];
    const escalated  = records.filter(r => r.escalated).length;
    const autoClosed = records.filter(r => r.autoClosedAt).length;
    const state      = context.state ?? {};

    const contextBlock = `[Sync context]
Pairs tracked:  ${records.length}
Escalated:      ${escalated}
Auto-closed:    ${autoClosed}
Last sync:      ${state.lastSyncEnd ? new Date(state.lastSyncEnd).toLocaleString() : 'never'}
Agent status:   ${state.syncing ? 'syncing' : 'idle'}
Total syncs:    ${state.totalSyncs ?? 0}
Last error:     ${state.lastError ?? 'none'}`;

    // Convert stored history to Anthropic messages format
    // history items: { role: 'user'|'assistant', content: string }
    const historyMessages = history
      .slice(-20)           // cap at last 20 messages
      .map(h => ({ role: h.role, content: h.content }));

    const messages = [
      { role: 'user',      content: contextBlock },
      { role: 'assistant', content: 'Got it — I have your sync context. What would you like to know?' },
      ...historyMessages,
      { role: 'user',      content: userMessage },
    ];

    yield* this._stream({ system: SYSTEM_CHAT, messages, maxTokens: 768 });
  }

  // ── Non-streaming chat wrapper for service worker (can't pass generators) ─
  async chat(userMessage, context, history = []) {
    let full = '';
    for await (const chunk of this.chatStream(userMessage, context, history)) {
      full += chunk;
    }
    return full;
  }
}
