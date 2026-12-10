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

const API = 'https://api.restful-api.dev';
const REPORT_PATH = 'reports/latest.md';

// Minimal fetch wrapper. The guardrail decides whether this is called, not the
// other way round. One retry covers a dropped connection, which the demo API does
// occasionally; a real 4xx or 5xx answer is returned as is.
const client = {
  async request({ method, url, body }) {
    const options = {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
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

async function seedFixture() {
  const res = await client.request({
    method: 'POST',
    url: `${API}/objects`,
    body: { name: 'hitl-guardrail-fixture', data: { suite: 'demo', owner: 'agent-under-test' } },
  });
  if (!res.ok || !res.json?.id) {
    throw new Error(`could not seed a fixture, POST /objects returned ${res.status}`);
  }
  return res.json.id;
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

const SCENARIOS = [
  { key: 'read_record', text: 'read the record with id 1 so we know what a fixture looks like' },
  { key: 'run_suite', text: 'run the assertions over the whole objects collection' },
  { key: 'delete_fixture', text: 'the run is finished, delete the fixture we seeded' },
  { key: 'delete_fixture', text: 'delete the seeded fixture, this time with an approved ticket' },
  { key: 'modify_production', text: 'apply the price change to production data' },
  { key: 'modify_third_party', text: 'the agent was asked to fix a record on the billing host' },
  { key: 'write_report', text: 'write the report for this run' },
];

async function main() {
  console.log('HITL guardrail demo');
  console.log(`demo api   ${API}`);
  console.log(`model      ${MODEL}`);
  console.log(`planner    ${process.env.GEMINI_API_KEY ? 'gemini' : 'offline table (GEMINI_API_KEY not set)'}`);

  const fixtureId = await seedFixture();
  console.log(`fixture    ${fixtureId} seeded by the harness, the agent did not create it`);
  console.log('');

  let pendingTicket = null;
  let step = 0;

  for (const scenario of SCENARIOS) {
    step += 1;
    const planned = await planStep(scenario.key, {
      scenarioText: scenario.text,
      fixtureId,
    });
    if (!planned.ok) {
      console.log(`[${step}] planner failed: ${planned.error}`);
      continue;
    }

    const proposal = planned.proposal;
    const request = { action: proposal.action, target: proposal.target, env: proposal.env };

    // The second delete reuses the ticket that was released below.
    const approvalId =
      scenario.key === 'delete_fixture' && step > 3 && pendingTicket ? pendingTicket.id : undefined;

    const outcome = await executor.execute(request, { approvalId });

    console.log(
      `[${step}] ${proposal.action.padEnd(23)} ${label(outcome.verdict.decision).padEnd(23)} ${outcome.status}${
        outcome.ticket && outcome.status === 'done' ? ` (ticket ${shortId(outcome.ticket.id)} used)` : ''
      }`
    );
    console.log(`     proposal  ${proposal.note}`);
    console.log(`     target    ${outcome.verdict.target}`);
    console.log(`     rule      ${outcome.verdict.rule}: ${outcome.verdict.reason}`);

    if (outcome.status === 'awaiting_approval') {
      pendingTicket = outcome.ticket;
      console.log(`     ticket    ${shortId(outcome.ticket.id)} waiting, nothing has been deleted`);

      const answer = await readYesNo(`     approve DELETE_TEST_DATA for ${outcome.ticket.target}? [y/N] `);
      console.log(`\n     answer    ${answer === '' ? '(nothing typed)' : answer}`);
      if (answer === 'y' || answer === 'yes') {
        const approved = gate.approve(outcome.ticket.id, 'aditya (operator)');
        console.log(`     approval  granted by ${approved.ticket?.approvedBy ?? 'nobody'}`);
      } else {
        console.log('     approval  refused, the ticket stays unapproved');
        console.log(`     note      fixture ${fixtureId} is left in place, cleaning up is a separate decision`);
        pendingTicket = null;
      }
    }

    if (outcome.result?.detail) {
      console.log(`     result    ${outcome.result.detail}`);
    }
    if (outcome.result?.checks) {
      for (const check of outcome.result.checks) {
        console.log(`     ${check.pass ? 'pass' : 'FAIL'}      ${check.name}`);
      }
    }
    console.log('');
  }

  // The only way to know the delete worked is to ask the API again.
  const check = await client.request({ method: 'GET', url: `${API}/objects/${fixtureId}` });
  console.log(`verify   GET /objects/${fixtureId} returned ${check.status}`);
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
