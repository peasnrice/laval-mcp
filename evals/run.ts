// Eval runner: one agent loop per task against the deployed MCP server, through the Claude API
// MCP connector. It spends API credit, so run it only with the user's approval.
//
// Setup:  npm install --no-save @anthropic-ai/sdk
// Usage:  ANTHROPIC_API_KEY=... npx tsx evals/run.ts [--url https://<worker>/mcp] [--only id1,id2] [--out evals/results.json]
//
// The key is read from the environment (or an `ant auth login` profile) and is never printed or written.
import Anthropic from "@anthropic-ai/sdk";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MODEL = "claude-opus-5-5";
const DEFAULT_URL = "https://laval-mcp.oiliest-bland2a.workers.dev/mcp";
const SERVER = "laval";
const MAX_CONTINUATIONS = 6; // pause_turn resumes per task

type Verifier =
  | { type: "regex"; pattern: string }
  | { type: "laval_url"; pattern?: string }
  | { type: "tool_called"; tool: string }
  | { type: "tool_arg"; tool: string; arg: string; pattern: string }
  | { type: "all" | "any"; of: Verifier[] }
  | { type: "todo"; note: string; fallback?: Verifier };
type Task = { id: string; category: string; question: string; expected_tools: string[]; verifier: Verifier; source: string };
type ToolCall = { name: string; input: Record<string, unknown>; is_error: boolean };

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const url = arg("url") ?? DEFAULT_URL;
const only = arg("only")?.split(",");
const out = arg("out") ?? join(here, "results.json");

const { tasks } = JSON.parse(readFileSync(join(here, "tasks.json"), "utf8")) as { tasks: Task[] };

const SYSTEM = `Answer questions about the City of Laval with the laval MCP tools. Use the tools before answering, cite the official laval.ca URLs they return, and give dates in full. Reply in the language of the question.`;

/** Checks facts only: case-insensitive, whitespace-tolerant, never formatting. */
function check(v: Verifier, answer: string, calls: ToolCall[]): boolean {
  switch (v.type) {
    case "regex":
      return new RegExp(v.pattern, "iu").test(answer.replace(/\s+/g, " "));
    case "laval_url": {
      const re = new RegExp(v.pattern ?? "^https://www\\.laval\\.ca/", "i");
      return (answer.match(/https?:\/\/[^\s)\]>"'`]+/g) ?? []).some((u) => re.test(u.replace(/[.,;:]+$/, "")));
    }
    case "tool_called":
      return calls.some((c) => c.name === v.tool);
    case "tool_arg":
      return calls.some((c) => c.name === v.tool && new RegExp(v.pattern, "i").test(String(c.input[v.arg] ?? "")));
    case "all":
      return v.of.every((x) => check(x, answer, calls));
    case "any":
      return v.of.some((x) => check(x, answer, calls));
    case "todo":
      return v.fallback ? check(v.fallback, answer, calls) : false;
  }
}

async function runTask(client: Anthropic, task: Task) {
  const started = Date.now();
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: task.question }];
  const calls: ToolCall[] = [];
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let answer = "";
  let stop: string | null = null;
  for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      betas: ["mcp-client-2025-11-20", "server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: SYSTEM,
      mcp_servers: [{ type: "url", url, name: SERVER }],
      tools: [{ type: "mcp_toolset", mcp_server_name: SERVER }],
      messages,
    } as any);
    const msg: any = await stream.finalMessage();
    for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += msg.usage?.[k] ?? 0;
    const byId = new Map<string, ToolCall>();
    for (const b of msg.content) {
      if (b.type === "mcp_tool_use") {
        const c = { name: b.name, input: b.input ?? {}, is_error: false };
        byId.set(b.id, c);
        calls.push(c);
      } else if (b.type === "mcp_tool_result") {
        const c = byId.get(b.tool_use_id);
        if (c) c.is_error = !!b.is_error;
      } else if (b.type === "text") {
        answer += b.text;
      }
    }
    stop = msg.stop_reason;
    messages.push({ role: "assistant", content: msg.content });
    if (stop !== "pause_turn") break;
  }
  const scored = task.verifier.type !== "todo";
  const passed = check(task.verifier, answer, calls);
  return {
    id: task.id,
    category: task.category,
    scored,
    passed,
    stop_reason: stop,
    tool_calls: calls.length,
    tools: calls.map((c) => c.name),
    tool_errors: calls.filter((c) => c.is_error).length,
    usage,
    runtime_ms: Date.now() - started,
    answer,
  };
}

const client = new Anthropic();
const results = [];
for (const task of tasks.filter((t) => !only || only.includes(t.id))) {
  try {
    const r = await runTask(client, task);
    results.push(r);
    console.log(`${r.scored ? (r.passed ? "PASS" : "FAIL") : "TODO"} ${task.id}  tools=${r.tool_calls} errors=${r.tool_errors} in=${r.usage.input_tokens} out=${r.usage.output_tokens} ${r.runtime_ms} ms`);
  } catch (e) {
    const name = e instanceof Anthropic.APIError ? `${e.constructor.name} ${e.status}` : e instanceof Error ? e.name : "error";
    results.push({ id: task.id, category: task.category, scored: task.verifier.type !== "todo", passed: false, error: name });
    console.log(`ERROR ${task.id}: ${name}`);
  }
}
const scored = results.filter((r) => r.scored);
const summary = {
  model: MODEL,
  url,
  ran_at: new Date().toISOString(),
  tasks: results.length,
  scored: scored.length,
  passed: scored.filter((r) => r.passed).length,
  accuracy: scored.length ? scored.filter((r) => r.passed).length / scored.length : null,
  tool_calls: results.reduce((n, r: any) => n + (r.tool_calls ?? 0), 0),
  tool_errors: results.reduce((n, r: any) => n + (r.tool_errors ?? 0), 0),
  input_tokens: results.reduce((n, r: any) => n + (r.usage?.input_tokens ?? 0), 0),
  output_tokens: results.reduce((n, r: any) => n + (r.usage?.output_tokens ?? 0), 0),
};
writeFileSync(out, JSON.stringify({ summary, results }, null, 2));
console.log(JSON.stringify(summary, null, 2));
