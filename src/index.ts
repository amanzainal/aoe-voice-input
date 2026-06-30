// Voice Input worker: JSON-RPC 2.0 over newline-delimited JSON on stdio.
//
// AoE plugins currently run server-side worker code and push typed, host-rendered
// UI state. They do not run arbitrary browser JavaScript. This worker therefore
// registers a composer action and handles transcript commits, while browser/PWA
// microphone capture remains an AoE host bridge task.

import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { MethodNotFoundError, RpcResponse, errorResponse, resultResponse } from "./rpc.js";

export const PLUGIN_ID = "dev.amanzainal.voice-input";
export const ACTION_SLOT = "composer-action";
export const ACTION_ID = "voice_input";
export const ACTION_METHOD = "voice-input.start";
export const SESSIONS_LIST = "sessions.list";
export const UI_STATE_SET = "ui.state.set";
export const UI_STATE_REMOVE = "ui.state.remove";
export const UI_NOTIFY = "ui.notify";

const RUNTIME = "node";
const BRIDGE_MISSING_TITLE = "Voice Input needs a newer AoE";
const BRIDGE_MISSING_BODY =
  "This plugin is installed, but the current plugin API cannot capture browser microphone audio yet.";

let outboundId = 1_000_000;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

export type HostSink = (message: unknown) => void;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nextOutboundId(): number {
  outboundId += 1;
  return outboundId;
}

export function composerActionPayload(): Record<string, unknown> {
  return {
    label: "Voice Input",
    method: ACTION_METHOD,
    icon: "mic",
    tone: "info",
    tooltip: "Start voice input",
  };
}

export function uiStateSetComposerAction(sessionId: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: nextOutboundId(),
    method: UI_STATE_SET,
    params: {
      slot: ACTION_SLOT,
      id: ACTION_ID,
      session_id: sessionId,
      payload: composerActionPayload(),
    },
  };
}

export function uiStateRemoveComposerAction(sessionId: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: nextOutboundId(),
    method: UI_STATE_REMOVE,
    params: { slot: ACTION_SLOT, id: ACTION_ID, session_id: sessionId },
  };
}

export function transcriptDraftOperation(sessionId: string, transcript: string, operationId?: string): Record<string, unknown> {
  const id = operationId || `transcript-${Date.now()}`;
  return {
    jsonrpc: "2.0",
    id: nextOutboundId(),
    method: UI_STATE_SET,
    params: {
      slot: ACTION_SLOT,
      id: ACTION_ID,
      session_id: sessionId,
      payload: {
        ...composerActionPayload(),
        draft_operation: {
          kind: "replace-selection",
          id,
          text: transcript,
        },
      },
    },
  };
}

export function bridgeMissingNotification(sessionId?: string): Record<string, unknown> {
  const params: Record<string, unknown> = {
    tone: "warning",
    title: BRIDGE_MISSING_TITLE,
    body: BRIDGE_MISSING_BODY,
  };
  if (sessionId) params.session_id = sessionId;
  return { jsonrpc: "2.0", id: nextOutboundId(), method: UI_NOTIFY, params };
}

export function sessionIdsFromListResult(result: unknown): string[] {
  if (!isObject(result) || !Array.isArray(result.sessions)) return [];
  return result.sessions
    .map((session) => (isObject(session) && typeof session.id === "string" ? session.id : null))
    .filter((id): id is string => id !== null);
}

export function handle(method: string, _params: Record<string, unknown>): Record<string, unknown> {
  const command = method.split(".").pop();
  if (command === "status") {
    return {
      ok: true,
      runtime: RUNTIME,
      plugin: PLUGIN_ID,
      message: "Voice Input worker is running",
      browser_bridge: "required",
    };
  }
  throw new MethodNotFoundError(method);
}

export class Runtime {
  private pendingSessionsListId: number | null = null;
  private pushedSessionIds = new Set<string>();

  constructor(private readonly send: HostSink) {}

  start(): void {
    this.requestSessions();
  }

  requestSessions(): void {
    const id = nextOutboundId();
    this.pendingSessionsListId = id;
    this.send({ jsonrpc: "2.0", id, method: SESSIONS_LIST, params: {} });
  }

  handleMessage(message: JsonRpcRequest): void {
    if (message.id === this.pendingSessionsListId && !("method" in message)) {
      this.pendingSessionsListId = null;
      this.reconcileSessions(sessionIdsFromListResult((message as Record<string, unknown>).result));
      return;
    }

    if (typeof message.method !== "string") return;
    const params = isObject(message.params) ? message.params : {};

    if (message.id !== undefined && message.id !== null) {
      try {
        this.send(resultResponse(message.id, handle(message.method, params)));
      } catch (err) {
        this.send(errorResponse(message.id, err));
      }
      return;
    }

    this.handleNotification(message.method, params);
  }

  reconcileSessions(sessionIds: string[]): void {
    const current = new Set(sessionIds);
    for (const sessionId of current) {
      if (!this.pushedSessionIds.has(sessionId)) {
        this.send(uiStateSetComposerAction(sessionId));
      }
    }
    for (const sessionId of this.pushedSessionIds) {
      if (!current.has(sessionId)) {
        this.send(uiStateRemoveComposerAction(sessionId));
      }
    }
    this.pushedSessionIds = current;
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== ACTION_METHOD) return;
    const sessionId = typeof params.session_id === "string" ? params.session_id : undefined;
    const transcript = typeof params.transcript === "string" ? params.transcript : undefined;
    if (sessionId && transcript !== undefined) {
      const operationId = typeof params.operation_id === "string" ? params.operation_id : undefined;
      this.send(transcriptDraftOperation(sessionId, transcript, operationId));
      return;
    }
    this.send(bridgeMissingNotification(sessionId));
  }
}

export function processLine(line: string, runtime?: Runtime): RpcResponse | null {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(request)) return null;

  if (runtime) {
    runtime.handleMessage(request);
    return null;
  }

  const id = request.id;
  if (id === undefined || id === null || typeof request.method !== "string") {
    return null;
  }
  try {
    const params = isObject(request.params) ? request.params : {};
    return resultResponse(id, handle(request.method, params));
  } catch (err) {
    return errorResponse(id, err);
  }
}

export function main(): void {
  const runtime = new Runtime((message) => {
    process.stdout.write(JSON.stringify(message) + "\n");
  });
  runtime.start();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed !== "") processLine(trimmed, runtime);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
