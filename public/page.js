/** The page only listens: every change it shows was made on the phone, and is read from Partner Central. */
const $ = (id) => document.getElementById(id);
const say = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const make = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
const flash = (el) => { el.classList.remove("new"); void el.offsetWidth; el.classList.add("new"); };

/** What Partner Central's agent is doing, in words a seller would use. */
const DOING = {
  get_full_opportunity: "Reading the deal", update_opportunity_enhanced: "Writing it up", validate_submission_readiness: "Checking it against AWS's rules",
  start_engagement_from_opportunity_task: "Getting it ready to send", analyze_pipeline: "Looking through the pipeline", wait: "Waiting for its turn",
};
const doing = (s) => DOING[s.tool] ?? (s.activity ? s.activity[0].toUpperCase() + s.activity.slice(1) : "Working on it");
const AWS = { "Pending Submission": "Not sent yet", Submitted: "Sent, AWS is looking at it", "In review": "AWS is looking at it", "Action Required": "AWS asks for something", Approved: "AWS is selling with you", Rejected: "AWS said no" };
const FIELDS = [["Close date", (d) => d.close], ["AWS spend", (d) => d.spend], ["Contacts", (d) => d.contacts.join("; ")], ["With AWS", (d) => AWS[d.review] ?? d.review], ["Next step", (d) => d.nextStep]];
const long = new Set(["Next step"]);

let before = null, started = 0;

function card(d) {
  const el = make("article", undefined, "card deal");
  el.dataset.id = d.id;
  const top = make("div", undefined, "deal-top");
  top.append(make("h2", d.company), make("p", "", "state"));
  const dl = make("dl");
  for (const [name] of FIELDS) { const row = make("div", undefined, long.has(name) ? "wide" : ""); row.append(make("dt", name), make("dd", "")); dl.append(row); }
  el.append(top, dl, make("p", "", "why"));
  return el;
}

function deals(v) {
  const list = $("deals");
  for (const d of v.deals) {
    let el = list.querySelector(`[data-id="${d.id}"]`);
    if (!el) { el = card(d); list.append(el); }
    const was = before?.deals.find((x) => x.id === d.id);
    [...el.querySelectorAll("dd")].forEach((dd, i) => {
      const now = FIELDS[i][1](d);
      say(dd, now || "Not known yet");
      dd.classList.toggle("none", !now);
      if (was && FIELDS[i][1](was) !== now) flash(dd);
    });
    const why = el.querySelector(".why");
    say(why, d.why);
    if (was && was.why !== d.why) flash(why);
    const step = v.steps.find((s) => s.deal === d.id), busy = ["the agent is writing it up", "being saved", "being sent to AWS"].includes(d.state);
    const state = el.querySelector(".state");
    say(state, busy ? `${step ? doing(step) : "Working on it"}...` : d.state === "waiting for the seller's yes" ? "Waiting for your yes" : "");
    state.classList.toggle("busy", busy);
  }
}

function waiting(v) {
  $("waiting").hidden = !v.waiting;
  if (!v.waiting) return;
  const rows = v.waiting.changes.filter((c) => c.field !== "Why they need it").map((c) => {
    const row = make("div");
    const dd = make("dd");
    if (c.from) dd.append(make("s", c.from));
    dd.append(make("b", c.to));
    row.append(make("dt", c.field), dd);
    return row;
  });
  $("waiting-changes").replaceChildren(...rows);
  say($("waiting-story"), v.waiting.story ?? "");
}

function log(v) {
  const items = v.log.map((l) => {
    const company = v.deals.find((d) => d.id === l.deal)?.company ?? "";
    const li = make("li", `${company}: ${l.what[0].toLowerCase() === "a" && l.what.startsWith("AWS") ? l.what : l.what.toLowerCase()}`);
    const kept = l.changes.filter((c) => c.field !== "Sent to AWS").map((c) => c.field.toLowerCase());
    li.append(make("small", l.what.startsWith("AWS") ? (v.practice ? "AWS's side, played in its sandbox" : "From AWS") : `You said yes${kept.length ? `. ${kept.length} ${kept.length === 1 ? "field" : "fields"}: ${kept.join(", ")}` : ""}`));
    return li;
  });
  $("log").replaceChildren(...(items.length ? items : [make("li", "Nothing yet. It fills in while you talk.", "empty")]));
  if (before && before.log.length !== v.log.length) flash($("log").firstElementChild);
}

function draw(v) {
  $("start").hidden = true;
  $("desk").hidden = false;
  const last = v.talk[v.talk.length - 1];
  say($("who"), last ? (last.who === "seller" ? "You" : "Ring Me After") : "");
  say($("words"), last?.text ?? "Ring the line and the call shows here.");
  $("words").className = `words by-${last?.who ?? "line"}`;
  waiting(v); deals(v); log(v);
  $("line").hidden = false;
  if (v.onThePhone && !before?.onThePhone) started = Date.now();
  $("line").classList.toggle("on", v.onThePhone);
  tick(v);
  before = v;
}

function tick(v = before) {
  if (!v) return;
  const s = Math.floor((Date.now() - started) / 1000);
  say($("line-text"), v.onThePhone ? `On the phone ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "Not on the phone");
}
setInterval(tick, 1000);

function watch(code) {
  const ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/live/${code}`);
  let heard = false;
  ws.onmessage = (e) => { heard = true; draw(JSON.parse(e.data)); };
  ws.onclose = () => { if (heard) setTimeout(() => watch(code), 1500); else say($("problem"), "Nobody has that number. Listen for the four digits when it picks up."); };
}

$("open").addEventListener("submit", (e) => {
  e.preventDefault();
  const code = $("code").value.trim();
  if (!/^\d{4}$/.test(code)) return say($("problem"), "It is four digits.");
  say($("problem"), "");
  history.replaceState(null, "", `#${code}`);
  watch(code);
});

const line = await fetch("/api/line").then((r) => r.json()).catch(() => ({}));
if (line.phone) {
  const m = line.phone.match(/^\+1(\d{3})(\d{3})(\d{4})$/);
  say($("phone"), m ? `+1 ${m[1]} ${m[2]} ${m[3]}` : line.phone);
  $("phone").href = `tel:${line.phone}`;
}
if (/^#\d{4}$/.test(location.hash)) watch(location.hash.slice(1));
