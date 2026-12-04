# Threat model — v1 (Phase 1)

- **Status:** v1, Phase 1. Re-reviewed in Phase 6.6 against the graph mutation model and the Phase 6 security checklist (roadmap §6.11).
- **Related:** ADR-0027 (daemon transport security), ADR-0025 (supply chain), roadmap §2.6, §3.3–§3.5, gates 1.3, 1.13, 1.14.
- **Reporting:** see [`SECURITY.md`](../../SECURITY.md). Do not open a public issue for a vulnerability.

## What we are protecting

| Asset | Why it matters |
| --- | --- |
| The state graph | Proprietary architecture notes, decisions, negative constraints and captured transcripts. Reading it is the primary goal of an attacker. |
| The workspace | The user's source tree. A checkpoint or rewind that writes outside it is destructive. |
| Bearer tokens and `daemon.secret` | Possession grants scoped access to the daemon. |
| The host account | The daemon runs as the user and can spawn `git`; code execution here is full user compromise. |
| Evidence integrity | A forged `verified` claim turns a guess into trusted context. This is a correctness property with security consequences. |

## Trust boundaries

```text
  untrusted web page ──┐
  web chatbot tab ─────┤  (no direct access)
                       ▼
             ┌───────────────────┐   Host + Origin guard, CORS allowlist
             │  loopback HTTP    │   bearer token, scopes, expiry
             │  127.0.0.1:487x   │
             └─────────┬─────────┘
                       │
  CLI / MCP stdio ─────┤   IPC: filesystem permissions + daemon.secret
  (same user)          ▼
             ┌───────────────────┐
             │  daemon (engine)  │──► CHRONOS_HOME (DB, tokens, locks, logs)
             └─────────┬─────────┘──► workspace (shadow git, checkpoints)
                       │
                       ▼
                  git binary, filesystem
```

The security boundary is the **OS user account**. Everything running as that user is inside it; a web page, a remote host, and another user's process are outside it. "Localhost" is not itself a boundary: a web page can resolve its own hostname to `127.0.0.1` and send requests to any port.

## Attacker model

In scope:

- A malicious or compromised web page open in the user's browser, able to send cross-origin requests to loopback ports and to resolve attacker-controlled hostnames to `127.0.0.1`.
- A web chatbot whose output is captured into the graph, i.e. attacker-controlled text that later reaches a model as context.
- A stolen or leaked token, a stolen `CHRONOS_HOME` backup, or a token copied out of a log.
- A network or synced-drive path that silently loses writes, reorders them, or serves stale data.
- A compromised dependency or GitHub Action (covered in the [supply-chain model](../supply-chain.mdx)).
- A malformed or hostile request payload: oversized bodies, traversal-shaped paths, forged evidence, unknown fields.

Out of scope (stated, not hand-waved):

- An attacker who already executes code as the same OS user. They can read `CHRONOS_HOME`, attach to the process, or call the IPC socket. The token hash and file permissions raise cost; they do not create a boundary where the OS provides none.
- A malicious browser extension that the user has installed and granted host permissions. The extension is a client, not a trusted component.
- A compromised harness, editor, or model provider.
- Physical access and full-disk encryption.
- TLS termination for `--allow-remote`; that deployment is opt-in, warned about, and the user supplies the proxy.

## Threats and controls

Each row states its implementation status: **shipped** means a Phase 1 test enforces it today; a phase number means the control is designed but lands with that phase.

| # | Threat | Vector | Control | Evidence / status |
| --- | --- | --- | --- | --- |
| T1 | Cross-origin read of the graph | Web page calls `http://127.0.0.1:<port>/v1/...` | Loopback bind by default; `Host` and `Origin` validated before routing; exact CORS allowlist; bearer token required | gate 1.13 (8/8 rejection cases) |
| T2 | DNS rebinding | Attacker domain resolves to `127.0.0.1`; browser sends `Host: attacker.example` | `Host` must be `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`; anything else is `403 HOST_NOT_ALLOWED` before routing | gate 1.13 |
| T3 | Token theft from disk or backup | Read `tokens/*.json` | Only scrypt hash + salt stored; tokens are scoped and optionally expiring; atomic `0600` write | token tests, ADR-0027 |
| T4 | Token replay after revocation | Reuse a copied token | Revocation deletes the record; unknown id, wrong secret and expired token share one `UNAUTHORIZED` shape | token tests |
| T5 | Path traversal into or out of the workspace | Node path or file path containing `..`, absolute paths, NUL, control characters | Node paths are a URI grammar, not OS paths; `..`, `.`, empty segments, NUL and control characters are refused; file operations are confined to the workspace root in the checkpoint/rewind path | `paths.test.ts` (shipped); workspace confinement is Phase 2 |
| T6 | Prompt injection through captured content | Malicious text in a captured transcript or web page becomes an instruction | Captured text enters as `unverified`; page-in wraps it in daemon-generated `<<<UNVERIFIED …>>>` / `<<<STALE …>>>` delimiters and capsules place it in a hypotheses section, neither of which a tool argument can suppress; web surfaces cannot self-promote to `verified` | gate 1.3, paging tests (renderer shipped); capture is Phase 4 |
| T7 | Corruption on a synced or network drive | WAL + shadow git on SMB/NFS/OneDrive | Filesystem probe refuses known network/sync types and UNC paths, and runs a write/fsync/rename probe; `UNSAFE_FILESYSTEM` with remediation | gate 1.14, probe tests |
| T8 | Over-privileged extension | Extension requests broad host permissions or remote code | MV3 with minimum permissions (`storage`, `alarms`, the four chat hosts, loopback only); no remote code, no eval, no analytics; CSP and permission audit in CI | planned, Phase 5 store checklist |
| T9 | Oversized or malformed request | Memory exhaustion, parser confusion | Request size limits; strict zod schemas; unknown fields rejected; JSON parse errors return a typed error | dispatcher tests |
| T10 | Forged verification | Caller claims `verified` with fabricated evidence | `EVIDENCE_REQUIRED` without a verification block; evidence is tree-bound; web surfaces forced to `unverified`; freshness recomputed | gate 1.2, gate 1.3 |
| T11 | Secret leakage through logs | Tokens, `.env` values, home paths in logs or capsules | 2 KB excerpt cap enforced before insert; request headers and token material are never logged; the redaction engine (API keys, JWTs, emails, home paths, `.env` values) ships in Phase 4, and capture stays off until it does | `LOG_EXCERPT_MAX_CHARS` test, Phase 4 redaction tests |
| T12 | Compromised dependency at install | `postinstall` in a transitive package | Bundled artifact: 1 package, 0 transitive, 0 scripts; `ignore-scripts`, 72 h cooldown, provenance, pinned Actions | gate 1.17, [supply chain](../supply-chain.mdx) |

## Detail on the boundary cases

### Loopback-only default

The daemon binds `127.0.0.1` on the first free port in `4870–4899` and writes the chosen port to `run/daemon.json`. Port `4872` is reserved for the Phase 7 firewall proxy and is never handed to the HTTP API.

Binding to `0.0.0.0` is not a flag away: it requires `--allow-remote` **and** a printed warning naming what becomes reachable, and it forces TLS unless the user adds an explicit `--insecure-http` acknowledgement. A remote bind without transport security is a deliberate, recorded choice, not a default.

### DNS rebinding and the `Host`/`Origin` guard

`guardRequest` runs once per HTTP request, before routing, and validates `Host` first, then `Origin`:

- Accepted `Host`: `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`, with the port equal to the bound port. Missing, duplicated, malformed, userinfo-bearing, path-bearing and non-loopback hosts are `403 HOST_NOT_ALLOWED`.
- Missing `Origin` is allowed for CLI and stdio clients. A present `Origin` must exactly match an allowlisted extension id or a loopback origin. The literal `null` origin is rejected. Anything else is `403 ORIGIN_NOT_ALLOWED`.
- CORS headers echo the exact origin and never use `*`. A rejected origin receives no CORS headers.
- `X-Forwarded-Host` is never consulted; a reverse proxy must preserve the loopback `Host` or the daemon refuses the request.
- WebSocket/SSE upgrades repeat the guard. The upgrade handler answers `501` today because no upgrade route exists; the check is in place before one is added.

The guard is a pure function tested independently of the server, so a routing change cannot silently bypass it.

### Tokens: storage, scope, expiry, revocation

Tokens have the shape `chr_<id>_<secret>`. The id is fixed-width base64url of 8 random bytes, so parsing is positional; the secret is 32 random bytes. Only a scrypt hash (`N=16384, r=8, p=1`, 16-byte salt) and parameters are stored. Comparison uses `timingSafeEqual`. Scopes are `read < write < admin`, expiry is absolute, and revocation deletes the record. The token file is written atomically with `0600` on POSIX and fails closed if corrupt.

The point is not that hashing makes a stolen home directory harmless — it does not, if the attacker also has the daemon's secret or can run as the user. The point is that a **backup or a copied token file does not hand over plaintext credentials**, and that a token issued for one project cannot be replayed against another or against an admin operation.

### Path traversal

Two different path types exist and they are not interchangeable:

- **Node paths** (`auth/jwt-spec`) are identifiers. The grammar is `[a-z0-9][a-z0-9._-]{0,47}` per segment, at most 6 segments and 200 characters, normalised deterministically. `.`, `..`, empty segments, NUL and control characters are rejected outright rather than sanitised into something surprising. Reserved names (`_index`, `_global`, `_constraints`) are refused.
- **Workspace file paths** are OS paths. In the Phase 2 checkpoint/rewind path, every path is resolved against the workspace root, escapes after normalisation are rejected, and symlink loops, permission errors and type conflicts fail with an explicit error rather than a partial write. Restore operates on the computed changed set and verifies the resulting tree hash; it does not run `git checkout -a -f`.

The shadow repository lives under `CHRONOS_HOME` (or `.chronos/objects` in portable mode), never inside the user's `.git` (Phase 2). ChronosCtx does not write to `<workspace>/.git`.

### Prompt injection via captured content

Captured transcripts and web text are **data**. The renderer and the epistemic gate that label them are shipped; the capture pipeline itself is Phase 4. The defences are structural, not instructions to the model:

1. Content enters the graph as `unverified` with a `source_surface` marker; it cannot be committed as `verified` from a web surface, and a forged evidence block is rejected using the authenticated surface rather than the payload.
2. Every page-in wraps unverified content in `<<<UNVERIFIED path@version — hypotheses only>>> … <<<END UNVERIFIED>>>`; capsules place unverified nodes in a `HYPOTHESES (validate before use)` section. Stale content gets a marker naming the tree it was verified against; content with no workspace gets `FRESHNESS UNKNOWN`.
3. Delimiters are generated by the daemon and cannot be suppressed by a tool argument. The body is not rewritten: captured text could contain a lookalike marker, but the renderer's label and the stored `status`/`source_surface` are authoritative, and text cannot change either.
4. Negative constraints and evidence are separate records with their own provenance; text cannot promote itself by asserting that it was tested.

Residual risk: a model can still follow an instruction inside delimited data. The delimiter makes the provenance visible and keeps the text out of the trusted region; it does not make the model immune. This is why web-surfaced content is never `verified` and why capsules render provenance, not just prose.

### Synced and network drives

WAL mode and a shadow git store assume coherent locking, durable fsync and monotonic renames. SMB/NFS/AFP, OneDrive/Dropbox/iCloud/Google Drive and similar sync clients do not provide that. The daemon probes `CHRONOS_HOME`, the object store and the workspace at start:

- known network filesystem types and UNC paths are refused;
- known sync-folder names and roots are refused;
- an existing directory gets a create → fsync → rename → remove probe;
- an **undetermined** type is allowed and reported as `unknown`, because refusing every unknown would break containers and overlay filesystems; the write probe still catches the failure mode that matters.

Every refusal is `UNSAFE_FILESYSTEM` with a remediation hint naming local-disk placement and `CHRONOS_HOME`. The rule is simple: if the storage cannot promise that a committed checkpoint survives a crash, it is not storage for checkpoints.

### Extension permission surface

Planned for Phase 5. The extension is an MV3 client, never a second engine. It will hold the minimum permissions that make the four supported chat surfaces work:

- `storage` and `alarms` for local settings and scheduling;
- host permissions for the four supported chat sites and for `http://127.0.0.1:*/*`, scoped to the loopback range;
- no `<all_urls>`, no `webRequest`, no proxy, no credential capture, no remote code, no analytics.

It talks to the daemon over loopback with a scoped bearer token (browsers cannot open named pipes). It never receives the database, the shadow repository, or an unscoped admin token. A store review checklist records single purpose, permission justifications, privacy policy and data-flow diagram; `pnpm ext:audit` scans CSP, permissions and remote-code patterns.

## Residual risks

| Risk | Why it remains | Mitigation / decision |
| --- | --- | --- |
| Same-user malware | The OS user is the boundary | Token hashing and `0600` files raise cost; full isolation requires a separate OS account or sandbox, which is out of scope for v1 |
| Model follows injected text | Delimiters label data but do not disable instruction-following | Web content is never `verified`; provenance is rendered; the user can inspect the capsule |
| `unknown` filesystem type is allowed | Refusing all unknowns breaks containers and some platforms | Write probe still runs; the type is reported, not hidden |
| Extension compromised after install | The user grants permissions to an extension | Minimum permissions, no remote code, loopback-only token scope, revocable pairing |
| A dependency is compromised before we rebuild | Trust is relocated, not eliminated | Bundled artifact means it cannot reach users until we rebuild and re-sign; supply-chain gates |
| Remote bind misconfigured | `--allow-remote` is an explicit escape hatch | Printed warning, TLS requirement, `--insecure-http` acknowledgement |
| Secrets in captured text before redaction exists | Redaction ships in Phase 4 | Capture is not enabled until the redaction engine lands; until then the threat is documented and capture stays off |

## Review and sign-off

This document is reviewed:

- at the end of Phase 1 (this version);
- in **Phase 6.6**, when graph mutation and merge are added, because mutation changes who can write what;
- against the Phase 6 security checklist (roadmap §6.11): loopback default, `Host`/`Origin`, token scopes, path traversal, prompt-injection delimiting, redaction, no secret logging.

A control that is claimed here without a test is a bug in this document. The gates named in the table are the evidence; if a gate is removed, the corresponding row must be re-reviewed in the same change.
