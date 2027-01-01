# Voice input — speech-to-text in the composer

The shipped `webui-extensions/groq-voice` extension adds a mic button beside
Send. Click to record, click again to stop; the audio is sent through the
proxy to the configured speech-to-text provider and the transcript is joined
onto the composer draft of the session it was recorded for. It keeps the id
`groq-voice` from the earlier user-dir extension, so the stored key,
recordings and settings carry over, and a user copy with the same id still
wins (there is never a second microphone). The shown name is **Voice input**.

## Providers

One table in `server.ts`, one request shape for all three
(`POST <base>/audio/transcriptions`, multipart `file` + `model`, Bearer key):

| Provider | Base URL | Default model |
| --- | --- | --- |
| Groq (default) | `https://api.groq.com/openai/v1` | `whisper-large-v3` |
| OpenAI | `https://api.openai.com/v1` | `gpt-transcribe` |
| Other (OpenAI-compatible) | user address (e.g. a local Whisper server) | `whisper-1` (key optional) |

The model is editable per provider (empty resets to the default). Defaults
follow the providers' current documented endpoints/models: Groq keeps
`whisper-large-v3` as before; OpenAI's current file-transcription guide
recommends `gpt-transcribe` (the older `whisper-1` / `gpt-4o-*-transcribe`
models are deprecated for February 2027); "Other" accepts any OpenAI-compatible
address and model. The Test button calls `<base>/models` with the stored key when one is set.

Settings live in **Settings › Extensions › Voice input**: provider, model,
address for Other, one key per provider, Test, and the saved-recordings cap.
Other's key is optional (an address is still required): without one, no
`Authorization` header is sent, for local Whisper servers. Groq and OpenAI
require a key. Clicking the mic without the required key (or without Other's
address) explains what to do and opens that settings page.

## Keys and security

Keys are stored only in the proxy's KV store
(`$XDG_STATE_HOME/opencode-webui/ext-kv.json`, namespaced per extension id) and
never returned to a browser (only `{ set, source }`), never logged, and never
written into a recording or its sidecar. The Groq key stored by the previous
version (`apiKey`) is still read as a fallback, so it keeps working without any
action; `GROQ_API_KEY` on the proxy still overrides the Groq key.

- Errors from the provider and the network are scrubbed of the key and common
  key shapes before they are shown, returned or saved with a failed recording.
- `Other` addresses must be `http(s)`, carry no username/password or
  query/fragment. Redirects are never followed for tests or transcription, so
  a key cannot travel to another host. Changing the Other address clears its
  key.
- Shared settings do not carry these keys: the extension declares no manifest
  `settings`, keys live in proxy state rather than the manifest, and shared
  file transfer skips extension config/state files (`config.json`, `state.json`,
  `.env*`, key files). The folder itself holds no key.

## Recordings

Every recording is saved on the server before transcription starts, so a
failure or missing key never loses the audio:

```
$XDG_STATE_HOME/opencode-webui/groq-voice/recordings/
  <id>.<ext>    audio bytes
  <id>.json     sidecar (time, session, mime, bytes, duration, provider, model, status, transcript or error)
  <id>.txt      transcript on success
```

`GROQ_VOICE_RECORDINGS_DIR` overrides the directory. Caps (`GROQ_VOICE_MAX_RECORDINGS`,
`GROQ_VOICE_MAX_BYTES` -> KV -> 200 recordings / 512 MiB) prune oldest first,
always keep the newest, and reclaim orphans. The extension follows the audio
container (a WebM stream with an Opus codec is saved as `.webm`, not `.ogg`);
already saved recordings stay readable through their sidecar's `audio` name.
The recording engine lives at module scope, so a permission/question prompt
replacing the composer does not stop or discard a recording; a bar in
`composer.above` keeps it visible and stoppable while the composer is gone.
Each pane's microphone records for its own session, and a transcript finishing
while that session's composer is unmounted is written to the composer draft
store the composer renders from.

## Routes

All behind the normal `/api` auth gate:

- `GET /api/webui/ext/groq-voice/settings` — provider/model/address + key
  status per provider (no key values)
- `PUT /api/webui/ext/groq-voice/settings` — `{ provider?, model?, otherBaseUrl? }`
- `GET|PUT|DELETE /api/webui/ext/groq-voice/key` — key status / store / clear
  (`provider` in body or query)
- `POST /api/webui/ext/groq-voice/test` — `{ provider? }` calls `<base>/models`
- `POST /api/webui/ext/groq-voice/transcribe` — multipart audio -> transcript
- `GET /api/webui/ext/groq-voice/recordings`,
  `PUT /api/webui/ext/groq-voice/recordings/config` — recordings summary/cap

## Packaging and checks

The folder ships in the npm package (`package.json` `files`) and is embedded in
compiled binaries by `scripts/embed-dist.ts` like the other
`webui-extensions/` folders. `bun run check:ext webui-extensions/groq-voice`
is the folder pre-flight.

## Installing over the user's copy

This repository copy does not touch `~/.config/opencode/webui-extensions/groq-voice/`.
Because a user-dir folder with the same id has higher precedence, that live
copy must be removed when installing so the shipped one takes over (its stored
key and recordings in the proxy state folder are reused by the shipped id).
