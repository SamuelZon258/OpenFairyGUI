# Installed Documentation and Product Diagnosis

The minimal offline corpus requires neither a repository checkout nor website access. The independent, browser-safe `@openfairygui/backend/docs` entrypoint is shared by CLI and MCP; the Backend root does not load all schemas. It contains an index, workflow, exact operation/method wire schemas, diagnostic guides and a thin skill, not a copy of the website.

Use this project's installed `ofgui` (`ofgui.cmd` on Windows) and verify `--version` first. For the [GitHub preview](./getting-started.md#install-and-check-versions), every `ofgui` below means `pnpm exec ofgui` in the extracted directory, not a global executable.

```bash
pnpm exec ofgui docs ls --json
pnpm exec ofgui docs find "selector" --json
pnpm exec ofgui docs cat workflow
pnpm exec ofgui docs cat restore-limits --json
pnpm exec ofgui docs cat methods/queryEntity --json
pnpm exec ofgui docs schema setDisplayNodeProps --json
pnpm exec ofgui docs schema cli/validate --json
pnpm exec ofgui docs diagnostic stale_write --json
pnpm exec ofgui docs cat skill
```

`ls` returns exact IDs and MCP URIs. `cat` accepts registered IDs, never arbitrary paths or URLs. `find` searches only the installed corpus. All JSON uses the [shared CLI envelope](./contracts.md#cli-machine-output): package/version, contract/capability versions, digests and content are inside `result`, with body at `result.text`; schema/diagnostic bodies are JSON text. Unknown IDs, empty searches and version mismatches produce error JSON and exit 1 without downloading a replacement. Missing arguments/unknown commands exit 2. Human output includes the installed version and content/index.

Read `openfairygui://docs/index` in MCP, then follow its content URIs. Operations retain `openfairygui://contracts/operations/{kind}`; methods use `openfairygui://docs/methods/{method}`. See [diagnostic URIs](./diagnostics.md). The index identifies the Backend documentation package version; compare it with the installation in use. Custom MCP server branding/version does not change the corpus version.

Read `ofgui docs cat workflow` before publishing. With a verified host, use `ofgui publish <project> --json` without overrides. A project with `openfairygui.json` requires the host. The result is an `AuthorResult`, not the legacy absolute-path file manifest; exit 3 means validation is incomplete. See [verified authoring](../editor-publish-settings.md#verified-authoring-host).

## Product doctor

```bash
pnpm exec ofgui doctor --json
pnpm exec ofgui doctor ./MyProject --json
pnpm exec ofgui doctor ./MyProject --output-dir ./Release --json
```

Every invocation checks the minimum Node version, CLI/documentation version agreement, Node Backend capability declaration, in-memory Sharp PNG/JPEG encoding and pixel decoding, and temporary-directory access flags. With a project, the command additionally reuses `validateProjectNode` for read-only path resolution, project reading and image decoding checks. It creates no Backend session/lock, installs nothing, writes no probes, changes no configuration and performs no repair.

`--output-dir` inspects only the explicit directory. If absent, it checks the nearest existing ancestor, reporting the original absolute `path`, link-resolved `inspectedPath` and `exists` (null when unknown), without creating directories. Files, dangling links and access errors fail. The temporary directory must already exist. Project plugins are not executed, and other configured publish/code destinations are not inspected automatically.

Exit 0 means the requested checks completed; 1 means an error; 2 means argument errors; 3 means native image capability is unavailable/failed or project validation is incomplete. The full report stays in `result`; errors/incomplete checks also return `success:false` and `error`. The report has `scope: installed-product`, `status`, `errors`, individual `checks`, the capability envelope, original `project` validation report and `limits`. Without a project, `project` is null; sample image checks do not prove project sources are available. Access flags do not guarantee effective ACL permissions, space, later creation/writes/rename/rollback or continued authorization. These checks do not prove publish/restore or runtime rendering. CLI doctor checks disk state only; use `validateSession` for unsaved in-memory edits.

Maintainers still use `pnpm repo:doctor` to additionally check Git, pnpm, build existence and fixtures. Product doctor does not check repository prerequisites.

## Bundled and standalone Skills

| Source | How to check | Scope |
|---|---|---|
| `headless/v0.8.0-preview.1` release asset | Run `pnpm exec ofgui docs cat skill --json` in the extracted directory and compare the text with MCP’s `skill` | The ZIP retains its original navigation guide. Reading it does not register a Skill with the client. |
| [Standalone GitHub version](./getting-started.md#install-the-shared-skill) | Inspect `.agents/skills/openfairygui/SKILL.md` in the chosen scope, reload and invoke it explicitly in the client | Adds task examples and stop conditions without changing installed software, MCP configuration, the index or project permissions. |

Both may coexist and their texts can differ. **Select document IDs only from the actual installation’s index**, then check available tools and capabilities. A newer guide cannot provide methods an older installation lacks. Even builds with the same package version can have different `documentationDigest` values. The [read-only check](./getting-started.md#minimal-connection-check) compares CLI and MCP from the same installation. If they differ, stop, verify the launcher path and reconnect. Don’t auto-upgrade or edit XML by hand.

## Packaging and maintenance

Backend ships the source workflow at `docs/workflow.md` and the Skill at `docs/skills/openfairygui/SKILL.md`. The latter is the single maintained source. `pnpm contracts:generate` produces both the offline corpus and `skills/openfairygui/SKILL.md` at the repository root. `pnpm contracts:check` detects drift. Don’t edit the distribution file by hand. Generation does not install anything into personal directories.

The current skill contains only its entry file. The generator and Backend `files` use an exact allowlist. Reference pages and the JSON example can only be added together. Missing or extra files, symlinks and invalid JSON fail generation. Only generated documents enter the index and `documentationDigest`. Backend, CLI and MCP package versions must agree; contract and capability schema versions are separate.

Skill Markdown supports only simple, single-line inline links with a plain label, no title and an exact file path relative to the skill root. Reference definitions (including in quotes and lists), image links, HTML links and angle-bracket autolinks fail generation. Command spans can contain placeholders such as `<kind>`. To show literal link syntax, use a closed code fence starting in column one with at least three backticks or tildes and an optional simple language name. The generator does not check links inside those examples.

The CLI and MCP documentation tool match literal IDs. The MCP SDK normalizes resource URLs (including `..` segments) before dispatch. Skill resources use only static URIs from the index, never filesystem lookup by URL. The consumer check compares raw bytes against a relative file inventory and SHA-256 hashes recorded before packing, then compares Backend, CLI and MCP text with the same newline normalization as the generator.

`pnpm contracts:generate` generates `packages/backend/src/generated/` from Core/Backend/CLI types, MCP transport metadata, Backend package version and those documentation sources. CLI output schemas use `cli/<command path>` IDs and `openfairygui://docs/cli/{command}` URIs, with URI spaces encoded as `%20`. Regenerate after version/content changes; `contracts:check` rejects drift. Release verification uses the exact tarballs being published, not a website or separate build as proof.

`pack:check` installs five tarballs outside the repository and verifies documentation/skill presence, package versions/digests, identical CLI/MCP content, read-only doctor behavior and incomplete exit codes when decoding is unavailable. It also executes inspect/edit/save/reread and publish/restore examples. The installed `restore-limits` document is generated directly from the canonical recovery-boundary document. Source tests and installed-consumer verification remain distinct.

Tool-only clients can call `openfairygui_docs_read({id:"index"})`, then use exact document IDs from the index. Default MCP instructions explain the safe editing sequence.
