import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { BrowserVoiceAudio } from "../src/audio.js";
import {
  DEFAULT_TRANSCRIPTION_ENDPOINT,
  TranscriptionError,
  resolveTranscriptionConfig,
  transcribeBrowserVoiceAudio,
} from "../src/transcription.js";

const audio: BrowserVoiceAudio = {
  mimeType: "audio/webm;codecs=opus",
  bytes: Buffer.from("audio"),
  durationMs: 1_000,
};

afterEach(() => vi.useRealTimers());

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

describe("transcription configuration", () => {
  it("uses OpenAI defaults and the dedicated key override", () => {
    expect(
      resolveTranscriptionConfig({
        OPENAI_API_KEY: "openai-key",
        AOE_VOICE_INPUT_API_KEY: "voice-key",
      }),
    ).toMatchObject({
      endpoint: DEFAULT_TRANSCRIPTION_ENDPOINT,
      model: "gpt-transcribe",
      timeoutMs: 60_000,
      authMode: "bearer",
      apiKey: "voice-key",
    });
  });

  it("supports keyless local OpenAI-compatible endpoints", () => {
    expect(
      resolveTranscriptionConfig({
        AOE_VOICE_INPUT_ENDPOINT: "http://127.0.0.1:8787/v1/audio/transcriptions",
      }),
    ).toMatchObject({
      endpoint: "http://127.0.0.1:8787/v1/audio/transcriptions",
      authMode: "none",
    });
  });

  it("supports api-key header authentication", () => {
    expect(
      resolveTranscriptionConfig({
        AOE_VOICE_INPUT_ENDPOINT: "https://provider.example/transcribe",
        AOE_VOICE_INPUT_API_KEY: "provider-key",
        AOE_VOICE_INPUT_AUTH_MODE: "api-key",
      }),
    ).toMatchObject({ authMode: "api-key", apiKey: "provider-key" });
  });

  it.each([
    [{}, "Set OPENAI_API_KEY"],
    [{ AOE_VOICE_INPUT_ENDPOINT: "file:///tmp/provider" }, "HTTP or HTTPS"],
    [{ AOE_VOICE_INPUT_ENDPOINT: "https://user:pass@example.com/transcribe" }, "without embedded credentials"],
    [
      { AOE_VOICE_INPUT_ENDPOINT: "https://provider.example/transcribe", AOE_VOICE_INPUT_AUTH_MODE: "bearer" },
      "AOE_VOICE_INPUT_API_KEY",
    ],
    [
      {
        AOE_VOICE_INPUT_ENDPOINT: "http://provider.example/transcribe",
        AOE_VOICE_INPUT_API_KEY: "provider-key",
      },
      "must use HTTPS unless they are on loopback",
    ],
    [
      {
        AOE_VOICE_INPUT_ENDPOINT: "http://provider.example/transcribe",
        AOE_VOICE_INPUT_AUTH_MODE: "none",
      },
      "must use HTTPS unless they are on loopback",
    ],
    [
      {
        AOE_VOICE_INPUT_ENDPOINT: "http://127.attacker.example/transcribe",
        AOE_VOICE_INPUT_API_KEY: "provider-key",
      },
      "must use HTTPS unless they are on loopback",
    ],
    [
      { AOE_VOICE_INPUT_ENDPOINT: "http://localhost/transcribe", AOE_VOICE_INPUT_TIMEOUT_MS: "999" },
      "between 1000 and 300000",
    ],
    [
      { AOE_VOICE_INPUT_ENDPOINT: "http://localhost/transcribe", AOE_VOICE_INPUT_TIMEOUT_MS: "soon" },
      "must be an integer",
    ],
    [{ OPENAI_API_KEY: "bad\nkey" }, "API key is invalid"],
  ])("rejects invalid configuration %#", (env, message) => {
    expect(() => resolveTranscriptionConfig(env)).toThrow(message);
  });

  it("allows HTTP only for loopback development endpoints", () => {
    expect(
      resolveTranscriptionConfig({
        AOE_VOICE_INPUT_ENDPOINT: "http://localhost:8787/transcribe",
        AOE_VOICE_INPUT_AUTH_MODE: "none",
      }),
    ).toMatchObject({ authMode: "none" });
    expect(
      resolveTranscriptionConfig({
        AOE_VOICE_INPUT_ENDPOINT: "http://127.0.0.1:8787/transcribe",
        AOE_VOICE_INPUT_API_KEY: "local-key",
      }),
    ).toMatchObject({ authMode: "bearer" });
    expect(
      resolveTranscriptionConfig({
        AOE_VOICE_INPUT_ENDPOINT: "http://[::1]:8787/transcribe",
        AOE_VOICE_INPUT_API_KEY: "local-key",
      }),
    ).toMatchObject({ authMode: "bearer" });
  });
});

describe("OpenAI-compatible transcription", () => {
  it.each([
    { model: undefined, sent: "gpt-transcribe", field: "languages[]", absent: "language" },
    { model: "whisper-local", sent: "whisper-local", field: "language", absent: "languages[]" },
  ])("sends multipart audio, prompt, bearer auth, and $field to $sent", async ({ model, sent, field, absent }) => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ text: " hello " }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    await expect(
      transcribeBrowserVoiceAudio(
        audio,
        {
          OPENAI_API_KEY: "sk-test",
          AOE_VOICE_INPUT_MODEL: model,
          AOE_VOICE_INPUT_LANGUAGE: "en",
          AOE_VOICE_INPUT_PROMPT: "Agent of Empires, ratatui, and tmux.",
        },
        fetchMock as unknown as typeof fetch,
      ),
    ).resolves.toBe("hello");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(DEFAULT_TRANSCRIPTION_ENDPOINT);
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer sk-test");
    const form = init.body as FormData;
    expect(form.get("model")).toBe(sent);
    expect(form.get("response_format")).toBe("json");
    expect(form.getAll(field)).toEqual(["en"]);
    expect(form.has(absent)).toBe(false);
    expect(form.get("prompt")).toBe("Agent of Empires, ratatui, and tmux.");
    const file = form.get("file") as File;
    expect(file.name).toBe("dictation.webm");
    expect(file.type).toBe("audio/webm;codecs=opus");
    expect(file.size).toBe(audio.bytes.length);
  });

  it("does not send a default English prompt", async () => {
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ text: "bonjour" }), { status: 200 }),
    );
    await transcribeBrowserVoiceAudio(
      audio,
      { OPENAI_API_KEY: "sk-test", AOE_VOICE_INPUT_LANGUAGE: "fr" },
      fetchMock as unknown as typeof fetch,
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((init.body as FormData).has("prompt")).toBe(false);
  });

  it("does not follow redirects or send api-key credentials to a redirect target", async () => {
    let sourceApiKey: string | undefined;
    let targetApiKey: string | undefined;
    let targetRequests = 0;
    const target = createServer((request, response) => {
      targetRequests += 1;
      targetApiKey = firstHeader(request.headers["api-key"]);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ text: "should not arrive" }));
    });
    const targetPort = await listenOnLoopback(target);
    const source = createServer((request, response) => {
      sourceApiKey = firstHeader(request.headers["api-key"]);
      request.resume();
      request.once("end", () => {
        response.writeHead(307, { Location: `http://127.0.0.1:${targetPort}/transcribe` });
        response.end();
      });
    });
    const sourcePort = await listenOnLoopback(source);

    try {
      await expect(
        transcribeBrowserVoiceAudio(audio, {
          AOE_VOICE_INPUT_ENDPOINT: `http://127.0.0.1:${sourcePort}/transcribe`,
          AOE_VOICE_INPUT_API_KEY: "secret-test",
          AOE_VOICE_INPUT_AUTH_MODE: "api-key",
        }),
      ).rejects.toMatchObject({ kind: "provider" });
      expect(sourceApiKey).toBe("secret-test");
      expect(targetRequests).toBe(0);
      expect(targetApiKey).toBeUndefined();
    } finally {
      await Promise.all([closeServer(source), closeServer(target)]);
    }
  });

  it("supports plain-text responses from compatible providers", async () => {
    const fetchMock = vi.fn(async () => new Response(" dictated text ", { status: 200 })) as unknown as typeof fetch;
    await expect(
      transcribeBrowserVoiceAudio(
        audio,
        { AOE_VOICE_INPUT_ENDPOINT: "http://localhost/transcribe" },
        fetchMock,
      ),
    ).resolves.toBe("dictated text");
  });

  it.each([
    [400, { error: { message: "unsupported model\nretry" } }, "rejected the request (HTTP 400)"],
    [401, { error: { message: "do not echo this" } }, "rejected its credentials (HTTP 401)"],
    [413, {}, "recording as too large"],
    [429, {}, "rate limited"],
    [503, {}, "temporarily unavailable"],
  ])("turns provider HTTP %i into a safe error", async (status, body, message) => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    await expect(transcribeBrowserVoiceAudio(audio, { OPENAI_API_KEY: "sk-test" }, fetchMock)).rejects.toThrow(message);
  });

  it("does not surface a provider error body that echoes the API key", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ error: { message: "bad Authorization: Bearer sk-secret" } }), { status: 400 }),
    ) as unknown as typeof fetch;
    const error = await transcribeBrowserVoiceAudio(audio, { OPENAI_API_KEY: "sk-secret" }, fetchMock).catch(
      (reason: unknown) => reason,
    );
    expect(String(error)).toContain("HTTP 400");
    expect(String(error)).not.toContain("sk-secret");
    expect(String(error)).not.toContain("Authorization");
  });

  it.each([
    [new Response(JSON.stringify({ text: "" }), { status: 200 }), "no transcript text"],
    [new Response("", { status: 200 }), "empty response"],
    [new Response("{bad json", { status: 200 }), "invalid JSON"],
    [
      new Response(JSON.stringify({ text: "x" }), {
        status: 200,
        headers: { "Content-Length": "65537" },
      }),
      "oversized response",
    ],
  ])("rejects invalid provider responses", async (response, message) => {
    const fetchMock = vi.fn(async () => response) as unknown as typeof fetch;
    await expect(transcribeBrowserVoiceAudio(audio, { OPENAI_API_KEY: "sk-test" }, fetchMock)).rejects.toThrow(message);
  });

  it("times out and aborts the provider request", async () => {
    vi.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          receivedSignal = init?.signal ?? undefined;
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    ) as unknown as typeof fetch;
    const promise = transcribeBrowserVoiceAudio(
      audio,
      { OPENAI_API_KEY: "sk-test", AOE_VOICE_INPUT_TIMEOUT_MS: "1000" },
      fetchMock,
    );
    const assertion = expect(promise).rejects.toMatchObject({ kind: "timeout" });

    await vi.advanceTimersByTimeAsync(1_000);

    await assertion;
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("distinguishes external cancellation from timeout", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    ) as unknown as typeof fetch;
    const promise = transcribeBrowserVoiceAudio(audio, { OPENAI_API_KEY: "sk-test" }, fetchMock, controller.signal);
    const assertion = expect(promise).rejects.toMatchObject({ kind: "cancelled" });

    controller.abort();

    await assertion;
  });

  it("does not leak keys or raw network errors", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("socket failed with sk-secret");
    }) as unknown as typeof fetch;
    const error = await transcribeBrowserVoiceAudio(audio, { OPENAI_API_KEY: "sk-secret" }, fetchMock).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(TranscriptionError);
    expect(String(error)).toContain("Could not reach");
    expect(String(error)).not.toContain("sk-secret");
  });
});
