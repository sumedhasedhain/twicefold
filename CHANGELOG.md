# Changelog

## 0.1.0 (2026-12-22)

First release.

- Six scenarios: sequential replay, concurrent duplicates, same key with a different body, key reuse after an error, replay after a client disconnect, missing key.
- State probe, ignore rules and configurable expectations.
- Text, JSON and JUnit reports.
- Loopback only, unless a host is named with `--allow-host`.
- A correct demo server and one with eleven planted bugs.
