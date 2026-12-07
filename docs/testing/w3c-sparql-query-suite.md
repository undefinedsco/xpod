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

- The suite lives outside the repo and is ignored by git via `third_party/`.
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

