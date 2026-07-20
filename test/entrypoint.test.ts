import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("compiled worker entrypoint", () => {
  it("exchanges newline-delimited JSON-RPC and exits at stdin EOF", async () => {
    const worker = spawn(process.execPath, [resolve("dist/index.js")], {
      env: { ...process.env, OPENAI_API_KEY: "", AOE_VOICE_INPUT_API_KEY: "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    worker.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    worker.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

    worker.stdin.end('{"jsonrpc":"2.0","id":7,"method":"aoe-voice-input.status","params":{}}\n');
    const [code, signal] = (await once(worker, "exit")) as [number | null, NodeJS.Signals | null];

    expect({ code, signal, stderr }).toEqual({ code: 0, signal: null, stderr: "" });
    const messages = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages).toContainEqual(
      expect.objectContaining({ jsonrpc: "2.0", method: "sessions.list" }),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        jsonrpc: "2.0",
        id: 7,
        result: expect.objectContaining({ ok: true, plugin: "dev.amanzainal.voice-input" }),
      }),
    );
  });
});
