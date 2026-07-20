import { describe, expect, it } from "vitest";
import {
  MAX_AUDIO_BYTES,
  MAX_RECORDING_DURATION_MS,
  filenameForMimeType,
  parseBrowserVoiceRequest,
} from "../src/audio.js";

function params() {
  return {
    session_id: "session-1",
    browser: {
      action: "voice-input",
      capture_id: "capture-1",
      audio: {
        mime_type: "audio/webm;codecs=opus",
        bytes: 3,
        duration_ms: 250,
        data_base64: "YWJj",
      },
    },
  };
}

describe("browser voice envelope", () => {
  it("parses the final host envelope", () => {
    expect(parseBrowserVoiceRequest(params())).toEqual({
      sessionId: "session-1",
      captureId: "capture-1",
      audio: {
        mimeType: "audio/webm;codecs=opus",
        bytes: Buffer.from("abc"),
        durationMs: 250,
      },
    });
  });

  it.each([
    ["missing session", (value: ReturnType<typeof params>) => delete (value as { session_id?: string }).session_id],
    ["session control characters", (value: ReturnType<typeof params>) => (value.session_id = "session\n1")],
    ["wrong action", (value: ReturnType<typeof params>) => (value.browser.action = "camera")],
    ["missing capture id", (value: ReturnType<typeof params>) => delete (value.browser as { capture_id?: string }).capture_id],
    ["oversized capture id", (value: ReturnType<typeof params>) => (value.browser.capture_id = "x".repeat(129))],
    ["unsupported MIME", (value: ReturnType<typeof params>) => (value.browser.audio.mime_type = "audio/aac")],
    ["non-audio MIME", (value: ReturnType<typeof params>) => (value.browser.audio.mime_type = "text/plain")],
    ["malformed base64", (value: ReturnType<typeof params>) => (value.browser.audio.data_base64 = "YW Jj")],
    ["noncanonical base64", (value: ReturnType<typeof params>) => (value.browser.audio.data_base64 = "YR==")],
    ["byte mismatch", (value: ReturnType<typeof params>) => (value.browser.audio.bytes = 4)],
    ["fractional byte count", (value: ReturnType<typeof params>) => (value.browser.audio.bytes = 2.5)],
    ["oversized byte count", (value: ReturnType<typeof params>) => (value.browser.audio.bytes = MAX_AUDIO_BYTES + 1)],
    ["missing duration", (value: ReturnType<typeof params>) => delete (value.browser.audio as { duration_ms?: number }).duration_ms],
    [
      "oversized duration",
      (value: ReturnType<typeof params>) => (value.browser.audio.duration_ms = MAX_RECORDING_DURATION_MS + 1),
    ],
  ])("rejects %s", (_name, mutate) => {
    const value = params();
    mutate(value);
    expect(() => parseBrowserVoiceRequest(value)).toThrow();
  });

  it("rejects zero-duration metadata", () => {
    const value = params();
    value.browser.audio.duration_ms = 0;
    expect(() => parseBrowserVoiceRequest(value)).toThrow("invalid duration");
  });

  it("maps accepted MIME types to provider file extensions", () => {
    expect(filenameForMimeType("audio/mpeg")).toBe("dictation.mp3");
    expect(filenameForMimeType("audio/mp4")).toBe("dictation.mp4");
    expect(filenameForMimeType("audio/x-wav")).toBe("dictation.wav");
    expect(filenameForMimeType("audio/ogg;codecs=opus")).toBe("dictation.ogg");
    expect(filenameForMimeType("audio/flac")).toBe("dictation.flac");
    expect(filenameForMimeType("audio/webm;codecs=opus")).toBe("dictation.webm");
  });
});
