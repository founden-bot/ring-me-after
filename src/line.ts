/**
 * One seller and their phone line, kept in a Durable Object: their deals as Partner Central has them, the call that is
 * on, the work Partner Central's agent is doing meanwhile, and everyone watching the page.
 *
 * The agent takes ten to thirty seconds for a write. On a phone that is an age, so it works behind the conversation:
 * the call goes on about what is still missing or about the next deal, and when a write is ready it is read back at the
 * first quiet moment. When AWS answers a deal after the call, the seller's phone rings again.
 */
import { DurableObject } from "cloudflare:workers";
import { type Thought, think } from "./brain.ts";
import { type CallState, type Job, type Work, answered, hear, interrupted, newCall, note, someoneBusy, speakUp, whatBecame } from "./call.ts";
import { type Deal, deal, practiceDeals } from "./deals.ts";
import type { Env } from "./index.ts";
import { type Json, type Step, ask, decide, makeDeal, open, playReview, read } from "./partner.ts";
import type { Change } from "./readback.ts";
import { placeCall } from "./twilio.ts";

const CUE_AFTER_MS = 1_900;
const QUIET_BEFORE_NEWS_MS = 1_400;
const ASK_AGAIN_AFTER_MS = 8_000;
const AWS_ANSWERS_AFTER_MS = 30_000;
const AWS_NEWS_IS_LATE_AFTER_MS = 20_000;
const FORGET_AFTER_MS = 14 * 86_400_000;
const WORDS_FORGOTTEN_AFTER_MS = 24 * 3_600_000;
const AWS_ASKS = "Who on the customer's technical team will join our solutions architect for the review, and when does the customer decide?";

/** Why the phone rings: they rang us, a meeting ended, AWS answered, or something they said yes to did not go through. */
export type Why = "rang" | "meeting" | "aws" | "stuck";

interface Kept {
  records: Json[];
  work: Record<string, Work>;
  about: string;
  log: { at: number; deal: string; what: string; changes: Change[]; story: string | null; seconds: number }[];
  steps: (Step & { at: number; deal: string })[];
  talk: { who: "seller" | "line"; text: string; at: number }[];
  calls: number;
  lastCallAt: number;
  /** The number to ring when AWS answers, held only until that call is placed. */
  ringBack: string | null;
  /** The practice line plays AWS's side: which deal, when, and how often it has answered. */
  review: { deal: string; at: number; told: boolean } | null;
  reviews: number;
}

interface OnThePhone {
  socket: WebSocket;
  caller: string;
  number: string;
  canCallBack: boolean;
  testing: boolean;
  startedAt: number;
  state: CallState;
  heard: string[];
  news: string[];
  thinking: boolean;
  /** Our voice is on. */
  speaking: boolean;
  /** Theirs is on. */
  talking: boolean;
  quiet: ReturnType<typeof setTimeout> | null;
  silence: ReturnType<typeof setTimeout> | null;
  asked: number;
  limit: ReturnType<typeof setTimeout> | null;
}

const fresh = (): Kept => ({ records: [], work: {}, about: "", log: [], steps: [], talk: [], calls: 0, lastCallAt: 0, ringBack: null, review: null, reviews: 0 });
const speakingTime = (text: string): number => 1_200 + text.length * 52;

export class SellerLine extends DurableObject<Env> {
  private kept: Kept = fresh();
  private phone: OnThePhone | null = null;
  private filling: Promise<void> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.kept = (await ctx.storage.get<Kept>("kept")) ?? fresh(); });
  }

  override async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    if (pathname.startsWith("/live/")) {
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify(this.view()));
    } else {
      server.accept();
      server.addEventListener("message", (e) => void this.fromTwilio(server, String(e.data)));
      server.addEventListener("close", () => void this.hungUp(server));
      server.addEventListener("error", () => void this.hungUp(server));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  // The page only listens. These exist so a sleeping object can hold its sockets.
  override webSocketMessage(): void {}
  override webSocketClose(ws: WebSocket): void {
    try { ws.close(); } catch { /* it is closed already */ }
  }

  private get deals(): Deal[] { return this.kept.records.map(deal); }
  private company(id: string): string { return this.deals.find((d) => d.id === id)?.company ?? id; }

  view() {
    const { log, steps, talk, calls, work, about } = this.kept;
    const reading = this.phone?.state.reading ?? null;
    const p = reading ? work[reading]?.pending : null;
    return {
      deals: this.deals.map((d) => ({ ...d, state: work[d.id]?.state ?? "nothing yet" })), about, log: log.slice(0, 12), steps: steps.slice(0, 14), talk: talk.slice(-40), calls,
      onThePhone: this.phone !== null, practice: this.env.PRACTICE === "yes", waiting: p && reading ? { company: this.company(reading), changes: p.changes, story: p.story } : null,
    };
  }

  private async save(): Promise<void> {
    await this.ctx.storage.put("kept", this.kept);
    const view = JSON.stringify(this.view());
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(view); } catch { /* that viewer left */ }
    }
  }

  /** The seller's deals: their real open ones, or on the practice line two made-up ones of their own in AWS's sandbox. */
  fill(): Promise<void> {
    if (this.kept.records.length && this.env.PRACTICE === "yes") return Promise.resolve();
    return (this.filling ??= (async () => {
      try {
        if (this.env.PRACTICE === "yes") {
          const ids = await Promise.all(practiceDeals().map((d) => makeDeal(this.env, d)));
          this.kept.records = await Promise.all(ids.map((id) => read(this.env, id)));
        } else this.kept.records = await open(this.env);
        this.kept.about ||= String(this.kept.records[0]?.["Id"] ?? "");
        await this.env.DESK.getByName("desk").keep(this.ctx.id.name ?? "", this.deals.map((d) => d.id));
        await this.save();
      } finally { this.filling = null; }
    })());
  }

  // ---- The phone ----

  private async fromTwilio(socket: WebSocket, data: string): Promise<void> {
    let m: Json;
    try { m = JSON.parse(data) as Json; } catch { return; }
    switch (m["type"]) {
      case "setup": return this.answers(socket, m);
      case "prompt": if (m["last"] !== false) return this.said(String(m["voicePrompt"] ?? "")); return;
      case "interrupt": if (this.phone) interrupted(this.phone.state, String(m["utteranceUntilInterrupt"] ?? "")); return;
      case "dtmf": return this.said(m["digit"] === "1" ? "Yes." : m["digit"] === "2" ? "No." : "");
      case "info":
        if (m["name"] === "agentSpeaking" || m["name"] === "clientSpeaking") this.speaking(m["name"] === "agentSpeaking", m["value"] === "on");
        return;
      case "error": console.error("Twilio reports", m["description"]);
    }
  }

  private async answers(socket: WebSocket, m: Json): Promise<void> {
    const p = (m["customParameters"] ?? {}) as Record<string, string>;
    const why = (p["why"] ?? "rang") as Why;
    const state = newCall();
    state.work = this.kept.work;
    if (this.kept.talk.length) {
      const earlier = this.kept.talk.slice(-24).map((x) => `${x.who === "seller" ? "Seller" : "You"}: ${x.text}`).join("\n");
      state.turns.push({ who: "note", text: `Earlier today you spoke on the phone. Don't ask again what was answered then.\n${earlier}` });
    }
    this.phone = {
      socket, state, number: String((why === "rang" ? m["from"] : m["to"]) ?? ""), caller: p["caller"] ?? "", canCallBack: p["canCallBack"] === "yes", testing: p["testing"] === "yes",
      startedAt: Date.now(), heard: [], news: [], thinking: false, speaking: false, talking: false, quiet: null, silence: null, asked: 0,
      limit: setTimeout(() => void this.timeIsUp(), Number(this.env.MINUTES_A_CALL) * 60_000),
    };
    this.kept.calls += 1;
    this.say(this.greeting(why, p["code"] ?? ""));
    await this.save();
    await this.fill();
  }

  private greeting(why: Why, code: string): string {
    const d = this.deals.find((x) => x.id === this.kept.about);
    const asked = this.deals.find((x) => x.asked), approved = this.deals.find((x) => x.review === "Approved");
    if (why === "aws" && asked) { this.kept.about = asked.id; return `Hi, AWS answered on ${asked.company}. They ask: ${asked.asked}`; }
    if (why === "aws" && approved) { this.kept.about = approved.id; return `Good news. AWS took on ${approved.company}, so their sales team is on it with you. Anything to add before you talk to them?`; }
    if (why === "stuck") return `Hi, it's Ring Me After. What you said yes to at ${d?.company ?? "your customer"} did not go through, so nothing changed there. Shall I tell you why?`;
    if (why === "meeting") return `Hi, it's Ring Me After. Your meeting at ${d?.company ?? "your customer"} just ended. How did it go?`;
    if (this.env.PRACTICE === "yes" && this.kept.calls === 1) {
      return `Hi, this is Ring Me After, a practice line with made-up customers. To watch along, type ${code.split("").join(" ")} on the page. You just came out of a meeting at Harbor Lane Clinics. They remind patients of their appointments from an old server, and want to move that to AWS. How did it go?`;
    }
    if (asked) return `Hello again. AWS asks about ${asked.company}: ${asked.asked}`;
    const pending = speakUpText(this.phone!.state);
    return pending ? `Hello again. We were cut off before your yes. ${pending}` : "Hello again. Which customer is this about?";
  }

  private say(text: string): void {
    const phone = this.phone;
    if (!phone || !text) return;
    const turns = phone.state.turns;
    if (turns[turns.length - 1]?.text !== text) turns.push({ who: "line", text });
    this.kept.talk.push({ who: "line", text, at: Date.now() });
    phone.socket.send(JSON.stringify({ type: "text", token: text, last: true }));
  }

  /** The line tells who is speaking. News and questions wait until both have stopped. */
  private speaking(ours: boolean, on: boolean): void {
    const phone = this.phone;
    if (!phone) return;
    phone[ours ? "speaking" : "talking"] = on;
    this.listen(phone);
  }

  private listen(phone: OnThePhone): void {
    if (phone.quiet) clearTimeout(phone.quiet);
    if (phone.silence) clearTimeout(phone.silence);
    phone.quiet = phone.silence = null;
    if (phone.speaking || phone.talking) return;
    phone.quiet = setTimeout(() => void this.tellNews(phone), QUIET_BEFORE_NEWS_MS);
    if (phone.asked < 3) phone.silence = setTimeout(() => void this.askAgain(phone), ASK_AGAIN_AFTER_MS);
  }

  /** A write that is ready, or what became of one: said at the first quiet moment, never into a sentence. */
  private async tellNews(phone: OnThePhone): Promise<void> {
    if (this.phone !== phone || phone.thinking || phone.speaking || phone.talking || phone.heard.length) return;
    const news = phone.news.splice(0).filter(Boolean).join(" ");
    const ready = speakUp(phone.state);
    const text = [news, ready].filter(Boolean).join(" ");
    if (!text) return;
    if (news && ready) phone.state.turns.pop();
    this.say(text);
    await this.save();
  }

  private async askAgain(phone: OnThePhone): Promise<void> {
    if (this.phone !== phone || phone.thinking || phone.speaking || phone.talking) return;
    phone.asked += 1;
    const deal = phone.state.reading, pending = deal ? phone.state.work[deal]?.pending : null;
    if (pending) { pending.heard = true; this.say(`Sorry, I didn't hear an answer. ${pending.spoken}`); }
    else if (someoneBusy(phone.state)) this.say(phone.asked === 1 ? "Still writing it up. A few more seconds." : "Nearly there.");
    else if (phone.asked === 1) this.say("I'm still here. Anything else from the meeting?");
    else return;
    await this.save();
  }

  private async said(text: string): Promise<void> {
    const phone = this.phone;
    if (!phone || !text.trim()) return;
    if (phone.silence) clearTimeout(phone.silence);
    if (phone.quiet) clearTimeout(phone.quiet);
    phone.asked = 0;
    phone.heard.push(text.trim());
    this.kept.talk.push({ who: "seller", text: text.trim(), at: Date.now() });
    await this.save();
    await this.think(phone);
  }

  /** Answers what was heard, or a note about what happened behind the call. The turn under way takes new words with it. */
  private async think(phone: OnThePhone, happened?: string): Promise<void> {
    if (phone.thinking) return;
    phone.thinking = true;
    try {
      if (happened && !phone.heard.length) await this.turn(phone, happened);
      while (phone.heard.length && this.phone === phone) await this.turn(phone);
    } finally {
      phone.thinking = false;
      this.listen(phone);
    }
  }

  private async turn(phone: OnThePhone, happened?: string): Promise<void> {
    const words = happened ?? phone.heard.splice(0).join(" ");
    const cue = setTimeout(() => {
      try { phone.socket.send(JSON.stringify({ type: "play", source: `${this.env.PUBLIC_URL}/hm.mp3`, preemptible: true, interruptible: true })); } catch { /* they hung up */ }
    }, CUE_AFTER_MS);
    try {
      await this.fill();
      const out = await hear(
        async (a) => {
          const thought: Thought = await think(phone.testing && this.env.TEST_BRAIN_URL ? { BRAIN_URL: this.env.TEST_BRAIN_URL } : this.env, a);
          clearTimeout(cue);
          // Still in the middle of telling it: hear them out before a word is said.
          for (let i = 0; i < 40 && phone.talking && !phone.heard.length; i++) await new Promise((r) => setTimeout(r, 200));
          // They went on talking while this was being thought: the answer is to half a sentence, so it is dropped.
          if (phone.heard.length) throw new Superseded();
          return thought;
        },
        this.deals, this.kept.about, phone.state, words, phone.canCallBack, new Date().toISOString().slice(0, 10), happened ? "note" : "seller",
      );
      if (phone.state.callback && phone.canCallBack) this.kept.ringBack = phone.number;
      this.say(out.say);
      this.start(out.jobs);
      await this.save();
      if (out.bye) { phone.asked = 9; setTimeout(() => this.hangUp(phone), speakingTime(out.say)); }
    } catch (e) {
      if (e instanceof Superseded) {
        phone.state.turns.pop();
        if (!happened) phone.heard.unshift(words);
        return;
      }
      console.error("A turn failed", e instanceof Error ? e.message : e);
      this.say("Sorry, I lost my thread for a moment. Could you say that again?");
      await this.save();
    } finally {
      clearTimeout(cue);
    }
  }

  private hangUp(phone: OnThePhone): void {
    try { phone.socket.send(JSON.stringify({ type: "end" })); } catch { /* the line is down already */ }
  }

  private async timeIsUp(): Promise<void> {
    const phone = this.phone;
    if (!phone) return;
    const bye = "That's all the time this practice line gives one call. Everything you said yes to is saved. Ring again any time.";
    this.say(bye);
    await this.save();
    setTimeout(() => this.hangUp(phone), speakingTime(bye));
  }

  private async hungUp(socket: WebSocket): Promise<void> {
    const phone = this.phone;
    if (!phone || phone.socket !== socket) return;
    this.phone = null;
    for (const t of [phone.limit, phone.silence, phone.quiet]) if (t) clearTimeout(t);
    this.kept.lastCallAt = Date.now();
    if (this.kept.review) this.kept.review.at = Date.now() + AWS_ANSWERS_AFTER_MS;
    await this.save();
    await this.wake();
    await this.env.DESK.getByName("desk").spent(phone.caller, (Date.now() - phone.startedAt) / 1000);
  }

  // ---- Partner Central's agent, working behind the call ----

  private start(jobs: Job[]): void {
    for (const j of jobs) this.ctx.waitUntil(this.work(j));
  }

  private async work(job: Job): Promise<void> {
    const company = this.company(job.deal), w = this.kept.work[job.deal]!;
    const began = Date.now();
    const seen = (s: Step) => {
      const last = this.kept.steps[0];
      if (s.passed !== undefined && last?.tool === s.tool) Object.assign(last, { passed: s.passed, of: s.of });
      else this.kept.steps.unshift({ ...s, deal: job.deal, at: Date.now() });
      this.kept.steps.length = Math.min(this.kept.steps.length, 30);
      void this.save();
    };
    const asked = this.deals.find((d) => d.id === job.deal)?.asked;
    const written = (words: string) => note(job.deal, company, new Date().toISOString().slice(0, 10), asked ? `AWS's review is back with us (Action Required). They ask: "${asked}" The answer, for the customer business problem:\n${words}` : words);
    try {
      const before = await read(this.env, job.deal);
      this.keepRecord(before);
      const answer =
        job.kind === "tell" ? await ask(this.env, w.session, job.plain ? job.words : written(job.words), seen)
        : job.kind === "approve" ? await decide(this.env, w.session!, job.pending.toolUseId, "approve", null, seen)
        : await decide(this.env, w.session!, job.pending.toolUseId, "reject", job.words ? written(job.words) : "The seller did not agree. Write nothing for now.", seen);
      const after = job.kind === "approve" ? await read(this.env, job.deal) : before;
      this.keepRecord(after);
      const was = whatBecame(job, before, after), sent = was === "sent";
      if (job.kind === "approve" && was !== "failed") {
        this.kept.log.unshift({ at: Date.now(), deal: job.deal, what: sent ? "Sent to AWS for co-sell" : "Saved in Partner Central", changes: job.pending.changes, story: job.pending.story, seconds: Math.round((Date.now() - began) / 1000) });
      }
      const next = answered(this.kept.work, job.deal, company, after, answer, was);
      if (this.phone && !answer.approval && !next.length) {
        if (sent) this.phone.news.push(this.withAws(company));
        else if (was === "saved") this.phone.news.push(w.pending ? "" : "Saved.");
        // Nothing was written, and the agent says why. The seller hears it as something they can answer.
        else if (was === "failed") void this.think(this.phone, `Partner Central did not take that for ${company}: nothing changed there. Tell the seller so in one short sentence, with the reason the agent gives.`);
        else if (job.kind === "tell") void this.think(this.phone, `Partner Central's agent wrote nothing for ${company} yet. Tell the seller in one short sentence what it still needs, and ask for it.`);
      }
      if (sent && this.env.PRACTICE === "yes") this.kept.review = { deal: job.deal, at: Date.now() + AWS_ANSWERS_AFTER_MS, told: false };
      if (sent && !this.phone) await this.wake();
      if (was === "failed" && !this.phone) await this.stuck(job.deal);
      this.start(next);
    } catch (e) {
      console.error("Partner Central", job.kind, e instanceof Error ? e.message : e);
      const words = job.kind === "approve" ? "" : job.words;
      Object.assign(w, { state: "nothing yet", session: null, pending: null, maySend: false, nudged: false, agentSaid: "Partner Central did not answer, so nothing was written." });
      if (words) w.queued.unshift(words);
      // A turned-down change that could not be turned down is not written either, and the next note starts afresh.
      if (job.kind !== "reject" || words) this.phone?.news.push(`Partner Central didn't answer for ${company}, so nothing changed there. I kept what you said. Shall I try again?`);
      if (job.kind !== "reject" && !this.phone) await this.stuck(job.deal);
    }
    await this.save();
    if (this.phone) this.listen(this.phone);
  }

  /** They hung up on a yes that did not go through: the page says so, and the phone rings if they wanted to be rung. */
  private async stuck(deal: string): Promise<void> {
    this.kept.about = deal;
    this.kept.log.unshift({ at: Date.now(), deal, what: "Did not go through, nothing changed", changes: [], story: null, seconds: 0 });
    await this.save();
    if (this.kept.ringBack) await this.ring(this.kept.ringBack, "stuck");
  }

  private withAws(company: string): string {
    return this.phone?.canCallBack && !this.kept.ringBack ? `${company} is with AWS now. Shall I ring you when they answer?` : `${company} is with AWS now.`;
  }

  private keepRecord(record: Json): void {
    const i = this.kept.records.findIndex((r) => r["Id"] === record["Id"]);
    if (i >= 0) this.kept.records[i] = record; else this.kept.records.push(record);
  }

  // ---- After the call ----

  /** A meeting ended: the phone rings. The number is used for this call and not kept. */
  async meetingEnded(number: string, company: string): Promise<boolean> {
    await this.fill();
    const d = this.deals.find((x) => x.company.toLowerCase() === company.toLowerCase());
    if (d) this.kept.about = d.id;
    await this.save();
    return this.ring(number, "meeting");
  }

  private ring(number: string, why: Why): Promise<boolean> {
    return placeCall(this.env, this.env.PHONE_NUMBER, number, `${this.env.PUBLIC_URL}/voice/out/${this.ctx.id.name}?why=${why}`);
  }

  /** AWS changed something about a deal. If it answered a co-sell, the seller's phone rings, once for each answer. */
  async awsSpoke(id: string): Promise<void> {
    const record = await read(this.env, id), now = deal(record);
    // Read after the wait: AWS sends more than one event for a change, and only the first may make the phone ring.
    const old = this.deals.find((d) => d.id === id);
    this.keepRecord(record);
    const answeredNow = old?.review !== now.review && ["Approved", "Action Required", "Rejected"].includes(now.review);
    // The agent's session still believes the deal is where it was before AWS answered, so the next note opens a new one.
    if (answeredNow && this.kept.work[id]) Object.assign(this.kept.work[id], { session: null, state: "nothing yet", agentSaid: "" });
    if (answeredNow) this.kept.log.unshift({ at: Date.now(), deal: id, what: now.review === "Action Required" ? `AWS asks: ${now.asked}` : `AWS: ${now.review.toLowerCase()}`, changes: [], story: null, seconds: 0 });
    if (this.kept.review?.deal === id && answeredNow) this.kept.review = null;
    const to = this.kept.ringBack;
    if (answeredNow && to && !this.phone) this.kept.ringBack = null;
    await this.save();
    if (answeredNow && to && !this.phone) await this.ring(to, "aws");
  }

  private async wake(): Promise<void> {
    await this.ctx.storage.setAlarm(this.kept.review ? this.kept.review.at : Date.now() + WORDS_FORGOTTEN_AFTER_MS);
  }

  override async alarm(): Promise<void> {
    if (this.phone) return;
    const r = this.kept.review, now = Date.now();
    if (r && now >= r.at) {
      if (!r.told) {
        // The first time AWS asks for something, the second time it says yes. The event that follows makes the phone ring.
        this.kept.reviews += 1;
        await playReview(this.env, r.deal, this.kept.reviews === 1 ? "Action Required" : "Approved", this.kept.reviews === 1 ? AWS_ASKS : "Thank you, that is what we needed.");
        if (this.kept.review) Object.assign(this.kept.review, { told: true, at: Date.now() + AWS_NEWS_IS_LATE_AFTER_MS });
      } else await this.awsSpoke(r.deal);
      await this.save();
      return this.wake();
    }
    if (r) return this.wake();
    if (now - this.kept.lastCallAt >= FORGET_AFTER_MS) return this.ctx.storage.deleteAll();
    this.kept.talk = [];
    this.kept.ringBack = null;
    await this.save();
    await this.ctx.storage.setAlarm(this.kept.lastCallAt + FORGET_AFTER_MS);
  }
}

const speakUpText = (state: CallState): string | null => {
  const text = speakUp(state);
  if (text) state.turns.pop();
  return text;
};

class Superseded extends Error {}
