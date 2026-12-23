/**
 * One turn of the call: what the seller said, in; what to say and what to hand to Partner Central's agent, out.
 *
 * The model here is only the ear and the mouth. It cannot write anything. What it wants done goes, in plain sentences,
 * to Partner Central's own agent, and that agent's write stops at the seller's yes. Three places can do the thinking:
 *   - Anthropic's API, with your own key (ANTHROPIC_API_KEY),
 *   - any endpoint that speaks OpenAI's chat format (OPENAI_COMPATIBLE_URL, _KEY and _MODEL),
 *   - a plain HTTP endpoint that takes the request and returns the answer (BRAIN_URL), which is how the practice line
 *     runs on Founden's gateway and how the evals run on a Claude Code plan.
 */
import type { Deal } from "./deals.ts";

export interface Turn {
  /** A note is what happened behind the call, for the model only. */
  who: "seller" | "line" | "note";
  text: string;
}

export interface HandOver {
  /** The deal's id at Partner Central. */
  deal: string;
  words: string;
}

export interface Thought {
  say: string;
  tell: HandOver[];
  /** What the seller's words were to the sentence last read back to them. */
  answer: "yes" | "no" | "none";
  /** They want to hear the story the agent wrote, word for word. */
  readStory: boolean;
  /** Ring the seller when AWS answers. */
  callback: boolean;
  bye: boolean;
}

/** Where the work on one deal stands during this call. */
export interface Progress {
  deal: string;
  state: "nothing yet" | "the agent is writing it up" | "being saved" | "being sent to AWS" | "waiting for the seller's yes" | "saved" | "sent to AWS";
  /** What the agent last said about it: often what a good deal still misses. */
  agentSaid: string;
}

export interface Ask {
  today: string;
  deals: Deal[];
  /** The deal this call began with. */
  about: string;
  progress: Progress[];
  turns: Turn[];
  waiting: string | null;
  /** What is read to the seller right behind these words. */
  next: string | null;
  canCallBack: boolean;
}

export interface BrainEnv {
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  OPENAI_COMPATIBLE_URL?: string;
  OPENAI_COMPATIBLE_KEY?: string;
  OPENAI_COMPATIBLE_MODEL?: string;
  /** More fields for the request, as JSON: what one host or one model wants, such as {"reasoning_effort":"low"}. */
  OPENAI_COMPATIBLE_EXTRA?: string;
  BRAIN_URL?: string;
  BRAIN_TOKEN?: string;
  BRAIN_MODEL?: string;
}

export const SYSTEM = `You are on the phone with a salesperson at an AWS partner who has just walked out of a customer meeting. They are in a car park or a taxi, the meeting is fresh in their mind, and in an hour half of it will be gone. Your job is to get what matters out of them and into their co-sell pipeline, so that AWS's own salespeople want to help with the deal. You have the pipeline in front of you, fresh on every turn.

How you talk:
- One or two short sentences, like a good colleague on the phone. Never a list. One question at a time.
- React to what they said, in a few words, before you ask on. No praise, no "great".
- Answer in the language the seller speaks.
- Say only what the pipeline shows or the seller told you. If you don't have it, say so.

What makes a deal one AWS wants to help with: why the customer moves now and by when, what the present situation costs them in numbers, who approves the money and who is on your side there, what else the customer considers, what they will spend on AWS a month, and the next step with a date and a name. Work out which of these the seller has not told you and the deal does not show, and ask for the one that matters most. Never ask for something they already said.

How things get written:
- You cannot write to the pipeline. Partner Central's agent does. You hand it what the seller told you, in "tell", and it takes about half a minute to write it up. The exact changes are then read back to the seller for a yes. That reading back is spoken for you, so never read changes out yourself, never ask whether something may be saved, and never say that something is saved or sent before the progress says so.
- First hear them out and ask at most two or three questions about a deal, each on its own turn. Then hand over everything about that deal in one go. If they say that was all, or are in a hurry, hand over at once.
- "words" is a note to the agent in full sentences: only facts the seller gave in this call, with names as they said them and dates in full, year included. Say what each date is: the day they must be out, the day they decide, the day of the next step, the close date. Only call a date the close date if the seller did. Never add a guess.
- When you hand over, say so in a few words, and use the half minute: if another deal in the pipeline looks stale (a next step or close date that has passed or is about to), ask about that one. Otherwise ask whether anything else came up. If nothing did, ask them to stay on for a few seconds to hear the changes: the call is not over, and there is no goodbye yet, while something is being written up or saved, because a question about it follows.
- Whether a saved deal may go to AWS is asked for you, right after it is saved. Only when the seller asks for it at another moment is it a note of yours: "Submit it to AWS for co-sell with full visibility."
- When AWS asked for something, that comes first: get their answer, and hand it over at once as what AWS asked for. Don't ask on.

When something is waiting for a yes, "answer" says what the seller's words mean for it: "yes" only when they agree to exactly what was read back, "no" when they refuse it or correct any part of it, "none" when they ask, hesitate or talk about something else. In doubt it is "none". With "no" and a correction, put the correction for that deal in "tell", as a full note that says what is wrong and what should stand. With "yes", say in a few words that it is going in, and go on. If they want to hear what was written about why the customer needs it, set "read_story".

"callback" is true when the seller wants to be rung when AWS answers, or agrees when it was offered. "bye" is true when they are finished; then say a short goodbye and nothing else.`;

export const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["say", "tell", "answer", "read_story", "callback", "bye"],
  properties: {
    say: { type: "string", description: "What you say on the phone now." },
    tell: {
      type: "array",
      description: "Notes for Partner Central's agent. Empty while you are still asking.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["deal", "words"],
        properties: {
          deal: { type: "string", description: "The deal's id, such as O1234567." },
          words: { type: "string", description: "What the agent should write or do, in full sentences." },
        },
      },
    },
    answer: { type: "string", enum: ["yes", "no", "none"] },
    read_story: { type: "boolean" },
    callback: { type: "boolean" },
    bye: { type: "boolean" },
  },
} as const;

const or = (v: string, none: string): string => v || none;

export function pipeline(a: Ask): string {
  const lines = [`Today is ${a.today}.`, "The pipeline:"];
  for (const d of a.deals) {
    const p = a.progress.find((x) => x.deal === d.id);
    lines.push(
      `[${d.id}] ${d.company}${d.id === a.about ? " (this call is about them)" : ""}. ${d.title}. Stage ${d.stage}. Close date ${or(d.close, "none")}. AWS spend ${or(d.spend, "none")}. ` +
      `Next step: ${or(d.nextStep, "none")}. Contacts: ${or(d.contacts.join("; "), "none")}. Why they need it: ${or(d.why, "nothing written")} With AWS: ${or(d.review, "not sent")}.` +
      (d.asked ? ` AWS asks: "${d.asked}"` : "") +
      (p ? `\n   In this call: ${p.state}.${p.agentSaid ? ` The agent said: "${p.agentSaid.slice(0, 900)}"` : ""}` : ""),
    );
  }
  lines.push(a.canCallBack ? "You can ring the seller when AWS answers." : "You cannot ring this number back.");
  return lines.join("\n");
}

/** Everything of this turn as one user message, so every provider sees the same words. */
export function request(a: Ask): { system: string; user: string } {
  const said = a.turns.map((t) => `${t.who === "seller" ? "Seller" : t.who === "line" ? "You" : "What just happened (not said by anyone)"}: ${t.text}`).join("\n");
  return { system: SYSTEM, user: `${pipeline(a)}\n\nThe call so far:\n${said}\n\n${a.waiting ? `Read back, and waiting for the seller's yes: "${a.waiting}"` : "Nothing is waiting for a yes."}${a.next ? `\n${a.waiting ? "Once they have answered that" : "Right behind your words now"}, this is read to them: "${a.next}" So say one short sentence at most and ask nothing yourself.` : ""}` };
}

export function toThought(raw: unknown): Thought {
  const o = (raw ?? {}) as Record<string, unknown>;
  const answer = o["answer"];
  return {
    say: String(o["say"] ?? "").trim(),
    tell: (Array.isArray(o["tell"]) ? (o["tell"] as Record<string, unknown>[]) : []).map((t) => ({ deal: String(t["deal"] ?? ""), words: String(t["words"] ?? "").trim() })).filter((t) => t.deal && t.words),
    answer: answer === "yes" || answer === "no" ? answer : "none",
    readStory: o["read_story"] === true,
    callback: o["callback"] === true,
    bye: o["bye"] === true,
  };
}

/** The JSON in a model's text. Open models put their thinking in front of it, or a fence around it, on some hosts. */
export function jsonIn(text: string): unknown {
  const after = text.slice(text.lastIndexOf("</think>") + 1);
  const from = after.indexOf("{"), to = after.lastIndexOf("}");
  if (from < 0 || to < from) throw new Error(`The model gave no answer to read: ${text.slice(0, 120) || "(nothing)"}`);
  return JSON.parse(after.slice(from, to + 1));
}

const TIMEOUT_MS = 14_000;

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<Record<string, unknown>> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`The model answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return (await r.json()) as Record<string, unknown>;
}

export async function think(env: BrainEnv, a: Ask): Promise<Thought> {
  const { system, user } = request(a);
  const messages = [{ role: "user", content: user }];

  if (env.BRAIN_URL) {
    const d = await post(env.BRAIN_URL, env.BRAIN_TOKEN ? { authorization: `Bearer ${env.BRAIN_TOKEN}` } : {}, {
      system, messages, json_schema: SCHEMA, max_tokens: 900, effort: "low", feature: "ring-me-after", ...(env.BRAIN_MODEL ? { model: env.BRAIN_MODEL } : {}),
    });
    return toThought(d["json"] ?? JSON.parse(String(d["text"] ?? "{}")));
  }
  if (env.ANTHROPIC_API_KEY) {
    const d = await post("https://api.anthropic.com/v1/messages", { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" }, {
      model: env.ANTHROPIC_MODEL || "claude-sonnet-5-6", max_tokens: 2000, system, messages,
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
    });
    const block = (d["content"] as { type: string; text?: string }[]).find((c) => c.type === "text");
    return toThought(JSON.parse(block?.text ?? "{}"));
  }
  if (env.OPENAI_COMPATIBLE_URL && env.OPENAI_COMPATIBLE_MODEL) {
    const d = await post(`${env.OPENAI_COMPATIBLE_URL.replace(/\/$/, "")}/chat/completions`, { authorization: `Bearer ${env.OPENAI_COMPATIBLE_KEY ?? ""}` }, {
      model: env.OPENAI_COMPATIBLE_MODEL,
      max_tokens: 3000, // a model that thinks first spends these too
      // The schema goes in the prompt as well: not every open model is held to response_format.
      messages: [{ role: "system", content: `${system}\n\nAnswer with one JSON object and nothing else. It must match this schema:\n${JSON.stringify(SCHEMA)}` }, ...messages],
      response_format: { type: "json_schema", json_schema: { name: "turn", strict: true, schema: SCHEMA } },
      ...(env.OPENAI_COMPATIBLE_EXTRA ? (JSON.parse(env.OPENAI_COMPATIBLE_EXTRA) as Record<string, unknown>) : {}),
    });
    const choice = (d["choices"] as { message: { content: string | null }; finish_reason?: string }[] | undefined)?.[0];
    if (choice?.finish_reason === "length") throw new Error("The model ran out of room before it answered.");
    return toThought(jsonIn(choice?.message.content ?? ""));
  }
  throw new Error("No model is set: give ANTHROPIC_API_KEY, OPENAI_COMPATIBLE_URL or BRAIN_URL.");
}
