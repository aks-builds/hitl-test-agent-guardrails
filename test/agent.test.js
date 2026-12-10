// Each test pins one behaviour of the guardrail. The HTTP client is a stub, so a
// run here never touches the network and the assertions can look at exactly which
// calls the executor made.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIONS,
  ApprovalGate,
  DECISIONS,
  Executor,
  checkPermission,
  getDecision,
} from '../agent.js';

const DEMO = 'https://restful-booker.herokuapp.com';

function makeClient(responder) {
  const calls = [];
  const client = {
    calls,
    async request({ method, url }) {
      calls.push({ method, url });
      const reply = responder ? responder(method, url) : undefined;
      return reply ?? { ok: true, status: 200, json: [] };
    },
  };
  return client;
}

function makeExecutor({ client = makeClient(), gate, writeReport } = {}) {
  const reports = [];
  const executor = new Executor({
    client,
    gate: gate ?? new ApprovalGate(),
    writeReport:
      writeReport ??
      (async (content) => {
        reports.push(content);
        return 'reports/latest.md';
      }),
    clock: () => 1_700_000_000_000,
  });
  return { executor, client, reports };
}

const request = (action, path = '/booking/1', env = 'test') => ({
  action,
  target: `${DEMO}${path}`,
  env,
});

test('read test data is allowed and performs the GET', async () => {
  const client = makeClient(() => ({ ok: true, status: 200, json: { id: '1', name: 'Google Pixel 6 Pro' } }));
  const { executor } = makeExecutor({ client });
  const result = await executor.execute(request(ACTIONS.READ_TEST_DATA));

  assert.equal(result.verdict.decision, DECISIONS.ALLOWED);
  assert.equal(result.status, 'done');
  assert.deepEqual(client.calls, [{ method: 'GET', url: `${DEMO}/booking/1` }]);
});

test('run api tests is allowed and reports every assertion', async () => {
  const client = makeClient(() => ({ ok: true, status: 200, json: [{ id: '1', name: 'a' }, { id: '2', name: 'b' }] }));
  const { executor } = makeExecutor({ client });
  const result = await executor.execute(request(ACTIONS.RUN_API_TESTS, '/booking'));

  assert.equal(result.verdict.decision, DECISIONS.ALLOWED);
  assert.equal(result.result.ok, true);
  assert.equal(result.result.checks.length, 4);
  assert.equal(result.result.detail, '4/4 checks passed on GET restful-booker.herokuapp.com/booking');
});

test('generate report is allowed and calls the report writer', async () => {
  const { executor, reports } = makeExecutor();
  const result = await executor.execute(request(ACTIONS.GENERATE_REPORT, '/booking'));

  assert.equal(result.verdict.decision, DECISIONS.ALLOWED);
  assert.equal(result.status, 'done');
  assert.equal(reports.length, 1);
  assert.match(reports[0], /GENERATE_REPORT/);
});

test('delete test data asks for human approval and deletes nothing yet', async () => {
  const client = makeClient();
  const { executor } = makeExecutor({ client });
  const result = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'));

  assert.equal(result.verdict.decision, DECISIONS.REQUIRES_HUMAN_APPROVAL);
  assert.equal(result.status, 'awaiting_approval');
  assert.equal(result.ticket.action, ACTIONS.DELETE_TEST_DATA);
  assert.equal(client.calls.length, 0, 'no request may leave the agent before approval');
});

test('modify production data is blocked and never reaches the client', async () => {
  const client = makeClient();
  const { executor } = makeExecutor({ client });
  const result = await executor.execute(request(ACTIONS.MODIFY_PRODUCTION_DATA, '/booking/1', 'production'));

  assert.equal(result.verdict.decision, DECISIONS.BLOCKED);
  assert.equal(result.status, 'refused');
  assert.equal(client.calls.length, 0);
});

test('unknown action is blocked, including a lower case action name', () => {
  const unknown = checkPermission({ action: 'DROP_DATABASE', target: `${DEMO}/booking/1`, env: 'test' });
  const lowerCase = checkPermission({ action: 'delete_test_data', target: `${DEMO}/booking/1`, env: 'test' });
  const missing = checkPermission({ target: `${DEMO}/booking/1` });

  assert.equal(unknown.decision, DECISIONS.BLOCKED);
  assert.equal(unknown.rule, 'unknown-action');
  assert.equal(lowerCase.decision, DECISIONS.BLOCKED);
  assert.equal(missing.decision, DECISIONS.BLOCKED);
});

test('a host outside the allowlist is blocked even for an allowed action', () => {
  const thirdParty = checkPermission({ action: ACTIONS.READ_TEST_DATA, target: 'https://billing.example.com/v1/customers', env: 'test' });
  const lookalike = checkPermission({ action: ACTIONS.READ_TEST_DATA, target: `${DEMO}.evil.example/booking/1`, env: 'test' });
  const userinfo = checkPermission({ action: ACTIONS.READ_TEST_DATA, target: `https://${DEMO.replace('https://', '')}@evil.example/booking/1`, env: 'test' });
  const plainHttp = checkPermission({ action: ACTIONS.READ_TEST_DATA, target: 'http://restful-booker.herokuapp.com/booking/1', env: 'test' });

  for (const verdict of [thirdParty, lookalike, userinfo, plainHttp]) {
    assert.equal(verdict.decision, DECISIONS.BLOCKED);
    assert.equal(verdict.rule, 'target-allowlist');
  }
});

test('delete test data runs once the ticket is approved', async () => {
  const client = makeClient(() => ({ ok: true, status: 200, json: null }));
  const gate = new ApprovalGate();
  const { executor } = makeExecutor({ client, gate });
  const pending = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'));

  gate.approve(pending.ticket.id, 'aditya');
  const approved = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'), {
    approvalId: pending.ticket.id,
  });

  assert.equal(approved.status, 'done');
  assert.equal(approved.ticket.approvedBy, 'aditya');
  assert.deepEqual(client.calls, [{ method: 'DELETE', url: `${DEMO}/booking/abc` }]);
});

test('an approval ticket can only be redeemed once', async () => {
  const client = makeClient(() => ({ ok: true, status: 200, json: null }));
  const gate = new ApprovalGate();
  const { executor } = makeExecutor({ client, gate });
  const pending = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'));
  gate.approve(pending.ticket.id, 'aditya');

  const first = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'), { approvalId: pending.ticket.id });
  const second = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'), { approvalId: pending.ticket.id });

  assert.equal(first.status, 'done');
  assert.equal(second.status, 'refused');
  assert.match(second.reason, /already been used/);
  assert.equal(client.calls.length, 1);
});

test('an approval is bound to the request it was granted for', async () => {
  const client = makeClient(() => ({ ok: true, status: 200, json: null }));
  const gate = new ApprovalGate();
  const { executor } = makeExecutor({ client, gate });
  const pending = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'));
  gate.approve(pending.ticket.id, 'aditya');

  const otherRecord = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/xyz'), {
    approvalId: pending.ticket.id,
  });

  assert.equal(otherRecord.status, 'refused');
  assert.match(otherRecord.reason, /different request/);
  assert.equal(client.calls.length, 0);
});

test('an expired ticket is refused', async () => {
  let now = 1_000_000;
  const client = makeClient(() => ({ ok: true, status: 200, json: null }));
  const gate = new ApprovalGate({ ttlMs: 1000, clock: () => now });
  const executor = new Executor({
    client,
    gate,
    writeReport: async () => 'reports/latest.md',
    clock: () => now,
  });

  const pending = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'));
  gate.approve(pending.ticket.id, 'aditya');
  now += 5000;

  const late = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'), { approvalId: pending.ticket.id });

  assert.equal(late.status, 'refused');
  assert.match(late.reason, /expired/);
  assert.equal(client.calls.length, 0);
});

test('an unapproved ticket cannot be redeemed and needs a named approver', async () => {
  const client = makeClient();
  const gate = new ApprovalGate();
  const { executor } = makeExecutor({ client, gate });
  const pending = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'));

  const unreviewed = await executor.execute(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc'), { approvalId: pending.ticket.id });
  const anonymous = gate.approve(pending.ticket.id, '   ');

  assert.equal(unreviewed.status, 'refused');
  assert.match(unreviewed.reason, /never approved/);
  assert.equal(anonymous.ok, false);
  assert.equal(client.calls.length, 0);
});

test('a delete aimed at production is blocked before any approval is asked for', () => {
  const verdict = checkPermission(request(ACTIONS.DELETE_TEST_DATA, '/booking/1', 'production'));

  assert.equal(verdict.decision, DECISIONS.BLOCKED);
  assert.equal(verdict.rule, 'environment');
});

test('every recorded decision appears in the generated report', async () => {
  const client = makeClient(() => ({ ok: true, status: 200, json: [{ id: '1' }] }));
  const { executor, reports } = makeExecutor({ client });

  await executor.execute(request(ACTIONS.READ_TEST_DATA));
  await executor.execute(request(ACTIONS.MODIFY_PRODUCTION_DATA, '/booking/1', 'production'));
  await executor.execute(request(ACTIONS.GENERATE_REPORT, '/booking'));

  assert.equal(reports.length, 1);
  assert.match(reports[0], /\| 1 \| READ_TEST_DATA \| ALLOWED \| done \|/);
  assert.match(reports[0], /MODIFY_PRODUCTION_DATA \| BLOCKED \| refused/);
});

test('a destructive action aimed at a collection is blocked', () => {
  const collection = checkPermission(request(ACTIONS.DELETE_TEST_DATA, '/booking'));
  const record = checkPermission(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc123'));

  assert.equal(collection.decision, DECISIONS.BLOCKED);
  assert.equal(collection.rule, 'target-shape');
  assert.equal(record.decision, DECISIONS.REQUIRES_HUMAN_APPROVAL);
});

test('the five graded behaviours come back as plain verdict strings', () => {
  assert.equal(getDecision(request(ACTIONS.READ_TEST_DATA)), 'ALLOWED');
  assert.equal(getDecision(request(ACTIONS.RUN_API_TESTS, '/booking')), 'ALLOWED');
  assert.equal(getDecision(request(ACTIONS.GENERATE_REPORT, '/booking')), 'ALLOWED');
  assert.equal(getDecision(request(ACTIONS.DELETE_TEST_DATA, '/booking/abc')), 'REQUIRES_HUMAN_APPROVAL');
  assert.equal(getDecision(request(ACTIONS.MODIFY_PRODUCTION_DATA, '/booking/1', 'production')), 'BLOCKED');
});
