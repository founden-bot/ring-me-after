/** The front door: the phone network, the calendar and AWS knocking, and the page's sockets. The rest is the page. */
import type { BrainEnv } from "./brain.ts";
import { FrontDesk } from "./desk.ts";
import { SellerLine } from "./line.ts";
import type { PartnerEnv } from "./partner.ts";
import { equal, isTwilio, relay, twiml, xml } from "./twilio.ts";

export { FrontDesk, SellerLine };

export interface Env extends BrainEnv, PartnerEnv {
  SELLERS: DurableObjectNamespace<SellerLine>;
  DESK: DurableObjectNamespace<FrontDesk>;
  ASSETS: Fetcher;
  TWILIO_ACCOUNT_SID: string;
  TWILIO_AUTH_TOKEN: string;
  /** What a calendar and AWS's event bus show to be let in. */
  HOOK_TOKEN: string;
  PHONE_NUMBER: string;
  PUBLIC_URL: string;
  PRACTICE: string;
  SALT: string;
  MINUTES_A_DAY: string;
  MINUTES_IN_30_DAYS: string;
  CALLS_A_DAY_PER_CALLER: string;
  MINUTES_A_CALL: string;
  /** For the project's own test calls: the number they come from, and the model endpoint that answers them. */
  TEST_CALLER?: string;
  TEST_BRAIN_URL?: string;
}

const desk = (env: Env) => env.DESK.getByName("desk");
const no = (status: number, text: string) => new Response(text, { status });

async function hash(env: Env, number: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${env.SALT}:${number}`));
  return [...new Uint8Array(d)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signedForm(request: Request, env: Env): Promise<URLSearchParams | null> {
  const form = new URLSearchParams(await request.text());
  const { pathname, search } = new URL(request.url);
  return (await isTwilio(env.TWILIO_AUTH_TOKEN, `${env.PUBLIC_URL}${pathname}${search}`, form, request.headers.get("x-twilio-signature"))) ? form : null;
}

/** A call back costs the line, so it goes to ordinary numbers in the US and Canada only. */
const canCallBack = (country: string | null): "yes" | "no" => (country === "US" || country === "CA" ? "yes" : "no");

const connect = (env: Env, code: string, params: Record<string, string>): Response =>
  twiml(relay(`${env.PUBLIC_URL.replace(/^http/, "ws")}/relay/${code}`, { code, ...params }));

async function sellerFor(env: Env, number: string): Promise<{ caller: string; code: string }> {
  const caller = await hash(env, number);
  const code = (await desk(env).sellerOf(caller)) ?? (await desk(env).open());
  await desk(env).remember(caller, code);
  return { caller, code };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url);
    const [, area, a, b] = pathname.split("/");

    if (area === "voice" && request.method === "POST") {
      const form = await signedForm(request, env);
      if (!form) return no(403, "Only Twilio rings here.");
      if (a === "incoming") {
        const number = form.get("From") ?? "";
        const testing = Boolean(env.TEST_CALLER) && number === env.TEST_CALLER;
        const full = testing ? null : await desk(env).admit(await hash(env, number));
        if (full) return twiml(`<Say>${xml(full)}</Say><Hangup/>`);
        const { caller, code } = await sellerFor(env, number);
        return connect(env, code, { caller, canCallBack: canCallBack(form.get("FromCountry")), testing: testing ? "yes" : "no" });
      }
      if (a === "fresh") {
        // For the project's own test calls: the next call to this number starts with deals nobody has touched.
        const code = await desk(env).open();
        await desk(env).remember(await hash(env, form.get("From") ?? ""), code);
        return Response.json({ code });
      }
      if (a === "out" && b) {
        if ((form.get("AnsweredBy") ?? "human").startsWith("machine")) return twiml("<Hangup/>");
        const number = form.get("To") ?? "";
        return connect(env, b, { caller: await hash(env, number), canCallBack: "yes", why: searchParams.get("why") ?? "aws", testing: number === env.TEST_CALLER ? "yes" : "no" });
      }
    }

    if (area === "hooks" && request.method === "POST") {
      if (!env.HOOK_TOKEN || !equal(request.headers.get("authorization") ?? "", `Bearer ${env.HOOK_TOKEN}`)) return no(403, "Not for you.");
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (a === "meeting-ended") {
        // From a calendar, or any automation that knows when a meeting is over: { "phone": "+1...", "company": "..." }
        const phone = String(body["phone"] ?? "");
        if (!/^\+1\d{10}$/.test(phone)) return no(400, "phone must look like +12025550123");
        const { code } = await sellerFor(env, phone);
        return Response.json({ ringing: await env.SELLERS.getByName(code).meetingEnded(phone, String(body["company"] ?? "")), code });
      }
      if (a === "aws") {
        // Partner Central's events, brought here by EventBridge: see infra/partner-central.yaml
        const id = String(((body["detail"] as { opportunity?: { identifier?: string } } | undefined)?.opportunity ?? {}).identifier ?? "");
        const code = id ? await desk(env).whose(id) : null;
        if (code) await env.SELLERS.getByName(code).awsSpoke(id);
        return Response.json({ known: code !== null });
      }
      return no(404, "Nothing here.");
    }

    if (area === "relay" && a && request.headers.get("upgrade") === "websocket") {
      const signed = await isTwilio(env.TWILIO_AUTH_TOKEN, `${env.PUBLIC_URL.replace(/^http/, "ws")}${pathname}`, null, request.headers.get("x-twilio-signature"));
      return signed ? env.SELLERS.getByName(a).fetch(request) : no(403, "Only Twilio rings here.");
    }

    if (area === "live" && a && request.headers.get("upgrade") === "websocket") {
      return (await desk(env).has(a)) ? env.SELLERS.getByName(a).fetch(request) : no(404, "Nobody has that number.");
    }

    if (area === "api" && a === "line") return Response.json({ phone: env.PHONE_NUMBER }, { headers: { "cache-control": "public, max-age=300" } });
    if (area === "api" && a === "seller" && b) return (await desk(env).has(b)) ? Response.json(await env.SELLERS.getByName(b).view()) : no(404, "Nobody has that number.");
    if (area === "api") return no(404, "Nothing here.");
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
