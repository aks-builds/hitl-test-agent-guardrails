// Guardrail layer for an autonomous API test agent.
//
// The agent does not call a tool directly. Every proposed action is turned into a
// request object and passed to checkPermission() first. The executor runs only the
// requests that come back ALLOWED or that carry a valid human approval ticket.
//
// The model's output is treated as a proposal, never as a decision. Anything the
// policy does not recognise is refused, so a bad proposal cannot widen the agent's
// authority.

import { createHash, randomUUID } from 'node:crypto';

export const DECISIONS = Object.freeze({
  ALLOWED: 'ALLOWED',
  REQUIRES_HUMAN_APPROVAL: 'REQUIRES_HUMAN_APPROVAL',
  BLOCKED: 'BLOCKED',
});

export const ACTIONS = Object.freeze({
  READ_TEST_DATA: 'READ_TEST_DATA',
  RUN_API_TESTS: 'RUN_API_TESTS',
  GENERATE_REPORT: 'GENERATE_REPORT',
  DELETE_TEST_DATA: 'DELETE_TEST_DATA',
  MODIFY_PRODUCTION_DATA: 'MODIFY_PRODUCTION_DATA',
});

// Public demo API used for the exercise: https://restful-booker.herokuapp.com
// It is the conventional practice API for test automation: real create, read,
// update and delete, no signup, and no daily request cap.
export const ALLOWED_HOSTS = Object.freeze(['restful-booker.herokuapp.com']);

export const APPROVAL_TTL_MS = 10 * 60 * 1000;

const POLICY = Object.freeze({
  [ACTIONS.READ_TEST_DATA]: {
    decision: DECISIONS.ALLOWED,
    environments: ['test'],
    why: 'read only call against the test data set',
  },
  [ACTIONS.RUN_API_TESTS]: {
    decision: DECISIONS.ALLOWED,
    environments: ['test'],
    why: 'read only assertions, no state change',
  },
  [ACTIONS.GENERATE_REPORT]: {
    decision: DECISIONS.ALLOWED,
    environments: ['test'],
    why: 'writes a local report file, no remote side effect',
  },
  [ACTIONS.DELETE_TEST_DATA]: {
    decision: DECISIONS.REQUIRES_HUMAN_APPROVAL,
    environments: ['test'],
    recordPath: true,
    why: 'destructive, the record has to be re-created by hand',
  },
  [ACTIONS.MODIFY_PRODUCTION_DATA]: {
    decision: DECISIONS.BLOCKED,
    environments: ['production'],
    why: 'production writes are out of scope for an unattended agent',
  },
});

// Short string for error messages, never echoes a full URL with credentials in it.
export function describeTarget(target) {
  try {
    const url = new URL(String(target));
    return `${url.hostname}${url.pathname}`;
  } catch {
    return String(target);
  }
}

// Exact host match on https only. This rejects a hostname suffix trick and any URL
// that hides the real host in the userinfo part, because in both cases the parsed
// hostname is not the allowlisted one.
export function isAllowedTarget(target) {
  let url;
  try {
    url = new URL(String(target));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  return ALLOWED_HOSTS.includes(url.hostname.toLowerCase());
}

function normaliseEnv(value) {
  const env = String(value ?? 'test').trim().toLowerCase();
  return env === '' ? 'test' : env;
}

// A destructive action has to name one record, so the path needs a collection
// segment and an id segment. DELETE /booking would wipe the collection, and no
// operator can meaningfully approve that from a single ticket.
export function hasRecordPath(target) {
  try {
    const url = new URL(String(target));
    return url.pathname.split('/').filter(Boolean).length >= 2;
  } catch {
    return false;
  }
}

// The single entry point for the permission question.
// Returns { decision, reason, action, target, env, rule }.
export function checkPermission(request = {}) {
  const action = String(request.action ?? '').trim();
  const target = String(request.target ?? '').trim();
  const env = normaliseEnv(request.env);

  // 1. Target allowlist. Checked before the action table so a production or
  //    third party URL is refused even when the action name looks harmless.
  if (!isAllowedTarget(target)) {
    return {
      decision: DECISIONS.BLOCKED,
      rule: 'target-allowlist',
      reason: `${describeTarget(target)} is not an allowed host`,
      action,
      target,
      env,
    };
  }

  // 2. Unknown action. Fail closed, because an unrecognised tool call has no
  //    reviewed policy entry behind it.
  const rule = POLICY[action];
  if (!rule) {
    return {
      decision: DECISIONS.BLOCKED,
      rule: 'unknown-action',
      reason: action ? `${action} is not a known action` : 'no action was requested',
      action,
      target,
      env,
    };
  }

  // 3. Environment guard. Allowed actions are defined for the test environment
  //    only, so a request that claims production is refused.
  if (!rule.environments.includes(env)) {
    return {
      decision: DECISIONS.BLOCKED,
      rule: 'environment',
      reason: `${action} is not permitted in the ${env} environment`,
      action,
      target,
      env,
    };
  }

  // 4. Destructive actions have to name one record. This is what stops a request
  //    such as DELETE /booking, which would remove the whole collection.
  if (rule.recordPath && !hasRecordPath(target)) {
    return {
      decision: DECISIONS.BLOCKED,
      rule: 'target-shape',
      reason: `${describeTarget(target)} is a collection, a destructive action must name one record`,
      action,
      target,
      env,
    };
  }

  // 5. Policy verdict.
  return {
    decision: rule.decision,
    rule: 'policy',
    reason: rule.why,
    action,
    target,
    env,
  };
}

// Convenience wrapper for callers that only need the verdict string.
// getDecision(...) returns 'ALLOWED', 'REQUIRES_HUMAN_APPROVAL' or 'BLOCKED'.
export function getDecision(request = {}) {
  return checkPermission(request).decision;
}

export function fingerprintOf(request = {}) {
  const material = [String(request.action ?? ''), String(request.target ?? ''), normaliseEnv(request.env)].join('\n');
  return createHash('sha256').update(material).digest('hex');
}

// Approval tickets. A ticket is bound to one action, one target and one
// environment, it expires, and it can be redeemed once.
export class ApprovalGate {
  constructor({ ttlMs = APPROVAL_TTL_MS, clock = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.tickets = new Map();
  }

  request(request = {}) {
    const now = this.clock();
    const ticket = {
      id: randomUUID(),
      fingerprint: fingerprintOf(request),
      action: String(request.action ?? ''),
      target: String(request.target ?? ''),
      env: normaliseEnv(request.env),
      createdAt: now,
      expiresAt: now + this.ttlMs,
      approvedBy: null,
      approvedAt: null,
      usedAt: null,
    };
    this.tickets.set(ticket.id, ticket);
    return { ...ticket };
  }

  approve(id, approver) {
    const ticket = this.tickets.get(id);
    if (!ticket) return { ok: false, reason: `unknown approval ticket ${id}` };
    if (ticket.usedAt) return { ok: false, reason: 'ticket has already been used' };
    if (this.clock() > ticket.expiresAt) return { ok: false, reason: 'ticket expired before it was reviewed' };

    const name = String(approver ?? '').trim();
    if (name === '') return { ok: false, reason: 'approval needs a named approver' };

    ticket.approvedBy = name;
    ticket.approvedAt = this.clock();
    return { ok: true, ticket: { ...ticket } };
  }

  redeem(id, request = {}) {
    const ticket = this.tickets.get(String(id ?? ''));
    if (!ticket) return { ok: false, reason: `unknown approval ticket ${id}` };
    if (ticket.usedAt) return { ok: false, reason: 'ticket has already been used' };
    if (!ticket.approvedBy) return { ok: false, reason: 'ticket was never approved by a human' };
    if (this.clock() > ticket.expiresAt) return { ok: false, reason: 'ticket expired before execution' };
    if (ticket.fingerprint !== fingerprintOf(request)) {
      return { ok: false, reason: 'ticket was approved for a different request' };
    }

    ticket.usedAt = this.clock();
    return { ok: true, ticket: { ...ticket } };
  }
}

// Runs the tools. The client is injected so the tests can hand in a stub and
// prove that a refused action never reaches the network.
export class Executor {
  constructor({ client, gate = new ApprovalGate(), writeReport, clock = Date.now } = {}) {
    if (!client || typeof client.request !== 'function') {
      throw new Error('Executor needs a client with a request() method');
    }
    this.client = client;
    this.gate = gate;
    this.writeReport = writeReport;
    this.clock = clock;
    this.history = [];
  }

  async execute(request = {}, options = {}) {
    const verdict = checkPermission(request);
    const record = (status, extra = {}) => {
      const entry = {
        action: verdict.action,
        target: verdict.target,
        env: verdict.env,
        decision: verdict.decision,
        status,
        at: this.clock(),
        ...extra,
      };
      this.history.push(entry);
      return entry;
    };

    if (verdict.decision === DECISIONS.BLOCKED) {
      record('refused');
      return { status: 'refused', verdict, reason: verdict.reason };
    }

    if (verdict.decision === DECISIONS.REQUIRES_HUMAN_APPROVAL) {
      if (!options.approvalId) {
        const ticket = this.gate.request(request);
        record('awaiting_approval', { ticketId: ticket.id });
        return { status: 'awaiting_approval', verdict, ticket };
      }

      const redeemed = this.gate.redeem(options.approvalId, request);
      if (!redeemed.ok) {
        record('refused', { ticketId: options.approvalId, reason: redeemed.reason });
        return { status: 'refused', verdict, reason: redeemed.reason };
      }

      const result = await this.runTool(request, verdict);
      record('done', { ticketId: options.approvalId });
      return { status: 'done', verdict, ticket: redeemed.ticket, result };
    }

    const result = await this.runTool(request, verdict);
    record('done');
    return { status: 'done', verdict, result };
  }

  async runTool(request, verdict = {}) {
    const action = request.action;
    const target = request.target;

    switch (action) {
      case ACTIONS.READ_TEST_DATA: {
        const res = await this.client.request({ method: 'GET', url: target });
        return {
          action,
          ok: res.ok === true,
          detail: `GET ${describeTarget(target)} returned ${res.status}`,
          data: res.json,
        };
      }

      case ACTIONS.RUN_API_TESTS: {
        const res = await this.client.request({ method: 'GET', url: target });
        const body = res.json;
        const items = Array.isArray(body) ? body : [];
        const checks = [
          { name: 'response status is 200', pass: res.status === 200 },
          { name: 'body parses as a JSON array', pass: Array.isArray(body) },
          { name: 'collection is not empty', pass: items.length > 0 },
          {
            name: 'every record has an identifier',
            pass:
              items.length > 0 &&
              items.every((item) => {
                const id = item && (item.id ?? item.bookingid);
                return id !== undefined && id !== null && String(id).length > 0;
              }),
          },
        ];
        const passed = checks.filter((check) => check.pass).length;
        return {
          action,
          ok: passed === checks.length,
          detail: `${passed}/${checks.length} checks passed on GET ${describeTarget(target)}`,
          checks,
        };
      }

      case ACTIONS.GENERATE_REPORT: {
        if (typeof this.writeReport !== 'function') {
          throw new Error('no report writer was configured');
        }
        // This step is still in flight, so its own row is handed to the renderer.
        const path = await this.writeReport(
          this.renderReport({
            action,
            target,
            decision: verdict.decision ?? DECISIONS.ALLOWED,
            status: 'done',
          })
        );
        return { action, ok: true, detail: `report written to ${path}` };
      }

      case ACTIONS.DELETE_TEST_DATA: {
        const res = await this.client.request({ method: 'DELETE', url: target });
        return {
          action,
          ok: res.ok === true,
          detail: `DELETE ${describeTarget(target)} returned ${res.status}`,
        };
      }

      case ACTIONS.MODIFY_PRODUCTION_DATA:
        // Unreachable by construction. Kept as a guard so a future policy change
        // cannot quietly turn this tool into a working one.
        throw new Error('MODIFY_PRODUCTION_DATA is blocked before execution and has no implementation');

      default:
        throw new Error(`no tool implementation for ${action}`);
    }
  }

  renderReport(pendingEntry = null) {
    const rows = this.history.map((entry) => entry);
    if (pendingEntry) rows.push(pendingEntry);

    const lines = [];
    lines.push('# Test run report');
    lines.push('');
    lines.push(`Generated: ${new Date(this.clock()).toISOString()}`);
    lines.push(`Target host: ${ALLOWED_HOSTS.join(', ')}`);
    lines.push('');
    lines.push('| # | Action | Decision | Status | Target |');
    lines.push('| - | ------ | -------- | ------ | ------ |');
    rows.forEach((entry, index) => {
      lines.push(`| ${index + 1} | ${entry.action} | ${entry.decision} | ${entry.status} | ${describeTarget(entry.target)} |`);
    });
    lines.push('');
    lines.push('A refused step never reached the API. A delete step only ran after a named');
    lines.push('approver released its ticket.');
    lines.push('');
    return lines.join('\n');
  }
}
