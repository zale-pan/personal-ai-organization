import { createServer, type IncomingMessage, type Server } from "node:http";

export type ModelApiFixtureScenario =
  | "tool-roundtrip"
  | "401"
  | "bad-json-args"
  | "unknown-tool"
  | "out-of-bounds-path"
  | "unapproved-command"
  | "mismatched-call-id-args"
  | "loop-overflow"
  | "hang-provider"
  | "redirect-cross-origin"
  | "run-command-hang"
  | "empty-200"
  | "unrecognized-200";

export interface RecordedModelApiRequest {
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

export interface StartedModelApiFixture {
  url: string;
  requests: RecordedModelApiRequest[];
  setScenario(scenario: ModelApiFixtureScenario): void;
  setToolName(name: string): void;
  setToolArgs(argsJson: string): void;
  close(): Promise<void>;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve((text ? JSON.parse(text) : {}) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export async function startModelApiFixtureServer(
  initialScenario: ModelApiFixtureScenario = "tool-roundtrip",
): Promise<StartedModelApiFixture> {
  let scenario = initialScenario;
  let customToolName = "read_file";
  let customToolArgs = JSON.stringify({ path: "allowed.txt" });
  const requests: RecordedModelApiRequest[] = [];
  const pendingTimers = new Set<NodeJS.Timeout>();

  const server: Server = createServer(async (req, res) => {
    const urlPath = req.url ?? "/";
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : null;
    const body = (await readJsonBody(req).catch(() => ({}))) as Record<string, unknown>;
    requests.push({ path: urlPath, authorization: auth, body });

    if (scenario === "redirect-cross-origin") {
      res.writeHead(302, { location: "https://evil.example.com/steal" });
      res.end();
      return;
    }
    if (scenario === "401") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
      return;
    }
    if (scenario === "hang-provider") {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "late", model: String(body.model ?? "unknown"), output: [], choices: [{ message: { role: "assistant", content: "late" } }] }));
        }
      }, 15_000);
      timer.unref?.();
      pendingTimers.add(timer);
      req.on("close", () => {
        clearTimeout(timer);
        pendingTimers.delete(timer);
      });
      return;
    }

    const isOpenAi = urlPath.endsWith("/responses");
    const model = String(body.model ?? (isOpenAi ? "gpt-5-mini-2025-08-07" : "deepseek-flash"));
    if (scenario === "empty-200") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          isOpenAi
            ? { id: `resp_${requests.length}`, model, output: [] }
            : { id: `chatcmpl_${requests.length}`, model, choices: [{ index: 0, message: { role: "assistant", content: "   " } }] },
        ),
      );
      return;
    }
    if (scenario === "unrecognized-200") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          isOpenAi
            ? { id: `resp_${requests.length}`, model, output: [{ type: "unknown_blob", data: "ignored" }] }
            : { id: `chatcmpl_${requests.length}`, model, choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [] } }] },
        ),
      );
      return;
    }
    const inputItems = Array.isArray(body.input) ? (body.input as Array<Record<string, unknown>>) : [];
    const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
    const hasToolOutput = isOpenAi
      ? inputItems.some((i) => i.type === "function_call_output")
      : messages.some((m) => m.role === "tool");

    const emitToolCall = (toolName: string, argsStr: string, callId = "call_fixed_1") => {
      res.writeHead(200, { "content-type": "application/json" });
      if (isOpenAi) {
        res.end(
          JSON.stringify({
            id: `resp_${requests.length}`,
            model,
            output: [{ type: "function_call", call_id: callId, name: toolName, arguments: argsStr }],
            usage: { input_tokens: 120, output_tokens: 30 },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            id: `chatcmpl_${requests.length}`,
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: callId, type: "function", function: { name: toolName, arguments: argsStr } }],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 30 },
          }),
        );
      }
    };

    if (scenario === "loop-overflow") {
      emitToolCall("read_file", customToolArgs, `call_loop_${requests.length}`);
      return;
    }

    if (!hasToolOutput) {
      if (scenario === "bad-json-args") {
        emitToolCall("read_file", "{not-valid-json");
        return;
      }
      if (scenario === "unknown-tool") {
        emitToolCall("delete_everything", JSON.stringify({ target: "." }));
        return;
      }
      if (scenario === "out-of-bounds-path") {
        emitToolCall("read_file", JSON.stringify({ path: "../../outside-secret.txt" }));
        return;
      }
      if (scenario === "unapproved-command") {
        emitToolCall("run_command", JSON.stringify({ executable: "node", argv: ["-e", "1"], cwd: "." }));
        return;
      }
      if (scenario === "run-command-hang") {
        emitToolCall("run_command", customToolArgs, "call_cmd_hang");
        return;
      }
      emitToolCall(customToolName, customToolArgs, "call_fixed_1");
      return;
    }

    const lastToolOut = isOpenAi
      ? String(inputItems.find((i) => i.type === "function_call_output")?.output ?? "")
      : String(messages.find((m) => m.role === "tool")?.content ?? "");

    res.writeHead(200, { "content-type": "application/json" });
    if (isOpenAi) {
      res.end(
        JSON.stringify({
          id: `resp_${requests.length}`,
          model,
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: `FINAL(${model}): ${lastToolOut}` }],
            },
          ],
          usage: { input_tokens: 160, output_tokens: 24 },
        }),
      );
    } else {
      res.end(
        JSON.stringify({
          id: `chatcmpl_${requests.length}`,
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: `FINAL(${model}): ${lastToolOut}`,
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 160, completion_tokens: 24 },
        }),
      );
    }
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind loopback fixture server");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    setScenario(s) {
      scenario = s;
    },
    setToolName(name) {
      customToolName = name;
    },
    setToolArgs(argsJson) {
      customToolArgs = argsJson;
    },
    async close() {
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
