/**
 * One phone call, without the phone and without AWS: the seller's words go in, what is said and what is asked of
 * Partner Central's agent comes out. This is where the promises are kept:
 *   - nothing is written without a yes, and the yes goes to exactly the write that was read back (its toolUseId),
 *   - a yes counts only when the seller heard the whole read-back (talking over it means it is read again),
 *   - "saved" and "sent" are said only once Partner Central says so.
 */
import type { Ask, Progress, Thought, Turn } from "./brain.ts";
import type { Deal } from "./deals.ts";
import type { Answer, Json } from "./partner.ts";
import { type Change, OFFER, isOffered, offer, readback } from "./readback.ts";

export interface Pending {
  /** The agent's request this is the answer to. Empty for our own question whether a saved deal may be sent. */
  toolUseId: string;
  tool: string;
  spoken: string;
  changes: Change[];
  story: string | null;
  heard: boolean;
}

export interface Work {
  session: string | null;
  state: Progress["state"];
  agentSaid: string;
  /** Notes that came while the agent was busy with this deal. */
  queued: string[];
  pending: Pending | null;
  /** They said yes to sending this deal to AWS for co-sell, seen in full. The next request to do exactly that is covered. */
  maySend: boolean;
  /** It was already told to go ahead. */
  nudged: boolean;
}

export interface CallState {
  turns: Turn[];
  work: Record<string, Work>;
  /** The deal whose changes are being read back now. */
  reading: string | null;
  callback: boolean;
}

/** Something to ask of Partner Central's agent, in the background of the call. */
export type Job =
  | { deal: string; kind: "tell"; words: string; plain?: boolean }
  | { deal: string; kind: "approve"; pending: Pending }
  | { deal: string; kind: "reject"; pending: Pending; words: string };

export interface Outcome {
  say: string;
  jobs: Job[];
  bye: boolean;
}

/**
 * What the agent reads. Each of its writes stops at an approval request that comes to us, so a "go ahead" in words
 * writes nothing yet: it only keeps the agent from laying out a plan first and waiting for an answer.
 */
export const note = (id: string, company: string, today: string, words: string): string =>
  `Update opportunity ${id}, ${company}, now, in one update, with what follows. Go ahead without asking me first in words. Today is ${today}.\n\n${words}\n\n` +
  "Leave every other field as it is. AWS's sales team reads what you write, so every field holds only finished sentences made of facts given above or already in the deal. No headings, no placeholders such as [X], no lists of what is missing, nothing of your own: what is missing you tell me afterwards, outside the deal. " +
  "The customer business problem says why the customer needs this and why now: reasons, numbers, names, alternatives. What we did or sent does not belong there; if nothing above says more about the reasons, leave it as it is. " +
  "The next step is one plain line, MM/DD/YY: what, with whom, without labels such as Owner or Customer. A step that is done goes out, and nothing takes its place unless something above does. The target close date changes only if something above is called the close date.";

/** Said once when the agent answered with a plan or a question instead of asking for the write itself. */
export const GO_AHEAD = "Yes, go ahead and do it now with what you have.";

const SEND = "Submit it to AWS for co-sell with full visibility, as it stands.";

export type Think = (ask: Ask) => Promise<Thought>;

const TURNS_KEPT = 30;
const NO_WORK: Work = { session: null, state: "nothing yet", agentSaid: "", queued: [], pending: null, maySend: false, nudged: false };

export const newCall = (): CallState => ({ turns: [], work: {}, reading: null, callback: false });
export const workOn = (all: Record<string, Work>, deal: string): Work => (all[deal] ??= structuredClone(NO_WORK));
const busy = (w: Work): boolean => w.state === "the agent is writing it up" || w.state === "being saved" || w.state === "being sent to AWS";
const waiting = (call: CallState): Pending | null => (call.reading ? (call.work[call.reading]?.pending ?? null) : null);

export async function hear(think: Think, deals: Deal[], about: string, call: CallState, said: string, canCallBack: boolean, today: string, who: "seller" | "note" = "seller"): Promise<Outcome> {
  call.turns.push({ who, text: said });
  const progress = Object.entries(call.work).map(([deal, w]) => ({ deal, state: w.state, agentSaid: w.agentSaid }));
  const thought = await think({ today, deals, about, progress, turns: call.turns.slice(-TURNS_KEPT), waiting: waiting(call)?.spoken ?? null, next: readNext(call), canCallBack });
  return settle(call, thought, new Set(deals.map((d) => d.id)));
}

export function settle(call: CallState, thought: Thought, deals: Set<string>): Outcome {
  const jobs: Job[] = [];
  let say = thought.say;
  if (thought.callback) call.callback = true;
  const notes = thought.tell.filter((t) => deals.has(t.deal));

  const deal = call.reading, first = waiting(call);
  if (deal && first) {
    const w = workOn(call.work, deal);
    if (thought.answer === "yes" && !first.heard) {
      // They said yes over the top of it. What they agreed to is not certain, so it is read once more.
      first.heard = true;
      return speak(call, `Just so we're sure. ${first.spoken}`, [], false);
    }
    if (thought.answer === "yes" && !first.toolUseId) {
      notes.splice(0, notes.length, ...notes.filter((n) => n.deal !== deal));
      jobs.push({ deal, kind: "tell", words: SEND, plain: true });
      w.maySend = true;
      w.state = "being sent to AWS";
    } else if (thought.answer === "yes") {
      jobs.push({ deal, kind: "approve", pending: first });
      w.state = first.changes[0]?.field === OFFER.field ? "being sent to AWS" : "being saved";
    } else if (thought.answer === "no" && first.toolUseId) {
      const i = notes.findIndex((t) => t.deal === deal);
      const words = i >= 0 ? notes.splice(i, 1)[0]!.words : "";
      // A no without a correction is the end of it: what waited behind it would only bring the same changes back.
      if (!words) w.queued = [];
      jobs.push({ deal, kind: "reject", pending: first, words });
      w.state = words ? "the agent is writing it up" : "nothing yet";
    }
    if (thought.answer !== "none") { w.pending = null; call.reading = null; }
  }

  for (const t of notes) {
    const w = workOn(call.work, t.deal);
    if (busy(w) || w.pending) { w.queued.push(t.words); continue; }
    w.state = "the agent is writing it up";
    jobs.push({ deal: t.deal, kind: "tell", words: t.words });
  }

  const still = waiting(call);
  if (still) {
    if (thought.readStory && still.story) say = `${say} ${still.story} That's what I wrote. Is it right?`.trim();
    else if (!say) say = still.spoken;
    still.heard = true;
    return speak(call, say, jobs, false);
  }
  const next = nextReady(call);
  if (next) return speak(call, `${say} ${next}`.trim(), jobs, false);
  return speak(call, say || (jobs.length ? "All right, give me a moment." : "Sorry, say that once more?"), jobs, thought.bye && !needsThem(call));
}

/** Something still has to be heard and answered. Only a deal on its way to AWS gets there without them: a save is followed by a question. */
const needsThem = (call: CallState): boolean => Object.values(call.work).some((w) => w.pending !== null || (busy(w) && w.state !== "being sent to AWS"));
export const someoneBusy = (call: CallState): boolean => Object.values(call.work).some((w) => busy(w) || w.pending !== null);

/** What is read out right after the answer now being thought up. */
function readNext(call: CallState): string | null {
  return Object.entries(call.work).find(([deal, w]) => w.pending && deal !== call.reading)?.[1].pending!.spoken ?? null;
}

/** The next write that waits for a yes, now being read back. */
function nextReady(call: CallState): string | null {
  if (waiting(call)) return null;
  const ready = Object.entries(call.work).find(([, w]) => w.pending);
  if (!ready) return null;
  call.reading = ready[0];
  ready[1].pending!.heard = true;
  return ready[1].pending!.spoken;
}

function speak(call: CallState, say: string, jobs: Job[], bye: boolean): Outcome {
  if (say) call.turns.push({ who: "line", text: say });
  return { say, jobs, bye };
}

/** What became of a job, by the record itself and not by what the agent says about it. */
export type Was = "told" | "saved" | "sent" | "failed";

export function whatBecame(job: Job, before: Json, after: Json): Was {
  if (job.kind !== "approve") return "told";
  if (job.pending.changes[0]?.field === OFFER.field) {
    const review = String(((after["LifeCycle"] ?? {}) as Json)["ReviewStatus"]);
    return review === "Pending Submission" || review === "Action Required" ? "failed" : "sent";
  }
  return before["LastModifiedDate"] === after["LastModifiedDate"] ? "failed" : "saved";
}

/** Partner Central's agent has answered a job. What it wants to write is turned into a read-back; the rest is noted. */
export function answered(all: Record<string, Work>, dealId: string, company: string, record: Json, answer: Answer, was: Was): Job[] {
  const w = workOn(all, dealId);
  w.session = answer.session;
  w.agentSaid = answer.text;
  const nudged = w.nudged;
  w.nudged = false;
  if (answer.approval) {
    const r = readback(answer.approval, record, company);
    const pending: Pending = { toolUseId: answer.approval.toolUseId, tool: answer.approval.tool, spoken: "", changes: [], story: null, heard: false };
    if (r.may === "no") {
      Object.assign(w, { state: "nothing yet", agentSaid: r.why, maySend: false });
      return [{ deal: dealId, kind: "reject", pending, words: "" }];
    }
    Object.assign(pending, { spoken: r.spoken, changes: r.changes, story: r.story });
    if (w.maySend && isOffered(answer.approval)) {
      Object.assign(w, { maySend: false, state: "being sent to AWS" });
      return [{ deal: dealId, kind: "approve", pending }];
    }
    w.pending = pending;
    w.state = "waiting for the seller's yes";
    return [];
  }
  if (was === "told" && !nudged) {
    w.nudged = true;
    return [{ deal: dealId, kind: "tell", words: GO_AHEAD, plain: true }];
  }
  w.maySend = false;
  w.state = was === "sent" ? "sent to AWS" : was === "saved" ? "saved" : "nothing yet";
  const notes = more(all, dealId);
  if (was === "saved" && !notes.length) {
    const review = ((record["LifeCycle"] ?? {}) as Json)["ReviewStatus"];
    if (review === "Pending Submission" || review === "Action Required") w.pending = { toolUseId: "", tool: "offer", spoken: offer(company, review === "Action Required"), changes: [OFFER], story: null, heard: false };
  }
  return notes;
}

/** Notes that came in the meantime go to the agent now. */
export function more(all: Record<string, Work>, dealId: string): Job[] {
  const w = workOn(all, dealId);
  if (!w.queued.length || busy(w) || w.pending) return [];
  w.state = "the agent is writing it up";
  return [{ deal: dealId, kind: "tell", words: w.queued.splice(0).join(" ") }];
}

/** Said on its own when the line is quiet: a write that is ready, or null. */
export function speakUp(call: CallState): string | null {
  const text = nextReady(call);
  if (text) call.turns.push({ who: "line", text });
  return text;
}

/**
 * The seller talked over us: keep only what they heard, and don't count a yes to something they never heard. People
 * answer before a question is quite finished, so what has to have been heard is what changes, not the "right?" after it.
 */
export function interrupted(call: CallState, heardText: string): void {
  const last = call.turns[call.turns.length - 1];
  if (last?.who !== "line") return;
  const now = waiting(call);
  if (now && !heardEnough(last.text, heardText, now.spoken)) now.heard = false;
  last.text = heardText.trim() ? `${heardText.trim()} (cut off)` : "(cut off)";
}

const words = (t: string): string[] => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];

function heardEnough(spokenText: string, heardText: string, spoken: string): boolean {
  if (!spokenText.includes(spoken)) return true; // it was read out whole earlier; this was something else
  const question = spoken.match(/[^.?!]+\?$/)?.[0] ?? "";
  const statement = spoken.slice(0, spoken.length - question.length).trim() || spoken;
  const before = words(spokenText.slice(0, spokenText.lastIndexOf(spoken))).length;
  return words(heardText).length >= before + words(statement).length - 1;
}
