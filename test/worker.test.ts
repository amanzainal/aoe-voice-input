import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTION_ID,
  ACTION_METHOD,
  ACTION_SLOT,
  Runtime,
  composerActionPayload,
  handle,
  notification,
  processLine,
  sessionIdsFromListResult,
  transcriptDraftOperation,
  uiStateSetComposerAction,
} from "../src/index.js";

function voiceParams(sessionId = "s1", captureId = "capture-1") {
  return {
    session_id: sessionId,
    browser: {
      action: "voice-input",
      capture_id: captureId,
      audio: {
        mime_type: "audio/webm;codecs=opus",
        bytes: 3,
        duration_ms: 1_250,
        data_base64: Buffer.from("abc").toString("base64"),
      },
    },
  };
}

function successfulFetch(text = "dictated text") {
  return vi.fn(async () =>
    new Response(JSON.stringify({ text }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  ) as unknown as typeof fetch;
}

function messagesFor(send: ReturnType<typeof vi.fn>, method: string): Array<Record<string, unknown>> {
  return send.mock.calls.map(([message]) => message as Record<string, unknown>).filter((message) => message.method === method);
}

afterEach(() => vi.useRealTimers());

describe("worker protocol", () => {
  it("answers status without exposing credentials", () => {
    const response = handle("aoe-voice-input.status", {}, {
      OPENAI_API_KEY: "sk-secret",
      AOE_VOICE_INPUT_MODEL: "gpt-4o-mini-transcribe",
    });
    expect(response).toMatchObject({
      ok: true,
      runtime: "node",
      browser_bridge: "required",
      provider: {
        ready: true,
        endpoint: "https://api.openai.com/v1/audio/transcriptions",
        model: "gpt-4o-mini-transcribe",
        authMode: "bearer",
      },
    });
    expect(JSON.stringify(response)).not.toContain("sk-secret");
  });

  it("reports an unconfigured default provider through status", () => {
    const response = handle("aoe-voice-input.status", {}, {});
    expect(response).toMatchObject({
      ok: true,
      provider: { ready: false },
      message: "Voice Input worker needs configuration",
    });
  });

  it("returns -32601 for an unknown method", () => {
    const response = processLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "aoe-voice-input.nope" }));
    expect(response?.error?.code).toBe(-32601);
  });

  it("ignores malformed lines and notifications without a runtime", () => {
    expect(processLine("not json")).toBeNull();
    expect(processLine("[]")).toBeNull();
    expect(processLine(JSON.stringify({ jsonrpc: "2.0", method: "aoe-voice-input.status" }))).toBeNull();
  });

  it("builds normal and processing composer action payloads", () => {
    expect(composerActionPayload()).toMatchObject({
      label: "Voice Input",
      method: ACTION_METHOD,
      icon: "mic",
      tone: "info",
      disabled: false,
      browser_action: { kind: "voice-input" },
    });
    expect(composerActionPayload(true)).toMatchObject({ label: "Transcribing", disabled: true });
  });

  it("extracts unique valid session ids", () => {
    expect(sessionIdsFromListResult({ sessions: [{ id: "s1" }, { id: 42 }, { id: "s2" }, { id: "s1" }] })).toEqual([
      "s1",
      "s2",
    ]);
    expect(sessionIdsFromListResult({ sessions: "bad" })).toEqual([]);
  });

  it("emits host-typed action, notification, and capture-scoped draft payloads", () => {
    expect(uiStateSetComposerAction("s1")).toMatchObject({
      jsonrpc: "2.0",
      method: "ui.state.set",
      params: { slot: ACTION_SLOT, id: ACTION_ID, session_id: "s1" },
    });
    expect(notification("Title", "Body", "s1", "neutral")).toMatchObject({
      method: "ui.notify",
      params: { tone: "neutral", title: "Title", body: "Body", session_id: "s1" },
    });
    expect(transcriptDraftOperation("s1", "hello", "capture-1", "op-1")).toMatchObject({
      method: "ui.state.set",
      params: {
        slot: ACTION_SLOT,
        id: ACTION_ID,
        session_id: "s1",
        payload: {
          disabled: false,
          draft_operation: {
            kind: "replace-selection",
            id: "op-1",
            text: "hello",
            capture_id: "capture-1",
          },
        },
      },
    });
  });
});

describe("runtime", () => {
  it("polls and reconciles sessions without overlapping list requests", async () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const runtime = new Runtime(send, successfulFetch(), {}, 1_000);
    runtime.start();
    expect(messagesFor(send, "sessions.list")).toHaveLength(1);
    expect(messagesFor(send, "sessions.list")[0]).toMatchObject({
      params: { exclude: ["archived", "snoozed", "trashed"] },
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(messagesFor(send, "sessions.list")).toHaveLength(1);

    const first = messagesFor(send, "sessions.list")[0] as { id: number };
    await runtime.handleMessage({ id: first.id, result: { sessions: [{ id: "s1" }, { id: "s2" }] } });
    expect(messagesFor(send, "ui.state.set")).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(1_000);
    const requests = messagesFor(send, "sessions.list") as Array<{ id: number }>;
    expect(requests).toHaveLength(2);
    await runtime.handleMessage({ id: requests[1]?.id, result: { sessions: [{ id: "s2" }, { id: "s3" }] } });
    expect(messagesFor(send, "ui.state.remove")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ session_id: "s1" }) }),
    ]);
    expect(messagesFor(send, "ui.state.set")).toContainEqual(
      expect.objectContaining({ params: expect.objectContaining({ session_id: "s3" }) }),
    );
    runtime.stop();
  });

  it("retains actions when a sessions.list request fails", async () => {
    const send = vi.fn();
    const runtime = new Runtime(send, successfulFetch(), {}, 0);
    runtime.reconcileSessions(["s1"]);
    runtime.requestSessions();
    const request = messagesFor(send, "sessions.list")[0] as { id: number };
    await runtime.handleMessage({ id: request.id, error: { code: -32603, message: "temporary" } });
    expect(messagesFor(send, "ui.state.remove")).toHaveLength(0);
  });

  it("transcribes audio, exposes processing state, and publishes a unique capture-scoped operation", async () => {
    const send = vi.fn();
    const fetchMock = successfulFetch(" dictated text ");
    const runtime = new Runtime(send, fetchMock, { OPENAI_API_KEY: "sk-test" }, 0);
    runtime.reconcileSessions(["s1"]);
    send.mockClear();
    const input = voiceParams();
    expect(input).not.toHaveProperty("composer");

    await runtime.handleMessage({ jsonrpc: "2.0", method: ACTION_METHOD, params: input });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const state = messagesFor(send, "ui.state.set");
    expect(state[0]).toMatchObject({ params: { payload: { label: "Transcribing", disabled: true } } });
    expect(state[1]).toMatchObject({
      params: {
        payload: {
          label: "Voice Input",
          disabled: false,
          draft_operation: {
            kind: "replace-selection",
            text: "dictated text",
            capture_id: "capture-1",
          },
        },
      },
    });
    const operation = (state[1]?.params as { payload: { draft_operation: { id: string } } }).payload.draft_operation;
    expect(operation.id).toMatch(/^voice-[0-9a-f-]{36}$/);
    expect(operation).not.toHaveProperty("expected_text");
    expect(operation).not.toHaveProperty("selection_start");
    expect(operation).not.toHaveProperty("selection_end");
  });

  it("rejects malformed audio before calling the provider", async () => {
    const send = vi.fn();
    const fetchMock = successfulFetch();
    const runtime = new Runtime(send, fetchMock, { OPENAI_API_KEY: "sk-test" }, 0);
    const params = voiceParams();
    params.browser.audio.data_base64 = "not base64";

    await runtime.handleMessage({ jsonrpc: "2.0", method: ACTION_METHOD, params });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(messagesFor(send, "ui.notify")).toContainEqual(
      expect.objectContaining({
        params: expect.objectContaining({ title: "Voice Input could not use the recording", tone: "danger" }),
      }),
    );
  });

  it("re-enables the action and reports missing configuration", async () => {
    const send = vi.fn();
    const fetchMock = successfulFetch();
    const runtime = new Runtime(send, fetchMock, {}, 0);
    runtime.reconcileSessions(["s1"]);
    send.mockClear();

    await runtime.handleMessage({ jsonrpc: "2.0", method: ACTION_METHOD, params: voiceParams() });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(messagesFor(send, "ui.state.set")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ payload: expect.objectContaining({ disabled: true }) }) }),
      expect.objectContaining({ params: expect.objectContaining({ payload: expect.objectContaining({ disabled: false }) }) }),
    ]);
    expect(messagesFor(send, "ui.notify")).toContainEqual(
      expect.objectContaining({
        params: expect.objectContaining({ title: "Voice Input is not configured", tone: "danger" }),
      }),
    );
  });

  it("deduplicates concurrent transcription for the same session", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    ) as unknown as typeof fetch;
    const send = vi.fn();
    const runtime = new Runtime(send, fetchMock, { OPENAI_API_KEY: "sk-test" }, 0);
    runtime.reconcileSessions(["s1"]);
    send.mockClear();

    const first = runtime.handleMessage({ jsonrpc: "2.0", method: ACTION_METHOD, params: voiceParams("s1", "capture-1") });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await runtime.handleMessage({ jsonrpc: "2.0", method: ACTION_METHOD, params: voiceParams("s1", "capture-2") });

    expect(messagesFor(send, "ui.notify")).toContainEqual(
      expect.objectContaining({ params: expect.objectContaining({ title: "Voice Input is already transcribing" }) }),
    );
    resolveFetch?.(new Response(JSON.stringify({ text: "done" }), { status: 200 }));
    await first;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("allows different sessions to transcribe concurrently", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    ) as unknown as typeof fetch;
    const send = vi.fn();
    const runtime = new Runtime(send, fetchMock, { OPENAI_API_KEY: "sk-test" }, 0);
    runtime.reconcileSessions(["s1", "s2"]);

    const first = runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams("s1", "capture-1") });
    const second = runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams("s2", "capture-2") });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    for (const resolve of resolvers) resolve(new Response(JSON.stringify({ text: "done" }), { status: 200 }));
    await Promise.all([first, second]);
    expect(messagesFor(send, "ui.notify")).toHaveLength(0);
  });

  it("caps global transcription concurrency", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    ) as unknown as typeof fetch;
    const send = vi.fn();
    const runtime = new Runtime(send, fetchMock, { OPENAI_API_KEY: "sk-test" }, 0);
    runtime.reconcileSessions(["s1", "s2", "s3", "s4"]);
    send.mockClear();

    const pending = [
      runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams("s1", "capture-1") }),
      runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams("s2", "capture-2") }),
      runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams("s3", "capture-3") }),
    ];
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams("s4", "capture-4") });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(messagesFor(send, "ui.notify")).toContainEqual(
      expect.objectContaining({ params: expect.objectContaining({ title: "Voice Input is busy", session_id: "s4" }) }),
    );
    for (const resolve of resolvers) resolve(new Response(JSON.stringify({ text: "done" }), { status: 200 }));
    await Promise.all(pending);
  });

  it("aborts work and emits no late state after a session disappears", async () => {
    const fetchMock = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
    ) as unknown as typeof fetch;
    const send = vi.fn();
    const runtime = new Runtime(send, fetchMock, { OPENAI_API_KEY: "sk-test" }, 0);
    runtime.reconcileSessions(["s1"]);
    send.mockClear();
    const pending = runtime.handleMessage({ method: ACTION_METHOD, params: voiceParams() });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    runtime.reconcileSessions([]);
    await pending;

    expect(messagesFor(send, "ui.state.remove")).toHaveLength(1);
    expect(messagesFor(send, "ui.notify")).toHaveLength(0);
    expect(messagesFor(send, "ui.state.set")).toHaveLength(1);
  });
});
