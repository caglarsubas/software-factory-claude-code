# ADR 0004: The core freezes at v0.31.0, and G2 moves to January 4

| Field | Value |
|---|---|
| Status | Proposed in the freeze PR; accepted when it merges |
| Date | 2026-12-25 |
| Changes | ROADMAP §5: Phase 2's freeze (Nov 27) and the G2 date (Dec 18) |
| Decided by | the operator (2026-12-25): the pin move before the freeze, and the G2 date |

## Context

ROADMAP §5 freezes the core on Nov 27, runs the G2 sample on the frozen system and signs G2 on Dec 18. Neither happened. No factory work landed between 2026-11-21 and 2026-12-25, and G2's evidence window was never opened.

The core itself was ready: every P2 core deliverable is done. The release then current, `v0.30.1`, pinned Claude Code 2.1.306, which lacks fixes released since, among them a Bash permission bypass and a sandbox escape. The operator decided to move the pin first and freeze after it, so that G2 measures the system that carries them.

`v0.31.0` does that. It also makes the guard fail closed when it times out or throws. The live check on it passed on 2026-12-25 (T-0025, [STATUS](../STATUS.md#platform-re-verification-roadmap-11)).

## Decision

1. **The frozen release is `v0.31.0`** (`efe3b74`), from 2026-12-25 until G2 is signed. The G2 sample, the seeded suite and the drills all run on it.
2. **What the freeze stops:** a change to the plugin, the controller, the runner, the gates, the schemas, the policies, the config or the pin. Documentation goes on.
3. **The one exception is a defect that blocks G2.** Its fix is a new release, which becomes the frozen one, and the evidence window and the sample start again on it.
4. **G2 is due on Monday, 2027-01-04.** The evidence window opens on 2027-01-01 at the earliest.
5. **Phase 3 keeps its dates:** it starts once G2 is signed, with the replay rule frozen on Jan 29 and G3 on Mar 26.

## Consequences

- **The buffer is used up.** §5 kept Dec 21 to Jan 1 free. If G2 slips past Jan 4, Phase 3 starts late by as much.
- **A new month's API limit.** The sample shares its monthly limit with the nightly evals, and a window from Jan 1 draws on January's.
- **Newer versions wait.** Claude Code after 2.1.352, Opus 5.6 and Sonnet 5.6 are for after G2; a model change also needs P3-01's replay gate.
- **Dependabot's PRs wait too,** the base images (#110) among them.
- **No pruning before G2 is signed.** The runs that hold gate evidence must stay whole.

## Alternatives considered

| Option | Why not |
|---|---|
| Freeze `v0.30.1` as it was | G2 would sign off a system without the later security fixes, and the pin would have to move right after it |
| G2 on Dec 30 | The sample, the seeded suite and the drills would have to fit in a few holiday days, on December's API limit |
| G2 on Jan 8 | Phase 3 would start a week late |
