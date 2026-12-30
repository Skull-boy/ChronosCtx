<div align="center">

<p align="center">
  <img src="./assets/orange.png" alt="ChronosCtx" width="160" />
</p>

<h1>ChronosCtx</h1>

**A local-first stateful context OS and time-travel harness for LLM coding agents.**

[![CI](https://github.com/Skull-boy/ChronosCtx/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Skull-boy/ChronosCtx/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Skull-boy/ChronosCtx/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Skull-boy/ChronosCtx/actions/workflows/codeql.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.15-brightgreen.svg)](.nvmrc)
[![Status](https://img.shields.io/badge/status-phase%202%20%C2%B7%20in%20progress-orange.svg)](roadmap.md)

</div>

---

> **Status:** Phase 0 (feasibility) and Phase 1 (core state graph and epistemic ledger) are complete, with 18/18 Phase 1 gates. Phase 2 (shadow git and time-travel DAG) is in progress: the dedicated repository and snapshot hot path (2.1–2.2) are implemented; dual-state checkpointing (2.3) is next, followed by rewind (2.4), forks/merge/worktrees (2.5), a test watcher (2.6), and timeline/GC (2.7). Phases 3–7 are designed in the [roadmap](roadmap.md) and not started. This is an **open protocol + reference implementation** under active development, not a production release.

## The problem

Agent work fails at five seams, and all five are state-management failures rather than model failures:

1. **Context fragments across surfaces.** Work starts in one chat or IDE, moves to another, and continues through lossy copy-paste.
2. **Tokens bloat.** Re-sending stale files and transcripts crowds out the decision that matters and inflates every turn.
3. **Reasoning has no atomic rollback.** `git reset` restores files, but the failed reasoning still poisons the conversation.
4. **Hallucinations propagate.** A correction and the mistake it replaces are stored with equal weight, so a future session can retrieve the mistake.
5. **Handoffs lose state silently.** The new agent may not know what was decided, rejected, stale, or never captured at all.

ChronosCtx treats project knowledge as a **versioned object** instead of conversation history. Decisions live at stable paths, carry evidence, and belong to checkpoints that bind them to the files they describe.

**One-sentence positioning:** *version control for what the model knows, wired to version control for what the repo contains, with a token-budgeted pager in front of both.*

## Product direction

The architecture serves six value fronts. They are doors into the same local state layer, not six separate products; each is credible only when its mechanism and phase are real.

| Value front | Felt problem | Mechanism | Where it stands |
| --- | --- | --- | --- |
| **Context and cost control** | "My context and bill grow every turn; stale files and history crowd the window." | Boot index, page-in budgets, deterministic capsules, lean tool surface, harness hooks, later cost curves and firewall | Pager, capsules, and tool-surface budgets exist in the core; hooks and token accounting are Phase 3; cost curves are Phase 6; firewall is Phase 7. This is bounded context, not a promise of a lower bill. |
| **Trustworthy memory** | "Guesses and stale notes get treated as truth." | Three-state epistemic gate, evidence-only `verified`, tree-bound freshness, dead-end ledger | Gate, evidence rules, freshness, and constraints exist in the core; the agent-facing MCP surface is Phase 3 and import is Phase 4. Proof comes from recorded evidence; web and imported content never auto-verify. |
| **Cross-agent handoff** | "Switching from Claude Code to OpenCode or Antigravity feels like gambling with what the new agent knows." | Shared daemon, deterministic capsule, handoff/loss report, optional local transcript import | Daemon and capsules exist; a thin handoff preview follows rewind (2.4a), full harness integration is Phase 3, and local session import is Phase 4. Recorded state transfers; `unknown` and `not_captured` items are shown, not hidden. |
| **Atomic time travel** | "A bad refactor poisons the reasoning even after I reset the files." | Shadow git checkpoints, drift refusal, quiesce, mandatory backup, side-effect ledger, dead-end injection | Shadow repository and snapshot hot path are implemented; dual-state checkpointing is 2.3 and rewind is 2.4. Restores files and recorded reasoning; external side effects are reported, never claimed undone. |
| **Decision branching** | "We want to try two architecture paths without contaminating both." | Logical forks, shared version ledger, merge and worktrees, losing branch archived as a constraint | Logical branches and shared version continuity exist; checkpoint forks, merge, and worktrees are 2.5. Conflicts are explicit, not a magic auto-resolver. |
| **Local ownership and audit** | "Agent memory is a black box owned by a vendor." | Local libSQL database, shadow object store, provenance, doctor, export/import, optional sync later | Local database, daemon, doctor, and security model exist; export/stats are Phase 3; sync is Phase 4; team roles are Phase 7. No network is required by default. |

The full value-front, positioning, and non-goal rules are in [roadmap §1.9](roadmap.md#19-product-value-fronts-and-positioning).

## How the pieces fit

```text
        CLI today · loopback HTTP/IPC today · MCP bridge (Phase 2.4a/3) · web bridge (Phase 5)
                                         │
                                         ▼
                         ┌──────────────────────────────────┐
                         │      ChronosCtx daemon           │
                         │      single writer, local-first  │
                         │                                  │
                         │  state graph + version ledger    │
                         │  epistemic gate + freshness      │
                         │  pager + deterministic capsules  │
                         │  shadow git engine               │
                         └───────────────┬──────────────────┘
                                         │
                         ┌───────────────▼──────────────────┐
                         │  libSQL (SQLite WAL) + object    │
                         │  store, content-addressed blobs  │
                         └──────────────────────────────────┘
```

Every surface is a client. No surface writes the database or worktree directly. The daemon owns the database, object store, and locks, which is what makes the same semantics available to a CLI, an IDE, and later a web bridge.

The loop the plan is building toward is:

```text
context_boot → context_page_in → context_commit → context_checkpoint → context_rewind
```

Today, the engine is exercised through the CLI and the loopback HTTP API. `context_boot`, `context_page_in`, `context_commit`, deterministic capsules, logical forks, dead-end constraints, and a **state-only** `context_checkpoint` exist. The MCP server, combined file-plus-state checkpoints, and `context_rewind` do **not** exist yet; no unbacked tool is advertised.

## What is implemented today

| Area | Available now |
| --- | --- |
| **Foundation** | pnpm workspace, strict TypeScript, forward migrations with Drizzle parity, typed error contract, token budgets, supply-chain gates |
| **State graph** | Projects, branches, project-global node versions and aliases, optimistic concurrency, evidence-gated verification, tree-bound freshness, negative-constraint ledger |
| **Snapshots and checkpoints** | Content-addressed state snapshots with local `snapshot_hash` and portable `content_root`, dedupe, immutable snapshot rows, state-only checkpoints, branch heads |
| **Shadow git** | Dedicated repository bootstrap, relink, and repair; persistent git index, sharded incremental manifest, deterministic tree/commit materialisation, caps, symlink/submodule reporting, drift detection, checkpoint benchmark |
| **Read path** | Boot index, page-in, tool-surface measurement, capsule v1 with `render_hash`, envelope-inclusive token budgets |
| **Runtime** | Single-writer daemon, loopback HTTP and local IPC, scoped bearer tokens, filesystem probe, OpenAPI 3.1 generation, doctor, supply-chain report |
| **Surfaces** | `chronos` CLI for the operations above; loopback HTTP tool dispatcher; no MCP server yet |

Still ahead in Phase 2: dual-state checkpointing (2.3), crash-injection coverage, drift/quiesce/rewind (2.4), checkpoint forks/merge/worktrees (2.5), the test watcher (2.6), and timeline/GC (2.7). Phases 3–7 then add the MCP surface and harness integration, local transcript distillation and sync, the web clipboard/extension path, launch benchmarks and conformance, and post-1.0 firewall/team features.

## Roadmap at a glance

The [roadmap](roadmap.md) is the normative source for architecture, schemas, gates, and locked decisions. v1.4 adds product value fronts and a product pulse for every phase without weakening any gate.

| Phase | Deliverable | Status |
| --- | --- | --- |
| **0 — Feasibility** | Kill-gate measurements that re-based the checkpoint and token budgets | Complete (GO) |
| **1 — Core engine** | State graph, epistemic ledger, pager, capsules, daemon, local security | Complete (18/18 gates) |
| **2 — Shadow git and time travel** | Dedicated repository, snapshot hot path, dual-state checkpoint, rewind, forks/merge, watcher, timeline/GC | In progress: 2.1–2.2 implemented; 2.3 next |
| **3 — MCP, protocol, CLI** | Seven-tool MCP surface, transports, conformance vectors, harness hooks/bootstrap, handoff and token reports | Planned |
| **4 — Distillation and sync** | Local transcript capture/import, deterministic proposals, review flow, then opt-in multi-device sync | Planned |
| **5 — Web surfaces** | Clipboard/capsule path first, then the Chromium MV3 extension | Planned |
| **6 — Launch** | Net-token/latency/conformance/E2E suites, signed packages, docs site, claim traceability | Planned |
| **7 — Post-1.0** | Firewall proxy, team sync, extra browser adapters | Not part of the 1.0 promise |

## Quickstart

Requires **Node ≥ 22.15**, **git ≥ 2.30**, and corepack (bundled with Node).

```bash
git clone https://github.com/Skull-boy/ChronosCtx.git
cd ChronosCtx

corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm build

corepack pnpm chronos migrate
corepack pnpm test
corepack pnpm chronos doctor
```

<details>
<summary>If <code>corepack enable</code> cannot write shims</summary>

Some managed Windows installs block writes next to the Node binary. Install the shims inside the repo instead:

```bash
mkdir .tools/bin
corepack enable --install-directory .tools/bin

# bash
export PATH="$PWD/.tools/bin:$PATH"
# PowerShell
$env:PATH = "$PWD\.tools\bin;$env:PATH"
```

`.tools/` is gitignored. Turborepo needs `pnpm` on `PATH`; every other task also runs as `corepack pnpm <task>`.

</details>

### Explore the current engine

The deterministic [toy-api fixture](examples/toy-api/README.md) gives you a populated graph and existing checkpoints without hand-writing database rows:

```bash
node examples/toy-api/seed.mjs --home /tmp/toy-api
export CHRONOS_HOME=/tmp/toy-api

corepack pnpm exec chronos boot toy-api
corepack pnpm exec chronos page-in toy-api --path auth/jwt-spec db/schema
corepack pnpm exec chronos capsule export toy-api --out capsule.md
corepack pnpm exec chronos capsule verify capsule.md
corepack pnpm exec chronos constraints list toy-api
corepack pnpm exec chronos stats --dedupe
```

`capsule export` needs a checkpoint, which is why the fixture is seeded first. An empty project created with `chronos project create` starts with no nodes or checkpoints; combined file-plus-state checkpoints arrive in Phase 2.3.

### CLI

`pnpm chronos` runs the built CLI (use `corepack pnpm chronos` if `pnpm` is not on your `PATH`). To drop the prefix and type bare `chronos`, link the workspace package once after building:

```bash
cd packages/cli
corepack pnpm link --global   # run `corepack pnpm setup` first if pnpm has no global bin dir
cd ../..
chronos project list
```

Commands available today:

```bash
pnpm chronos migrate --check                    # exit 1 if anything is pending
pnpm chronos project create toy-api -n "Toy API"
pnpm chronos project fork toy-api redis-rate-limit
pnpm chronos boot toy-api                       # bounded index
pnpm chronos page-in toy-api --path auth/jwt-spec db/schema
pnpm chronos surface --profile full             # measure the tool surface
pnpm chronos stats --dedupe                     # checkpoints vs snapshot rows
pnpm chronos constraints flag toy-api --approach "Do not use jose@4" --reason "Edge rejects the import"
pnpm chronos constraints promote <id> --by user:local
pnpm chronos api openapi --out openapi.json     # generated from the zod schemas
pnpm chronos doctor --supply-chain --json       # same numbers as CI
pnpm chronos daemon probe .                     # local disk vs network/synced drive
pnpm chronos token issue --label extension --scope read
pnpm chronos daemon serve --ipc                 # loopback HTTP + local IPC socket
pnpm chronos daemon start                       # detached; status --json reports ipc_path
pnpm chronos bench checkpoint --files 2000 --mode incremental --json
```

For scripts that parse `--json`, use `pnpm exec chronos ...` (or bare `chronos ...`) so pnpm's script banner does not precede the JSON on stdout.

State lives in `CHRONOS_HOME` (default `~/.chronos-ctx`). `chronos daemon probe` classifies a path before you move `CHRONOS_HOME`; the daemon refuses network and synced drives with `UNSAFE_FILESYSTEM`, because a WAL database on a sync client is a corruption generator.

## Verification

Phase 1 has **18 of 18 gates** implemented. In Phase 2, the snapshot gates `2.2` and `2.2b` are runnable and satisfied; the remaining Phase 2 gates are pending until checkpoint, crash, rewind, and fork paths exist. The gate runner is authoritative, and pending gates fail the run on purpose:

```bash
node scripts/verify-phase.mjs --phase 0    # 2/2
node scripts/verify-phase.mjs --phase 1    # 18/18
node scripts/verify-phase.mjs --phase 2 --only 2.2   # incremental snapshot gate
node scripts/verify-phase.mjs --phase 2 --only 2.2b  # reconciliation gate
node scripts/verify-phase.mjs --list
```

## Measured, not asserted

Measurements come in two kinds: Phase 0 spike results that chose the architecture, and reference runs of implemented code. A Phase 0 number for rewind or a full cold checkpoint is evidence for a **design budget** until that feature ships.

### Phase 0 spike: checkpoints and restore

Phase 0 built one rig per question and ran it on two hosts. These are the numbers that shaped the architecture, including the ones that killed the original design.

| Operation | Linux | Windows | Budget |
| --- | ---: | ---: | --- |
| Incremental checkpoint, p95 @ 2k files | **6.7 ms** | **27.8 ms** | ≤ 60 ms |
| Reconciliation scan, p95 @ 2k files | **71 ms** | **569 ms** | ≤ 250 / ≤ 800 ms |
| Cold checkpoint, p95 @ 20k files | **1,131 ms** | **34,494 ms** | ≤ 1,500 ms Linux; explicit-command only on Windows |
| Rewind, changed paths only | **164 ms** | **1,503 ms** | ≤ 400 ms Linux |
| `git add -A` per checkpoint @ 2k | 110 ms | 1,160 ms | **rejected** — this is why the manifest exists |

Phase 2.2 implementation reference run (`pnpm chronos bench checkpoint`, Linux; the
harness reports `platform` and compares each OS against its Phase 0 baseline with a
25% regression gate):

| Operation | p50 | p95 | Budget |
| --- | ---: | ---: | --- |
| Incremental snapshot, 200 files | 1.01 ms | 1.28 ms | ≤ 15 / ≤ 60 ms |
| Incremental snapshot, 2k files | 0.94 ms | 1.13 ms | ≤ 15 / ≤ 60 ms |
| Incremental snapshot, 20k files | 2.22 ms | 2.91 ms | ≤ 25% vs Phase 0 |
| Reconciliation scan, 2k files | 44.17 ms | 48.15 ms | ≤ 250 ms Linux |

The incremental path rewrites only the changed 1/256 shard plus the fixed-size
manifest root, so the 20k case stays flat instead of carrying the Phase 0
O(tree) manifest write.

### Phase 0 spike: context and install

| Measure | Result |
| --- | ---: |
| Full 7-tool surface | 1,795 tokens |
| Reduced contract (required fields + project/branch) | **663 tokens** |
| Full schemas with every description deleted | 1,444 tokens |
| Boot index, counts per group | **183 tokens** |
| Boot index, with summaries | 387 tokens |
| Paging net, raw | **66.0 %** |
| Paging net, cache-adjusted | **−44.4 %** |
| Published artifact install | **1 package, 0 transitive, 0 lifecycle scripts** |
| `node:http` boot vs Fastify | **27.6 ms vs 768.8 ms** |

### Read path (Phase 1)

| Measure | Result |
| --- | ---: |
| Boot index, 300 nodes, counts-only | **≤ 150 tokens** (109 in the reference run: 64 content + 45 envelope) |
| Seven-tool reduced surface | **834 tokens** (target 900, hard 1,200) |
| Lean four-tool surface | **507 tokens** (cap 600) |
| `page_in`, 12 paths | **≤ 1,200 total**, envelope and schema share included |
| Capsule v1, fixed sections and `render_hash` | **≤ 500 tokens** (144 in the reference run), byte-identical across renders |
| Loopback guard | **8/8** Host/Origin rejection cases; exact CORS origin, never `*` |
| Bearer tokens | scrypt-hashed at rest, scoped `read < write < admin`, expiring, revocable |
| Filesystem probe | network and synced drives refused with `UNSAFE_FILESYSTEM` |
| Shadow repository bootstrap | dedicated repo outside the user's `.git`; idempotent re-init; alternates only for sha1 on the same filesystem |
| Verified-head invariant | **10,000** randomized commits, zero unevidenced verified heads |
| Statement coverage | **87.6%** `core-engine`, **95.2%** `shared-types` (gate: 85%) |
| Release dry-run | **1 package, 0 transitive, 0 lifecycle scripts**; SBOM emitted; signature verifies |

**Reading the numbers.** Windows figures are host-bound: real-time scanning and per-process cost dominate them, so the harness publishes a spawn floor beside every series. The cache-adjusted paging figure is negative because prompt caching reverses the raw saving, and both are always reported together. The token figures are measured against the actual schemas and fixtures; the paging model is an 8-turn scenario documented in the method.

Full method, hosts, confounds, and every gate: [`docs/phase0/REPORT.md`](docs/phase0/REPORT.md) · [`docs/phase0/METHOD.md`](docs/phase0/METHOD.md).

### Test suite

546 tests currently pass, including:

- 10,000 randomized commit sequences with zero unevidenced verified heads
- 1,000 randomized fork/commit interleavings and 200-checkpoint dedupe
- 5,000 generated freshness histories
- a measured 300-node boot index and byte-identical capsule renders
- eight Host/Origin rejection cases and the network/synced-drive probe
- 28 negative-constraint cases: branch-inclusive dedupe, evidence-gated severity, attributed promotion
- 29 dispatcher/route tests over the shared zod contract, all Phase-1 HTTP tools, and the generated OpenAPI document
- 8 IPC tests: framing, ordering, concurrency, oversized frames, socket cleanup
- 80 shadow-git tests: git/worktree probe, deterministic environment, idempotent init, alternates eligibility, relink and repair against real git; persistent index checksum/lease recovery, sharded incremental manifests, caps and symlink/submodule handling, ignore matching, and manifest-vs-`git add -A` tree equivalence on sha1 and sha256 repositories
- 4 doctor tests: clean home, stale discovery state, port collisions, consistent daemon state
- 7 toy-api seed tests: 40-node/3-branch shape, aborted timeline, evidence-backed blocking constraint, six edge relations, determinism across fresh homes
- 104 cross-package integration tests: storage, epistemic gate, tree-bound freshness, pager, capsules, snapshots, checkpoints, and the loopback daemon end to end
- 5 CLI invocation tests: the workspace `chronos` bin, project create/list round-trip, short-command documentation, privacy-safe checkpoint benchmark output, and structured benchmark argument errors
- 3 documentation drift tests: the generated HTTP reference matches the zod schemas, every tool is present, and no generation timestamp leaks

## Non-goals for v1

- Not a chat UI, code-search engine, or autonomous agent runtime.
- Not an embedding store. Embeddings may rank candidates; they never define truth.
- Not a replacement for Git. ChronosCtx never commits to the user's branches and never rewrites their history.
- Not a hosted SaaS in v1. Cloud sync is additive and follows local capture.
- No in-tab web eviction claim. The web path offers a clean-tab capsule restart and says exactly that.
- No automatic `verified` promotion from web content or imports.
- No remote code, runtime plugin loading, or dependency execution at install time.
- No team or multi-tenant sync in v1; the schema reserves the fields for a later additive migration.

## Security posture

- **Branch protection.** `main` requires a pull request and five passing checks (`ci-ok`, `tree-policy`, `osv-scanner`, `analyze`, `secret scan`). Force-pushes and branch deletion are blocked, and the rules apply to maintainers too.
- **Dependencies.** Dependabot alerts and security updates are on. OSV scans the lockfile and dependency review runs on every pull request.
- **Code and secrets.** CodeQL analyzes every pull request and push to `main`. gitleaks scans history; GitHub secret scanning and push protection are enabled.
- **Supply chain.** Actions are pinned to full commit SHAs and the repository requires SHA pinning. The published artifact resolves nothing and executes nothing at install time.
- **Disclosure.** Private vulnerability reporting is enabled. See [`SECURITY.md`](SECURITY.md) for targets and scope.

## Design principles

1. **Evidence over assertion.** A number ships with its method and artifact, or it does not ship. A limitation is stated, not omitted.
2. **Fail closed on trust.** A missing proof downgrades a claim; it never silently promotes one. Web surfaces cannot self-verify.
3. **Local-first.** The database, the file history, and the reasoning state stay on the user's machine. The published artifact resolves nothing and executes nothing at install time.
4. **One writer, one transaction.** Concurrency is a named refusal (`PROJECT_BUSY`, `WRITE_REJECTED_BRANCH_QUIESCED`), not a silent queue.
5. **Budgets include the envelope.** A response that reports content tokens but hides its JSON and schema overhead is not bounded.
6. **Identical state is stored once.** Snapshots carry a local `snapshot_hash` and a portable `content_root`, so sync can dedupe knowledge without collapsing two real histories.

## Repository layout

| Path | Contents |
| --- | --- |
| `roadmap.md` | The normative architecture: schema, tool contracts, phases, gates, decisions, and product value fronts. |
| `packages/shared-types` | IDs, node paths, errors, budgets. Zero runtime dependencies, enforced in CI. |
| `packages/core-engine` | Storage, migrations, repositories, epistemic gate, freshness, snapshots, checkpoints, daemon. |
| `packages/shadow-git` | Dedicated shadow repository, probe/init/relink, persistent index, manifest hot path, deterministic git materialisation. |
| `packages/cli` | The `chronos` command surface. |
| `docs/adr` | Architecture decisions and the alternatives each one rejected. |
| `docs/phase0` | The feasibility report, method, and confounds. |
| `docs/concepts` | Epistemic status and tree-bound freshness, explained against the implementation. |
| `docs/reference/http-api.mdx` | HTTP API reference generated from the zod schemas; drift fails a test. |
| `docs/supply-chain.mdx` | The normative supply-chain model, budgets, and `chronos doctor --supply-chain`. |
| `docs/security/threat-model.md` | Assets, trust boundaries, attacker model, controls and residual risks. |
| `examples/toy-api` | Deterministic 40-node fixture used by the integration suite. |
| `scripts` | Bootstrap, phase gate runner, supply-chain policy, doctor gate. |
| `bench` | The Phase 0 measurement harness, retained as reproducible evidence. |
| `tests` | Cross-package suites; `tests/integration` drives real databases and the loopback daemon. |

## Documentation

- [Roadmap](roadmap.md) — the full design, phases, gates, and rejected alternatives.
- [ADRs](docs/adr/README.md) — why each locked decision was made.
- [Epistemic status](docs/concepts/epistemics.mdx) — three states, evidence-only promotion, and automatic demotion.
- [Freshness](docs/concepts/freshness.mdx) — why verification is bound to a tree and computed at read time.
- [HTTP API reference](docs/reference/http-api.mdx) — generated from the daemon's zod schemas.
- [Phase 0 report](docs/phase0/REPORT.md) — the measurements and the GO verdict.
- [Supply-chain model](docs/supply-chain.mdx) — why installs execute nothing, the budgets, and how to verify a checkout.
- [Security policy](SECURITY.md) — private disclosure, 72-hour acknowledgement, supported versions.
- [Threat model](docs/security/threat-model.md) — assets, trust boundaries, controls and residual risks.

## Contributing

Contributions are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first: it lists the rules that are actually enforced (DCO sign-off, no host details or personal data in tracked files, no direct writes to epistemic state, a gate for every new behaviour). `main` is branch-protected; every change lands through a pull request. Governance and the RFC process are in [`GOVERNANCE.md`](GOVERNANCE.md).

## Security

Do **not** open a public issue for a vulnerability. Follow [`SECURITY.md`](SECURITY.md); GitHub private vulnerability reporting is the primary channel.

## License

Apache-2.0. See [`LICENSE`](LICENSE).

The project name, logo, and compatibility claims are governed by the license's trademark clause. Nothing here is called a "standard"; until the conformance suite ships, the correct description is **open protocol + reference implementation**.
