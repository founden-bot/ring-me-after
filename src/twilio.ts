/** The little of Twilio this needs: proving a request is Twilio's, the TwiML that opens the relay, and placing a call. */

const encoder = new TextEncoder();

async function hmacSha1(key: string, text: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(text)))));
}

/** Compares without telling, by how long it takes, how much of a guess was right. */
export function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** X-Twilio-Signature over the address and the sorted form fields. The relay's WebSocket is signed the same way. */
export async function isTwilio(authToken: string, url: string, form: URLSearchParams | null, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const fields = form ? [...form.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + v).join("") : "";
  return equal(await hmacSha1(authToken, url + fields), signature);
}

export const xml = (s: string): string => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const twiml = (inner: string): Response =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`, { headers: { "content-type": "text/xml" } });

export const VOICE = `ttsProvider="ElevenLabs" elevenlabsTextNormalization="on"`;

/** What the recogniser should expect to hear, beside the names in the pipeline. */
const HINTS = "AWS,co-sell,Partner Central,close date,next step,architecture review,champion,budget,migration,lease,Harbor Lane,Harbor Lane Clinics,Bluewick,Bluewick Freight";

export function relay(socket: string, params: Record<string, string>): string {
  const fields = Object.entries(params).map(([k, v]) => `<Parameter name="${xml(k)}" value="${xml(v)}"/>`).join("");
  return (
    `<Connect><ConversationRelay url="${xml(socket)}" language="en-US" ${VOICE} transcriptionProvider="Deepgram" ` +
    `interruptible="speech" interruptSensitivity="medium" ignoreBackchannel="true" dtmfDetection="true" events="speaker-events" hints="${xml(HINTS)}">` +
    `${fields}</ConversationRelay></Connect>`
  );
}

export async function placeCall(env: { TWILIO_ACCOUNT_SID: string; TWILIO_AUTH_TOKEN: string }, from: string, to: string, url: string): Promise<boolean> {
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json`, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`)}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ From: from, To: to, Url: url, Timeout: "25", MachineDetection: "Enable" }),
  });
  if (!r.ok) console.error("The call could not be placed", r.status, (await r.text()).slice(0, 200));
  return r.ok;
}
