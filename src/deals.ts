/** A deal as this line talks about it: Partner Central's record, brought down to what a seller would say. */
import type { Json } from "./partner.ts";
import { contacts, day, nextStep } from "./readback.ts";

export interface Deal {
  id: string;
  company: string;
  title: string;
  stage: string;
  close: string;
  spend: string;
  why: string;
  nextStep: string;
  contacts: string[];
  /** Where it stands with AWS: Pending Submission, Submitted, In review, Action Required, Approved, Rejected. */
  review: string;
  /** What AWS asked for, when it did. */
  asked: string;
}

const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

export function deal(record: Json): Deal {
  const life = (record["LifeCycle"] ?? {}) as Json, project = (record["Project"] ?? {}) as Json, customer = (record["Customer"] ?? {}) as Json;
  const spend = (project["ExpectedCustomerSpend"] as { Amount?: string }[] | undefined)?.[0]?.Amount;
  const review = s(life["ReviewStatus"]);
  return {
    id: s(record["Id"]),
    company: s((customer["Account"] as Json | undefined)?.["CompanyName"]),
    title: s(project["Title"]),
    stage: s(life["Stage"]),
    close: life["TargetCloseDate"] ? day(s(life["TargetCloseDate"])) : "",
    spend: spend ? `$${Number(spend).toLocaleString("en-US")} a month` : "",
    why: s(project["CustomerBusinessProblem"]),
    nextStep: nextStep(s(life["NextSteps"])),
    contacts: contacts(customer["Contacts"]),
    review,
    asked: review === "Action Required" ? s(life["ReviewComments"]) : "",
  };
}

/** Two made-up customers for a practice caller, as thin as deals are when nobody had time to write them up. */
export const PRACTICE: Json[] = [
  {
    Customer: { Account: { CompanyName: "Harbor Lane Clinics", Industry: "Healthcare", WebsiteUrl: "https://example.com", Address: { CountryCode: "US", StateOrRegion: "Washington", City: "Seattle", PostalCode: "98101" } } },
    LifeCycle: { Stage: "Prospect", TargetCloseDate: "2027-03-31" },
    PrimaryNeedsFromAws: ["Co-Sell - Architectural Validation"],
    Project: {
      Title: "Harbor Lane Clinics: appointment reminders to AWS", CustomerUseCase: "Migration / Database Migration", DeliveryModels: ["SaaS or PaaS"], SalesActivities: ["Initialized discussions with customer"],
      CustomerBusinessProblem: "Harbor Lane Clinics wants to move their appointment reminders to AWS.", OtherSolutionDescription: "Reminder service for clinics",
      ExpectedCustomerSpend: [{ Amount: "4000", CurrencyCode: "USD", Frequency: "Monthly", TargetCompany: "AWS" }],
    },
  },
  {
    Customer: { Account: { CompanyName: "Bluewick Freight", Industry: "Transportation and Logistics", WebsiteUrl: "https://example.com", Address: { CountryCode: "US", StateOrRegion: "Ohio", City: "Columbus", PostalCode: "43004" } } },
    LifeCycle: { Stage: "Qualified", TargetCloseDate: "2027-01-08", NextSteps: "11/20/26: Send the price for the tracking pilot." },
    PrimaryNeedsFromAws: ["Co-Sell - Pricing Assistance"],
    Project: {
      Title: "Bluewick Freight: live tracking for 300 trucks", CustomerUseCase: "IOT", DeliveryModels: ["SaaS or PaaS"], SalesActivities: ["Customer has shown interest in solution"],
      CustomerBusinessProblem: "Dispatchers at Bluewick Freight ring drivers to find out where they are, about 200 calls a day.", OtherSolutionDescription: "Fleet tracking",
      ExpectedCustomerSpend: [{ Amount: "2500", CurrencyCode: "USD", Frequency: "Monthly", TargetCompany: "AWS" }],
    },
  },
];

/** One caller's own copy. AWS refuses a second deal with the same customer website as a duplicate, so every copy gets its own. */
export const practiceDeals = (): Json[] => {
  const own = crypto.randomUUID().slice(0, 8);
  return structuredClone(PRACTICE).map((d) => {
    const account = (d["Customer"] as { Account: Json }).Account;
    account["WebsiteUrl"] = `https://${String(account["CompanyName"]).toLowerCase().replace(/[^a-z]+/g, "")}-${own}.example.com`;
    return d;
  });
};
