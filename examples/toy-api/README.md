# toy-api fixture

A deterministic, populated database for the integration suite and for manual
poking. It is not a running API — it is the reasoning state a team would have
accumulated while building one.

```console
$ pnpm build
$ node examples/toy-api/seed.mjs --home /tmp/toy-api
{
  "home": "/tmp/toy-api",
  "project_id": "prj_…",
  "counts": {
    "distinctNodes": 40,
    "stateNodes": 80,
    "branches": 3,
    "constraints": 5,
    "edges": 6,
    "checkpoints": 6,
    "abortedCheckpoints": 1
  }
}
$ CHRONOS_HOME=/tmp/toy-api node packages/cli/dist/index.js boot toy-api
```

## Shape

| Thing | Count | Notes |
| --- | ---: | --- |
| Distinct node paths | 40 | 20 base, 12 Redis hypothesis, 8 in-process LRU hypothesis |
| Branch state rows | 80 | Each fork copies the 20 base nodes, so the fork point is comparable to main |
| Branches | 3 | `main`, `redis-rate-limit`, `memory-rate-limit` |
| Checkpoints | 6 | Two per branch; the memory head is aborted |
| Constraints | 5 | Four caution, one blocking with a `test_failure` exit code |
| Edges | 6 | `depends_on`, `implements`, `documents`, `tests`, `related_to`, `blocks` |
| Verified nodes | 18 state rows | Six paths on each branch, bound to one verification event |

The two fork-point checkpoints have the **same `content_root`** as main but a
**different `snapshot_hash`**, because the fork allocated new version ids over
the same content. That is the dual identity from roadmap §4.2.1 in one fixture.

## Determinism

The seed uses a fixed clock and deterministic id generator, so two runs produce
the same project id, branch ids, checkpoint ids and snapshot identities. The
test at `tests/toy-api-seed.test.ts` asserts the shape, the fork-point identity
and determinism across two fresh homes.

The file imports the built engine (`packages/core-engine/dist`), so run
`pnpm build` first. `--home` is optional; without it the seed uses a temporary
directory and prints the path.
