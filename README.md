<div align="center">

<p align="center">
  <img src="./assets/orange.png" alt="ChronosCtx" width="160" />
</p>

<h1>ChronosCtx</h1>

**A stateful context OS and time-travel harness for LLM coding agents.**

[![CI](https://github.com/Skull-boy/ChronosCtx/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Skull-boy/ChronosCtx/actions/workflows/ci.yml)
[![CodeQL](https://github.com/Skull-boy/ChronosCtx/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/Skull-boy/ChronosCtx/actions/workflows/codeql.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.15-brightgreen.svg)](.nvmrc)
[![Status](https://img.shields.io/badge/status-phase%201%20%C2%B7%20in%20progress-orange.svg)](roadmap.md)

</div>

---

> **Status:** Phase 0 complete. Phase 1 gates complete. Phase 2 in progress (probe/bootstrap and snapshot hot path complete; rewind, MCP surface, forks next). This is a reference implementation under active development, not a production release.

## The problem

Coding agents forget.

A long task leaves behind a transcript where the decision, the failed attempt that led to it, and the evidence that it works all have the same weight: prose in a window that will soon be cleared, compacted, or truncated. Keep the window and the context rots. Clear it and the reasoning is gone.

ChronosCtx treats project knowledge as a **versioned object** instead of conversation history. Decisions live at stable paths, carry evidence, and can be restored together with the files they describe.

## How it works

```text
agent session ──▶ context_boot        small index, not a transcript
              ──▶ context_page_in     only the nodes this step needs
              ──▶ context_commit      versioned, evidence-labelled
              ──▶ context_checkpoint  reasoning state + file tree, atomically
              ──▶ context_rewind      undo a failed path without losing the lesson
```

## What it gives you

- **Versioned reasoning state.** Every decision is a node at a deterministic path (`auth/jwt-spec`), with an immutable version ledger. Nothing is overwritten; renames keep aliases.
- **Evidence, not vibes.** Nodes are `unverified`, `verified`, or `deprecated`. `verified` requires tree-bound evidence, and freshness is recomputed against the current tree — a proof that no longer covers the code is shown as `stale`, never as truth.
- **Atomic checkpoints.** A snapshot, the node versions it references, the checkpoint row, and the branch head commit in one transaction. There is no visible half-checkpoint.
- **Rewind that is honest.** Drift is refused, writers are quiesced, a backup checkpoint is mandatory, and irreversible side effects are reported instead of pretending they were undone.
- **Branches for hypotheses.** Fork the reasoning state, try the risky approach, merge the winner, and keep the loser as a negative constraint.
- **Bounded context.** Boot ≤ 200 tokens, page-in ≤ 1,200 by default, capsules ≤ 500, all envelope-inclusive and deterministically truncated.
- **A dead-end ledger.** Failed approaches are recorded with their reason and evidence, so the next agent does not repeat them.

Designed as one local daemon with thin MCP proxies, a dedicated shadow git repository, and a libSQL database. No cloud dependency, and no dependency code executed at install time.

## Quickstart

Requires **Node ≥ 22.15**, **git ≥ 2.30**, and corepack (bundled with Node).

```bash
git clone https://github.com/Skull-boy/ChronosCtx.git
cd ChronosCtx

corepack enable
corepack pnpm install --frozen-lockfile
corepack pnpm build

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

### CLI

`pnpm chronos` runs the built CLI (use `corepack pnpm chronos` if `pnpm` is not on your
`PATH`). To drop the prefix and type bare `chronos`, link the workspace package once after
building:

```bash
cd packages/cli
corepack pnpm link --global   # run `corepack pnpm setup` first if pnpm has no global bin dir
cd ../..
chronos project list
```

Daily commands:

```bash
pnpm chronos migrate --check       # exit 1 if anything is pending
pnpm chronos project create toy-api -n "Toy API"
pnpm chronos project fork toy-api redis-rate-limit
pnpm chronos boot toy-api         # bounded index
pnpm chronos page-in toy-api --path auth/jwt-spec db/schema
pnpm chronos surface --profile full
pnpm chronos capsule export toy-api --out capsule.md
pnpm chronos capsule verify capsule.md   # recompute render_hash
pnpm chronos stats --dedupe        # checkpoints vs snapshot rows
pnpm chronos constraints flag toy-api --approach "Do not use jose@4" --reason "Edge rejects the import"
pnpm chronos constraints promote <id> --by user:local
pnpm chronos api openapi --out openapi.json   # generated from the zod schemas
pnpm chronos doctor --supply-chain --json    # same numbers as CI
pnpm chronos daemon probe .        # local disk vs network/synced drive
pnpm chronos token issue --label extension --scope read
pnpm chronos daemon serve --ipc    # loopback HTTP + local IPC socket
pnpm chronos daemon start           # detached; status --json reports ipc_path
pnpm chronos bench checkpoint --files 2000 --mode incremental --json
```

For scripts that parse `--json`, use `pnpm exec chronos ...` (or bare `chronos ...`) so
pnpm's script banner does not precede the JSON on stdout.

State lives in `CHRONOS_HOME` (default `~/.chronos-ctx`). `chronos daemon probe` classifies a path before you move `CHRONOS_HOME`; the daemon refuses network and synced drives with `UNSAFE_FILESYSTEM`, because a WAL database on a sync client is a corruption generator.

## Status

| Area | State |
| --- | --- |
| Workspace, schema, migrations, Drizzle parity gate | ✅ |
| IDs, node paths, error contract, budgets | ✅ |
| Projects, branches, node versions, aliases | ✅ |
| `context_commit` core, D1 versioning, optimistic concurrency | ✅ |
| Epistemic gate, evidence rules, tree-bound freshness | ✅ |
| Snapshots, dedupe, state-only checkpoints | ✅ |
| CLI (`migrate`, `doctor`, `project`, `constraints`, `stats`) | ✅ |
| Pager, boot index, tool-surface budget | ✅ |
| Capsule v1 and render hash | ✅ |
| Daemon, loopback security, filesystem probe | ✅ |
| Shared tool dispatcher, Phase-1 HTTP routes, OpenAPI 3.1 | ✅ |
| IPC transport (unix socket / named pipe) + daemon lifecycle | ✅ |
| Doctor: integrity, pragmas, disk, git, ports, fs, daemon state; supply-chain report | ✅ |
| Shadow repository probe and bootstrap (dedicated `.git`, deterministic env, relink, repair) | ✅ |
| Snapshot hot path: persistent index, sharded manifest, materialisation, caps, drift | ✅ |
| Epistemic invariant under load, coverage gate, release dry-run | ✅ |
| MCP surface, rewind, forks | Phase 2 |

Phase 1 has **18 of 18 gates** implemented. The gate runner is authoritative, and pending gates fail the run on purpose:

```bash
node scripts/verify-phase.mjs --phase 0    # 2/2
node scripts/verify-phase.mjs --phase 1    # 18/18 today
node scripts/verify-phase.mjs --phase 2 --only 2.2   # incremental snapshot gate
node scripts/verify-phase.mjs --phase 2 --only 2.2b  # reconciliation gate
node scripts/verify-phase.mjs --list
```

## Measured, not asserted

Phase 0 built one rig per question and ran it on two hosts. These are the numbers that shaped the architecture, including the ones that killed the original design.

### Checkpoints and restore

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

### Context and install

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
| `roadmap.md` | The normative architecture: schema, tool contracts, phases, gates, decisions. |
| `packages/shared-types` | IDs, node paths, errors, budgets. Zero runtime dependencies, enforced in CI. |
| `packages/core-engine` | Storage, migrations, repositories, epistemic gate, freshness, snapshots, checkpoints. |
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

- [Roadmap](roadmap.md) — the full design, including the rejected alternatives.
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
