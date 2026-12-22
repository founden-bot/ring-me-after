/**
 * AWS Partner Central, both ways in:
 *   - `ask` and `decide` talk to Partner Central's own agent through its MCP server. Every change to a deal goes this
 *     way, because the agent stops before each write and hands over the exact fields it wants to write.
 *   - `read` and its neighbours use the Selling API. They only read, so what is compared and shown is the record itself
 *     and not what an agent says about it. (The practice line also uses it to make its made-up deals.)
 */
import { AwsClient } from "aws4fetch";

export interface PartnerEnv {
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  CATALOG: string;
}

const AGENT = "https://partnercentral-agents-mcp.us-east-1.api.aws/mcp";
const SELLING = "https://partnercentral-selling.us-east-1.api.aws/";

/** AWS's front door turns away callers that don't say who they are, and Workers send no user agent of their own. */
const NAME = "ring-me-after/1.0";

export type Json = Record<string, unknown>;

/** What the agent wants to write, stopped until somebody decides. */
export interface Approval {
  toolUseId: string;
  tool: string;
  payload: Json;
}

export interface Answer {
  session: string;
  text: string;
  approval: Approval | null;
}

/** One thing the agent did on the way, for the page. */
export interface Step {
  tool: string;
  activity: string;
  /** For its readiness check: how many of AWS's rules this deal meets. */
  passed?: number;
  of?: number;
}

const client = (env: PartnerEnv) => new AwsClient({ accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, region: "us-east-1", retries: 0 });

async function* frames(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    rest += decoder.decode(chunk, { stream: true });
    for (let i; (i = rest.indexOf("\n")) >= 0;) {
      const line = rest.slice(0, i).trim();
      rest = rest.slice(i + 1);
      if (line.startsWith("data:")) yield JSON.parse(line.slice(5)) as Json;
    }
  }
}

function readiness(output: unknown): Partial<Step> {
  try {
    const d = JSON.parse(String(output)) as { satisfied_rules?: unknown[]; unsatisfied_rules?: unknown[]; failed_rules?: unknown[] };
    const passed = d.satisfied_rules?.length ?? 0, failed = (d.unsatisfied_rules ?? d.failed_rules ?? []).length;
    return passed ? { passed, of: passed + failed } : {};
  } catch {
    return {};
  }
}

export class PartnerCentralError extends Error {
  readonly busy: boolean;
  constructor(message: string, busy: boolean) {
    super(message);
    this.busy = busy;
  }
}

async function send(env: PartnerEnv, session: string | null, content: Json, onStep: (s: Step) => void): Promise<Answer> {
  const r = await client(env).fetch(AGENT, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": NAME },
    body: JSON.stringify({
      jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/call",
      params: {
        name: "sendMessage",
        arguments: { content: [content], catalog: env.CATALOG, stream: true, ...(session ? { sessionId: session } : {}) },
        _meta: { progressToken: crypto.randomUUID() },
      },
    }),
    signal: AbortSignal.timeout(120_000),
    aws: { service: "partnercentral-agents-mcp" },
  });
  if (!r.ok || !r.body) throw new PartnerCentralError(`Partner Central answered ${r.status}: ${(await r.text()).slice(0, 300)}`, r.status === 429);

  const answer: Answer = { session: session ?? "", text: "", approval: null };
  const take = (block: Json) => {
    const type = String(block["type"]), c = (block["content"] ?? {}) as Json;
    if (type === "tool_approval_request") {
      const a = JSON.parse(String(c["text"])) as { tool_use_id: string; tool_name: string; input?: { payload?: Json } & Json };
      answer.approval = { toolUseId: a.tool_use_id, tool: a.tool_name, payload: a.input?.payload ?? a.input ?? {} };
    }
    if (type === "ASSISTANT_RESPONSE" && c["text"]) answer.text = [answer.text, String(c["text"])].filter(Boolean).join("\n");
  };
  let ended = false;
  const events = (r.headers.get("content-type") ?? "").includes("event-stream") ? frames(r.body) : [await r.json() as Json];
  for await (const m of events) {
    if (m["error"]) {
      const e = m["error"] as { code?: number; message?: string };
      throw new PartnerCentralError(`Partner Central refused: ${e.message}`, e.code === -32004);
    }
    const meta = ((m["params"] as Json | undefined)?.["_meta"] ?? {}) as Json;
    if (meta["sessionId"]) answer.session = String(meta["sessionId"]);
    const c = ((meta["contentBlock"] as Json | undefined)?.["content"] ?? {}) as Json;
    if (meta["eventType"] === "server-tool-use" && c["name"] !== "thinking") onStep({ tool: String(c["name"]), activity: String(c["displayToolActivity"] ?? "") });
    if (meta["eventType"] === "server-tool-response" && c["name"] === "validate_submission_readiness") onStep({ tool: "validate_submission_readiness", activity: "", ...readiness(c["output"]) });
    const result = m["result"] as { content?: { text?: string }[] } | undefined;
    if (result) {
      const text = result.content?.[0]?.text ?? "{}";
      // A refusal comes as a plain sentence in the place of the answer.
      if (!text.trimStart().startsWith("{")) throw new PartnerCentralError(`Partner Central refused: ${text.slice(0, 400)}`, false);
      const whole = JSON.parse(text) as { sessionId?: string; content?: Json[]; status?: string };
      if (whole.sessionId) answer.session = whole.sessionId;
      for (const block of whole.content ?? []) take(block);
      ended = true;
    }
  }
  if (!ended) throw new PartnerCentralError("Partner Central stopped in the middle of its answer.", false);
  return answer;
}

/** The server takes two messages a minute once a burst of ten is used up, so a full line waits its turn. */
async function patiently<T>(run: () => Promise<T>, onStep: (s: Step) => void): Promise<T> {
  for (let tries = 0; ; tries++) {
    try { return await run(); } catch (e) {
      if (!(e instanceof PartnerCentralError) || !e.busy || tries === 3) throw e;
      onStep({ tool: "wait", activity: "waiting for its turn" });
      await new Promise((r) => setTimeout(r, 12_000 + Math.random() * 8_000));
    }
  }
}

export const ask = (env: PartnerEnv, session: string | null, text: string, onStep: (s: Step) => void): Promise<Answer> =>
  patiently(() => send(env, session, { type: "text", text }, onStep), onStep);

export const decide = (env: PartnerEnv, session: string, toolUseId: string, decision: "approve" | "reject", message: string | null, onStep: (s: Step) => void): Promise<Answer> =>
  patiently(() => send(env, session, { type: "tool_approval_response", toolUseId, decision, ...(message ? { message } : {}) }, onStep), onStep);

async function selling<T = Json>(env: PartnerEnv, operation: string, body: Json): Promise<T> {
  const r = await client(env).fetch(SELLING, {
    method: "POST",
    headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `AWSPartnerCentralSelling.${operation}`, "user-agent": NAME },
    body: JSON.stringify({ Catalog: env.CATALOG, ...body }),
    signal: AbortSignal.timeout(20_000),
    aws: { service: "partnercentral-selling" },
  });
  const d = (await r.json()) as Json;
  if (!r.ok) throw new Error(`${operation}: ${r.status} ${JSON.stringify(d).slice(0, 600)}`);
  return d as T;
}

export const read = (env: PartnerEnv, id: string): Promise<Json> => selling(env, "GetOpportunity", { Identifier: id });

/** The deals a seller may want to talk about: not sent yet, or sent back by AWS with a question. The newest first. */
export async function open(env: PartnerEnv, most = 8): Promise<Json[]> {
  const d = await selling<{ OpportunitySummaries?: { Id: string }[] }>(env, "ListOpportunities", {
    MaxResults: most, LifeCycleReviewStatus: ["Pending Submission", "Action Required"], Sort: { SortBy: "LastModifiedDate", SortOrder: "DESCENDING" },
  });
  return Promise.all((d.OpportunitySummaries ?? []).map((o) => read(env, o.Id)));
}

// ---- What only a practice line does. It refuses to run on the real catalog. ----

function sandboxOnly(env: PartnerEnv): void {
  if (env.CATALOG !== "Sandbox") throw new Error("Made-up deals and played answers are for the Sandbox catalog only.");
}

export async function makeDeal(env: PartnerEnv, deal: Json): Promise<string> {
  sandboxOnly(env);
  return (await selling<{ Id: string }>(env, "CreateOpportunity", { ClientToken: crypto.randomUUID(), Origin: "Partner Referral", ...deal })).Id;
}

/** AWS's side of a co-sell, played the way AWS's guide to the sandbox describes: an update that sets the review status. */
export async function playReview(env: PartnerEnv, id: string, status: "Approved" | "Action Required", comments: string): Promise<void> {
  sandboxOnly(env);
  const { Id, Arn: _a, CreatedDate: _c, OpportunityTeam: _t, RelatedEntityIdentifiers: _r, Catalog: _k, LifeCycle, ...rest } = await read(env, id);
  const { ReviewStatusReason: _why, ReviewComments: _old, ...life } = LifeCycle as Json;
  await selling(env, "UpdateOpportunity", {
    ...rest, Identifier: Id,
    LifeCycle: { ...life, ReviewStatus: status, ...(status === "Action Required" ? { ReviewStatusReason: "Other", ReviewComments: comments } : { ReviewComments: comments }) },
  });
}
