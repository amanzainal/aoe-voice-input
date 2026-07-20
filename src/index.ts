// Voice Input worker: JSON-RPC 2.0 over newline-delimited JSON on stdio.
// AoE owns browser microphone capture. This server-side worker validates the
// host envelope, calls a configured transcription provider, and publishes a
// conflict-safe edit back to the host-owned composer.

import { randomUUID } from "node:crypto";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { AudioEnvelopeError, parseBrowserVoiceRequest } from "./audio.js";
import { MethodNotFoundError, RpcResponse, errorResponse, resultResponse } from "./rpc.js";
import {
  FetchLike,
  TranscriptionError,
  transcribeBrowserVoiceAudio,
  transcriptionConfigSummary,
} from "./transcription.js";

export { parseBrowserVoiceRequest } from "./audio.js";
export {
  DEFAULT_TRANSCRIPTION_ENDPOINT,
  DEFAULT_TRANSCRIPTION_MODEL,
  TranscriptionError,
  resolveTranscriptionConfig,
  transcribeBrowserVoiceAudio,
  transcriptionConfigSummary,
} from "./transcription.js";

export const PLUGIN_ID = "dev.amanzainal.voice-input";
export const ACTION_SLOT = "composer-action";
export const ACTION_ID = "voice_input";
export const ACTION_METHOD = "voice-input.start";
export const SESSIONS_LIST = "sessions.list";
export const UI_STATE_SET = "ui.state.set";
export const UI_STATE_REMOVE = "ui.state.remove";
export const UI_NOTIFY = "ui.notify";
export const SESSION_REFRESH_INTERVAL_MS = 15_000;
export const MAX_CONCURRENT_TRANSCRIPTIONS = 3;

const RUNTIME = "node";
const CONFIG_MISSING_TITLE = "Voice Input is not configured";
const INVALID_RECORDING_TITLE = "Voice Input could not use the recording";
const TRANSCRIPTION_FAILED_TITLE = "Voice Input transcription failed";
const TRANSCRIPTION_BUSY_TITLE = "Voice Input is already transcribing";
const TRANSCRIPTION_CAPACITY_TITLE = "Voice Input is busy";

let outboundId = 1_000_000;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

export type HostSink = (message: unknown) => void;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nextOutboundId(): number {
  outboundId += 1;
  return outboundId;
}

function operationId(): string {
  return `voice-${randomUUID()}`;
}

export function composerActionPayload(processing = false): Record<string, unknown> {
  return {
    label: processing ? "Transcribing" : "Voice Input",
    method: ACTION_METHOD,
    icon: "mic",
    tone: "info",
    tooltip: processing ? "Transcribing the recorded audio" : "Start voice input",
    disabled: processing,
    browser_action: { kind: "voice-input" },
  };
}

export function uiStateSetComposerAction(sessionId: string, processing = false): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: nextOutboundId(),
    method: UI_STATE_SET,
    params: {
      slot: ACTION_SLOT,
      id: ACTION_ID,
      session_id: sessionId,
      payload: composerActionPayload(processing),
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

export function transcriptDraftOperation(
  sessionId: string,
  transcript: string,
  captureId: string,
  id = operationId(),
): Record<string, unknown> {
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
          capture_id: captureId,
        },
      },
    },
  };
}

export type NotificationTone = "neutral" | "info" | "success" | "warn" | "danger";

export function notification(
  title: string,
  body: string,
  sessionId?: string,
  tone: NotificationTone = "warn",
): Record<string, unknown> {
  const params: Record<string, unknown> = { tone, title, body };
  if (sessionId) params.session_id = sessionId;
  return { jsonrpc: "2.0", id: nextOutboundId(), method: UI_NOTIFY, params };
}

export function sessionIdsFromListResult(result: unknown): string[] {
  if (!isObject(result) || !Array.isArray(result.sessions)) return [];
  const ids = new Set<string>();
  for (const session of result.sessions) {
    if (!isObject(session) || typeof session.id !== "string" || session.id.length === 0) continue;
    ids.add(session.id);
  }
  return [...ids];
}

export function handle(
  method: string,
  _params: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const command = method.split(".").pop();
  if (command === "status") {
    const provider = transcriptionConfigSummary(env);
    return {
      ok: true,
      runtime: RUNTIME,
      plugin: PLUGIN_ID,
      message: provider.ready ? "Voice Input worker is ready" : "Voice Input worker needs configuration",
      browser_bridge: "required",
      provider,
    };
  }
  throw new MethodNotFoundError(method);
}

function sessionIdHint(params: unknown): string | undefined {
  if (!isObject(params) || typeof params.session_id !== "string") return undefined;
  const value = params.session_id;
  return value.length > 0 && value.length <= 512 ? value : undefined;
}

function transcriptionFailure(error: TranscriptionError): { title: string; body: string } {
  if (error.kind === "configuration") return { title: CONFIG_MISSING_TITLE, body: error.message };
  return { title: TRANSCRIPTION_FAILED_TITLE, body: error.message };
}

export class Runtime {
  private pendingSessionsListId: number | null = null;
  private pushedSessionIds = new Set<string>();
  private inFlight = new Map<string, AbortController>();
  private refreshTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;

  constructor(
    private readonly send: HostSink,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly refreshIntervalMs = SESSION_REFRESH_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.stopped || this.started) return;
    this.started = true;
    this.requestSessions();
    if (this.refreshIntervalMs > 0) {
      this.refreshTimer = setInterval(() => this.requestSessions(), this.refreshIntervalMs);
      this.refreshTimer.unref();
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    this.refreshTimer = null;
    for (const controller of this.inFlight.values()) controller.abort(new Error("worker stopped"));
    this.inFlight.clear();
  }

  requestSessions(): void {
    if (this.stopped || this.pendingSessionsListId !== null) return;
    const id = nextOutboundId();
    this.pendingSessionsListId = id;
    this.send({
      jsonrpc: "2.0",
      id,
      method: SESSIONS_LIST,
      params: { exclude: ["archived", "snoozed", "trashed"] },
    });
  }

  async handleMessage(message: JsonRpcRequest): Promise<void> {
    if (message.id === this.pendingSessionsListId && typeof message.method !== "string") {
      this.pendingSessionsListId = null;
      if (message.error === undefined) this.reconcileSessions(sessionIdsFromListResult(message.result));
      return;
    }

    if (typeof message.method !== "string") return;
    const params = isObject(message.params) ? message.params : {};

    if (message.id !== undefined && message.id !== null) {
      try {
        this.send(resultResponse(message.id, handle(message.method, params, this.env)));
      } catch (error) {
        this.send(errorResponse(message.id, error));
      }
      return;
    }

    await this.handleNotification(message.method, params);
  }

  reconcileSessions(sessionIds: string[]): void {
    const current = new Set(sessionIds);
    for (const sessionId of current) {
      if (!this.pushedSessionIds.has(sessionId)) this.send(uiStateSetComposerAction(sessionId));
    }
    for (const sessionId of this.pushedSessionIds) {
      if (current.has(sessionId)) continue;
      this.inFlight.get(sessionId)?.abort(new Error("session removed"));
      this.send(uiStateRemoveComposerAction(sessionId));
    }
    this.pushedSessionIds = current;
  }

  private async handleNotification(method: string, params: Record<string, unknown>): Promise<void> {
    if (method !== ACTION_METHOD || this.stopped) return;
    let request;
    try {
      request = parseBrowserVoiceRequest(params);
    } catch (error) {
      const body = error instanceof AudioEnvelopeError ? error.message : "The browser voice input payload was invalid.";
      this.send(notification(INVALID_RECORDING_TITLE, body, sessionIdHint(params), "danger"));
      return;
    }

    const { sessionId, captureId, audio } = request;
    if (this.inFlight.has(sessionId)) {
      this.send(
        notification(
          TRANSCRIPTION_BUSY_TITLE,
          "Wait for the current recording to finish transcribing, then try again.",
          sessionId,
          "warn",
        ),
      );
      return;
    }
    if (this.inFlight.size >= MAX_CONCURRENT_TRANSCRIPTIONS) {
      this.send(
        notification(
          TRANSCRIPTION_CAPACITY_TITLE,
          "Three recordings are already being transcribed. Wait for one to finish, then try again.",
          sessionId,
          "warn",
        ),
      );
      return;
    }

    const controller = new AbortController();
    this.inFlight.set(sessionId, controller);
    this.send(uiStateSetComposerAction(sessionId, true));
    try {
      const transcript = await transcribeBrowserVoiceAudio(audio, this.env, this.fetchImpl, controller.signal);
      if (!this.stopped && this.pushedSessionIds.has(sessionId)) {
        this.send(transcriptDraftOperation(sessionId, transcript, captureId));
      }
    } catch (error) {
      const sessionStillActive = this.pushedSessionIds.has(sessionId);
      if (this.stopped || (error instanceof TranscriptionError && error.kind === "cancelled" && !sessionStillActive)) {
        return;
      }
      if (sessionStillActive) this.send(uiStateSetComposerAction(sessionId));
      const failure =
        error instanceof TranscriptionError
          ? transcriptionFailure(error)
          : { title: TRANSCRIPTION_FAILED_TITLE, body: "The transcription failed unexpectedly." };
      this.send(notification(failure.title, failure.body, sessionId, "danger"));
    } finally {
      if (this.inFlight.get(sessionId) === controller) this.inFlight.delete(sessionId);
    }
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
    void runtime.handleMessage(request);
    return null;
  }

  const id = request.id;
  if (id === undefined || id === null || typeof request.method !== "string") return null;
  try {
    const params = isObject(request.params) ? request.params : {};
    return resultResponse(id, handle(request.method, params));
  } catch (error) {
    return errorResponse(id, error);
  }
}

export function main(): void {
  const runtime = new Runtime((message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  });
  runtime.start();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed !== "") processLine(trimmed, runtime);
  });
  rl.on("close", () => runtime.stop());
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
