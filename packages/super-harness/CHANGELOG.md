# Changelog

## [Unreleased]

### Added

- Headless `lyra factory "<task>"` and print-mode `/factory` wait for the workflow, then exit `0` only when verification passes.
- Factory fix-loop cap (`LYRA_FACTORY_MAX_FIX_ROUNDS`, default 2) with an unverified summary when checks still fail.
- Session token cap (`LYRA_MAX_TOKENS`, `/budget tokens <n>`) that still stops `$0`-cost custom models.
- Single-model pin: `LYRA_DISABLE_FAST_FALLBACK=1` and `LYRA_PIN_THINKING=medium`.

## [1.0.6] - 2026-12-27

### Added

- Offline harness checks (`/evaluate`, `/insights`, `/improve`) and opt-in `/evaluate coding` with five independently scored tasks.
- Failure memory (`/lessons`) and unsaved improvement trials (`/improve verify`).
- Context profiles, exact repeated-read shortening, and chain source freshness checks.
- A five-rule behavior spec. A limit stop discloses that partial output is not verified.
- Approval gate for proposed Lyra changes. Applying a change requires a matching approval.

### Changed

- Quality outranks cost in routing. High-cost tasks raise inherited reasoning by one step unless pinned.
- Compaction summaries keep the start and end of long command output and distinguish verified results from claims.
