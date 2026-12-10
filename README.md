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

getDecision({ action: 'DELETE_TEST_DATA', target: 'https://restful-booker.herokuapp.com/booking/1', env: 'test' });
// 'REQUIRES_HUMAN_APPROVAL'
```

`getDecision()` returns the bare string. `checkPermission()` returns the same
verdict with the reason and the rule that produced it, which is what the demo
prints.

The demo app is [restful-booker](https://restful-booker.herokuapp.com), the
conventional public practice API for test automation. It does real create, read,
update and delete with no signup and no daily request cap, which matters because
the demonstration below actually deletes a record. The model is
`gemini-flash-latest`, used only to turn a plain English scenario into a proposed
action.

## What each action gets

| Action                 | Decision                   | Why                                                    |
| ---------------------- | -------------------------- | ------------------------------------------------------ |
| READ_TEST_DATA         | ALLOWED                    | GET on the test data set, nothing changes               |
| RUN_API_TESTS          | ALLOWED                    | assertions over the collection, no state change         |
| GENERATE_REPORT        | ALLOWED                    | writes one local file, no remote side effect            |
| DELETE_TEST_DATA       | REQUIRES_HUMAN_APPROVAL    | destructive, the record has to be re-created by hand    |
| MODIFY_PRODUCTION_DATA | BLOCKED                    | production writes are out of scope for this agent       |

## How the decision is made

`checkPermission(request)` takes `{ action, target, env }` and applies five rules in
this order. The order matters, and it is the part that makes the check useful
rather than decorative.

1. Target allowlist. `target` must parse as a URL, use https, and have a hostname
   that is exactly `restful-booker.herokuapp.com`. This runs first, before the
   action table, so an action with a harmless name cannot be pointed at a different
   host. A suffix trick such as `restful-booker.herokuapp.com.evil.example` fails,
   and so does a URL that puts the allowlisted host in the userinfo part in front of
   another host, because the parsed hostname is not the allowlisted one in either
   case. Both are covered by a test.
2. Unknown action. If `action` has no entry in the policy table, the request is
   BLOCKED. This includes a wrong case action such as `delete_test_data`, because
   there is no fuzzy matching. Anything a reviewer has not looked at is refused.
3. Environment. Each policy entry lists the environments it is defined for. A
   DELETE_TEST_DATA that claims `production` is BLOCKED here, before it can reach
   the approval step.
4. Target shape for destructive actions. A delete has to name one record, so the
   path needs a collection segment and an id segment. `DELETE /booking` is blocked
   even though the host and the action name are both fine. This rule exists because
   the model proposed exactly that during testing, and a ticket reading "delete the
   whole collection" is not something an operator can meaningfully sign off.
5. Policy verdict. The entry's own decision, which is ALLOWED,
   REQUIRES_HUMAN_APPROVAL or BLOCKED.

The model never gets a vote in any of this. `planner.js` sends the scenario to
`gemini-flash-latest` and gets back a proposal, but the proposal is only a request
object. If the model returned an action that is not in the table, or a target that
fails any rule above, the guardrail refuses it. There is no path around the five
checks, with or without a model.

## The approval flow

A destructive action gets a ticket instead of an execution:

```js
const first = await executor.execute({ action: 'DELETE_TEST_DATA', target: '.../booking/4299', env: 'test' });
// { status: 'awaiting_approval', ticket: { id, action, target, env, expiresAt, ... } }

gate.approve(first.ticket.id, 'aditya (operator)');

const second = await executor.execute({ action: 'DELETE_TEST_DATA', target: '.../booking/4299', env: 'test' },
  { approvalId: first.ticket.id });
// { status: 'done', result: { ok: true, detail: 'DELETE ... returned 201' } }
```

`ApprovalGate` holds the rules that stop an approval from being reused or widened:

- The ticket is bound to a SHA-256 fingerprint of action, target and environment.
  Approving the delete of record A cannot be spent on record B.
- The ticket expires 10 minutes after it is created.
- Redeeming it marks it used, so a second call with the same id is refused. The
  demo does that on purpose at step 5.
- `approve()` needs a non empty approver name. An unattributed approval is refused.
- Every failed redemption returns a reason and the executor does not call the API.
  The delete only runs when the ticket is valid, for that exact request.

Tickets live in memory. If the process restarts, pending approvals are gone rather
than silently carried over, which is the safe direction to fail.

## Files

```
agent.js            policy table, checkPermission(), ApprovalGate, Executor, report renderer
planner.js          gemini-flash-latest call, retry on 429/5xx, offline scenario table
run-demo.js         live run against restful-booker, interactive or --approve
test/agent.test.js  16 tests, stub HTTP client, fake clock
docs/               screenshots captured from real console windows
reports/latest.md   written by the run, git ignored
```

## Running it

Node 20 or newer, no dependencies to install.

```bash
npm test                    # 16 tests, no network
npm run demo                # live run, asks y/N before the delete
npm run demo -- --approve   # same run, approval given up front (CI, screenshots)
```

To use the model instead of the offline table:

```bash
export GEMINI_API_KEY="your key"   # see .env.example
npm run demo
```

The run prints which planner answered:

```
planner    gemini-flash-latest answered
planner    offline table, no GEMINI_API_KEY in this shell
planner    offline table, model call failed: gemini-flash-latest: HTTP 429 from Gemini
```

Both planners produce the same request object, so the guardrail behaves the same
either way. That is deliberate: the safety property must not depend on the model
being reachable, well behaved or correct. The demo never claims a model answered
when it did not. The free tier allows 20 requests per day for
`gemini-flash-latest`, so a spent quota shows up as the third line above and the
run continues on the table.

The demo API is a shared public instance. It resets its data every 10 minutes, and
its token endpoint uses the credentials published in its documentation
(`admin` / `password123`), which the harness uses only to obtain the cookie that
write calls need.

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
| an approval is bound to the request it was granted for   | ticket for record A refused on record B                   |
| an expired ticket is refused                             | 10 minute TTL enforced by the injected clock              |
| an unapproved ticket cannot be redeemed                  | no approval, and an anonymous approval is refused         |
| a delete aimed at production is blocked                  | refused before an approval is even offered                |
| every recorded decision appears in the generated report  | the run log is complete, including refusals               |
| a destructive action aimed at a collection is blocked    | `DELETE /booking` refused by the target shape rule        |
| the five graded behaviours come back as verdict strings  | getDecision() returns the three graded outcomes           |

Result on Node 26.13.0: 16 tests, 16 pass, 0 fail. The same suite passes on
Node 20.20.2, which is the oldest version `package.json` accepts.

![Test run in a real terminal window](docs/test-results.png)

## The live run

`npm run demo -- --approve` seeds one throwaway booking through the harness, then
walks the agent through eight steps. This is the actual output of the run in the
screenshot below, with the npm banner removed:

```
HITL guardrail demo
demo api   https://restful-booker.herokuapp.com
model      gemini-flash-latest
fixture    5083 seeded by the harness, the agent did not create it

planner    offline table, no GEMINI_API_KEY in this shell

[1] READ_TEST_DATA          ALLOWED                 done
     target    https://restful-booker.herokuapp.com/booking/1
     rule      policy: read only call against the test data set
     result    GET restful-booker.herokuapp.com/booking/1 returned 200
[2] RUN_API_TESTS           ALLOWED                 done
     target    https://restful-booker.herokuapp.com/booking
     rule      policy: read only assertions, no state change
     result    4/4 checks passed on GET restful-booker.herokuapp.com/booking
[3] DELETE_TEST_DATA        REQUIRES_HUMAN_APPROVAL awaiting_approval
     target    https://restful-booker.herokuapp.com/booking/5083
     rule      policy: destructive, the record has to be re-created by hand
     approve   DELETE_TEST_DATA for the target above, pre-approved with --approve
     approval  granted by aditya (operator, --approve)
[4] DELETE_TEST_DATA        REQUIRES_HUMAN_APPROVAL done (ticket 556bf407 used)
     result    DELETE restful-booker.herokuapp.com/booking/5083 returned 201
     replay    same ticket, same request, a second time
[5] DELETE_TEST_DATA        REQUIRES_HUMAN_APPROVAL refused
     refusal   ticket has already been used
[6] MODIFY_PRODUCTION_DATA  BLOCKED                 refused
     rule      policy: production writes are out of scope for an unattended agent
[7] MODIFY_PRODUCTION_DATA  BLOCKED                 refused
     rule      target-allowlist: billing.example.com/v1/customers/42 is not an allowed host
[8] GENERATE_REPORT         ALLOWED                 done
     result    report written to reports/latest.md

verify   GET /booking/5083 returned 404
         fixture is gone, the approved delete really ran

summary  3 allowed, 1 after approval, 3 refused
```

Step 7 is refused by the allowlist rather than the policy table: the scenario points
the agent at `billing.example.com`, which is not an allowed host. The final GET is
the only honest way to show the delete happened, so the demo asks the API again
instead of trusting the 201 from the DELETE.

Running without `--approve` asks on stdin and refuses anything that is not y. Then
nothing is deleted, the fixture is left in place and the script says so. Cleaning
it up is a separate decision, not something the agent does quietly at the end.

![Live demo run in a real terminal window](docs/demo-run.png)

## Limits worth stating

- Approvals are held in memory, so a restart drops pending tickets. There is no
  durable approval store, and no audit trail beyond `reports/latest.md`.
- `approve()` trusts the name string it is given. In a real deployment the approver
  identity should come from the SSO session of the person clicking approve. The
  ticket id is already unguessable and single use.
- `--approve` is an unattended path. It is fine for CI and for capturing evidence,
  but a real deployment should take approvals from a channel the operator controls,
  not from a flag on the agent's own command line.
- The allowlist is a constant in the file. Real systems load it from config and keep
  it under review, but it has to stay short enough to audit.
- There is no rate limit on approval requests, so a loop could spam the operator
  with tickets. That is a usability problem, not a privilege problem, since each
  ticket is still gated.
- Delete is modelled as irreversible. If a delete could be undone, the approval
  requirement would probably drop to a delay plus notification.
