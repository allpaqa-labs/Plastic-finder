// Fake DeepSeek server for e2e.vm.ts. Speaks chat-completions and invokes scripted tool calls on 127.0.0.1 only.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
}
export interface Call {
  name: string;
  args: unknown;
}
export type Role = "chief" | "hunter" | "verifier";

export interface Turn {
  role: Role;
  messages: WireMessage[];
  task: string;
  /** Zero-based index of this reply within the conversation. */
  turn: number;
  /** Tool calls and results exchanged so far. */
  history: Array<{ name: string; args: any; result: string }>;
}
export type Script = Record<Role, (t: Turn) => Call[]>;

export interface Seen {
  raw: string;
  role: Role;
  messages: WireMessage[];
}

export async function fakeDeepSeek(script: Script, options: { key: string; rejectWith?: number }) {
  const seen: Seen[] = [];
  /** Request-shape violations that would trigger 400 or 401 on the real API. */
  const violations: string[] = [];
  let callId = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString();
      const body = JSON.parse(raw);
      const messages = body.messages as WireMessage[];
      const role = /^あなたは (\w+)/.exec(messages[0]!.content)![1] as Role;
      seen.push({ raw, role, messages });
      if (req.url !== "/chat/completions" || req.headers.authorization !== `Bearer ${options.key}`) violations.push(`URLか認証が違う: ${req.url}`);
      if (body.model !== "deepseek-flash" || body.stream !== true || body.stream_options?.include_usage !== true || !(body.max_tokens > 0)) violations.push("model / stream / max_tokens が想定外");
      if (options.rejectWith) {
        // Misbehaving proxy that echoes the API key back in the error body.
        res.writeHead(options.rejectWith, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Authentication Fails: ${req.headers.authorization}` } }));
        return;
      }

      const history: Turn["history"] = [];
      for (const [i, m] of messages.entries()) {
        if (m.role !== "assistant") continue;
        if (m.reasoning_content === undefined) violations.push("reasoning_content が返送されていない");
        for (const [j, c] of (m.tool_calls ?? []).entries()) {
          const result = messages[i + 1 + j];
          if (result?.role !== "tool" || result.tool_call_id !== c.id) violations.push(`${c.function.name} の結果が対応していない`);
          history.push({ name: c.function.name, args: JSON.parse(c.function.arguments), result: result?.content ?? "" });
        }
      }
      const turn = messages.filter((m) => m.role === "assistant").length;
      if (turn > 30) violations.push(`${role} が30回を超えた`);
      const calls = turn > 30 ? [] : script[role]({ role, messages, task: messages[1]!.content, turn, history });
      const offered = new Set((body.tools ?? []).map((t: any) => t.function.name));
      for (const c of calls) if (!offered.has(c.name)) violations.push(`${role} に ${c.name} が渡されていない`);

      const prompt = Math.round(raw.length / 3);
      const hit = turn === 0 ? 0 : Math.round(prompt * 0.8);
      const answer = {
        id: `chatcmpl-${seen.length}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "deepseek-flash",
        choices: [
          {
            index: 0,
            finish_reason: calls.length > 0 ? "tool_calls" : "stop",
            message: {
              role: "assistant",
              content: "",
              reasoning_content: "台本どおりに進める。",
              ...(calls.length > 0 && {
                tool_calls: calls.map((c) => ({ id: `call_${++callId}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
              }),
            },
          },
        ],
        usage: {
          prompt_tokens: prompt,
          completion_tokens: 200,
          total_tokens: prompt + 200,
          prompt_cache_hit_tokens: hit,
          prompt_cache_miss_tokens: prompt - hit,
        },
      };
      if (body.stream) await sendStream(res, answer);
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    } catch (error) {
      violations.push(`台本の失敗: ${(error as Error).stack}`);
      res.writeHead(400).end("script error");
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    violations,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Sends keep-alive, chunked deltas, usage, and DONE sentinel in the same order as the real API. */
async function sendStream(res: ServerResponse, { choices, usage, ...rest }: { choices: any[]; usage: object }) {
  const { finish_reason, message } = choices[0];
  const send = (body: object) => res.write(`data: ${JSON.stringify({ ...rest, object: "chat.completion.chunk", usage: null, ...body })}\n\n`);
  const delta = (d: object, finish: string | null = null) => send({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  res.write(": keep-alive\n\n");
  delta({ role: "assistant", content: null, reasoning_content: message.reasoning_content });
  for (const [index, call] of (message.tool_calls ?? []).entries()) {
    delta({ tool_calls: [{ index, ...call, function: { name: call.function.name, arguments: "" } }] });
    for (let i = 0; i < call.function.arguments.length; i += 500) {
      delta({ tool_calls: [{ index, function: { arguments: call.function.arguments.slice(i, i + 500) } }] });
    }
  }
  delta({}, finish_reason);
  send({ choices: [], usage });
  res.end("data: [DONE]\n\n");
}
