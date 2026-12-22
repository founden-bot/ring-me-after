/**
 * What a write would really change, in words for the phone and rows for the page.
 *
 * It is built from two things only: the fields the agent put in its request, and the record as Partner Central has it
 * now. The agent's own summary is never used, because a summary can leave out the one change nobody asked for. A field
 * that stays the same is left out, a field that changes is always named, and a write this file cannot read back is
 * refused.
 */
import type { Approval, Json } from "./partner.ts";

export interface Change {
  field: string;
  from: string;
  to: string;
}

export type Readback =
  | { may: "ask"; spoken: string; changes: Change[]; story: string | null }
  | { may: "no"; why: string };

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export function day(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d\d)-(\d\d)/);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : iso;
}

/** Partner Central keeps next steps as "01/14/27: what". On the phone that is "January 14: what". */
export const nextStep = (text: string): string =>
  text.replace(/\b(\d\d)\/(\d\d)\/(?:20)?(\d\d)\b/g, (_, m: string, d: string, y: string) => day(`20${y}-${m}-${d}`)).replace(/\b\d{4}-\d\d-\d\d\b/g, day);

export const amount = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

const at = (record: unknown, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o as Json | undefined)?.[k], record);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const and = (parts: string[]): string => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);

interface Money { Amount?: string; CurrencyCode?: string; Frequency?: string; TargetCompany?: string }
const money = (v: unknown): string => {
  const m = (Array.isArray(v) ? v[0] : v) as Money | undefined;
  if (!m?.Amount) return "";
  const unit = !m.CurrencyCode || m.CurrencyCode === "USD" ? "dollars" : m.CurrencyCode;
  return `${amount(Number(m.Amount))} ${unit}${m.Frequency === "Monthly" ? " a month" : m.Frequency ? ` (${m.Frequency.toLowerCase()})` : ""}`;
};

interface Contact { FirstName?: string; LastName?: string; BusinessTitle?: string; Email?: string; Phone?: string }
const person = (c: Contact): string => [[c.FirstName, c.LastName].filter(Boolean).join(" "), c.BusinessTitle].filter(Boolean).join(", ");
export const contacts = (v: unknown): string[] => (Array.isArray(v) ? (v as Contact[]).map(person).filter(Boolean) : []);

const need = (v: string): string => v.replace(/^.* - /, "").toLowerCase();

const STORY = "Project.CustomerBusinessProblem";

/** The fields a seller would ask about, each with its own way of being said. */
const FIELDS: { path: string; field: string; show: (v: unknown) => string; say: (to: string, from: string) => string }[] = [
  { path: "Project.Title", field: "Title", show: String, say: (to) => `the title becomes ${to}` },
  { path: "LifeCycle.Stage", field: "Stage", show: String, say: (to, from) => (from ? `the stage goes from ${from} to ${to}` : `the stage is ${to}`) },
  { path: "LifeCycle.TargetCloseDate", field: "Close date", show: (v) => day(String(v)), say: (to, from) => (from ? `the close date moves from ${from} to ${to}` : `it closes on ${to}`) },
  { path: "Project.ExpectedCustomerSpend", field: "AWS spend", show: money, say: (to, from) => (from ? `the AWS spend goes from ${from.replace(/ dollars a month$/, "")} to ${to}` : `the AWS spend is ${to}`) },
  { path: "LifeCycle.NextSteps", field: "Next step", show: (v) => nextStep(String(v)), say: (to) => `the next step is ${to.replace(/^(\w+ \d+): (.)/, (_, d: string, c: string) => `${d}, ${c.toLowerCase()}`).replace(/\.$/, "")}` },
  { path: "Customer.Contacts", field: "Contacts", show: (v) => contacts(v).join("; "), say: () => "" },
  { path: "PrimaryNeedsFromAws", field: "Help from AWS", show: (v) => list(v).map(need).join(", "), say: (to) => `you ask AWS for ${to}` },
  { path: "Project.OtherSolutionDescription", field: "Your solution", show: String, say: (to) => `your solution is ${to}` },
  { path: "Project.CustomerUseCase", field: "Use case", show: String, say: (to) => `the use case is ${to}` },
  { path: "Project.CompetitorName", field: "Competitor", show: (v) => String(v).replace(/^\*/, ""), say: (to) => (to === "Other" ? "" : `the competitor is ${to}`) },
  { path: "Project.OtherCompetitorNames", field: "Other competitor", show: String, say: (to) => `what they might choose instead is ${to.replace(/ ?\(.*?\)/g, "").replace(/^(their )?current/i, "their current")}` },
  { path: "Project.DeliveryModels", field: "Delivery", show: (v) => list(v).join(", "), say: (to) => `delivery is ${to}` },
  { path: STORY, field: "Why they need it", show: String, say: () => "" },
];

/** Everything in the request that no line above speaks for, down to its leaves, so nothing goes in unseen. */
function others(payload: Json, record: Json | null, known: Set<string>, prefix = ""): Change[] {
  const out: Change[] = [];
  for (const [k, v] of Object.entries(payload)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (known.has(path) || NOT_A_CHANGE.has(path)) continue;
    const old = at(record, path);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) out.push(...others(v as Json, record, known, path));
    else if (!same(v, old)) out.push({ field: path.split(".").pop()!.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase(), from: old === undefined ? "" : text(old), to: text(v) });
  }
  return out;
}
const NOT_A_CHANGE = new Set(["Identifier", "Catalog", "ClientToken", "LastModifiedDate"]);
const text = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) && v.every((x) => typeof x !== "object") ? v.join(", ") : JSON.stringify(v));

const WRITES = new Set(["update_opportunity_enhanced", "update_opportunity"]);
const SUBMITS = new Set(["start_engagement_from_opportunity_task", "submit_opportunity"]);

export function readback(approval: Approval, record: Json, company: string): Readback {
  const { tool, payload } = approval;
  const id = String(record["Id"] ?? "");
  if (payload["Identifier"] !== id) return { may: "no", why: `This would touch a deal we are not talking about. Only ${company} is meant.` };

  if (SUBMITS.has(tool)) {
    const s = (payload["AwsSubmission"] ?? payload) as { InvolvementType?: string; Visibility?: string };
    const coSell = s.InvolvementType !== "For Visibility Only";
    const seen = s.Visibility === "Limited" ? "Their sales team sees only the outline" : "Their sales team sees all of it";
    return {
      may: "ask", story: null, changes: [coSell ? OFFER : { ...OFFER, to: "For visibility only" }],
      spoken: `Now I'd send ${company} to AWS${coSell ? " to sell it together" : ", only so they know about it"}. ${seen}. Send it?`,
    };
  }
  if (!WRITES.has(tool)) return { may: "no", why: `The change is of a kind this line cannot read back to you (${tool}), so it stays out.` };

  const changes: Change[] = [], said: string[] = [];
  let story: string | null = null;
  for (const f of FIELDS) {
    const v = at(payload, f.path);
    if (v === undefined || v === null) continue;
    const old = at(record, f.path);
    const to = f.show(v), from = old === undefined || old === null ? "" : f.show(old);
    if (to === from) continue;
    changes.push({ field: f.field, from, to });
    if (f.path === STORY) { story = to; continue; }
    if (f.path === "Customer.Contacts") {
      const had = new Set(contacts(old)), now = contacts(v);
      const added = now.filter((p) => !had.has(p)), gone = [...had].filter((p) => !now.includes(p));
      if (added.length) said.push(`${and(added)} ${added.length > 1 ? "go" : "goes"} on as ${added.length > 1 ? "contacts" : "a contact"}`);
      if (gone.length) said.push(`${and(gone)} ${gone.length > 1 ? "come" : "comes"} off the contacts`);
      continue;
    }
    const words = to ? f.say(to, from) : `the ${f.field === "AWS spend" ? f.field : f.field.toLowerCase()} is left empty`;
    if (words) said.push(words);
  }
  const rest = others(payload, record, new Set(FIELDS.map((f) => f.path)));
  for (const c of rest) { changes.push(c); said.push(`${c.field} becomes ${c.to}`); }
  if (!changes.length) return { may: "no", why: `Nothing would change at ${company}.` };
  const added = story ? addition(String(at(record, STORY) ?? ""), story) : null;
  if (story && !added) said.push(`${said.length ? "and " : ""}I wrote up why they need it, which I can read to you`);
  const facts = said.length ? `${said.join(", ")}. ` : "";
  return { may: "ask", spoken: `For ${company}: ${facts}${added ? `${facts ? "And " : ""}I'd add: ${added} ` : ""}Is that right?`, changes, story };
}

/** When only a few words of the story are new, they are said. A story written from scratch is long: it shows on the page, and is read out when asked. */
function addition(old: string, now: string): string | null {
  const sentences = (s: string) => s.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g)?.map((x) => x.trim()) ?? [];
  const had = new Set(sentences(old)), fresh = sentences(now).filter((s) => !had.has(s)).join(" ");
  return had.size && fresh && fresh.split(/\s+/).length <= 45 ? nextStep(fresh) : null;
}

/** The question whether to send a deal, asked once it is saved. The yes to it covers this submission and no other. */
export const OFFER: Change = { field: "Sent to AWS", from: "No", to: "For co-sell" };
export const offer = (company: string, again: boolean): string =>
  again ? `Saved. Shall I send ${company} back to AWS?` : `Saved. Shall I send ${company} to AWS, so you sell it together? Their sales team sees all of it.`;
export const isOffered = (approval: Approval): boolean => {
  const s = approval.payload["AwsSubmission"] as { InvolvementType?: string; Visibility?: string } | undefined;
  return SUBMITS.has(approval.tool) && s?.InvolvementType === "Co-Sell" && s.Visibility === "Full";
};
