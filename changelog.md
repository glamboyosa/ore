# Version 0.0.1 24-03-26

- Initial release of @glamboyosa/ore package.
- Implemented `Ore` class for simplified consumption of Server-Sent Events (SSE) in web applications.
- Implemented handling of incoming SSE events and processing them accordingly.
- Added support for implementing retry strategies for reconnecting to the SSE endpoint in case of connection failures.
- Introduced customizable headers for SSE requests.
- Added option to set maximum retries for connection attempts.

This changelog reflects the initial release of the package and outlines its key features and functionalities. As updates and improvements are made to the package in future releases, the changelog will be updated accordingly to reflect the changes.

# Version 0.0.2 24-04-01

- Add README to package for NPM and co.

# Version 1.1.0 26-11-26

### Added
- Support `method`, `body`, `credentials`, and custom `fetch` options on `OreOptions` for both `stream()` and `streamSSE()`, enabling POST streaming (e.g. AI chat endpoints) and custom fetch injection. Streaming `ReadableStream` request bodies automatically set `duplex: "half"` and are not retried on failure or reconnected on EOF. Note that `streamSSE()` reconnects on clean HTTP `200` EOF up to `retries` times, so finite `POST` SSE endpoints should pass `retries: 0`.
- Narrowed TypeScript return types for `stream()` via function overloads (`AsyncGenerator<string>` by default / `decode: true`, `AsyncGenerator<Uint8Array>` when `decode: false`).
- Added Vitest test suite covering streaming, SSE parsing, retries, cancellation, headers, and request options.
- Added `prepublishOnly` script (`pnpm build && pnpm test`) to ensure fresh builds and passing tests before publishing.

### Fixed
- **SSE specification compliance (WHATWG HTML §9.2.6):** Handle `\r\n` split across chunk boundaries without splitting events, reset `event`/`retry` and commit `id` on blank lines without `data:`, clear `Last-Event-ID` on empty `id:`, validate `retry:` as strict ASCII digits only, and flush `TextDecoder` on EOF in both `stream()` and `streamSSE()`.
- **HTTP status handling:** Terminate `streamSSE()` cleanly on `204 No Content` (previously unreachable inside `if (!response.ok)`), and fail fast without retrying non-retryable `4xx` responses (while still retrying transient `408` and `429`).
- **Resource leaks & cancellation:** Cancel underlying `ReadableStreamDefaultReader` on early consumer termination (`break`/`.return()`), abort retry backoff delays immediately when `AbortSignal` triggers, and skip trailing reconnect sleep after exhausting `retries` on clean close.
- **Request headers:** Build headers with `new Headers()` to properly support `Headers` instances, tuple arrays, and case-insensitive overrides; remove the forbidden `Connection: keep-alive` header; send `Accept: text/event-stream` by default in `streamSSE()`.
- **Error handling & retries:** Preserve `error.cause` and format non-`Error` rejections safely on retry exhaustion; clamp negative/`NaN` `retries` to `0` so the initial request still runs.
