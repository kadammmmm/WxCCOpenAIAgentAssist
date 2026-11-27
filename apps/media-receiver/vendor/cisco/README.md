# Vendored Cisco sample code

Copied from https://github.com/WebexSamples/webex-contact-center-media-forking-sample
at commit `a7cc70bdffc3208ae36ad7e123f58a58200b9b96`, under the Cisco Sample Code
License in `LICENSE` (use only with Cisco products and services).

Local changes, kept small so upstream fixes are easy to re-apply:

- `protocol.mjs`: proto path points at `apps/media-receiver/proto/`.
- `receiver.mjs`: added an `onStreamClosed` hook (called once per RPC when it
  closes) and removed WAV recording, so audio is never written to disk.
- `auth.mjs`: unchanged. It checks the issuer allowlist before fetching keys.

Proto files in `../../proto/` are unchanged copies from the same commit.
