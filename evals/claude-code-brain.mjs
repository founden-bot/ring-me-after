/**
 * The thinking step on a Claude Code plan, for the evals and for test calls: it takes the same request as the live
 * model and answers through the `claude` command you are signed in to, so testing costs no API credit.
 *
 *   node evals/claude-code-brain.mjs            listens on http://127.0.0.1:8787
 *
 * A few sessions wait with the system prompt already loaded, so an answer takes as long as the model takes.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";

const PORT = Number(process.env.PORT ?? 8787);
const MODEL = process.env.CLAUDE_MODEL ?? "sonnet";
const READY = Number(process.env.READY ?? 3);
const pools = new Map();

function session(system) {
  const child = spawn("claude", [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--model", MODEL, "--effort", "low", "--safe-mode", "--tools", "", "--no-session-persistence", "--system-prompt", system,
  ], { cwd: tmpdir(), env: { ...process.env, ANTHROPIC_API_KEY: "", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "", problem = "";
  const waiting = new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => {
      buffer += d;
      for (let i; (i = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        if (e.type === "system" && e.subtype === "init" && e.apiKeySource && e.apiKeySource !== "none") reject(new Error(`This would be billed to ${e.apiKeySource}`));
        if (process.env.TIMES && e.type === "result") console.log(e.duration_api_ms, JSON.stringify(e.usage?.output_tokens), JSON.stringify(e.usage?.output_tokens_details ?? {}));
        if (e.type === "result") e.is_error ? reject(new Error(String(e.result))) : resolve(String(e.result));
      }
    });
    child.stderr.on("data", (d) => { problem += d; });
    child.on("exit", (code) => reject(new Error(`claude ended (${code}) ${problem.slice(0, 300)}`)));
  });
  waiting.catch(() => {});
  return { child, waiting };
}

function take(system) {
  const pool = pools.get(system) ?? [];
  pools.set(system, pool);
  const s = pool.shift() ?? session(system);
  while (pool.length < READY) pool.push(session(system));
  return s;
}

const json = (text) => JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

createServer(async (req, res) => {
  let body = "";
  for await (const d of req) body += d;
  const started = Date.now();
  try {
    const { system, messages, json_schema } = JSON.parse(body);
    const prompt = `${system}\n\nThe seller is waiting on the phone, so don't think it over first: write the answer straight away. Answer with one JSON object and nothing else, starting with {. It must match this schema:\n${JSON.stringify(json_schema)}`;
    // Without the API's structured output a comma goes missing now and then: such an answer is asked for once more.
    let answer;
    for (let tries = 2; tries--;) {
      const s = take(prompt);
      s.child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: messages[0].content } })}\n`);
      const text = await s.waiting;
      s.child.stdin.end();
      s.child.kill();
      try { answer = json(text); break; } catch (e) { if (!tries) throw e; }
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ json: answer, ms: Date.now() - started }));
  } catch (e) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: String(e?.message ?? e) }));
  }
}).listen(PORT, "127.0.0.1", () => console.log(`Listening on http://127.0.0.1:${PORT} with ${MODEL}`));

process.on("SIGINT", () => { for (const p of pools.values()) for (const s of p) s.child.kill(); process.exit(0); });
process.on("SIGTERM", () => { for (const p of pools.values()) for (const s of p) s.child.kill(); process.exit(0); });
