# Xpod CSS query engine compatibility stub

This local override is **not** Comunica. CSS eagerly imports the old patcher class,
so `QueryEngine` can be constructed, while every query/update method fails closed.
Xpod supplies `XpodSparqlUpdatePatcher` instead of the CSS default patcher.

The custom prerelease version and `xpodStub` manifest field distinguish this
artifact from the upstream package. It has no dependencies. The root resolution
pins its local tarball; the CSS dependency form embeds those exact bytes.

Rebuild with `bun vendor/comunica-query-sparql-stub/build.ts`. The archive has
fixed timestamps and sorted members. Never publish this artifact to npm.
`getStubStats()` exposes process-wide invocation counts for acceptance tests.

`@comunica/context-entries` is intentionally retained: the supported RDF format
converters and their actors still use its complete key registry.
