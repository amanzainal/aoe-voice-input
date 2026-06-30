import { describe, expect, it, vi } from "vitest";
import {
  ACTION_ID,
  ACTION_METHOD,
  ACTION_SLOT,
  Runtime,
  bridgeMissingNotification,
  composerActionPayload,
  handle,
  processLine,
  sessionIdsFromListResult,
  transcriptDraftOperation,
  uiStateSetComposerAction,
} from "../src/index";

describe("worker", () => {
  it("answers a .status method with ok", () => {
    const response = processLine(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "aoe-voice-input.status", params: {} }),
    );
    expect(response?.result).toMatchObject({ ok: true, runtime: "node", browser_bridge: "required" });
  });

  it("returns -32601 for an unknown method", () => {
    const response = processLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "aoe-voice-input.nope" }));
    expect(response?.error?.code).toBe(-32601);
  });

  it("does not respond to a notification without a runtime", () => {
    const response = processLine(JSON.stringify({ jsonrpc: "2.0", method: "aoe-voice-input.status" }));
    expect(response).toBeNull();
  });

  it("handle throws on an unknown command", () => {
    expect(() => handle("a.nope", {})).toThrow();
  });

  it("builds a composer action payload", () => {
    expect(composerActionPayload()).toMatchObject({
      label: "Voice Input",
      method: ACTION_METHOD,
      icon: "mic",
      tone: "info",
    });
  });

  it("extracts valid session ids from sessions.list", () => {
    expect(sessionIdsFromListResult({ sessions: [{ id: "s1" }, { id: 42 }, { id: "s2" }] })).toEqual(["s1", "s2"]);
    expect(sessionIdsFromListResult({ sessions: "bad" })).toEqual([]);
  });

  it("emits composer-action UI state for a session", () => {
    expect(uiStateSetComposerAction("s1")).toMatchObject({
      jsonrpc: "2.0",
      method: "ui.state.set",
      params: {
        slot: ACTION_SLOT,
        id: ACTION_ID,
        session_id: "s1",
        payload: { method: ACTION_METHOD },
      },
    });
  });

  it("emits a transcript draft operation", () => {
    expect(transcriptDraftOperation("s1", "hello world", "op-1")).toMatchObject({
      method: "ui.state.set",
      params: {
        slot: ACTION_SLOT,
        id: ACTION_ID,
        session_id: "s1",
        payload: {
          draft_operation: {
            kind: "replace-selection",
            id: "op-1",
            text: "hello world",
          },
        },
      },
    });
  });

  it("emits a bridge-missing notification", () => {
    expect(bridgeMissingNotification("s1")).toMatchObject({
      method: "ui.notify",
      params: {
        tone: "warning",
        session_id: "s1",
      },
    });
  });

  it("requests sessions on startup and reconciles composer actions", () => {
    const send = vi.fn();
    const runtime = new Runtime(send);
    runtime.start();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: "sessions.list" }));

    const request = send.mock.calls[0]?.[0] as { id: number };
    runtime.handleMessage({
      jsonrpc: "2.0",
      id: request.id,
      result: { sessions: [{ id: "s1" }, { id: "s2" }] },
    });

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: "ui.state.set" }));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ session_id: "s1" }) }),
    );
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ session_id: "s2" }) }),
    );
  });

  it("commits transcript notifications into the composer", () => {
    const send = vi.fn();
    const runtime = new Runtime(send);
    runtime.handleMessage({
      jsonrpc: "2.0",
      method: ACTION_METHOD,
      params: { session_id: "s1", transcript: "hello", operation_id: "op-1" },
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "ui.state.set",
        params: expect.objectContaining({
          session_id: "s1",
          payload: expect.objectContaining({
            draft_operation: expect.objectContaining({ text: "hello", id: "op-1" }),
          }),
        }),
      }),
    );
  });

  it("notifies when the browser recording bridge is missing", () => {
    const send = vi.fn();
    const runtime = new Runtime(send);
    runtime.handleMessage({ jsonrpc: "2.0", method: ACTION_METHOD, params: { session_id: "s1" } });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ method: "ui.notify" }));
  });
});
