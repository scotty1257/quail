# Changelog

All notable changes to quail. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Fixed
- `quail serve`: the local HTTP API is rebuilt on `node:http` (it imported Express, which was never a dependency, and did not type-check). Turns stream as server-sent events; tool calls that need approval are declined unless the session was created with `auto: true`.
