# Voice Input

Voice dictation for the Agent of Empires web dashboard and PWA composer.

This is an [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
plugin. AoE's trusted browser host records microphone audio, this plugin sends
the recording to a configured transcription provider, and AoE replaces the
selection captured when recording stopped.

Voice Input requires **Agent of Empires 1.30.0 or newer** with the browser
microphone bridge. A build without the bridge rejects the `browser.microphone`
capability at install. The plugin uses manifest API v8 because
browser capture is a runtime composer-action payload, not a new manifest shape.
Building and running the worker requires Node.js 20 or newer.
Runtime installation currently supports Linux and macOS.

## Install

```bash
# From a local checkout
aoe plugin install ./aoe-voice-input

# From GitHub once a release is published
aoe plugin install gh:amanzainal/aoe-voice-input
```

The installer stages the npm project under `.aoe-build/`, restores the
lockfile-pinned Node dependencies there, compiles the worker, and writes a
plugin-relative launcher. It then removes build-only inputs and dev dependencies,
leaving only the compiled runtime and package metadata. The hashed source tree
is unchanged by the build.
Enable or disable the plugin from the TUI, dashboard, or
`aoe plugin {enable,disable}`.

## Configure transcription

The default provider is OpenAI's transcription API with
`gpt-transcribe`. Voice Input is BYOK, so usage is billed to the API key
owner. Put the key in the environment that starts `aoe serve`, then restart the
daemon:

```bash
OPENAI_API_KEY=sk-... aoe serve --host 0.0.0.0
```

`AOE_VOICE_INPUT_API_KEY` takes precedence over `OPENAI_API_KEY`. The remaining
settings are optional:

| Variable | Default | Purpose |
|---|---|---|
| `AOE_VOICE_INPUT_ENDPOINT` | `https://api.openai.com/v1/audio/transcriptions` | OpenAI-compatible multipart transcription endpoint. |
| `AOE_VOICE_INPUT_MODEL` | `gpt-transcribe` | Provider model or deployment name. |
| `AOE_VOICE_INPUT_API_KEY` | `OPENAI_API_KEY` | Provider-specific credential override. |
| `AOE_VOICE_INPUT_AUTH_MODE` | `bearer` when a key exists, otherwise `none` | `bearer`, `api-key`, or `none`. |
| `AOE_VOICE_INPUT_LANGUAGE` | unset | Input language hint, such as `en`. |
| `AOE_VOICE_INPUT_PROMPT` | unset | Provider prompt or project glossary. It should match the spoken language. |
| `AOE_VOICE_INPUT_TIMEOUT_MS` | `60000` | Provider timeout from 1,000 through 300,000 ms. |

A local or self-hosted endpoint can run without authentication:

```bash
AOE_VOICE_INPUT_ENDPOINT=http://127.0.0.1:8787/v1/audio/transcriptions \
AOE_VOICE_INPUT_AUTH_MODE=none \
AOE_VOICE_INPUT_MODEL=my-transcription-model \
aoe serve --host 0.0.0.0
```

Compatible endpoints receive multipart fields named `file`, `model`,
`response_format`, and, when configured, `prompt` and the language hint. The hint
is sent as `languages[]` to `gpt-transcribe` models and as `language` to every
other model. Endpoints must return either JSON shaped as `{"text":"..."}` or plain transcript text.
Transcription endpoints must use HTTPS. Plain HTTP is accepted only for loopback
development endpoints such as `localhost`, `127.0.0.1`, or `[::1]`. Provider
redirects are rejected so audio and credentials cannot be forwarded to a second
endpoint.

## Use

1. Open a structured ACP session in the web dashboard or installed PWA.
2. Select text to replace, or place the caret where dictation should be added.
3. Select **Voice Input** and grant browser microphone permission if prompted.
4. Speak, then select **Voice Input** again to stop.
5. AoE shows a transcribing state and inserts the result when it arrives.

Recordings stop automatically after two minutes and cannot exceed 8 MiB. If the
draft changes while transcription is running, AoE preserves the newer draft and
shows a conflict instead of writing into the wrong selection.

The worker polls for active sessions every 15 seconds, so the action also
appears on sessions created after the plugin starts and is removed from archived,
snoozed, or trashed sessions. It allows one transcription per session and at
most three provider requests at once.

## Privacy and trust

The browser records audio only after a user selects the action. Audio follows
this route:

```text
initiating browser -> AoE daemon -> Voice Input worker -> configured provider
```

The plugin does not write recordings to disk. It validates the MIME type,
declared byte count, base64 encoding, duration, and size again before contacting
the provider. Provider response bodies and credentials are never included in
user-facing error messages.

The pre-existing draft text and selection remain in an in-memory anchor owned
by the initiating browser and never enter the worker request. The worker
receives the recorded audio plus an opaque `capture_id`, then publishes the
transcript plus that `capture_id` through host-owned UI state. Authenticated
clients can observe that shared UI state, but only the initiating tab has the
matching local anchor and applies the draft operation; other connected browsers
ignore it.

Installing the plugin asks for these capabilities:

| Capability | Why it is needed |
|---|---|
| `runtime.worker` | Run the JSON-RPC worker. |
| `session.read` | Discover sessions that need the composer action. |
| `composer.write` | Publish the capture-scoped transcript operation. |
| `browser.microphone` | Let AoE's trusted browser host record audio. |
| `net` | Contact the configured transcription endpoint. |
| `notifications` | Show configuration, validation, capacity, and provider failures. |

The plugin does not request `composer.read`; draft contents never need to reach
the daemon or worker for conflict-safe replacement.

## Worker protocol

The worker speaks JSON-RPC 2.0 over newline-delimited JSON on stdio. On startup,
and every 15 seconds afterward, it requests `sessions.list` and pushes one
`composer-action` entry per session:

```json
{
  "jsonrpc": "2.0",
  "id": 1000001,
  "method": "ui.state.set",
  "params": {
    "slot": "composer-action",
    "id": "voice_input",
    "session_id": "sess_123",
    "payload": {
      "label": "Voice Input",
      "method": "voice-input.start",
      "icon": "mic",
      "tone": "info",
      "tooltip": "Start voice input",
      "disabled": false,
      "browser_action": { "kind": "voice-input" }
    }
  }
}
```

After recording, AoE invokes `voice-input.start` with the validated browser
envelope:

```json
{
  "jsonrpc": "2.0",
  "method": "voice-input.start",
  "params": {
    "session_id": "sess_123",
    "browser": {
      "action": "voice-input",
      "capture_id": "9fd8563a-0c1e-46da-bb17-f8fb5bd26ea7",
      "audio": {
        "mime_type": "audio/webm;codecs=opus",
        "bytes": 12345,
        "duration_ms": 4200,
        "data_base64": "..."
      }
    }
  }
}
```

The worker briefly disables the action while the provider runs, then pushes a
capture-scoped edit:

```json
{
  "slot": "composer-action",
  "id": "voice_input",
  "session_id": "sess_123",
  "payload": {
    "label": "Voice Input",
    "method": "voice-input.start",
    "browser_action": { "kind": "voice-input" },
    "draft_operation": {
      "kind": "replace-selection",
      "id": "voice-75e56bd4-57dd-4a45-8bf4-2a354f0bf0a9",
      "capture_id": "9fd8563a-0c1e-46da-bb17-f8fb5bd26ea7",
      "text": "Ship the patch and summarize the tests."
    }
  }
}
```

After AoE installs and builds the plugin, its generated launcher reports
provider readiness without returning credentials. Run this from the installed
plugin directory:

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"aoe-voice-input.status","params":{}}' \
  | ./.aoe-build/node/bin/aoe-voice-input-worker
```

Unknown request methods return JSON-RPC error `-32601`. Notifications are
fire-and-forget and produce no JSON-RPC response.

## Develop

```bash
npm run check
```

The check runner stages dependencies, source, and tests beneath `.aoe-build/`,
runs lint, type-checking, compilation, and Vitest there, then removes all staged
output even when a gate fails. It never creates root `node_modules/` or `dist/`,
so the checkout remains a valid local-plugin source after testing.

The tests cover the compiled stdio entrypoint, protocol framing, manifest
payload construction, session reconciliation, envelope validation, provider
configuration, multipart request shape, redirects, timeouts, HTTP failures,
cancellation, response limits, concurrency, capture scoping, and credential
redaction.

## Layout

```text
aoe-plugin.toml          manifest, capabilities, UI slot, and runtime build
src/audio.ts             browser envelope and recording validation
src/transcription.ts     provider configuration and multipart client
src/index.ts             worker runtime and JSON-RPC orchestration
src/rpc.ts               JSON-RPC response builders
scripts/                 plugin-relative launcher generator
test/                    worker, envelope, and provider tests
```

## Release

Push a `v0.1.0` style tag to run the release workflow. The tag must match the
version in both `aoe-plugin.toml` and `package.json`. The workflow runs checks
and publishes a GitHub Release with generated release notes, a source archive,
and a checksum.

## License

MIT
