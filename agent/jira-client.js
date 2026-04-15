// ── JiraClient — Atlassian REST API v3 client ────────────────────────────────

export class JiraClient {
  constructor(config) {
    this.config = config || {};
  }

  get _base() {
    return `${this.config.baseUrl}/rest/api/3`;
  }

  get _headers() {
    const creds = btoa(`${this.config.email}:${this.config.apiToken}`);
    return {
      Authorization:  `Basic ${creds}`,
      'Content-Type': 'application/json',
      Accept:         'application/json',
    };
  }

  async _req(method, path, body) {
    const resp = await fetch(`${this._base}${path}`, {
      method,
      headers: this._headers,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(`JIRA ${method} ${path}: ${err.errorMessages?.[0] || err.message || resp.status}`);
    }

    if (resp.status === 204) return null;
    return resp.json();
  }

  // ── Issues ────────────────────────────────────────────────────────────────
  async getModifiedIssues(projectKey, sinceDate, jqlFilter = '') {
    const since = sinceDate
      ? new Date(sinceDate).toISOString().split('T')[0]
      : new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    let jql = `project = "${projectKey}" AND updated >= "${since}"`;
    if (jqlFilter) jql += ` AND ${jqlFilter}`;
    jql += ' ORDER BY updated DESC';

    const resp = await this._req('GET',
      `/search?jql=${encodeURIComponent(jql)}&maxResults=100&fields=summary,description,status,priority,assignee,labels,comment,created,updated`
    );
    return resp.issues || [];
  }

  async getIssue(issueKey) {
    return this._req('GET',
      `/issue/${issueKey}?fields=summary,description,status,priority,assignee,labels,comment,created,updated`
    );
  }

  async createIssue(projectKey, issueType, data) {
    return this._req('POST', '/issue', {
      fields: {
        project:   { key: projectKey },
        issuetype: { name: issueType || 'Task' },
        summary:   data.summary || 'Synced from Salesforce',
        description: data.description
          ? { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: data.description }] }] }
          : undefined,
        priority: data.priority ? { name: data.priority } : undefined,
        labels: ['salesforce-sync', ...(data.labels || [])],
      },
    });
  }

  async updateIssue(issueKey, fields) {
    const body = {};
    if (fields.summary)     body.summary = fields.summary;
    if (fields.priority)    body.priority = { name: fields.priority };
    if (fields.description) {
      body.description = {
        type: 'doc', version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: fields.description }] }],
      };
    }
    return this._req('PUT', `/issue/${issueKey}`, { fields: body });
  }

  async transitionIssue(issueKey, targetStatus) {
    const { transitions } = await this._req('GET', `/issue/${issueKey}/transitions`);
    const t = (transitions || []).find(
      tr => tr.name.toLowerCase() === targetStatus.toLowerCase()
    );
    if (!t) return false;
    await this._req('POST', `/issue/${issueKey}/transitions`, { transition: { id: t.id } });
    return true;
  }

  async addComment(issueKey, text) {
    return this._req('POST', `/issue/${issueKey}/comment`, {
      body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    });
  }

  async getComments(issueKey, sinceDate) {
    const resp = await this._req('GET', `/issue/${issueKey}/comment?orderBy=created&maxResults=50`);
    const all  = resp.comments || [];
    if (!sinceDate) return all;
    const cut = new Date(sinceDate).getTime();
    return all.filter(c => new Date(c.created).getTime() >= cut);
  }

  async getProjects() {
    return this._req('GET', '/project');
  }

  // ── Connection test ───────────────────────────────────────────────────────
  async testConnection() {
    try {
      const me = await this._req('GET', '/myself');
      return { connected: true, email: me.emailAddress, displayName: me.displayName };
    } catch (err) {
      return { connected: false, error: err.message };
    }
  }
}
