import { afterEach, describe, expect, it, vi } from "vitest";
import { type Ask, jsonIn, think } from "../src/brain.ts";

const answer = { say: "Got it.", tell: [{ deal: "O1", words: "The close date is April 30." }], answer: "none", read_story: false, callback: false, bye: false };
const ask: Ask = { today: "2026-12-23", deals: [], about: "O1", progress: [], turns: [{ who: "seller", text: "They have to be out by April thirtieth." }], waiting: null, next: null, canCallBack: true };

describe("a model on a host that speaks OpenAI's chat format", () => {
  afterEach(() => vi.unstubAllGlobals());
  const env = { OPENAI_COMPATIBLE_URL: "https://host.example/v1/", OPENAI_COMPATIBLE_KEY: "k", OPENAI_COMPATIBLE_MODEL: "open/model", OPENAI_COMPATIBLE_EXTRA: '{"reasoning_effort":"low"}' };
  const host = (content: string, finish_reason = "stop") => { const f = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason }] }))); vi.stubGlobal("fetch", f); return f; };

  it("is read past its thinking, and what it heard reaches AWS's agent", async () => {
    const f = host(`<think>A date? {"say":"no"}</think>\n${JSON.stringify(answer)}`);
    expect((await think(env, ask)).tell).toEqual([{ deal: "O1", words: "The close date is April 30." }]);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://host.example/v1/chat/completions");
    expect(JSON.parse(String(init.body))).toMatchObject({ model: "open/model", reasoning_effort: "low", response_format: { type: "json_schema" } });
  });
  it("writes nothing on an answer that was cut off", async () => {
    host('{"say":"Got', "length");
    await expect(think(env, ask)).rejects.toThrow(/ran out of room/);
  });
  it("says so when there is no answer to read", () => expect(() => jsonIn("Sure!")).toThrow(/no answer/));
});
