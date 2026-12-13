# W3C SPARQL 1.1 Query Test Suite

This repo uses the official W3C SPARQL 1.1 Query Test Suite as the standard
conformance baseline for SPARQL query behavior. We download it into a local
folder to keep it independent from the codebase.

## Download

Use the provided script to fetch the suite:

```bash
./scripts/fetch-w3c-sparql-query-suite.sh
```

Default location:

```
third_party/w3c-sparql11-test-suite
```

You can override the defaults:

```bash
REPO_URL=... TARGET_DIR=... ./scripts/fetch-w3c-sparql-query-suite.sh
```

## Notes

- The suite lives outside the repo and is ignored by git via `third_party/`. The fetch script pins a suite commit and rejects an existing checkout with a different revision or edited query fixtures.
- Use this suite as the primary SPARQL query correctness benchmark.

## Running against an engine

`scripts/w3c-sparql/run-query-suite.ts` runs the query manifest
(`https://w3c.github.io/rdf-tests/sparql/sparql11/manifest-sparql11-query.ttl`,
cached under `.rdf-test-suite-cache/`) through `rdf-test-suite` and classifies each
test as `passed`, `refused` (the engine rejected the query explicitly) or `failed`
(wrong result, timeout or other error):

```bash
bun run w3c:sparql:rdf3x   # RDF-3X kernel over SQLite -> .test-data/w3c-sparql/rdf3x-sqlite.json
```

Engines live next to the runner (`scripts/w3c-sparql/*-engine.ts`). Syntax tests only
exercise the parser; evaluation tests run on a fresh in-memory store per query. The
official suite moved to `w3c/rdf-tests` (`sparql/sparql11`); the fetch scripts point
there.


## Compare the SQLite and PostgreSQL evaluation backends

Both runs use the same local manifest and fixtures. The report counts query
evaluation outcomes and positive and negative syntax cases separately.

```bash
suite=.test-data/w3c-sparql/suite
TARGET_DIR="$suite" bash scripts/fetch-w3c-sparql-query-suite.sh
manifest="$suite/sparql/sparql11/manifest-sparql11-query.ttl"
bun scripts/rdf-w3c/evaluation.ts "$manifest" .test-data/w3c-sparql/sqlite.json
bun scripts/rdf-w3c/evaluation.ts "$manifest" .test-data/w3c-sparql/qlever-pg.json --backend=qlever-pg
```

For the second run, supply `XPOD_W3C_POSTGRES_URL` for a dedicated disposable PG17
database using the immutable PostgreSQL image qualified by the candidate workflow.
Install `vector`, `xpod_rdf`, and `xpod_qlever` in that database. The evaluator
checks native SPARQL ABI 1 readiness and creates a separately owned schema for
each evaluation case. It drops that schema after the case and closes its
connection pool at the end. The same database must never serve a deployed Pod.
