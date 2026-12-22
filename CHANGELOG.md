# Changelog
All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.11.2] 2026-12-22

### Added

- Run the tests on Node.js 22, 24 and 26, including imports of the packed tarball from TypeScript, ES modules and CommonJS. The release workflow runs them too and checks that the tag matches the package version.
- `examples/first-event.mjs`, a runnable job progress update.
- `MegaphoneError`, with a `code` and the HTTP `status`, for errors raised by the client. Messages are unchanged.
- Export the `Chunk`, `ChannelHandshake`, `ChannelFactory` and `MegaphoneErrorCode` types.

### Changed

- Declare conditional `exports` for bundlers and TypeScript. Node.js retains default imports and shares class identity between `import` and `require`. Existing `megaphone-client/dist/` imports keep working.
- Rewrite the README around a first event and document runtimes, channel reuse and errors. Update the package description and keywords.
- Build the package with tsdown instead of tsup. The published entry points and ES2016 target are unchanged.

## [0.11.1] 2026-12-14

### Changed

- Shorten the README and link it to the documentation site, which is also set as the package homepage.

## [0.11.0] 2026-12-14

### Fixed

- Assemble NDJSON records across response chunks without losing split UTF-8 characters.
- Retry transient read failures with backoff, report expired channels as errors, and cancel the request when the last listener unsubscribes.
- Keep listeners on the same stream independent.

### Changed

- `newDelayedResponse` completes after one event from each requested stream.
- A subscription keeps the channel selected by its handshake. If implicit reuse becomes invalid, start a new handshake before subscribing again.

## [0.10.3] 2025-04-01
### Fixed
- interrupt request if no subscriptions are present

## [0.10.2] 2024-03-02

## [0.10.1] 2024-03-02

## [0.10.0] 2024-03-02
