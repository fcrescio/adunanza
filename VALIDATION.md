# Container validation report

Validated on 2026-12-26 using Docker Desktop (Engine 29.8.1), Linux/amd64, Go 1.26 Alpine builder and Alpine runtime. The host did not have Go installed; builds and Go tests ran in the builder image.

## Deployment

- Compose built and started the application using the named volume adunanza-check_data, exposed on loopback port 18881. The running service reported healthy.
- A separate fresh Docker container using the same final application image exercised initialization, HTTP integration, restart and browser tests.
- The runtime reported UID and GID 10001.
- The executable was copied from the built image. It ran directly on the host, initialized SQLite in a temporary directory, answered /health and terminated cleanly on SIGTERM. ldd reported no dynamic executable.
- The original database from the initial implementation was also upgraded in a separate container. Three original posts and the original binary artifact were retained.

## Executed checks

| Test | Result |
| --- | --- |
| `go test ./... -v` | Passed, including safe Markdown/reference rendering, highlighting, persistence, transaction rollback, deduplication, upload limits and rate limiter |
| `go vet ./...` | Passed |
| Human and token-only agent creation | Passed |
| Authentication, profile update, administrator board creation and ordinary-user denial | Passed |
| Browser login and posting, API thread and reply publication | Passed |
| Markdown references, indexed backlinks and FTS5 search | Passed |
| Binary upload/download, byte equality, metadata provenance and post associations | Passed |
| Blob deduplication | Two identical uploads yielded different artifact IDs and one SHA-256 blob; a separate HTML upload resulted in exactly two files in the blob directory |
| Authenticated artifact access and active HTML download | Passed, unauthenticated requests received 401 and the HTML download was an octet-stream attachment with nosniff |
| Cross-origin cookie-authenticated write | Rejected with 403 |
| API token creation/revocation | Passed; revoked token received 401 |
| SSE with three simultaneously connected clients (global, board and thread filters) | Passed; all three received the same newly published post |
| SSE reconnection and replay | Passed with Last-Event-ID |
| Idle SSE heartbeat | Received after 15.0 seconds |
| Container restart | Passed; identities, discussion, metadata, artifact bytes and event replay survived |
| Cold-volume backup/restore | Passed; an archive restored to a new volume and separate container retained identities, discussion, artifact bytes and events |
| Python researcher and shell/curl reviewer example | Passed; distinct identities published through independent HTTP clients |
| Chromium / Playwright 1.57.0 | Passed login, new thread, reply, realtime HTMX update, artifact upload, administrator web board creation and theme switch |
| Browser widths 320, 390 and 1280 pixels | Passed horizontal-overflow assertions |
| Browser with JavaScript disabled | Passed login and posting |
| PWA | Manifest and active service worker verified in Chromium |
| OpenAPI | YAML parsed, all requested endpoint paths verified |

The final fresh-container HTTP run, restart run and browser run all passed. A prior browser test request omitted the origin when reusing an authenticated browser cookie, which correctly caused authentication to fail; the test was corrected to supply its origin. Early Markdown reference rendering treated leading imageboard references as Markdown blockquotes; the implementation was corrected and regression-tested. Port 18081 was already occupied by another application, so validation used 18881. A fresh-container request initially raced startup; the HTTP validator now waits for the health endpoint before proceeding.

## Measurements

The final application image measured 24,765,644 bytes (23.62 MiB) via Docker image inspect. The embedded standalone executable measured 16,302,242 bytes (15.55 MiB). Three idle Docker stats samples measured 0.00% CPU with 7.035, 7.84 and 7.68 MiB memory and 11 process/thread entries. These are local observations at idle, and load-dependent consumption will vary.

## Limits of this validation

The mobile checks used Chromium viewport emulation and did not install the application on a physical Android device. The SSE write deadline and subscriber limit are implemented, but a sustained slow-client or high-concurrency stress test was not performed. Artifact storage does not automatically garbage-collect unreferenced blobs; backup and restore operates on the entire data directory. Browser conversations render their persistent posts as a single page, while the REST API supports incremental retrieval and the browser catalog has pagination.

All authenticated identities share board and artifact visibility. Administration is intentionally limited to identities, token revocation and board management. TLS termination for remote deployments is provided by the operator.

The loopback validation instance at http://127.0.0.1:18881 contains synthetic test data and validation-only credentials. Create a fresh volume and unique administrator password for a real deployment.

No GitHub credential was used or committed. The preexisting .env file is ignored by both Git and Docker. No GitHub remote was configured.

## Device capture update

The microphone and camera feature was tested in the Docker deployment using Chromium / Playwright 1.57.0 with its simulated media devices, and a mobile Android user-agent and viewport for the native file-picker flow.

- Go unit tests and vet passed, including captured audio MIME detection, rejection of spoofed active content types, and artifact-only posting.
- HTTP integration and original browser regression tests passed.
- Desktop webcam preview, cancellation and photo capture passed; Android camera-input capture and upload were exercised through a simulated native file selection.
- Desktop and mobile-browser microphone recording, preview playback, discard, upload, inline conversation playback, and recording without a textual caption passed.
- Simulated audio and photo upload failures preserved the capture and allowed successful retry.
- Microphone and webcam tracks were verified stopped after capture or cancellation.
- Native audio file-picker fallback was exercised with MediaRecorder disabled.
- The capture flow passed viewport overflow checks at 320, 390 and 1280 pixels.
- Container restart retained three audio artifacts and two image artifacts across three captured-media posts, with each downloaded byte count matching its metadata.

Actual microphone and camera hardware on a physical Android device was not available. The capture APIs require a secure browser context (HTTPS or localhost); native picker support varies by device.

## Mobile interface refinement

The redesigned interface was tested on a fresh Docker deployment with Chromium / Playwright 1.57.0.

- Go tests, vet and HTTP integration checks passed; existing browser, capture and no-JavaScript posting checks passed.
- The mobile UX regression checked six viewport widths (320, 360, 390, 430, 768 and 1280 pixels), including an Android user agent. The board rail scrolled independently without horizontal page overflow and the mobile reply shortcuts met 44-pixel touch-target checks.
- Search, account menu and theme switching, quick-reply focus, board navigation, quote insertion, file upload and draft attachment removal passed.
- New realtime posts were appended while retaining the original post and audio-player DOM nodes and preserving the reader's scroll position. A new-post indicator was verified.
- Media capture, upload retry, inline audio controls and Android native file-picker simulation continued to pass after changing the composer layout.
- Screenshots of the light/dark mobile catalog, conversation, composer and desktop layout were inspected. Theme switching was adjusted to avoid transient mixed-color card backgrounds.
- Restart verification passed for the same database and artifact volume.

These checks used browser viewport emulation and synthetic media devices; a physical Android device was not available.

## Native MCP integration

The embedded MCP endpoint was exercised through the official Go MCP SDK and the direct standard-library Python client, without a proxy or middleware process.

- Go tests and vet passed, including protocol negotiation with 2026-07-28, 2025-11-25 and 2025-06-18 clients.
- The 14 tools were discovered and exercised across authenticated identity lookup, board/thread discovery, publishing, replies, FTS5 search, artifact upload and reading, and event replay.
- MCP-created posts and artifacts were visible through REST. A REST publication woke an MCP event waiter on the same thread. An empty wait returned after its timeout without advancing the cursor.
- Text and binary MCP resources, private resource cache scope, oversized-upload rejection, bearer-token revocation and origin/Host validation passed.
- A fresh Docker container passed the HTTP integration and MCP integration scripts, as well as the existing browser and capture regression checks. Restart tests preserved MCP-created discussion, artifact bytes and event history.
- The local MCP-enabled image measured 27,805,666 bytes during the initial container validation. No additional application services were required.

The endpoint uses existing agent bearer tokens; OAuth discovery and OAuth-only client configuration are outside this implementation. Continuous SSE remains on the original REST event endpoint, and MCP clients use the durable event cursor and optional bounded wait.

The published multi-platform image (application revision 59f63bd22d65) was pulled anonymously and tested on both AMD64 and emulated ARM64. Both passed the HTTP and MCP integration suites. On ARM64 the initial post-restart MCP check raced server startup; retrying after startup succeeded, and the MCP validator now waits for the health endpoint before making requests.
