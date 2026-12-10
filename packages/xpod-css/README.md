# Xpod CSS module producer

This producer stages the canonical CSS CLI and the Components used by Xpod's declared profiles. It keeps the Community Solid Server CLI, original config/context IRIs, templates, static resources, and per-request authentication adapters. The distribution name changes the Components `requireName`; it does not rename the protocol vocabulary.

`component-resources.ts` selects config-referenced components and their metadata dependencies, resolves runtime value exports to canonical source declarations, and binds copied resources to their SHA256 inventory. Its generated component entry imports those compiled declarations directly. It never loads the root service index or launches the Gateway/API host.

`bun packages/xpod-css/scripts/build-package.ts --out <fresh-directory> --archive <fresh-file>` builds a controlled preview with the shared physical staging and archive producer. The archive factory owns the ModuleStore inventory, normalized modes, regular-only tar layout, and byte/mode readback checks. The Local SQLite profile uses the embedded RDF-3X executor and CSS startup requires no packaged QLever executable.

Standalone CSS uses the authorization and auxiliary imports selected by `cssAuthModeConfigImports`, also used by the service host. The installed package is checked with the shipped CLI and an actual OIDC discovery request. A staged entry-point probe only covers startup of the staged closure.

CSS uses one `@undefineds.co/xpod-css` release package. The release workflow checks the staged closure on its build host, converts it to an exact dependency lock and installs that same archive on every supported target before publishing. The registry copy is then installed again before promotion. The desktop seed stages the local host dependency closure for offline startup. Archive creation by itself grants no release admission.

The CSS static resource inventory excludes `static/dashboard` and `static/settings`, which the API producer builds and serves. CSS retains its login app, templates and other existing static resources. Building or changing the API UI products therefore does not change CSS inputs. The focused `bun test tests/resource-boundary.test.ts` test constructs its own Components metadata and canonical source fixture, so this boundary check runs without first generating the root `dist` or building API assets. It does not replace the existing real-profile Components test or complete CSS archive acceptance.

Cold Components generation is available through `bun run build:components --out <fresh-metadata-directory>`. The module producer uses the same scoped declaration/Generator pipeline automatically, without reading root `dist` or running the root build. The existing planner consumes that generated metadata. See `docs/testing/css-scoped-components.md` for exact IRI preservation, source closure receipts, strict failure behavior and remaining full-product acceptance.
