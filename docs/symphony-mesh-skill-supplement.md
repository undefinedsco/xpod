# Symphony Skill Supplement: Multi-Device Execution & Mesh Bootstrap

> **Status**: Ready-to-apply patch for `/Users/gbb/develop/linx/skills/symphony/SKILL.md`.
> Applied here as a standalone document because the local `linx` checkout had
> unrelated uncommitted changes on `codex/linx-superagent-bootstrap`.
>
> **Boundary check**: Strictly storage-agnostic — contains NO Pod paths, NO RDF
> predicates, NO URI templates, and NO LinX-specific synchronization mechanics.
> Concrete CLI flags, enrollment steps, and credential/transport mechanics live in
> the `xpod-cli` skill (`plugins/xpod-cli/skills/xpod-cli/SKILL.md`).

## Suggested Insertion Point

Insert directly after the `## Runtime Boundary` section (before `## Agent Config And Skill Resources`) in `skills/symphony/SKILL.md`.

## Patch Content

```markdown
## Multi-Device Execution & Mesh Bootstrap

When a Symphony coordinator or external coding harness (Claude Code, Codex,
Antigravity, Cursor, Gemini CLI) needs to execute work across multiple user-owned
machines, delegate all concrete installation, enrollment, credential, and
dispatch mechanics to the `xpod-cli` skill instead of duplicating them here:

- **One skill per concern**: Keep `symphony` focused on control-plane judgment,
  task scoping, worker roles, and evidence feedback. Delegate CLI installation,
  SHA-256 verification, device enrollment, and task execution transport to
  `xpod-cli`.
- **Never copy long-lived credentials between machines**: Adding a second machine
  must mint a separate, independently revocable per-device identity via the
  `xpod-cli` onboarding workflow (SSH push-install with single-use invite, or a
  short-lived single-use invite approved by the owner). Never tell a user or
  agent to `scp` credentials or paste raw tokens, secrets, or cookies into
  prompts.
- **External harness vs. hosted Run boundary**: An external harness running
  under a human session must dispatch work through the authenticated top-level
  task execution command documented in `xpod-cli`, after querying available
  verified executors for the selected account/workspace. Reserve in-Run
  invocation dispatch strictly for workers executing inside an already-authorized
  runtime session.
- **Target explicitly**: Before dispatching cross-device work, confirm the
  target device identity, runner capability, and workspace root from live
  executor discovery; never infer or silently fall back to another host when a
  selected device is unavailable.
- **Feedback loop stays portable**: Record dispatched task identity, target
  device, execution outcome, and evidence summary back into Symphony control
  records in the runtime's own authoritative store.
```
