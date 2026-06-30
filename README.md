# Voice Input

Voice input for the Agent of Empires web dashboard and PWA composer.

An [Agent of Empires](https://github.com/agent-of-empires/agent-of-empires)
plugin. It contributes a `status` command and a `Voice Input` composer action,
backed by a worker that speaks JSON-RPC 2.0 over newline-delimited JSON on stdio.

Current scope: this repo is the AoE plugin side of voice input. It can register
the composer action and commit a transcript into the draft via
`composer.write`. Full web/PWA microphone capture still needs an AoE
browser-side plugin bridge, because current AoE plugin workers run server-side
and cannot directly access `navigator.mediaDevices` or browser speech APIs.

## Install into Agent of Empires

```bash
# from a local checkout
aoe plugin install ./aoe-voice-input

# or from GitHub once published
aoe plugin install gh:amanzainal/aoe-voice-input
```

The host runs the manifest's `[[runtime.build]]` steps at install time and then
launches the plugin-relative worker entrypoint under `.aoe-build/`. Manage the
plugin from the TUI, the web dashboard, or `aoe plugin {enable,disable,update}`.

## Layout

```
aoe-plugin.toml        the manifest (commands, settings, composer action, runtime)
package.json           build + dev tooling (tsc, eslint, vitest)
tsconfig.json
src/
  index.ts             the JSON-RPC worker loop
  rpc.ts               response builders
scripts/
  write-aoe-wrapper.mjs generates the plugin-relative launcher
test/                  worker-contract and framing tests
```

## Develop

```bash
npm ci          # install deps
npm run lint    # eslint
npm run build   # compile TypeScript to dist/
npm test        # vitest
```

Drive the worker by hand (it reads one JSON-RPC request per line on stdin):

```bash
echo '{"jsonrpc":"2.0","id":1,"method":"aoe-voice-input.status","params":{}}' \
  | node dist/index.js
```

## Worker protocol

The host spawns the worker and exchanges newline-delimited JSON-RPC 2.0 messages
over stdio. The worker answers a request whose method ends in `.status` and exits
cleanly when stdin reaches EOF.

On startup, the worker sends `sessions.list` to the host. When the host replies,
the worker pushes one `composer-action` UI entry per active session:

```json
{
  "slot": "composer-action",
  "id": "voice_input",
  "session_id": "sess_123",
  "payload": {
    "label": "Voice Input",
    "method": "voice-input.start",
    "icon": "mic",
    "tone": "info",
    "tooltip": "Start voice input"
  }
}
```

The future browser bridge can send a transcript back to the worker as a
notification:

```json
{
  "jsonrpc": "2.0",
  "method": "voice-input.start",
  "params": {
    "session_id": "sess_123",
    "transcript": "Ship the patch and summarize the tests.",
    "operation_id": "transcript-1"
  }
}
```

The worker responds by pushing a host-validated `replace-selection` draft
operation. Without a transcript, the worker emits a notification explaining that
the current AoE host does not yet expose browser recording to plugins.

A status request:

```json
{"jsonrpc": "2.0", "id": 1, "method": "aoe-voice-input.status", "params": {}}
```

A response:

```json
{"jsonrpc": "2.0", "id": 1, "result": {"ok": true, "runtime": "node", "message": "..."}}
```

Unknown methods return a JSON-RPC error with code `-32601`. See the
[plugin authoring guide](https://agent-of-empires.com/docs/development/writing-plugins/)
and the [plugin API reference](https://agent-of-empires.com/docs/api/plugin-api/).

## Release

Push a `v0.1.0`-style tag to run the release workflow: it
runs checks, generates the changelog from conventional commits, and publishes a
GitHub Release with a source archive and `sha256`. To get listed in the Agent of
Empires featured index, see the authoring guide's publishing section.

## License

MIT
