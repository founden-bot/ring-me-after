/**
 * A whole call without a phone: a seller's sentences go through the real conversation model and AWS's real agent, in the
 * Sandbox catalog. It prints what was said, what the agent was told, what it wanted to write and what stands afterwards.
 *
 *   node evals/claude-code-brain.mjs                                         the conversation model, on a Claude Code plan
 *   AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... npm run evals            or with ANTHROPIC_API_KEY and BRAIN_URL= for the API
 */
import { type BrainEnv, think } from "../src/brain.ts";
import { type CallState, type Job, answered, hear, newCall, note, someoneBusy, speakUp, whatBecame, workOn } from "../src/call.ts";
import { deal, practiceDeals } from "../src/deals.ts";
import { type Json, type PartnerEnv, ask, decide, makeDeal, read } from "../src/partner.ts";

const env = { CATALOG: "Sandbox", BRAIN_URL: "http://127.0.0.1:8787", ...process.env } as unknown as PartnerEnv & BrainEnv;
const today = new Date().toISOString().slice(0, 10);
const began = Date.now();
const log = (who: string, text: string) => console.log(`${String(Math.round((Date.now() - began) / 1000)).padStart(4)}s ${who.padEnd(8)} ${text}`);

const SAYS: string[] = process.argv.slice(2).length ? process.argv.slice(2) : [
  "Pretty well. The lease on their server ends on April thirtieth, so they have to be out by then. And every time it goes down they miss reminders, about three hundred missed appointments a month.",
  "That's Laura Whitfield, the operations director. She signs for it and she wants this.",
  "They might stay with their hosting company. Oh, and the spend will be more like six thousand a month. We do an architecture review with their IT manager, Marcus Reed, on January fourteenth.",
  "Yes.", "Yes, send it.", "Yes please.",
];

let records: Json[] = await Promise.all((await Promise.all(practiceDeals().map((d) => makeDeal(env, d)))).map((id) => read(env, id)));
const about = String(records[0]!["Id"]);
const call: CallState = newCall();
call.turns.push({ who: "line", text: "You just came out of a meeting at Harbor Lane Clinics. They remind patients of their appointments from an old server, and want to move that to AWS. How did it go?" });
const company = (id: string) => deal(records.find((r) => r["Id"] === id)!).company;
const running: Promise<void>[] = [];

async function work(job: Job): Promise<void> {
  const w = workOn(call.work, job.deal), t = Date.now();
  const written = (words: string) => note(job.deal, company(job.deal), today, words);
  log("to AWS", job.kind === "tell" ? job.words : job.kind === "approve" ? "approve" : `reject: ${job.words}`);
  const answer = job.kind === "tell" ? await ask(env, w.session, job.plain ? job.words : written(job.words), (s) => log("agent", `${s.tool} ${s.passed ?? ""}`))
    : await decide(env, w.session!, job.pending.toolUseId, job.kind === "approve" ? "approve" : "reject", job.kind === "reject" ? written(job.words) : null, (s) => log("agent", `${s.tool} ${s.passed ?? ""}`));
  const before = records.find((r) => r["Id"] === job.deal)!;
  records = await Promise.all(records.map((r) => (r["Id"] === job.deal ? read(env, job.deal) : r)));
  log("agent", `(${Math.round((Date.now() - t) / 1000)}s) ${answer.approval ? `wants ${answer.approval.tool} ${JSON.stringify(answer.approval.payload)}` : answer.text.slice(0, 600)}`);
  const next = answered(call.work, job.deal, company(job.deal), records.find((r) => r["Id"] === job.deal)!, answer, whatBecame(job, before, records.find((r) => r["Id"] === job.deal)!));
  running.push(...next.map(work));
}

for (const words of SAYS) {
  // A yes is for a read-back: wait until there is one, as a caller would.
  if (/^(yes|no)\b/i.test(words)) {
    while (someoneBusy(call) && !call.reading) {
      await new Promise((r) => setTimeout(r, 500));
      const text = speakUp(call);
      if (text) log("LINE", text);
    }
  }
  log("seller", words);
  const t = Date.now();
  const out = await hear((a) => think(env, a), records.map(deal), about, call, words, true, today);
  log("LINE", `${out.say}  [${Date.now() - t} ms]`);
  running.push(...out.jobs.map(work));
}
while (someoneBusy(call) && !call.reading) await new Promise((r) => setTimeout(r, 500));
await Promise.all(running);
for (const r of records) console.log(JSON.stringify(deal(r), null, 1));
