# Changelog

All notable changes to Voice Input will be documented in this file.

The format follows [Conventional Commits](https://www.conventionalcommits.org/).

## [Unreleased]

### Added

- Integrate with the AoE 1.14 browser microphone bridge through an opaque,
  browser-local capture anchor.
- Support configurable OpenAI-compatible transcription endpoints, models,
  authentication modes, language hints, prompts, and request timeouts.
- Reconcile newly created sessions and expose provider readiness through the
  status command.

### Security

- Validate audio MIME type, canonical base64, decoded size, declared bytes,
  duration, session id, and capture id before contacting a provider.
- Cap recordings at 8 MiB and two minutes, provider responses at 64 KiB,
  transcripts at 16 KiB, and concurrent provider requests at three.
- Keep composer text and selection browser-local and suppress provider response
  bodies and credentials from notifications.
- Reject provider redirects and require HTTPS for every non-loopback endpoint,
  preventing credentials or recordings from crossing an untrusted hop.
