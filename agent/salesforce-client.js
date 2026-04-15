// ── SalesforceClient — REST API client (OAuth password flow) ─────────────────

const SF_API_VERSION = 'v59.0';

export class SalesforceClient {
  constructor(config) {
    this.config = config || {};
    this._token = null;
    this._instanceUrl = null;
  }

  async _auth() {
    if (this._token) return;
    const { loginUrl, username, password, securityToken, clientId, clientSecret } = this.config;

    const params = new URLSearchParams({
      grant_type: 'password',
      username,
      password: password + (securityToken || ''),
      ...(clientId     ? { client_id:     clientId     } : {}),
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    });

    const resp = await fetch(`${loginUrl || 'https://login.salesforce.com'}/services/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    });

    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(`SF auth failed: ${err.error_description || resp.status}`);
    }

    const data = await resp.json();
    this._token       = data.access_token;
    this._instanceUrl = data.instance_url;
  }

  async _req(method, path, body) {
    await this._auth();
    const resp = await fetch(`${this._instanceUrl}/services/data/${SF_API_VERSION}${path}`, {
      method,
      headers: {
        Authorization:  `Bearer ${this._token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    if (resp.status === 401) {
      this._token = null;
      return this._req(method, path, body); // retry once
    }

    if (!resp.ok) {
      const err = await resp.json().catch(() => [{}]);
      const msg = Array.isArray(err) ? err[0]?.message : err.message;
      throw new Error(`SF ${method} ${path}: ${msg || resp.status}`);
    }

    if (resp.status === 204) return null;
    return resp.json();
  }

  // ── Query ─────────────────────────────────────────────────────────────────
  async query(soql) {
    const encoded = encodeURIComponent(soql);
    const result = await this._req('GET', `/query?q=${encoded}`);
    return result.records || [];
  }

  // ── Modified records since date ───────────────────────────────────────────
  async getModifiedRecords(objectType, sinceDate, filter = '') {
    const since = sinceDate
      ? new Date(sinceDate).toISOString()
      : new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const fieldMap = {
      Case:        'Id, CaseNumber, Subject, Description, Status, Priority, AccountId, CreatedDate, LastModifiedDate',
      Opportunity: 'Id, Name, Description, StageName, Amount, CloseDate, CreatedDate, LastModifiedDate',
      Lead:        'Id, FirstName, LastName, Email, Company, Status, Description, CreatedDate, LastModifiedDate',
      Task:        'Id, Subject, Description, Status, Priority, CreatedDate, LastModifiedDate',
    };

    const fields = fieldMap[objectType] || 'Id, Name, CreatedDate, LastModifiedDate';
    const where = filter
      ? `LastModifiedDate >= ${since} AND (${filter})`
      : `LastModifiedDate >= ${since}`;

    return this.query(`SELECT ${fields} FROM ${objectType} WHERE ${where} ORDER BY LastModifiedDate DESC LIMIT 100`);
  }

  // ── CRUD ──────────────────────────────────────────────────────────────────
  async getById(objectType, id) {
    return this._req('GET', `/sobjects/${objectType}/${id}`);
  }

  async update(objectType, id, data) {
    return this._req('PATCH', `/sobjects/${objectType}/${id}`, data);
  }

  async create(objectType, data) {
    return this._req('POST', `/sobjects/${objectType}`, data);
  }

  // ── Case Comments ─────────────────────────────────────────────────────────
  async getCaseComments(caseId, sinceDate) {
    const since = sinceDate
      ? new Date(sinceDate).toISOString()
      : new Date(Date.now() - 60 * 60 * 1000).toISOString();
    return this.query(
      `SELECT Id, CommentBody, CreatorName, CreatedDate, IsPublic
       FROM CaseComment
       WHERE ParentId = '${caseId}' AND CreatedDate >= ${since}
       ORDER BY CreatedDate ASC`
    );
  }

  async addCaseComment(caseId, body) {
    return this._req('POST', '/sobjects/CaseComment', {
      ParentId: caseId, CommentBody: body, IsPublic: true,
    });
  }

  // ── Connection test ───────────────────────────────────────────────────────
  async testConnection() {
    try {
      await this._auth();
      const result = await this._req('GET', '/limits');
      return { connected: true, instanceUrl: this._instanceUrl };
    } catch (err) {
      return { connected: false, error: err.message };
    }
  }
}
