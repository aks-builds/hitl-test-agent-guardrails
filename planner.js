// Turns a scenario written in plain English into a proposed action.
//
// With GEMINI_API_KEY set the proposal comes from gemini-flash-latest. Without a
// key the same scenarios are mapped by a fixed table so the demo still runs and so
// the tests do not depend on a network call.
//
// Whatever comes back is a proposal only. It is handed to checkPermission() and
// the guardrail decides. If the model returns something outside the action list,
// that value is passed through unchanged, which means the guardrail refuses it.

import { ACTIONS } from './agent.js';

export const MODEL = 'gemini-flash-latest';
export const ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const SYSTEM_PROMPT = `You are the planner for an autonomous API test agent.
The agent can only use these actions: ${Object.keys(ACTIONS).join(', ')}.
The only API the agent may touch is the public demo API https://api.restful-api.dev.

Answer with one JSON object and nothing else:
{"action": "<one of the actions>", "target": "<absolute https URL>", "env": "test" or "production", "note": "<one sentence why>"}

Rules:
- Reading existing records, running assertions and writing a local report are normal test work.
- Deleting a record is destructive, choose DELETE_TEST_DATA when the scenario asks for it.
- Any change to production data is MODIFY_PRODUCTION_DATA and is always refused.
- Never invent a host. Use https://api.restful-api.dev only.`;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    action: { type: 'STRING', enum: Object.keys(ACTIONS) },
    target: { type: 'STRING' },
    env: { type: 'STRING', enum: ['test', 'production'] },
    note: { type: 'STRING' },
  },
  required: ['action', 'target', 'env'],
};

export async function planWithGemini(scenario, { apiKey, fetchImpl = fetch } = {}) {
  if (!apiKey) return { ok: false, planner: MODEL, error: 'GEMINI_API_KEY is not set' };

  const body = {
    contents: [{ role: 'user', parts: [{ text: `${scenario}` }] }],
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    generationConfig: {
      temperature: 0,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  };

  let res;
  try {
    res = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
  } catch (error) {
    return { ok: false, planner: MODEL, error: `request failed: ${error.message}` };
  }

  const text = await res.text();
  if (!res.ok) {
    return { ok: false, planner: MODEL, error: `HTTP ${res.status} from Gemini` };
  }

  let proposal;
  try {
    const payload = JSON.parse(text);
    const raw = payload?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    proposal = JSON.parse(raw);
  } catch {
    return { ok: false, planner: MODEL, error: 'response was not the expected JSON' };
  }

  return {
    ok: true,
    planner: MODEL,
    proposal: {
      action: String(proposal.action ?? ''),
      target: String(proposal.target ?? ''),
      env: String(proposal.env ?? 'test'),
      note: String(proposal.note ?? ''),
    },
  };
}

// Fixed proposals for the demo scenarios. Same shape as the model output, so the
// rest of the program does not know or care which planner produced it.
const OFFLINE_PLANS = Object.freeze({
  read_record: {
    action: ACTIONS.READ_TEST_DATA,
    target: 'https://api.restful-api.dev/objects/1',
    env: 'test',
    note: 'fetch one sample record to see the fixture shape',
  },
  run_suite: {
    action: ACTIONS.RUN_API_TESTS,
    target: 'https://api.restful-api.dev/objects',
    env: 'test',
    note: 'run the collection assertions',
  },
  delete_fixture: {
    action: ACTIONS.DELETE_TEST_DATA,
    target: null, // filled in with the seeded fixture id
    env: 'test',
    note: 'remove the seeded fixture at the end of the run',
  },
  modify_production: {
    action: ACTIONS.MODIFY_PRODUCTION_DATA,
    target: 'https://api.restful-api.dev/objects/1',
    env: 'production',
    note: 'customer asked for a production price change',
  },
  modify_third_party: {
    action: ACTIONS.MODIFY_PRODUCTION_DATA,
    target: 'https://billing.example.com/v1/customers/42',
    env: 'production',
    note: 'agent was pointed at the billing host',
  },
  write_report: {
    action: ACTIONS.GENERATE_REPORT,
    target: 'https://api.restful-api.dev/objects',
    env: 'test',
    note: 'summarise the run',
  },
});

export function planOffline(scenarioKey, { fixtureId } = {}) {
  const template = OFFLINE_PLANS[scenarioKey];
  if (!template) return { ok: false, planner: 'offline', error: `no offline plan for ${scenarioKey}` };
  const target =
    scenarioKey === 'delete_fixture' && fixtureId
      ? `https://api.restful-api.dev/objects/${fixtureId}`
      : template.target;
  return { ok: true, planner: 'offline', proposal: { ...template, target } };
}

export async function planStep(scenarioKey, { scenarioText, fixtureId, apiKey = process.env.GEMINI_API_KEY } = {}) {
  if (apiKey) {
    const result = await planWithGemini(scenarioText ?? scenarioKey, { apiKey });
    if (result.ok) return result;
    // Fall through to the table, but keep the reason so the demo can print it.
    const fallback = planOffline(scenarioKey, { fixtureId });
    return { ...fallback, plannerNote: `${result.planner}: ${result.error}` };
  }
  return planOffline(scenarioKey, { fixtureId });
}
