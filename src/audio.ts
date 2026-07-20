export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const MAX_AUDIO_BASE64_BYTES = Math.ceil(MAX_AUDIO_BYTES / 3) * 4;
export const MAX_RECORDING_DURATION_MS = 120_000;

const MAX_SESSION_ID_LENGTH = 512;
const MAX_CAPTURE_ID_LENGTH = 128;
const MAX_MIME_TYPE_LENGTH = 128;
const ALLOWED_AUDIO_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/flac",
]);

export interface BrowserVoiceAudio {
  mimeType: string;
  bytes: Buffer;
  durationMs: number;
}

export interface BrowserVoiceRequest {
  sessionId: string;
  captureId: string;
  audio: BrowserVoiceAudio;
}

export class AudioEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AudioEnvelopeError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function requiredObject(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = parent[key];
  if (!isObject(value)) throw new AudioEnvelopeError(`The ${key} envelope is missing or invalid.`);
  return value;
}

function parseSessionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_SESSION_ID_LENGTH ||
    value.trim() !== value ||
    hasControlCharacter(value)
  ) {
    throw new AudioEnvelopeError("The recording did not include a valid session id.");
  }
  return value;
}

function parseMimeType(value: unknown): string {
  if (typeof value !== "string") throw new AudioEnvelopeError("The recording did not include an audio type.");
  const mimeType = value.trim();
  if (mimeType.length === 0 || mimeType.length > MAX_MIME_TYPE_LENGTH || hasControlCharacter(mimeType)) {
    throw new AudioEnvelopeError("The recording included an invalid audio type.");
  }
  const baseType = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  if (!baseType || !ALLOWED_AUDIO_TYPES.has(baseType)) {
    throw new AudioEnvelopeError(`The audio type ${baseType || "unknown"} is not supported.`);
  }
  return mimeType;
}

function decodeAudio(value: unknown, claimedBytes: unknown): Buffer {
  if (typeof claimedBytes !== "number" || !Number.isSafeInteger(claimedBytes) || claimedBytes < 1) {
    throw new AudioEnvelopeError("The recording included an invalid byte count.");
  }
  if (claimedBytes > MAX_AUDIO_BYTES) {
    throw new AudioEnvelopeError("The recording is larger than the 8 MiB limit.");
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new AudioEnvelopeError("The recording did not include audio data.");
  }
  if (value.length > MAX_AUDIO_BASE64_BYTES) {
    throw new AudioEnvelopeError("The recording is larger than the 8 MiB limit.");
  }
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw new AudioEnvelopeError("The recording audio is not valid base64.");
  }

  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0 || bytes.toString("base64") !== value) {
    throw new AudioEnvelopeError("The recording audio is not canonical base64.");
  }
  if (bytes.length !== claimedBytes) {
    throw new AudioEnvelopeError("The recording byte count does not match its audio data.");
  }
  return bytes;
}

function parseDuration(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_RECORDING_DURATION_MS
  ) {
    throw new AudioEnvelopeError("The recording included an invalid duration.");
  }
  return value;
}

function parseCaptureId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_CAPTURE_ID_LENGTH ||
    value.trim() !== value ||
    hasControlCharacter(value)
  ) {
    throw new AudioEnvelopeError("The recording did not include a valid capture id.");
  }
  return value;
}

export function parseBrowserVoiceRequest(params: unknown): BrowserVoiceRequest {
  if (!isObject(params)) throw new AudioEnvelopeError("The voice input payload is invalid.");
  const browser = requiredObject(params, "browser");
  if (browser.action !== "voice-input") {
    throw new AudioEnvelopeError("The browser action is not a voice input recording.");
  }
  const audio = requiredObject(browser, "audio");
  const mimeType = parseMimeType(audio.mime_type);
  const bytes = decodeAudio(audio.data_base64, audio.bytes);
  const durationMs = parseDuration(audio.duration_ms);
  return {
    sessionId: parseSessionId(params.session_id),
    captureId: parseCaptureId(browser.capture_id),
    audio: { mimeType, bytes, durationMs },
  };
}

export function filenameForMimeType(mimeType: string): string {
  const baseType = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  switch (baseType) {
    case "audio/mpeg":
    case "audio/mp3":
      return "dictation.mp3";
    case "audio/mp4":
      return "dictation.mp4";
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "dictation.wav";
    case "audio/ogg":
      return "dictation.ogg";
    case "audio/flac":
      return "dictation.flac";
    default:
      return "dictation.webm";
  }
}
