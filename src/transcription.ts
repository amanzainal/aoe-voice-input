import { isIP } from "node:net";
import { BrowserVoiceAudio, filenameForMimeType } from "./audio.js";

export const DEFAULT_TRANSCRIPTION_ENDPOINT = "https://api.openai.com/v1/audio/transcriptions";
export const DEFAULT_TRANSCRIPTION_MODEL = "gpt-transcribe";
export const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 60_000;

const MIN_TRANSCRIPTION_TIMEOUT_MS = 1_000;
const MAX_TRANSCRIPTION_TIMEOUT_MS = 300_000;
const MAX_PROVIDER_RESPONSE_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_BYTES = 16 * 1024;
const MAX_MODEL_LENGTH = 128;
const MAX_PROMPT_BYTES = 4 * 1024;
const MAX_LANGUAGE_LENGTH = 32;
const MAX_API_KEY_LENGTH = 8 * 1024;

export type FetchLike = typeof fetch;
export type TranscriptionAuthMode = "none" | "bearer" | "api-key";
export type TranscriptionErrorKind = "configuration" | "cancelled" | "timeout" | "provider" | "response";

export interface TranscriptionConfig {
  endpoint: string;
  model: string;
  prompt?: string;
  language?: string;
  timeoutMs: number;
  authMode: TranscriptionAuthMode;
  apiKey?: string;
}

export interface TranscriptionConfigSummary {
  ready: boolean;
  endpoint: string;
  model?: string;
  authMode?: TranscriptionAuthMode;
  error?: string;
}

export class TranscriptionError extends Error {
  constructor(
    public readonly kind: TranscriptionErrorKind,
    message: string,
  ) {
    super(message);
    this.name = "TranscriptionError";
  }
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function optionalPrompt(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.AOE_VOICE_INPUT_PROMPT;
  if (value === undefined || value.trim().length === 0) return undefined;
  if (Buffer.byteLength(value, "utf8") > MAX_PROMPT_BYTES) {
    throw new TranscriptionError("configuration", "AOE_VOICE_INPUT_PROMPT must be no larger than 4 KiB.");
  }
  return value;
}

function parseTimeout(env: NodeJS.ProcessEnv): number {
  const value = envValue(env, "AOE_VOICE_INPUT_TIMEOUT_MS");
  if (!value) return DEFAULT_TRANSCRIPTION_TIMEOUT_MS;
  if (!/^\d+$/.test(value)) {
    throw new TranscriptionError("configuration", "AOE_VOICE_INPUT_TIMEOUT_MS must be an integer.");
  }
  const timeoutMs = Number(value);
  if (timeoutMs < MIN_TRANSCRIPTION_TIMEOUT_MS || timeoutMs > MAX_TRANSCRIPTION_TIMEOUT_MS) {
    throw new TranscriptionError(
      "configuration",
      "AOE_VOICE_INPUT_TIMEOUT_MS must be between 1000 and 300000 milliseconds.",
    );
  }
  return timeoutMs;
}

function parseEndpoint(env: NodeJS.ProcessEnv): URL {
  const configured = envValue(env, "AOE_VOICE_INPUT_ENDPOINT") ?? DEFAULT_TRANSCRIPTION_ENDPOINT;
  if (configured.length > 2_048) {
    throw new TranscriptionError("configuration", "AOE_VOICE_INPUT_ENDPOINT is too long.");
  }
  let endpoint: URL;
  try {
    endpoint = new URL(configured);
  } catch {
    throw new TranscriptionError("configuration", "AOE_VOICE_INPUT_ENDPOINT must be a valid HTTP or HTTPS URL.");
  }
  if ((endpoint.protocol !== "https:" && endpoint.protocol !== "http:") || endpoint.username || endpoint.password) {
    throw new TranscriptionError(
      "configuration",
      "AOE_VOICE_INPUT_ENDPOINT must be an HTTP or HTTPS URL without embedded credentials.",
    );
  }
  return endpoint;
}

function parseAuthMode(value: string | undefined, hasApiKey: boolean): TranscriptionAuthMode {
  const mode = value ?? (hasApiKey ? "bearer" : "none");
  if (mode !== "none" && mode !== "bearer" && mode !== "api-key") {
    throw new TranscriptionError(
      "configuration",
      "AOE_VOICE_INPUT_AUTH_MODE must be none, bearer, or api-key.",
    );
  }
  return mode;
}

function isDefaultOpenAiEndpoint(endpoint: URL): boolean {
  const expected = new URL(DEFAULT_TRANSCRIPTION_ENDPOINT);
  return endpoint.origin === expected.origin && endpoint.pathname.replace(/\/$/, "") === expected.pathname;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  const unbracketed = normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  if (isIP(unbracketed) === 6) return unbracketed === "::1";
  if (isIP(unbracketed) !== 4) return false;
  return Number(unbracketed.split(".", 1)[0]) === 127;
}

export function resolveTranscriptionConfig(env: NodeJS.ProcessEnv = process.env): TranscriptionConfig {
  const endpoint = parseEndpoint(env);
  const model = envValue(env, "AOE_VOICE_INPUT_MODEL") ?? DEFAULT_TRANSCRIPTION_MODEL;
  if (model.length > MAX_MODEL_LENGTH || hasControlCharacter(model)) {
    throw new TranscriptionError("configuration", "AOE_VOICE_INPUT_MODEL is invalid or too long.");
  }
  const language = envValue(env, "AOE_VOICE_INPUT_LANGUAGE");
  if (language && (language.length > MAX_LANGUAGE_LENGTH || hasControlCharacter(language))) {
    throw new TranscriptionError("configuration", "AOE_VOICE_INPUT_LANGUAGE is invalid or too long.");
  }

  const apiKey = envValue(env, "AOE_VOICE_INPUT_API_KEY") ?? envValue(env, "OPENAI_API_KEY");
  if (apiKey && (apiKey.length > MAX_API_KEY_LENGTH || hasControlCharacter(apiKey))) {
    throw new TranscriptionError("configuration", "The configured transcription API key is invalid or too long.");
  }
  const authMode = parseAuthMode(envValue(env, "AOE_VOICE_INPUT_AUTH_MODE"), apiKey !== undefined);
  if (authMode !== "none" && !apiKey) {
    throw new TranscriptionError(
      "configuration",
      "Set AOE_VOICE_INPUT_API_KEY or OPENAI_API_KEY, or use AOE_VOICE_INPUT_AUTH_MODE=none.",
    );
  }
  if (isDefaultOpenAiEndpoint(endpoint) && (!apiKey || authMode !== "bearer")) {
    throw new TranscriptionError(
      "configuration",
      "Set OPENAI_API_KEY (or AOE_VOICE_INPUT_API_KEY) for the default OpenAI transcription endpoint.",
    );
  }
  if (endpoint.protocol === "http:" && !isLoopbackHostname(endpoint.hostname)) {
    throw new TranscriptionError(
      "configuration",
      "Transcription endpoints must use HTTPS unless they are on loopback.",
    );
  }

  return {
    endpoint: endpoint.toString(),
    model,
    prompt: optionalPrompt(env),
    language,
    timeoutMs: parseTimeout(env),
    authMode,
    apiKey,
  };
}

function displayEndpoint(endpoint: URL): string {
  return `${endpoint.origin}${endpoint.pathname}`;
}

export function transcriptionConfigSummary(env: NodeJS.ProcessEnv = process.env): TranscriptionConfigSummary {
  try {
    const config = resolveTranscriptionConfig(env);
    return {
      ready: true,
      endpoint: displayEndpoint(new URL(config.endpoint)),
      model: config.model,
      authMode: config.authMode,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Voice Input configuration is invalid.";
    let endpoint = DEFAULT_TRANSCRIPTION_ENDPOINT;
    try {
      endpoint = displayEndpoint(parseEndpoint(env));
    } catch {
      // The error already explains the invalid configured endpoint.
    }
    return { ready: false, endpoint, error: message };
  }
}

function languageField(model: string): "languages[]" | "language" {
  return /^gpt-transcribe(-|$)/.test(model) ? "languages[]" : "language";
}

function requestHeaders(config: TranscriptionConfig): Headers {
  const headers = new Headers();
  if (config.authMode === "bearer" && config.apiKey) {
    headers.set("Authorization", `Bearer ${config.apiKey}`);
  } else if (config.authMode === "api-key" && config.apiKey) {
    headers.set("api-key", config.apiKey);
  }
  return headers;
}

async function readLimitedBody(response: Response): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_PROVIDER_RESPONSE_BYTES) {
    throw new TranscriptionError("response", "The transcription provider returned an oversized response.");
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_PROVIDER_RESPONSE_BYTES) {
      await reader.cancel();
      throw new TranscriptionError("response", "The transcription provider returned an oversized response.");
    }
    chunks.push(decoder.decode(value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

function providerHttpError(status: number): TranscriptionError {
  if (status === 401 || status === 403) {
    return new TranscriptionError("provider", `The transcription provider rejected its credentials (HTTP ${status}).`);
  }
  if (status === 413) {
    return new TranscriptionError("provider", "The transcription provider rejected the recording as too large (HTTP 413).");
  }
  if (status === 429) {
    return new TranscriptionError("provider", "The transcription provider is rate limited. Try again shortly (HTTP 429).");
  }
  if (status >= 500) {
    return new TranscriptionError("provider", `The transcription provider is temporarily unavailable (HTTP ${status}).`);
  }
  return new TranscriptionError("provider", `The transcription provider rejected the request (HTTP ${status}).`);
}

function transcriptFromBody(body: string): string {
  const trimmedBody = body.trim();
  if (!trimmedBody) throw new TranscriptionError("response", "The transcription provider returned an empty response.");

  let transcript: unknown;
  try {
    const parsed = JSON.parse(trimmedBody) as unknown;
    transcript =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).text
        : undefined;
  } catch {
    if (trimmedBody.startsWith("{") || trimmedBody.startsWith("[")) {
      throw new TranscriptionError("response", "The transcription provider returned invalid JSON.");
    }
    transcript = trimmedBody;
  }
  if (typeof transcript !== "string" || transcript.trim().length === 0) {
    throw new TranscriptionError("response", "The transcription provider returned no transcript text.");
  }
  const text = transcript.trim();
  if (text.includes("\0")) {
    throw new TranscriptionError("response", "The transcription provider returned invalid transcript text.");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_TRANSCRIPT_BYTES) {
    throw new TranscriptionError("response", "The transcript exceeds the composer's 16 KiB operation limit.");
  }
  return text;
}

export async function transcribeBrowserVoiceAudio(
  audio: BrowserVoiceAudio,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch,
  externalSignal?: AbortSignal,
): Promise<string> {
  const config = resolveTranscriptionConfig(env);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("transcription timeout")), config.timeoutMs);
  timeout.unref();

  const fileBytes = new Uint8Array(audio.bytes.length);
  fileBytes.set(audio.bytes);
  const form = new FormData();
  form.set("file", new Blob([fileBytes], { type: audio.mimeType }), filenameForMimeType(audio.mimeType));
  form.set("model", config.model);
  form.set("response_format", "json");
  if (config.prompt) form.set("prompt", config.prompt);
  if (config.language) form.set(languageField(config.model), config.language);

  try {
    const response = await fetchImpl(config.endpoint, {
      method: "POST",
      headers: requestHeaders(config),
      body: form,
      redirect: "error",
      signal: controller.signal,
    });
    const body = await readLimitedBody(response);
    if (!response.ok) throw providerHttpError(response.status);
    return transcriptFromBody(body);
  } catch (error) {
    if (error instanceof TranscriptionError) throw error;
    if (controller.signal.aborted) {
      if (externalSignal?.aborted) {
        throw new TranscriptionError("cancelled", "The transcription was cancelled.");
      }
      throw new TranscriptionError(
        "timeout",
        `The transcription provider did not respond within ${Math.ceil(config.timeoutMs / 1000)} seconds.`,
      );
    }
    throw new TranscriptionError("provider", "Could not reach the transcription provider.");
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
