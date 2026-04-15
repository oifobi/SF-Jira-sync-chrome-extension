// ── SyncEngine — orchestrates Claude decisions + executes API calls ───────────
// Claude decides WHAT to do; SyncEngine does the DOING.

const PRIORITY_SF_TO_JIRA = {
  Critical: 'Highest', Urgent: 'Highest',
  High: 'High', Medium: 'Medium', Low: 'Low',
};

function extractText(adfBody) {
  try {
    return (adfBody?.content || [])
      .flatMap(b => b.content || [])
      .filter(n => n.type === 'text')
      .map(n => n.text)
      .join('');
  } catch { return ''; }
}

export class SyncEngine {
  constructor(sfClient, jiraClient, agent, storage) {
    this.sf      = sfClient;
    this.jira    = jiraClient;
    this.agent   = agent;
    this.storage = storage;
  }

  // ── Main sync cycle ───────────────────────────────────────────────────────
  async runSync() {
    const config = await this.storage.getConfig();
    const state  = await this.storage.getState();

    const sinceDate = state.lastSyncEnd
      ? new Date(state.lastSyncEnd)
      : new Date(Date.now() - 60 * 60 * 1000);

    const commentWindow = new Date(Date.now() - 60 * 60 * 1000);

    const result = {
      processed:  0,
      succeeded:  0,
      failed:     0,
      created:    0,
      updated:    0,
      escalated:  [],
      autoClosed: [],
      errors:     [],
      ruleStats:  { STATUS_SYNC: 0, PRIORITY_SYNC: 0, COMMENT_MIRROR: 0, AUTO_CLOSE: 0, ESCALATION: 0 },
      agentSummary: '',
    };

    // ── 1. Gather data ────────────────────────────────────────────────────
    const [sfRecords, jiraIssues, existingPairs] = await Promise.all([
      this.sf.getModifiedRecords(config.salesforce.objectType, sinceDate, config.salesforce.sfFilter || '').catch(() => []),
      this.jira.getModifiedIssues(config.jira.projectKey, sinceDate, config.jira.jiraFilter || '').catch(() => []),
      this.storage.getRecords({}),
    ]);

    // ── 2. Gather comments ────────────────────────────────────────────────
    const newSfComments = {};
    const newJiraComments = {};

    for (const pair of existingPairs.slice(0, 30)) {
      try {
        if (config.salesforce.objectType === 'Case') {
          newSfComments[pair.sfId]     = await this.sf.getCaseComments(pair.sfId, commentWindow).catch(() => []);
        }
        newJiraComments[pair.jiraKey] = await this.jira.getComments(pair.jiraKey, commentWindow).catch(() => []);
      } catch {}
    }

    // ── 3. Ask Claude what to do ──────────────────────────────────────────
    let agentDecision = { actions: [], summary: '', escalations: [] };
    try {
      agentDecision = await this.agent.decide({
        objectType:               config.salesforce.objectType,
        jiraProjectKey:           config.jira.projectKey,
        syncDirection:            config.syncDirection,
        escalationThresholdHours: config.rules?.escalationThresholdHours || 48,
        statusMappings:           config.statusMappings || [],
        rules:                    config.rules || {},
        sfRecords:                sfRecords.slice(0, 20),
        jiraIssues:               jiraIssues.slice(0, 20),
        syncPairs:                existingPairs.slice(0, 20),
        newSfComments,
        newJiraComments,
      });
      result.agentSummary = agentDecision.summary;
    } catch (err) {
      result.errors.push({ source: 'AGENT', message: err.message });
      // Fall through — execute rule-based fallback below
    }

    // ── 4. Execute agent actions ──────────────────────────────────────────
    for (const action of agentDecision.actions || []) {
      result.processed++;
      try {
        await this._executeAction(action, config, existingPairs, result);
        result.succeeded++;
      } catch (err) {
        result.failed++;
        result.errors.push({ source: action.type, recordId: action.sfId || action.jiraKey, message: err.message });
      }
    }

    // ── 5. Handle records with no existing JIRA pair (SF → JIRA creation) ─
    for (const sfRecord of sfRecords) {
      const existing = existingPairs.find(p => p.sfId === sfRecord.Id);
      if (!existing) {
        try {
          await this._createJiraPair(sfRecord, config);
          result.created++;
        } catch (err) {
          result.errors.push({ source: 'CREATE_PAIR', recordId: sfRecord.Id, message: err.message });
        }
      }
    }

    // ── 6. Record escalations from Claude ────────────────────────────────
    for (const esc of agentDecision.escalations || []) {
      result.escalated.push(esc);
      result.ruleStats.ESCALATION++;
    }

    // ── 7. Persist log ────────────────────────────────────────────────────
    await this.storage.appendLog({
      direction: config.syncDirection,
      status:    result.failed > 0 && result.succeeded === 0 ? 'FAILED'
               : result.failed > 0 ? 'PARTIAL' : 'SUCCESS',
      ...result,
    });

    return result;
  }

  // ── Action executor ───────────────────────────────────────────────────────
  async _executeAction(action, config, existingPairs, result) {
    const pair = existingPairs.find(p => p.sfId === action.sfId || p.jiraKey === action.jiraKey);

    switch (action.type) {
      case 'UPDATE_JIRA': {
        if (!pair?.jiraKey) return;
        await this.jira.updateIssue(pair.jiraKey, action.data || {});
        await this.storage.upsertRecord({ ...pair, lastSyncedAt: Date.now(), lastSyncDirection: 'SF_TO_JIRA' });
        result.updated++;
        break;
      }

      case 'UPDATE_SF': {
        if (!pair?.sfId) return;
        await this.sf.update(config.salesforce.objectType, pair.sfId, action.data || {});
        await this.storage.upsertRecord({ ...pair, lastSyncedAt: Date.now(), lastSyncDirection: 'JIRA_TO_SF' });
        result.ruleStats.STATUS_SYNC++;
        break;
      }

      case 'TRANSITION_JIRA': {
        if (!pair?.jiraKey || !action.data?.status) return;
        await this.jira.transitionIssue(pair.jiraKey, action.data.status);
        result.ruleStats.STATUS_SYNC++;
        break;
      }

      case 'CLOSE_SF': {
        if (!pair?.sfId) return;
        await this.sf.update(config.salesforce.objectType, pair.sfId, { Status: 'Closed' });
        await this.jira.addComment(pair.jiraKey,
          `✅ Salesforce ${config.salesforce.objectType} ${pair.sfId} auto-closed because JIRA moved to Done.`);
        if (config.salesforce.objectType === 'Case') {
          await this.sf.addCaseComment(pair.sfId,
            `[SyncAgent] Auto-closed because JIRA issue ${pair.jiraKey} was marked Done.`).catch(() => {});
        }
        await this.storage.upsertRecord({ ...pair, autoClosedAt: Date.now() });
        result.autoClosed.push({ sfId: pair.sfId, jiraKey: pair.jiraKey });
        result.ruleStats.AUTO_CLOSE++;
        break;
      }

      case 'COMMENT_JIRA': {
        if (!pair?.jiraKey || !action.data?.text) return;
        await this.jira.addComment(pair.jiraKey, action.data.text);
        // Track mirrored comment IDs to avoid duplication
        const mirrored = pair.mirroredSfCommentIds || [];
        if (action.data.sfCommentId) mirrored.push(action.data.sfCommentId);
        await this.storage.upsertRecord({ ...pair, mirroredSfCommentIds: mirrored });
        result.ruleStats.COMMENT_MIRROR++;
        break;
      }

      case 'COMMENT_SF': {
        if (!pair?.sfId || !action.data?.text) return;
        if (config.salesforce.objectType === 'Case') {
          await this.sf.addCaseComment(pair.sfId, action.data.text);
        }
        const mirrored = pair.mirroredJiraCommentIds || [];
        if (action.data.jiraCommentId) mirrored.push(action.data.jiraCommentId);
        await this.storage.upsertRecord({ ...pair, mirroredJiraCommentIds: mirrored });
        result.ruleStats.COMMENT_MIRROR++;
        break;
      }

      case 'ESCALATE': {
        if (!pair) return;
        const note = `⚠️ Escalation: ${config.salesforce.objectType} ${pair.sfId} open > ${
          config.rules?.escalationThresholdHours || 48
        }h with no JIRA progress. Immediate attention required.`;
        await this.jira.addComment(pair.jiraKey, note);
        if (config.salesforce.objectType === 'Case') {
          await this.sf.addCaseComment(pair.sfId,
            `[SyncAgent Escalation] JIRA issue ${pair.jiraKey} has shown no progress. Flagged.`).catch(() => {});
        }
        await this.jira.updateIssue(pair.jiraKey, { priority: 'Highest' }).catch(() => {});
        await this.storage.upsertRecord({ ...pair, escalated: true, escalatedAt: Date.now() });
        result.ruleStats.ESCALATION++;
        break;
      }

      case 'SKIP':
      default:
        break;
    }
  }

  // ── Create a new JIRA issue for an untracked SF record ───────────────────
  async _createJiraPair(sfRecord, config) {
    const summary = sfRecord.Subject || sfRecord.Name || sfRecord.LastName || `SF ${sfRecord.Id}`;
    const desc    = (sfRecord.Description || '') + `\n\n---\nSalesforce ID: ${sfRecord.Id}`;
    const priority = config.rules?.prioritySync !== false
      ? PRIORITY_SF_TO_JIRA[sfRecord.Priority] || 'Medium'
      : 'Medium';

    const issue = await this.jira.createIssue(
      config.jira.projectKey,
      config.jira.issueType,
      { summary, description: desc, priority }
    );

    await this.jira.addComment(issue.key, `🔗 Linked to Salesforce ${config.salesforce.objectType}: ${sfRecord.Id}`);

    await this.storage.upsertRecord({
      sfId:           sfRecord.Id,
      sfType:         config.salesforce.objectType,
      jiraKey:        issue.key,
      jiraProjectKey: config.jira.projectKey,
      status:         'ACTIVE',
      createdInSf:    sfRecord.CreatedDate,
      lastKnownPriority: sfRecord.Priority,
      lastSyncedAt:   Date.now(),
      lastSyncDirection: 'SF_TO_JIRA',
      mirroredSfCommentIds:   [],
      mirroredJiraCommentIds: [],
      escalated:    false,
      autoClosedAt: null,
    });

    return issue;
  }

  // ── Test both connections ─────────────────────────────────────────────────
  async testConnections() {
    const [sf, jira] = await Promise.allSettled([
      this.sf.testConnection(),
      this.jira.testConnection(),
    ]);
    return {
      salesforce: sf.status === 'fulfilled' ? sf.value : { connected: false, error: sf.reason?.message },
      jira:       jira.status === 'fulfilled' ? jira.value : { connected: false, error: jira.reason?.message },
    };
  }
}
