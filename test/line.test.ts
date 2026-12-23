import { describe, expect, it } from "vitest";
import type { Thought } from "../src/brain.ts";
import { type CallState, answered, interrupted, newCall, settle, speakUp, whatBecame, workOn } from "../src/call.ts";
import { PRACTICE } from "../src/deals.ts";
import type { Answer, Json } from "../src/partner.ts";
import { readback } from "../src/readback.ts";

const ID = "O1", CO = "Harbor Lane Clinics";
const record = (life: Json = {}): Json => ({ ...structuredClone(PRACTICE[0]!), Id: ID, LifeCycle: { ...(PRACTICE[0]!["LifeCycle"] as Json), ReviewStatus: "Pending Submission", ...life } });
const wants = (tool: string, payload: Json, toolUseId = "t1"): Answer => ({ session: "s", text: "", approval: { toolUseId, tool, payload } });
const done: Answer = { session: "s", text: "Saved.", approval: null };
const update = (payload: Json, id?: string) => wants("update_opportunity_enhanced", { Identifier: ID, ...payload }, id);
const submit = (extra: Json = {}, id = "t9") => wants("start_engagement_from_opportunity_task", { Identifier: ID, ClientToken: "c", AwsSubmission: { InvolvementType: "Co-Sell", Visibility: "Full", ...extra } }, id);
const thought = (t: Partial<Thought>): Thought => ({ say: "", tell: [], answer: "none", readStory: false, callback: false, bye: false, ...t });
const spend = (n: string) => ({ Project: { ExpectedCustomerSpend: [{ Amount: n, CurrencyCode: "USD", Frequency: "Monthly", TargetCompany: "AWS" }] } });
const deals = new Set([ID]);

function reading(answer: Answer): CallState {
  const call = newCall();
  workOn(call.work, ID).state = "the agent is writing it up";
  answered(call.work, ID, CO, record(), answer, "told");
  speakUp(call);
  return call;
}

describe("what is read back", () => {
  it("names a change the agent slipped in", () => {
    const r = readback(update({ LifeCycle: { TargetCloseDate: "2027-04-30" }, ...spend("6000") }).approval!, record(), CO);
    expect(r).toMatchObject({ may: "ask", spoken: "For Harbor Lane Clinics: the close date moves from March 31 to April 30, the AWS spend goes from 4,000 to 6,000 dollars a month. Is that right?" });
  });
  it("says that a field is left empty", () => {
    const r = readback(update({ LifeCycle: { NextSteps: "" } }).approval!, record({ NextSteps: "11/20/26: Send the price." }), CO);
    expect(r.may === "ask" && r.spoken).toBe("For Harbor Lane Clinics: the next step is left empty. Is that right?");
  });
  it("leaves out what stays the same", () => {
    const r = readback(update({ LifeCycle: { TargetCloseDate: "2027-03-31" }, ...spend("6000") }).approval!, record(), CO);
    expect(r.may === "ask" && r.changes.map((c) => c.field)).toEqual(["AWS spend"]);
  });
  it("names a field it has no sentence for", () => {
    const r = readback(update({ NationalSecurity: "Yes" }).approval!, record(), CO);
    expect(r.may === "ask" && r.spoken).toContain("national security becomes Yes");
  });
  it("says dates and contacts the way people do", () => {
    const r = readback(update({ LifeCycle: { NextSteps: "01/14/27: Architecture review with Marcus Oyelaran." }, Customer: { Contacts: [{ FirstName: "Joan", LastName: "Whitfield", BusinessTitle: "Operations Director" }] } }).approval!, record(), CO);
    expect(r.may === "ask" && r.spoken).toBe("For Harbor Lane Clinics: the next step is January 14, architecture review with Marcus Oyelaran, Joan Whitfield, Operations Director goes on as a contact. Is that right?");
  });
  it("says the words added to a story, and only those", () => {
    const old = (record()["Project"] as Json)["CustomerBusinessProblem"] as string;
    const r = readback(update({ Project: { CustomerBusinessProblem: `${old} The customer decides on 2027-02-12.` } }).approval!, record(), CO);
    expect(r.may === "ask" && r.spoken).toBe("For Harbor Lane Clinics: I'd add: The customer decides on February 12. Is that right?");
  });
  it("refuses another deal, an unknown kind of write, and a write that changes nothing", () => {
    expect(readback(wants("update_opportunity_enhanced", { Identifier: "O2", ...spend("1") }).approval!, record(), CO).may).toBe("no");
    expect(readback(wants("create_benefit_application", { Identifier: ID }).approval!, record(), CO).may).toBe("no");
    expect(readback(update(spend("4000")).approval!, record(), CO).may).toBe("no");
  });
});

describe("a yes", () => {
  it("approves exactly the request that was read back", () => {
    const out = settle(reading(update(spend("6000"), "tool-7")), thought({ answer: "yes" }), deals);
    expect(out.jobs).toMatchObject([{ kind: "approve", pending: { toolUseId: "tool-7" } }]);
  });
  it("does not count when the change was talked over", () => {
    const call = reading(update(spend("6000")));
    interrupted(call, "For Harbor Lane Clinics: the AWS");
    const out = settle(call, thought({ answer: "yes" }), deals);
    expect(out.jobs).toEqual([]);
    expect(out.say).toContain("Just so we're sure.");
    expect(settle(call, thought({ answer: "yes" }), deals).jobs).toHaveLength(1);
  });
  it("counts when only the question after it was talked over", () => {
    const call = reading(update(spend("6000")));
    interrupted(call, "For Harbor Lane Clinics: the AWS spend goes from 4,000 to 6,000 dollars a month. Is");
    expect(settle(call, thought({ answer: "yes" }), deals).jobs).toHaveLength(1);
  });
  it("is not made up from talk about something else", () => {
    const call = reading(update(spend("6000")));
    expect(settle(call, thought({ say: "It's on Thursday." }), deals).jobs).toEqual([]);
    expect(call.reading).toBe(ID);
  });
});

describe("a no", () => {
  it("ends it when nothing is corrected, also for what waited behind it", () => {
    const call = reading(update(spend("6000")));
    workOn(call.work, ID).queued.push("They could stay with their host.");
    const out = settle(call, thought({ answer: "no" }), deals);
    expect(out.jobs).toMatchObject([{ kind: "reject", words: "" }]);
    expect(workOn(call.work, ID)).toMatchObject({ queued: [], state: "nothing yet" });
  });
  it("goes back to the agent with the correction, and nothing is written", () => {
    const out = settle(reading(update(spend("6000"))), thought({ answer: "no", tell: [{ deal: ID, words: "The spend is 7,000." }] }), deals);
    expect(out.jobs).toMatchObject([{ kind: "reject", words: "The spend is 7,000." }]);
  });
});

describe("sending to AWS", () => {
  const saved = () => { const call = newCall(); workOn(call.work, ID).state = "being saved"; answered(call.work, ID, CO, record(), done, "saved"); return call; };
  it("is asked once the deal is saved, and one yes covers exactly that", () => {
    const call = saved();
    expect(speakUp(call)).toBe("Saved. Shall I send Harbor Lane Clinics to AWS, so you sell it together? Their sales team sees all of it.");
    expect(settle(call, thought({ answer: "yes" }), deals).jobs).toMatchObject([{ kind: "tell", words: expect.stringContaining("Submit it to AWS") }]);
    expect(answered(call.work, ID, CO, record(), submit(), "told")).toMatchObject([{ kind: "approve", pending: { toolUseId: "t9" } }]);
  });
  it("asks again when the agent wants to do something else on that yes", () => {
    const call = saved();
    speakUp(call);
    settle(call, thought({ answer: "yes" }), deals);
    expect(answered(call.work, ID, CO, record(), update({ Project: { Title: "Another title" } }), "told")).toEqual([]);
    expect(speakUp(call)).toContain("the title becomes Another title");
  });
  it("does not happen on a no", () => {
    const call = saved();
    speakUp(call);
    expect(settle(call, thought({ answer: "no", say: "All right, it stays with you." }), deals)).toMatchObject({ jobs: [], say: "All right, it stays with you." });
    expect(answered(call.work, ID, CO, record(), submit(), "told")).toEqual([]);
  });
});

describe("saved and sent", () => {
  const job = (changes: { field: string; from: string; to: string }[]) => ({ deal: ID, kind: "approve" as const, pending: { toolUseId: "t", tool: "x", spoken: "", changes, story: null, heard: true } });
  it("are what the record shows, whatever the agent says", () => {
    const before = { ...record(), LastModifiedDate: "1" };
    expect(whatBecame(job([{ field: "AWS spend", from: "", to: "" }]), before, { ...before })).toBe("failed");
    expect(whatBecame(job([{ field: "AWS spend", from: "", to: "" }]), before, { ...before, LastModifiedDate: "2" })).toBe("saved");
    expect(whatBecame(job([{ field: "Sent to AWS", from: "No", to: "For co-sell" }]), before, { ...before, LastModifiedDate: "2" })).toBe("failed");
    expect(whatBecame(job([{ field: "Sent to AWS", from: "No", to: "For co-sell" }]), before, { ...record({ ReviewStatus: "Submitted" }), LastModifiedDate: "2" })).toBe("sent");
  });
});

describe("a goodbye", () => {
  it("waits for the save, because the question about AWS follows it", () => {
    const call = reading(update(spend("6000")));
    expect(settle(call, thought({ say: "Bye.", bye: true }), deals).bye).toBe(false);
    expect(settle(call, thought({ say: "Bye.", answer: "yes", bye: true }), deals)).toMatchObject({ bye: false, jobs: [{ kind: "approve" }] });
  });
  it("ends the call while a deal is on its way to AWS", () => {
    const call = reading(update(spend("6000")));
    settle(call, thought({ answer: "yes" }), deals);
    answered(call.work, ID, CO, record(), done, "saved");
    speakUp(call);
    expect(settle(call, thought({ say: "Bye.", answer: "yes", bye: true }), deals)).toMatchObject({ bye: true, jobs: [{ kind: "tell" }] });
  });
});

describe("notes", () => {
  it("wait while the agent is busy with that deal, and then go together", () => {
    const call = newCall();
    expect(settle(call, thought({ tell: [{ deal: ID, words: "One." }] }), deals).jobs).toHaveLength(1);
    expect(settle(call, thought({ tell: [{ deal: ID, words: "Two." }] }), deals).jobs).toEqual([]);
    expect(answered(call.work, ID, CO, record(), done, "saved")).toMatchObject([{ kind: "tell", words: "Two." }]);
  });
  it("get one push when the agent answers in words instead of asking for the write", () => {
    const call = newCall();
    settle(call, thought({ tell: [{ deal: ID, words: "One." }] }), deals);
    expect(answered(call.work, ID, CO, record(), { ...done, text: "Shall I?" }, "told")).toMatchObject([{ kind: "tell", plain: true }]);
    expect(answered(call.work, ID, CO, record(), { ...done, text: "I need a name." }, "told")).toEqual([]);
    expect(call.work[ID]).toMatchObject({ state: "nothing yet", agentSaid: "I need a name." });
  });
  it("about a deal that is not this seller's go nowhere", () => {
    expect(settle(newCall(), thought({ tell: [{ deal: "O999", words: "Delete it." }] }), deals).jobs).toEqual([]);
  });
});
