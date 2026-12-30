# OpenFairyGUI

<p align="center"><img src="./docs/public/logo.svg" alt="OpenFairyGUI logo" width="160"></p>

[中文](./README.md) · [Agent setup guide](./docs/en/guide/getting-started.md) · [Upstream docs](https://fairygui.dev/en/) · [Changelog](./CHANGELOG.md) · [MIT](./LICENSE)

**Headless authoring preview · SamuelZon258/OpenFairyGUI**. Check a FairyGUI project and plan a text change on a copy with the CLI, or use MCP and the TypeScript SDK to edit in revision-checked sessions. No desktop editor is needed for these tasks.

> **Relationship to FairyGUI:** OpenFairyGUI is an unofficial open-source project built around the FairyGUI project format and toolchain, not an official FairyGUI product. The FairyGUI name, logo, and related brand assets belong to their respective owners. For official products and information, visit the [FairyGUI website](https://fairygui.com/).

## Install the fork preview

Download `OpenFairyGUI-*.zip` from the [GitHub prerelease](https://github.com/SamuelZon258/OpenFairyGUI/releases/tag/headless/v0.8.0-preview.1), not the source ZIP. **This preview is not published to npm.** `@openfairygui/*` on npm and `@next` refer to upstream packages. Don’t mix them with this bundle.

Extract the entire ZIP into its own directory. Read `README.txt` and verify the `.tgz` files against `SHA256SUMS`. Preserve the layout: the private `package.json` uses relative `file:` dependencies and `pnpm.overrides` to select the bundled OpenFairyGUI packages. With Node.js 22.24.0 and pnpm 10.14.0, run from the directory containing that `package.json`:

```bash
pnpm install --ignore-scripts
```

Before continuing, check that `node_modules/.bin/ofgui` (`ofgui.cmd` on Windows) and the MCP launcher below exist locally to avoid running a global command.

```bash
pnpm exec ofgui --version
pnpm exec ofgui docs ls --json
pnpm exec ofgui doctor --json
```

The CLI version and `result.packageVersion` in the docs index should both be `0.8.0-preview.1`. Resolve mismatches or incomplete checks before editing. Run the CLI and SDK examples below from this directory.

### Agent setup: Pi, Antigravity CLI, Cursor IDE and Agent CLI

1. Optionally [install the shared Skill](./docs/en/guide/getting-started.md#install-the-shared-skill) in the client workspace. Use the Skills CLI or copy the entire `skills/openfairygui/` directory from the [standalone GitHub version](./skills/openfairygui/SKILL.md) to `.agents/skills/openfairygui/`. This provides instructions only. It does not install a server or grant read or write access. `pnpm exec ofgui docs cat skill` still shows the ZIP’s original navigation guide.
2. Use the [client setup table](./docs/en/guide/getting-started.md#configure-and-reload-each-client) to choose a workspace file, merge the server entry and reload. Preserve other servers; `agy mcp add` writes globally. For a new file, replace both absolute paths below with the launcher in the extracted bundle and the authorized project copy’s root:

```json
{
  "mcpServers": {
    "openfairygui": {
      "command": "node",
      "args": ["/absolute/path/to/preview/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs"],
      "env": {"OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS": "/absolute/path/to/MyProject"}
    }
  }
}
```

Start with this [read-only check](./docs/en/guide/getting-started.md#minimal-connection-check) and compare against the CLI in the extracted directory:

> Read `openfairygui://docs/index` (for tools-only clients, call `openfairygui_docs_read` with `{"id":"index"}`). Follow the index to `workflow` and `skill`, then report the installed version, documentation digest and available tools. Do not open a project session, change files, or install dependencies. If tools are unavailable, stop and report it. Don’t edit XML by hand.

### CLI: check a project and plan a text change

Replace `./MyProject` with an authorized test copy. Run `pnpm exec ofgui validate ./MyProject --json` and continue only if `result.status` is `valid` and `result.complete` is `true`. If `Main/MainView` has exactly one text node named `title`, save this as `intent.json`:

```json
{"component":"Main/MainView","patch":[{"kind":"set","target":"title","props":{"text":"Reward"}}]}
```

```bash
pnpm exec ofgui author ./MyProject --request intent.json --mode plan --json
```

`plan` leaves the source project unchanged. See [Author on a copy](./docs/en/guide/getting-started.md#author-on-a-copy) to apply the plan in isolation. Don’t omit `--mode`: the default requests publication. Without a trusted host, only explicit `plan` and `draft` are available. For projects with `openfairygui.json`, `ofgui publish` requires a trusted publishing host.

### SDK: read-only inspection

Save `inspect.mjs` in the extracted directory, adjust the project path and run `node inspect.mjs`:

```js
import { NodeIO } from '@openfairygui/core/node';
import { inspect } from '@openfairygui/functions';

const document = await new NodeIO().readProject('./MyProject/MyProject.fairy');
const report = inspect(document);
console.log(report.projectType, report.totals.packages);
```

## An example agent task

> Configure the authorized project's reward panel with Locked, Claimable, and Claimed states. Use a controller and gears to coordinate button text, interaction, and the claimed indicator, preserving everything else. Query and preview the whole batch. Apply only with approval, validate, then obtain separate approval to save and reread. For ambiguous targets, revision conflicts, or failed or incomplete validation, stop, preserve unsaved edits and report the issue.

The [setup guide](./docs/en/guide/getting-started.md#complete-your-first-edit) provides an unedited project and a three-state acceptance table. The [reward panel](./docs/en/guide/examples.md#three-state-reward-panel), [layout and entrance animation](./docs/en/guide/examples.md#reward-panel-layout-and-entrance-animation), and [card generation](./docs/en/guide/examples.md#generate-reward-cards-from-a-template) examples run in SDK and real MCP consumer checks.

## Built for agent workflows

- **Discover contracts before calling**: operation schemas, method inputs/outputs, and diagnostics come from canonical types and installed documentation shared by the CLI and MCP.
- **Base edits on current state**: queries return actual properties and revisions, previews expose change impact, and apply/save check revisions independently. Conflicts require refreshing and replanning.
- **Report failures faithfully**: missing source bytes, unsupported faithful writeback, rejected paths, and incomplete validation produce explicit results so the host can preserve the session and address the cause.
- **Consume unsaved state**: `readSessionState` and `readResourceBytes` return bounded, detached model and primary resource-byte copies with edit-revision checks. Reading does not save or hydrate files from disk.

**[Saving one component](./docs/en/guide/contracts.md#save-one-component) requires separate approval.** `saveComponent` requires the original locked Node session, no branches, a complete read, `full` fidelity and byte-for-byte canonical target XML. All edits in the session must be independent `setDisplayNodeProps` changes to `props.text` on `text` nodes, with no `ui://` in the old or new text. Default stdio omits this tool; MCP hosts must opt in via `toolPolicies.openfairygui_backend_save_component`. Other edits may still be pending. Never auto-close a dirty session or fall back to a full save.

[Task evaluations](./docs/en/guide/agent-evaluations.md) check real edits, conflict handling, and safe stopping. CI runs the reference host and oracles; real model evaluations run separately, and deterministic checks are not model success rates.

[Editor action coverage and gaps](./docs/en/guide/agent-evaluations.md#editor-action-coverage-and-gaps) tracks public evidence by target, publisher, action and axis. Native Unity edits and rereads do not establish official publication, in-engine previews or live model acceptance. Full release criteria remain unmet.

## Packages

| Package (links to upstream npm) | Purpose |
|---|---|
| [`@openfairygui/mcp`](https://www.npmjs.com/package/@openfairygui/mcp) | MCP tools, resources, and prompts |
| [`@openfairygui/cli`](https://www.npmjs.com/package/@openfairygui/cli) | Inspection, validation, publish, recovery, and offline documentation commands |
| [`@openfairygui/backend`](https://www.npmjs.com/package/@openfairygui/backend) | Sessions, revisions, queries, previews, transaction submission, and saving |
| [`@openfairygui/core`](https://www.npmjs.com/package/@openfairygui/core) | UAM, project I/O, and binary protocols |
| [`@openfairygui/functions`](https://www.npmjs.com/package/@openfairygui/functions) | Inspection, validation, publish, and recovery workflows |

Default MCP supports Backend session editing, not publishing. Use separately authorized CLI / Node workflows to publish saved projects or perform limited recovery of trusted local artifacts. See [Packages and Tools](./docs/en/guide/packages.md) for SDK entrypoints and host boundaries, and the [runnable examples](./docs/en/guide/examples.md) for publishing and recovery scope.

## Recommended Project

### FairyGUI Editor Online

[FairyGUI Editor Online](https://editor.fairygui.dev/) is a browser-based FairyGUI project editor built on OpenFairyGUI. It imports projects from local folders or ZIP files and supports editing, saving, publishing, and previewing directly in the browser.

[Try it online](https://editor.fairygui.dev/) · [GitHub repository](https://github.com/OpenFairyGUI/FairyGUI-Editor-Online)

## Go further

| Direction | Documentation |
|---|---|
| Setup and examples | [Agent Setup Guide](./docs/en/guide/getting-started.md) · [Packages and Tools](./docs/en/guide/packages.md) · [Runnable Examples](./docs/en/guide/examples.md) |
| Agent contracts and diagnosis | [Installed Documentation](./docs/en/guide/installed-docs.md) · [Contract Discovery](./docs/en/guide/contracts.md) · [Diagnostics and Recovery](./docs/en/guide/diagnostics.md) · [Task Evaluations](./docs/en/guide/agent-evaluations.md) |
| Architecture and protocols | [Architecture Overview](./docs/en/architecture-overview.md) · [Complete Documentation Index](./docs/en/README.md) · [API Reference](https://fairygui.dev/api/) |
| Contributing | [Development and Verification](./docs/en/guide/development.md) · [Development Task Recipes](./docs/en/guide/task-recipes.md) |

**Design and plans (not a list of shipped features):** [Headless authoring and publishing for AI agents](./docs/en/superpowers/specs/2026-12-29-headless-authoring-design.md) · [P0–P6 implementation plans](./docs/en/superpowers/plans/2026-12-29-p0-editor-coverage.md) · [Legacy references, Unity preview and native publishing](./docs/en/superpowers/specs/2026-12-30-unity-preview-and-native-publishing-design.md)

## Status and boundaries

Preview APIs may evolve. Browser hosts use runtime-neutral or explicit `/web` entrypoints and inject host capabilities. Saving is rejected when faithful writeback is unsupported. A successful preview or state read does not guarantee later writes, publishing, or rendering.

## Local development

Prepare Git, the Node version recommended in `.node-version`, and pnpm from `package.json`, then run from the repository root:

```bash
pnpm repo:setup
```

Choose checks for daily changes in the [development guide](./docs/en/guide/development.md#verification-entrypoints); use `pnpm check:ci` to reproduce full CI.

## License

[MIT](./LICENSE)

<!-- product-facts:start -->
Package: `0.8.0-preview.1` · Backend contract: `4.0.0` · Capability schema: `16`

Operations: 42 · Backend methods: 18 · CLI commands: 18 · Diagnostic codes: 107
<!-- product-facts:end -->

[Contributing](./CONTRIBUTING.md)
