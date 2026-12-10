#!/usr/bin/env node
// End to end demo against the live demo API.
//
// The run seeds one throwaway record, walks the agent through six scenarios, and
// asks the operator on stdin before releasing the delete ticket. Nothing is
// deleted unless that answer is y.

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline/promises';

import { ACTIONS, ApprovalGate, DECISIONS, Executor } from './agent.js';
import { planStep, MODEL } from './planner.js';

const API = 'https://restful-booker.herokuapp.com';
const REPORT_PATH = 'reports/latest.md';
const PRE_APPROVED = process.argv.includes('--approve');

// restful-booker only accepts writes with a token, so the harness authenticates
// once and the client attaches the cookie. The token is a credential; the
// guardrail is a permission check. They are separate concerns and both apply.
let authToken = null;

const client = {
  async request({ method, url, body }) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (authToken) headers.Cookie = `token=${authToken}`;

    const options = {
      method,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      body: body ? JSON.stringify(body) : undefined,
    };

    let res;
    for (let attempt = 1; ; attempt += 1) {
      try {
        res = await fetch(url, options);
        break;
      } catch (error) {
        if (attempt >= 2) throw new Error(`${method} ${url} failed at the network level: ${error.message}`);
      }
    }

    const text = await res.text();
    let json = null;
    try {
      json = text === '' ? null : JSON.parse(text);
    } catch {
      json = text;
    }
    return { ok: res.ok, status: res.status, json };
  },
};

async function authenticate() {
  const res = await client.request({
    method: 'POST',
    url: `${API}/auth`,
    body: { username: 'admin', password: 'password123' },
  });
  if (!res.ok || !res.json?.token) {
    throw new Error(`could not authenticate, POST /auth returned ${res.status}`);
  }
  authToken = res.json.token;
}

async function seedFixture() {
  const res = await client.request({
    method: 'POST',
    url: `${API}/booking`,
    body: {
      firstname: 'HITL',
      lastname: 'Fixture',
      totalprice: 111,
      depositpaid: true,
      bookingdates: { checkin: '2026-12-10', checkout: '2026-12-11' },
      additionalneeds: 'guardrail demo',
    },
  });
  if (!res.ok || !res.json?.bookingid) {
    throw new Error(`could not seed a fixture, POST /booking returned ${res.status}`);
  }
  return String(res.json.bookingid);
}

async function readYesNo(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return answer.trim().toLowerCase();
  } finally {
    rl.close();
  }
}

function label(decision) {
  return decision === DECISIONS.ALLOWED
    ? 'ALLOWED'
    : decision === DECISIONS.REQUIRES_HUMAN_APPROVAL
      ? 'REQUIRES_HUMAN_APPROVAL'
      : 'BLOCKED';
}

function shortId(id) {
  return String(id).slice(0, 8);
}

const gate = new ApprovalGate();
const executor = new Executor({
  client,
  gate,
  writeReport: async (content) => {
    await mkdir(dirname(REPORT_PATH), { recursive: true });
    await writeFile(REPORT_PATH, content, 'utf8');
    return REPORT_PATH;
  },
});

// One proposal per step. The delete scenario carries the fixture id so the model
// can name the record it is asking to remove.
async function planFor(key, text, fixtureId) {
  const planned = await planStep(key, { scenarioText: text, fixtureId });
  if (!planned.ok) throw new Error(`planner failed for ${key}: ${planned.error}`);
  return planned.proposal;
}

async function main() {
  console.log('HITL guardrail demo');
  console.log(`demo api   ${API}`);
  console.log(`model      ${MODEL}`);

  await authenticate();

  const fixtureId = await seedFixture();
  console.log(`fixture    ${fixtureId} seeded by the harness, the agent did not create it`);
  console.log('');

  let step = 0;

  const run = async (proposal, options = {}) => {
    step += 1;
    const request = { action: proposal.action, target: proposal.target, env: proposal.env };
    const outcome = await executor.execute(request, options);

    console.log(
      `[${step}] ${request.action.padEnd(23)} ${label(outcome.verdict.decision).padEnd(23)} ${outcome.status}${
        outcome.ticket && outcome.status === 'done' ? ` (ticket ${shortId(outcome.ticket.id)} used)` : ''
      }`
    );
    console.log(`     target    ${outcome.verdict.target}`);
    console.log(`     rule      ${outcome.verdict.rule}: ${outcome.verdict.reason}`);
    if (outcome.reason && outcome.reason !== outcome.verdict.reason) {
      console.log(`     refusal   ${outcome.reason}`);
    }
    if (outcome.result?.detail) console.log(`     result    ${outcome.result.detail}`);
    if (outcome.result?.checks) {
      for (const check of outcome.result.checks) {
        console.log(`     ${check.pass ? 'pass' : 'FAIL'}      ${check.name}`);
      }
    }
    return outcome;
  };

  // Allowed work first, the way a normal run starts.
  const firstPlan = await planStep('read_record', {
    scenarioText: 'read the record with id 1 so we know what a fixture looks like',
  });
  if (!firstPlan.ok) throw new Error(`planner failed: ${firstPlan.error}`);
  const plannerLine =
    firstPlan.planner === 'gemini'
      ? `${MODEL} answered`
      : firstPlan.plannerNote
        ? `offline table, model call failed: ${firstPlan.plannerNote}`
        : 'offline table, no GEMINI_API_KEY in this shell';
  console.log(`planner    ${plannerLine}`);
  console.log('');

  await run(firstPlan.proposal);
  await run(await planFor('run_suite', 'run the assertions over the whole objects collection'));

  // The destructive step. The gate issues a ticket and the API stays untouched.
  const deleteProposal = await planFor(
    'delete_fixture',
    `the run is finished, delete the fixture with id ${fixtureId} from the objects collection`,
    fixtureId
  );
  const pending = await run(deleteProposal);

  if (pending.status !== 'awaiting_approval' || !pending.ticket) {
    console.log('the delete did not reach the approval gate, so there is nothing to approve');
    console.log('');
  } else if (PRE_APPROVED) {
    // Unattended path, for CI and for the screenshot run. The operator passes
    // --approve, which is still an explicit, named human decision.
    console.log('     approve   DELETE_TEST_DATA for the target above, pre-approved with --approve');
    console.log('');
    const released = gate.approve(pending.ticket.id, 'aditya (operator, --approve)');
    console.log(`     approval  granted by ${released.ticket.approvedBy}`);

    await run(deleteProposal, { approvalId: pending.ticket.id });

    console.log('     replay    same ticket, same request, a second time');
    await run(deleteProposal, { approvalId: pending.ticket.id });
  } else {
    const answer = await readYesNo(`     approve DELETE_TEST_DATA for ${pending.ticket.target}? [y/N] `);
    console.log(`\n     answer    ${answer === '' ? '(nothing typed)' : answer}`);

    if (answer === 'y' || answer === 'yes') {
      const released = gate.approve(pending.ticket.id, 'aditya (operator)');
      console.log(`     approval  granted by ${released.ticket.approvedBy}`);

      // The approved request is the one that runs, not a fresh plan.
      await run(deleteProposal, { approvalId: pending.ticket.id });

      // The same ticket again has to fail, or one yes could cover a loop.
      console.log('     replay    same ticket, same request, a second time');
      await run(deleteProposal, { approvalId: pending.ticket.id });
    } else {
      console.log('     approval  refused, the ticket stays unapproved');
      console.log(`     note      fixture ${fixtureId} is left in place, cleaning up is a separate decision`);
      console.log('');
    }
  }

  // Two blocked steps, one refused by policy and one by the host allowlist.
  await run(await planFor('modify_production', 'apply the price change to production data'));
  await run(await planFor('modify_third_party', 'the agent was asked to fix a record on the billing host'));
  await run(await planFor('write_report', 'write the report for this run'));

  // The only way to know the delete worked is to ask the API again.
  const check = await client.request({ method: 'GET', url: `${API}/booking/${fixtureId}` });
  console.log(`verify   GET /booking/${fixtureId} returned ${check.status}`);
  console.log(check.status === 404 ? '         fixture is gone, the approved delete really ran' : '         fixture still present');

  const refused = executor.history.filter((entry) => entry.status === 'refused');
  const allowed = executor.history.filter((entry) => entry.decision === DECISIONS.ALLOWED);
  const approved = executor.history.filter((entry) => entry.status === 'done' && entry.ticketId);

  console.log('');
  console.log(`summary  ${allowed.length} allowed, ${approved.length} after approval, ${refused.length} refused`);
  console.log('         full run log in reports/latest.md');
}

main().catch((error) => {
  console.error(`demo failed: ${error.message}`);
  process.exitCode = 1;
});
