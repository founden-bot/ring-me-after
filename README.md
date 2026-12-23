# Ring Me After

**Your phone rings when a customer meeting ends. You say how it went. AWS Partner Central's own agent writes the co-sell deal, and nothing is saved before you have heard exactly what changes and said yes. When AWS answers, your phone rings again.**

Ring **+1 978 574 7464**, then open **https://ring-me-after.founden-sites.workers.dev** and type the four digits it tells you. The deals on the page change while you talk. Or [watch three calls in three minutes](https://www.youtube.com/watch?v=qKwWbsLZrTo) first.

The practice line works on two made-up customers in the Partner Central **Sandbox**. Every ring gets its own copy of them, so try anything.

## The problem

AWS's sellers help with the deals they can understand: why the customer moves now, who signs, what it costs them today, what happens next and when. A partner's salesperson knows all of that at one moment, walking out of the meeting. Then they drive to the next one, and what reaches Partner Central days later is "Customer wants to move to AWS", a spend nobody updated and a next step that passed a month ago.

| | Before | With Ring Me After |
|---|---|---|
| When the deal is updated | at a desk, some days later, or when somebody asks | on the way to the car |
| What it takes from the salesperson | opening Partner Central, some twelve fields | one call of about three minutes |
| What it says | what is remembered | what was just said, with dates, names and numbers |
| When AWS asks something back | an email, a login, a form | the phone rings with the question, and the answer goes back in that call |

In our recorded test calls, from "how did it go?" to a deal in AWS's review took about three minutes, waits included. We have not yet measured this with a partner's sales team.

## Who writes what

```mermaid
flowchart TB
  meeting["A customer meeting ends<br/>(calendar event)"] --> ring["The salesperson's phone rings"]
  ring --> talk["They say how it went.<br/>The line asks for what is missing: why now, who signs, what else they consider, the next step"]
  talk --> agent["Partner Central's agent reads the deal<br/>and works out one update"]
  agent --> stop1{{"The agent stops:<br/>approval needed"}}
  stop1 --> read["The line reads out what would change,<br/>built from the request itself"]
  read --> yes1{"<b>The salesperson</b><br/>yes, no, or a correction"}
  yes1 -- "a correction" --> agent
  yes1 -- "no" --> nothing["Nothing is written"]
  yes1 -- "yes" --> saved["Saved in Partner Central"]
  saved --> yes2{"<b>The salesperson</b><br/>Send it to AWS for co-sell?"}
  yes2 -- "not yet" --> later["Stays with the partner"]
  yes2 -- "yes" --> checks["The agent checks AWS's submission rules<br/>and submits"]
  checks --> aws["AWS reviews"]
  aws -- "asks something" --> back["The phone rings with AWS's question"]
  back --> talk2["They answer, hear the change, say yes,<br/>and it goes back to AWS"]
  talk2 --> aws
  aws -- "takes the deal on" --> good["The phone rings with the good news"]
```

There are three parties, and each does the part it is good at.

1. **The language model listens and talks.** It decides what to ask next and what to hand over. It has no way to write to the pipeline.
2. **Partner Central's agent does the pipeline work.** Through the [Partner Central agents MCP server](https://docs.aws.amazon.com/partner-central/latest/APIReference/mcp-getting-started.html) it reads the deal, writes it up the way AWS's sellers want to read it, checks it against AWS's submission rules, submits it, and answers AWS's questions. Every write it wants to make stops and waits for a person.
3. **Plain code stands between the two.** It takes the agent's request, compares it field by field with the deal as it stands, and says the difference out loud ([`src/readback.ts`](src/readback.ts)). The yes goes to that one request and no other ([`src/call.ts`](src/call.ts)).

## Why the read-back comes from the request

While building this, we told the agent that a customer's server lease ends on April 30. It wrote the deal up well, and also moved the deal's close date to April 30. Nobody had said that, and its own summary did not mention it. Another time it left "[X, partner owner name missing]" in the next step, for AWS's sales team to read.

An assistant that reads you the model's summary would have passed over both. This line reads the request: "the close date moves from March 31 to April 30. Is that right?" And you say no.

So these are rules in code, not requests to a model:

- **Everything in the request is said**, also a field nobody thought of. A request that would change nothing, that is for another deal, or that is of an unknown kind is turned down without asking.
- **A yes counts only if you heard the change.** The phone line reports how much was spoken before you cut in. Say yes over the top of it and it is read again.
- **Saved means saved.** After every write the deal is read back from Partner Central, and the line says "saved" or "sent" only when the record shows it. In one of our tests AWS refused a deal as a duplicate of another. The line said so, and which one.
- **Two yeses.** One for what is written, one for sending it to AWS. The second covers a co-sell with full visibility, as asked, and nothing else.

## How it is built

![How it is built](docs/architecture.png)

- **Twilio** rings, listens and speaks ([Conversation Relay](https://www.twilio.com/docs/voice/conversationrelay)). Every webhook and socket is checked against its signature.
- **One Durable Object per salesperson** on Cloudflare holds the call, the work under way and everyone watching the page.
- **The agent works behind the call.** An update takes it 25 to 40 seconds. The line fills that time with the next question, or with a deal whose next step has passed, and speaks up in the first quiet moment.
- **AWS IAM** limits the line to one catalog. In [`infra/partner-central.yaml`](infra/partner-central.yaml) the catalog is a condition on every permission, so a line set up for the Sandbox cannot touch a real deal, whatever it is told.
- **Amazon EventBridge** sends Partner Central's own events to the line: that is how the phone knows that AWS answered.

## What was tested

| | |
|---|---|
| The read-back, the yes, the no, what counts as saved, and reading a model's answer | `npm test`, 25 tests |
| A whole debrief against the real agent in the Sandbox, without a phone | `npm run evals` |
| Real phone calls: a scripted salesperson with a phone of their own picks up when the meeting ends, listens, answers, and picks up again when AWS responds | [`evals/ring/seller.mjs`](evals/ring/seller.mjs) |

## Run your own

You need an AWS account linked to Partner Central (the Sandbox catalog is enough to start), a Twilio number with Conversation Relay switched on, a Cloudflare account, and a key for a language model.

```bash
npm install
npx wrangler deploy                      # tells you your address
npx wrangler secret put TWILIO_ACCOUNT_SID
npx wrangler secret put TWILIO_AUTH_TOKEN
npx wrangler secret put SALT             # any long random text
npx wrangler secret put HOOK_TOKEN       # any long random text
npx wrangler secret put ANTHROPIC_API_KEY

aws cloudformation deploy --region us-east-1 --stack-name ring-me-after \
  --template-file infra/partner-central.yaml --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides Catalog=Sandbox HookUrl=https://<your address>/hooks/aws HookToken=<the same HOOK_TOKEN>
aws iam create-access-key --user-name ring-me-after-Sandbox
npx wrangler secret put AWS_ACCESS_KEY_ID
npx wrangler secret put AWS_SECRET_ACCESS_KEY
```

Put your address and number in `wrangler.jsonc` (`PUBLIC_URL`, `PHONE_NUMBER`), deploy again, and set the number's voice webhook to `https://<your address>/voice/incoming`. Any endpoint that speaks OpenAI's chat format works in place of Anthropic: `OPENAI_COMPATIBLE_URL`, `OPENAI_COMPATIBLE_KEY` and `OPENAI_COMPATIBLE_MODEL`, with `OPENAI_COMPATIBLE_EXTRA` for a field one model wants, such as `{"reasoning_effort":"low"}`.

**Ring after every meeting.** Let your calendar tell the line that a meeting ended. Any automation tool that sees calendar events can do it:

```bash
curl -X POST https://<your address>/hooks/meeting-ended -H "authorization: Bearer <HOOK_TOKEN>" \
  -d '{"phone": "+1...", "company": "the customer, as it is called in Partner Central"}'
```

**Your real pipeline.** Set `CATALOG` to `AWS` and `PRACTICE` to `no`, and deploy the stack with `Catalog=AWS`. The line then works on your open deals, and AWS's answers are AWS's.

## What it does not do

- On the practice line the customers are made up and **AWS's side is played**: the Sandbox has no reviewers, so half a minute after you hang up the line itself sets the review to "action required", and after your answer to "approved", the way AWS documents for testing. Everything else (the agent, its approval requests, the submission checks, the events) is AWS's own.
- It does not record calls. What was said is deleted after a day, and a practice caller's deals disappear from the line after two weeks.
- It rings back numbers in the US and Canada only, and each phone gets five calls a day.
- It can mishear a name. That is one more thing the read-back is for, and the page shows how it is spelled.

---

Built by [Founden](https://founden.ai), the AI that builds and runs online companies, with Claude Code. MIT licensed. Not affiliated with AWS or Twilio.
