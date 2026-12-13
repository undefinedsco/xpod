# Same-source models packaging repair

`models-without-comunica-0.2.65.tgz` is a deterministic repack of the immutable npm
archive identified by `models-0.2.65.upstream.json`. It is a consumption artifact,
not an independently maintained schema source. The upstream models repository
and npm artifact remain authoritative for every model definition.

Only two files change: `package.json` drops the legacy query engine dependency
and declares this packaging derivation; `dist/comunica-patches.js` retains its
compatibility function as a no-op. All schema/model/declaration files and the
upstream licence are checked byte for byte before emission.

Download the exact upstream tarball URL from the JSON metadata, then run:

```
bun vendor/repack-models.ts /path/to/models-0.2.65.tgz
```

The script verifies npm's SHA-512 integrity before extracting and rebuilding.
Root resolution and CSS dependency-form use these same bytes. There is no
runtime fallback to the original query engine. Remove this repair when models
publishes a schema-consumer package without that dependency.

Issue and rationale: `docs/issues/models-comunica-runtime-dependency.md`.
