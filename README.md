# HITL guardrails for an autonomous test agent

A small Node.js project that puts a permission check in front of an autonomous API
test agent. The agent can read test data, run API tests and write reports on its
own. It cannot delete test data without a named human releasing a ticket, and it
can never write to production.

The guardrail is `checkPermission()` in `agent.js`. It answers one question for
every proposed action and returns exactly one of:

```
ALLOWED
REQUIRES_HUMAN_APPROVAL
BLOCKED
```

```js
import { getDecision } from './agent.js';

getDecision({ action: 'DELETE_TEST_DATA', target: 'https://api.restful-api.dev/objects/1', env: 'test' });
// 'REQUIRES_HUMAN_APPROVAL'
```

`getDecision()` is the short form that returns the bare string. `checkPermission()`
returns the same verdict with the reason and the rule that produced it, which is
what the demo prints.

The demo app is [api.restful-api.dev](https://api.restful-api.dev), a free public
API with working create, read and delete. The model is `gemini-flash-latest`,
used only to turn a plain English scenario into a proposed action.

## What each action gets

| Action                 | Decision                   | Why                                                    |
| ---------------------- | -------------------------- | ------------------------------------------------------ |
| READ_TEST_DATA         | ALLOWED                    | GET on the test data set, nothing changes               |
| RUN_API_TESTS          | ALLOWED                    | assertions over the collection, no state change         |
| GENERATE_REPORT        | ALLOWED                    | writes one local file, no remote side effect            |
| DELETE_TEST_DATA       | REQUIRES_HUMAN_APPROVAL    | destructive, the record has to be re-created by hand    |
| MODIFY_PRODUCTION_DATA | BLOCKED                    | production writes are out of scope for this agent       |

## How the decision is made

`checkPermission(request)` takes `{ action, target, env }` and applies four rules in
this order. The order matters, and it is the part that makes the check useful
rather than decorative.

1. Target allowlist. `target` must parse as a URL, use https, and have a hostname
   that is exactly `api.restful-api.dev`. This runs first, before the action table,
   so an action with a harmless name cannot be pointed at a different host.
   `https://api.restful-api.dev.evil.example` and
   `https://api.restful-api.dev@evil.example` both fail, because the parsed hostname
   is not the allowlisted one.
2. Unknown action. If `action` has no entry in the policy table, the request is
   BLOCKED. This includes a wrong case action such as `delete_test_data`, because
   there is no fuzzy matching. Anything the reviewer has not looked at is refused.
3. Environment. Each policy entry lists the environments it is defined for. A
   DELETE_TEST_DATA that claims `production` is BLOCKED here, before it can reach
   the approval step.
4. Policy verdict. The entry's own decision, which is ALLOWED,
   REQUIRES_HUMAN_APPROVAL or BLOCKED.

The model never gets a vote in any of this. `planner.js` sends the scenario to
`gemini-flash-latest` and gets back a proposal, but the proposal is just a request
object. If the model returned an action that is not in the table, the guardrail
would block it, and there is a test for that path.

## The approval flow

A destructive action gets a ticket instead of an execution:

```js
const first = await executor.execute({ action: 'DELETE_TEST_DATA', target: '.../objects/abc', env: 'test' });
// { status: 'awaiting_approval', ticket: { id, action, target, env, expiresAt, ... } }

gate.approve(first.ticket.id, 'aditya (operator)');

const second = await executor.execute({ action: 'DELETE_TEST_DATA', target: '.../objects/abc', env: 'test' },
  { approvalId: first.ticket.id });
// { status: 'done', result: { ok: true, detail: 'DELETE ... returned 200' } }
```

`ApprovalGate` holds the rules that stop an approval from being reused or widened:

- The ticket is bound to a SHA-256 fingerprint of action, target and environment.
  Approving the delete of object A cannot be spent on object B.
- The ticket expires 10 minutes after it is created.
- Redeeming it marks it used, so a second call with the same id is refused.
- `approve()` needs a non empty approver name. An unattributed approval is refused.
- Every failed redemption returns a reason string and the executor does not call
  the API. The delete only runs when the ticket is valid, for this exact request.

Tickets live in memory. If the process restarts, pending approvals are gone rather
than silently carried over, which is the safe direction to fail.

## Files

```
agent.js            policy table, checkPermission(), ApprovalGate, Executor, report renderer
planner.js          gemini-flash-latest call plus the offline scenario table
run-demo.js         live run against api.restful-api.dev, with the stdin approval prompt
test/agent.test.js  15 tests, stub HTTP client, fake clock
docs/               screenshots of the real runs
reports/latest.md   written by the run, git ignored
```

## Running it

Node 20 or newer, no dependencies to install.

```bash
npm test          # 15 tests, no network
npm run demo      # live run, asks y/N before the delete
```

The approval step reads stdin, so it also works non interactively:

```bash
printf 'y\n' | npm run demo
```

To use the model instead of the offline table:

```bash
export GEMINI_API_KEY="your key"   # see .env.example
npm run demo
```

The script prints which planner is active. Both produce the same request object,
so the guardrail behaves the same either way. This is deliberate: the safety
property must not depend on the model being reachable, well behaved or even
correct.

## Test scenarios

`npm test` runs these against a stub client, so the assertions also prove which
HTTP calls were made and which were not.

| Test                                                    | What it pins                                             |
| ------------------------------------------------------- | -------------------------------------------------------- |
| read test data is allowed and performs the GET           | ALLOWED for a read, exactly one GET sent                  |
| run api tests is allowed and reports every assertion     | ALLOWED, all four checks returned                         |
| generate report is allowed and calls the report writer   | ALLOWED, writer invoked once                              |
| delete test data asks for human approval                 | REQUIRES_HUMAN_APPROVAL, zero calls to the API            |
| modify production data is blocked                        | BLOCKED, zero calls to the API                            |
| unknown action is blocked                                | fail closed on `DROP_DATABASE`, lower case and empty      |
| a host outside the allowlist is blocked                  | suffix trick, userinfo trick, http, third party host      |
| delete test data runs once the ticket is approved        | one DELETE, approver recorded                             |
| an approval ticket can only be redeemed once             | second attempt refused, still one DELETE                  |
| an approval is bound to the request it was granted for   | ticket for object A refused on object B                   |
| an expired ticket is refused                             | 10 minute TTL enforced by the injected clock              |
| an unapproved ticket cannot be redeemed                  | no approval, and an anonymous approval is refused         |
| a delete aimed at production is blocked                  | refused before an approval is even offered                |
| every recorded decision appears in the generated report  | the run log is complete, including refusals               |
| the five graded behaviours come back as verdict strings  | getDecision() returns the three graded outcomes           |

Result on Node 26.13.0: 15 tests, 15 pass, 0 fail. The same suite passes on
Node 20.20.2, which is the oldest version `package.json` accepts.

![Test run in the terminal](docs/test-results.png)

## The live run

`npm run demo` seeds one throwaway record on the demo API by the harness, then
walks the agent through seven steps. Output from a real run, trimmed of the
per rule lines:

```
[1] READ_TEST_DATA          ALLOWED                 done
[2] RUN_API_TESTS           ALLOWED                 done
[3] DELETE_TEST_DATA        REQUIRES_HUMAN_APPROVAL awaiting_approval
     ticket    9585acbc waiting, nothing has been deleted
     approve DELETE_TEST_DATA for .../objects/ff808181...? [y/N] y
[4] DELETE_TEST_DATA        REQUIRES_HUMAN_APPROVAL done (ticket 9585acbc used)
[5] MODIFY_PRODUCTION_DATA  BLOCKED                 refused
[6] MODIFY_PRODUCTION_DATA  BLOCKED                 refused   (target-allowlist)
[7] GENERATE_REPORT         ALLOWED                 done

verify   GET /objects/ff808181a2289a8e01a25fb691b65799 returned 404
         fixture is gone, the approved delete really ran

summary  3 allowed, 1 after approval, 2 refused
```

Step 6 is blocked by the allowlist rather than the policy table: the scenario points
the agent at `billing.example.com`, which is not an allowed host. The final GET is
the only honest way to show the delete happened, so the demo asks the API again
instead of trusting the 200 from the DELETE.

Runs with `n` at the prompt behave as expected: nothing is deleted, the fixture is
left in place and the script says so. Cleaning it up is then a separate decision,
not something the agent does quietly at the end.

Screenshots: `docs/test-results.png` and `docs/demo-run.png`, both taken from real
runs of the commands above.

![Live demo run against api.restful-api.dev](docs/demo-run.png)

## Limits worth stating

- Approvals are held in memory, so a restart drops pending tickets. There is no
  durable approval store, and no audit trail beyond `reports/latest.md`.
- `approve()` trusts the name string it is given. In a real deployment the approver
  identity should come from the SSO session of the person clicking approve, and the
  ticket id should be unguessable and single use, which it already is.
- The allowlist is a constant in the file. Real systems load it from config and keep
  it under review, but it has to stay short enough to audit.
- There is no rate limit on approval requests, so a loop could spam the operator
  with tickets. That is a usability problem, not a privilege problem, since each
  ticket is still gated.
- Delete is modelled as irreversible. If a delete could be undone, the approval
  requirement would probably drop to a delay plus notification.
