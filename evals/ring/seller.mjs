/**
 * A seller made of prepared sentences, on a real phone: the line rings it after a meeting, it picks up, listens until the
 * line has finished speaking and says the sentence that fits what was just asked. It picks up again when AWS answered.
 * Everything the phone network, the recogniser, the voice and AWS's agent do is therefore tested as a seller meets it.
 *
 *   node evals/ring/seller.mjs <folder with lines.json and its audio> <https address this machine is reached at>
 *
 * lines.json: { "calls": [[{ "text", "file", "when": "a pattern the line's last words must match", "quiet"? }, ...], ...] }
 * Needs TWILIO_AUTH_TOKEN, HOOK_TOKEN, SELLER_NUMBER, COMPANY and LINE_URL.
 */
import crypto from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

const [dir, here] = process.argv.slice(2);
const { TWILIO_AUTH_TOKEN: token, HOOK_TOKEN, SELLER_NUMBER, LINE_URL, COMPANY = "Harbor Lane Clinics", BRAIN = "http://127.0.0.1:8787" } = process.env;
const { calls: scripts } = JSON.parse(readFileSync(`${dir}/lines.json`, "utf8"));
let words = "", wordsAt = 0; // what the line said last, and when
const note = (what, more = {}) => { const e = { at: Date.now(), what, ...more }; appendFileSync(`${dir}/events.jsonl`, `${JSON.stringify(e)}\n`); console.log(new Date(e.at).toISOString().slice(14, 23), what, JSON.stringify(more)); };

const loud = (ulaw) => { let sum = 0; for (const b of ulaw) { const u = ~b & 0xff, m = (((u & 15) << 3) + 132 << ((u >> 4) & 7)) - 132; sum += m * m; } return Math.sqrt(sum / ulaw.length); };
const QUIET_MS = 950, SPOKE_MS = 450, LOUD = 260;

const server = createServer(async (req, res) => {
  if (req.url === "/twiml") {
    res.setHeader("content-type", "text/xml");
    return res.end(`<Response><Connect><Stream url="${here.replace("https", "wss")}/media"/></Connect></Response>`);
  }
  if (req.url === (process.env.BRAIN_PATH ?? "/brain") && req.method === "POST") {
    let body = "";
    for await (const d of req) body += d;
    const t = Date.now();
    const r = await fetch(BRAIN, { method: "POST", body });
    const answer = await r.text();
    note("thought", { ms: Date.now() - t });
    res.statusCode = r.status;
    return res.end(answer);
  }
  res.statusCode = 404;
  res.end();
});

let calls = 0;
new WebSocketServer({ server, path: "/media" }).on("connection", (ws) => {
  const n = calls++, name = `call${n + 1}`;
  const script = [...(scripts[n] ?? [])];
  const heard = [];
  let stream = "", spokeMs = 0, quietMs = 0, talking = false, began = 0;
  const next = () => {
    const left = wordsAt + words.length * 58 - Date.now();
    if (left > 0) return void setTimeout(() => { if (!talking && !spokeMs) next(); }, left + 100); // nobody says that much so fast: a pause, not the end
    const i = script.findIndex((l) => new RegExp(l.when ?? "", "i").test(words));
    if (i < 0) return note("nothing to say to", { words });
    const [line] = script.splice(i, 1);
    talking = true;
    spokeMs = quietMs = 0;
    note("seller", { call: name, text: line.text });
    const audio = readFileSync(`${dir}/${line.file}`);
    for (let i = 0; i < audio.length; i += 800) ws.send(JSON.stringify({ event: "media", streamSid: stream, media: { payload: audio.subarray(i, i + 800).toString("base64") } }));
    ws.send(JSON.stringify({ event: "mark", streamSid: stream, mark: { name: "said" } }));
  };
  ws.on("message", (d) => {
    const m = JSON.parse(d);
    if (m.event === "start") { stream = m.start.streamSid; began = Date.now(); note("connected", { call: name }); setTimeout(next, 600); }
    if (m.event === "mark") { talking = false; spokeMs = quietMs = 0; note("seller done", { call: name }); }
    if (m.event === "media") {
      const audio = Buffer.from(m.media.payload, "base64");
      heard.push([Number(m.media.timestamp), audio]);
      if (talking) return;
      const ms = audio.length / 8;
      if (loud(audio) > LOUD) { if (!spokeMs) note("line starts", { call: name }); spokeMs += ms; quietMs = 0; } else quietMs += ms;
      if (spokeMs > SPOKE_MS && quietMs > (QUIET_MS)) { note("line done", { call: name }); spokeMs = quietMs = 0; next(); }
    }
    if (m.event === "stop") ws.close();
  });
  ws.on("close", () => {
    note("hung up", { call: name });
    const end = heard.at(-1)?.[0] ?? 0;
    const track = Buffer.alloc((end + 200) * 8, 0xff);
    for (const [at, audio] of heard) audio.copy(track, at * 8);
    writeFileSync(`${dir}/${name}.line.ulaw`, track);
    writeFileSync(`${dir}/${name}.json`, JSON.stringify({ began, ms: end }));
    if (calls >= scripts.length) setTimeout(() => process.exit(0), 1500);
  });
});

server.listen(Number(process.env.PORT ?? 8941), "127.0.0.1", async () => {
  const sign = (url, form) => crypto.createHmac("sha1", token).update(url + Object.keys(form).sort().map((k) => k + form[k]).join("")).digest("base64");
  const url = `${LINE_URL}/voice/fresh`, form = { From: SELLER_NUMBER };
  const { code } = await (await fetch(url, { method: "POST", headers: { "x-twilio-signature": sign(url, form) }, body: new URLSearchParams(form) })).json();
  writeFileSync(`${dir}/code`, code);
  note("seller's page", { code });
  const watch = new WebSocket(`${LINE_URL.replace("https", "wss")}/live/${code}`);
  watch.onmessage = (e) => { const v = JSON.parse(e.data); const last = v.talk.findLast((x) => x.who === "line"); if (last && last.text !== words) { words = last.text; wordsAt = Date.now(); note("LINE", { text: words }); } writeFileSync(`${dir}/view.json`, e.data); };
  await new Promise((r) => setTimeout(r, Number(process.env.PAUSE_BEFORE_MS ?? 0)));
  const r = await fetch(`${LINE_URL}/hooks/meeting-ended`, { method: "POST", headers: { authorization: `Bearer ${HOOK_TOKEN}` }, body: JSON.stringify({ phone: SELLER_NUMBER, company: COMPANY }) });
  note("the meeting ended", { status: r.status, ...(r.ok ? await r.json() : { problem: await r.text() }) });
  if (!r.ok) process.exit(1);
});
setTimeout(() => { note("gave up"); process.exit(1); }, Number(process.env.LIMIT_MS ?? 330_000)).unref();
