# Getting Started

OpenFairyGUI provides FairyGUI project capabilities for agents, scripts, and editor hosts. Node.js hosts require 22+. Choose the entrypoint for your task:

| Goal | Entrypoint |
|---|---|
| Query, preview and edit in Pi, Antigravity CLI, Cursor IDE or Agent CLI | [Preview](#install-and-check-versions) → [Shared Skill](#install-the-shared-skill) → [MCP setup](#connect-local-mcp) → [Read-only check](#minimal-connection-check) |
| Inspect or publish from a terminal or CI | [CLI](#terminal-workflows) |
| Add project capabilities to your own tools | [TypeScript SDKs](#typescript-sdks) and [Packages and Tools](./packages.md) |

## Install and check versions

This guide uses SamuelZon258/OpenFairyGUI’s [GitHub prerelease `headless/v0.8.0-preview.1`](https://github.com/SamuelZon258/OpenFairyGUI/releases/tag/headless/v0.8.0-preview.1). **Do not substitute `@openfairygui/*` from npm, `@next`, or a global `ofgui`.** This preview is not on npm.

1. Download the `OpenFairyGUI-*.zip` asset, not the source ZIP. Extract it into a new directory outside the project. Check the files against `README.txt` and `SHA256SUMS`. Preserve the private `package.json`, its `file:` dependencies and `pnpm.overrides`, and the relative locations of all five `.tgz` files.
2. Use Node.js 22.24.0 and pnpm 10.14.0 as specified by the bundle. Run these commands in the extracted directory containing `package.json`. The first installation needs network access for public dependencies.

```bash
node --version
pnpm --version
pnpm install --ignore-scripts
```

Check for both `node_modules/.bin/ofgui` (`ofgui.cmd` on Windows) and `node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs` locally. If either is missing, stop rather than risk using another version on PATH.

```bash
pnpm exec ofgui --version
pnpm exec ofgui docs ls --json
pnpm exec ofgui doctor --json
```

Both the CLI version and the index’s `result.packageVersion` should be `0.8.0-preview.1`. Note `result.documentationDigest` for the MCP check. Stop on a mismatch, an error, or incomplete checks; see [Product doctor](./installed-docs.md). Run all `pnpm exec ofgui` commands below in the extracted directory. In Windows PowerShell, you can also use `.\node_modules\.bin\ofgui.cmd` directly.

## Install the shared Skill

**The Skill gives the agent instructions. It is not an MCP server, does not install the CLI and grants no project access.** `pnpm exec ofgui docs cat skill` in the ZIP still returns its original navigation guide. To share the newer GitHub Skill across Pi, Antigravity CLI and Cursor, choose one method from the **root of your trusted client workspace**. Don’t install duplicate copies.

- **Skills CLI** (requires Git and network access): list first, verify the source and a single `openfairygui` result, and review the contents before running the second command. `npx` runs the installer only; it does not fetch OpenFairyGUI from npm.

```bash
npx skills@1.13.1 add https://github.com/SamuelZon258/OpenFairyGUI/tree/main/skills/openfairygui --list
npx skills@1.13.1 add https://github.com/SamuelZon258/OpenFairyGUI/tree/main/skills/openfairygui --skill openfairygui -a pi antigravity-cli cursor --project
```

- **Manual installation** (works offline): from a reviewed [repository copy](https://github.com/SamuelZon258/OpenFairyGUI/tree/main/skills/openfairygui), copy the entire `skills/openfairygui/` directory to `.agents/skills/openfairygui/` in your workspace. Check that `SKILL.md` is directly inside it. Do not redirect version-stamped CLI output into a Skill file.

For one client, keep just its name after `-a` (`cursor` covers both IDE and CLI). These targets share `.agents/skills/`, so other clients reading that directory can discover the Skill too. For cross-project use, **replace** `--project` with `--global` or copy manually to `~/.agents/skills/openfairygui/`. `~` denotes your home directory. Reload as shown below. Review the source and changes before updating to avoid overwriting local edits.

## Connect local MCP

Choose an authorized test copy of a project, or create a dedicated empty directory just to check connectivity. Choose **one scope** from the table below, preferably the workspace. Back up existing JSON and merge only `openfairygui` into the existing `mcpServers`, preserving other servers and settings. If the name is taken, inspect it first; don’t overwrite or register it twice. Only if the file is absent, create it and any missing parent directories and use the full example. Don’t commit local paths or credentials.

```json
{
  "mcpServers": {
    "openfairygui": {
      "command": "node",
      "args": ["/opt/ofgui-preview/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs"],
      "env": {"OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS": "/work/MyProject"}
    }
  }
}
```

- This is local stdio, not a network port. Replace both POSIX examples with **absolute paths**: the launcher in the extracted directory and the authorized project root (not the `.fairy` file). Windows examples: `C:/Tools/ofgui-preview/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs` and `D:/Work/MyProject`. If the client has a different PATH, set `command` to the absolute path of the verified Node executable, such as `C:/Program Files/nodejs/node.exe`. Keep arguments separate.
- List only authorized directories in `OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS`, separated by `;` on Windows or `:` elsewhere. If unset, only the server’s working directory is allowed. If set but empty of directory entries, the server refuses to start. Don’t allow an entire drive or home directory. Other workspaces may start a user-level server. This list limits that server only; it is neither a client sandbox nor permission to write.

### Configure and reload each client

Start your client in the trusted workspace. Review the servers it will launch first. Listing servers may connect to them, and listing tools does not prove they work. Append the read-only request below to the Skill invocation in the last column.

| Client | Workspace file | Optional user file | Connection check and Skill example |
|---|---|---|---|
| [Pi 1.12](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/mcp.md) | `.pi/mcp.json` (requires project trust) | `~/.pi/agent/mcp.json` | Built-in MCP; no extension needed. Run `pi mcp list`. In session, `/reload`, check `/mcp`, then enter `/skill:openfairygui`. |
| [Antigravity CLI 1.6.5](https://antigravity.google/docs/mcp/) | `.agents/mcp_config.json` | `~/.gemini/config/mcp_config.json` | **`agy mcp add` writes globally**; merge the file for a workspace. Run `agy mcp list`, check or restart the server via `/mcp` in `agy`, run `/skills reload`, then enter `/openfairygui`. |
| [Cursor IDE](https://cursor.com/docs/context/mcp) | `.cursor/mcp.json` | `~/.cursor/mcp.json` | Reload the window. Check that MCP settings show an enabled server and its tools. In a new chat select `/openfairygui` from the `/` menu. |
| [Cursor Agent CLI](https://cursor.com/changelog/cli-jan-16-2026) | `.cursor/mcp.json` | `~/.cursor/mcp.json` | Shares the IDE file; don’t add another entry. Run `agent mcp list` and `agent mcp list-tools openfairygui` (`agent.cmd` on Windows). In a new session try `/mcp list` and `/openfairygui`. |

These steps are based on client docs and Windows CLI help. Actual loading in each client and operation on macOS and Linux still need local verification. If commands differ, check local `pi mcp --help`, `agy mcp --help` or `agent mcp --help`. See [Pi Skills](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/skills.md), [Antigravity Skills](https://antigravity.google/docs/skills/) and [Cursor Skills](https://cursor.com/changelog/2-4#skills).

### Minimal connection check

Send this request in your chosen client. It also works without enabling the Skill:

> Use only the openfairygui MCP server. List tools, read `openfairygui://docs/index`, then follow the index to `workflow` and `skill`. For a tools-only client call `openfairygui_docs_read` with `{"id":"index"}`, `{"id":"workflow"}` and `{"id":"skill"}` in turn. Call `openfairygui_backend_get_capabilities`. Report the package version, documentation digest, contract and capability versions, both document headings and the available methods. Don’t open a project session, access project files, install dependencies or change settings. Stop and report any failure.

Compare with `pnpm exec ofgui docs ls --json` and the following commands in the extracted directory. Versions, digest and both texts should match that installation. Clients may prefix tool names; use the discovered names. MCP returns the **ZIP’s** `skill`, not the newer GitHub text. Reading it does not prove the client loaded the standalone Skill.

```bash
pnpm exec ofgui docs cat workflow --json
pnpm exec ofgui docs cat skill --json
```

**Troubleshooting and rollback:** If the service is missing, check workspace trust, JSON nesting, the launcher file and the client’s actual Node version. For a missing Skill check directory nesting and duplicate copies, then reload. For mismatched versions or digests, check old processes and other installations. On unavailable tools, denied paths or failed checks, consult [installed docs](./installed-docs.md) and [diagnostics](./diagnostics.md). Don’t bypass restrictions, edit XML by hand or fall back to npm packages. Resolve unsaved sessions before rolling back. Remove only the server entry and Skill you added, or restore those entries from backup, then restart the client. Don’t delete a shared configuration file.

## Complete your first edit

Try this task in any of the four clients above. Preview converting a static reward panel into a component with three controller-driven states. Check which text, button interactions and visibility conditions would change.

### Prepare the project

The preview bundle does not include example source. From [examples at the same tag](https://github.com/SamuelZon258/OpenFairyGUI/tree/headless/v0.8.0-preview.1/examples), copy `create-demo-project.mjs`, `publish-restore/index.mjs` and `reward-panel-states/index.mjs` into `examples/` under the extracted directory, preserving subdirectories. Skip the generic examples’ npm installation. From the extracted directory run:

```bash
node examples/reward-panel-states/index.mjs --create
```

This creates an independent temporary project without the three-state configuration. Set `OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS` to the parent directory of the output `projectPath` (a `.fairy` file), restart the MCP connection after updating its configuration, and insert the actual `projectPath` into the task. Keep this path for inspection in an editor. The example does not overwrite user projects.

For connectivity only, stop at the [minimal connection check](#minimal-connection-check). This task uses a session for preflight. Opening it locks the project; first confirm permission to work on this copy. If you choose [host authoring](#author-on-a-copy) instead, do not open a session.

### Give the agent this task

> In `Main/RewardPanel` at `<projectPath>`, add a `rewardState` controller with pages `Locked`, `Claimable`, and `Claimed`, initially on `Locked`. Use gears to make `claimButton` display “未达成”, “领取奖励”, and “已领取” on those pages, respectively; only `Claimable` is interactive and not grayed. Show `claimedMark` only on `Claimed`. Preserve the existing layout, other components, and resource bytes. You may only open a session on this copy, query and preflight the entire batch. Report target IDs, the preview’s `baseRevision` and `projectedRevision`, affected files and diagnostics, then stop. Do not apply, save or publish. Stop and report ambiguous targets, a controller with the same name, missing tools or revision conflicts.

Only after reviewing the plan, send: “Apply the same batch once using the preview’s `baseRevision` as `expectedRevision`. Validate and report the post-apply `revision` and validation result. Don’t save yet.” Only after complete, successful validation, authorize separately: “Save using the `revision` returned by `applyTransaction` as `expectedRevision`, close and reopen to verify.”

Acceptance targets (the sample uses Chinese labels meaning “Not reached”, “Claim reward”, and “Claimed”):

| `rewardState` page | `claimButton` text | `grayed` / `touchable` | `claimedMark` |
|---|---|---|---|
| `Locked` (initial) | 未达成 | `true` / `false` | Hidden |
| `Claimable` | 领取奖励 | `false` / `true` | Hidden |
| `Claimed` | 已领取 | `true` / `false` | Visible |

This configures UI states. The editor preview or host drives page changes; reward delivery, eligibility, and automatic page changes after a click belong to application logic.

### Edit and verify

The workflow uses canonical Backend capabilities. Discover actual MCP tool names and exact parameters from the installed schemas:

1. Open the authorized project session. Find unique package, component, and node IDs in the outline, query current properties and the actual revision with `queryEntity`, and check whether `rewardState` already exists.
2. Use the installed schemas to build one `addController` and three `addGear` operations (`text`, `look`, and `display`). Call `preflightTransaction` with the `revision` returned by `queryEntity` as `expectedRevision`. Report the current `baseRevision` and predicted post-apply `projectedRevision`. Check that the file impact only involves `Main/RewardPanel.xml`. Previewing does not commit, save, or reserve a revision.
3. With approval, call `applyTransaction` with the same batch and the preview’s `baseRevision` as `expectedRevision`, not `projectedRevision`. On `stale_write`, refresh and replan rather than blindly substituting a newer revision.
4. Check the new state with `validateSession`, requiring `status: "valid"` and `complete: true`.
5. With separate approval to save, call `saveSession` with the `revision` returned by `applyTransaction` as `expectedRevision` and require `dirty: false`. After saving succeeds, close the session, reopen the project, and use `queryEntity` to check the controller, its three pages, and gear configuration. Close the reread session when finished.
6. Switch `rewardState` through each page in an editor or actual FairyGUI runtime, checking text, gray appearance, interaction, and visibility against the table. If this step was not performed, report visual and click behavior as unverified.

A host with file access must independently compare results before and after saving to verify that other project semantics and resource bytes are unchanged. Report this as unverified if the comparison was not performed. Current-session queries, `dirty: false`, and successful validation do not replace this comparison. If validation or saving fails, preserve the session and unsaved work so the host can address the cause.

The [reward panel example](./examples.md#three-state-reward-panel) provides the complete SDK implementation. Consumer checks connect the same editing function to both the SDK and real MCP stdio, independently comparing the full UAM and file bytes before and after saving. They cover the four expected operations, reopening, and rejection of a repeated task. They do not measure agent model success or verify FairyGUI visuals.

### Advanced examples

After the main task, continue with B or run C using its independent template project:

| Direction | Task and acceptance focus |
|---|---|
| B · Visual redesign | [Layout and entrance animation example](./examples.md#reward-panel-layout-and-entrance-animation): resize the panel to 420 × 320, update its layout, and add a 0.4-second entrance animation in one seven-operation batch, preserving the three-state configuration. Includes before/after published artifacts, actual runtime screenshots, and acceptance tables. |
| C · Component generation | [Template-based reward card example](./examples.md#generate-reward-cards-from-a-template): use three `addComponent` operations to generate exported components with distinct titles and icons, sharing one Label template and existing images. Includes independent template/file preservation checks and an actual runtime screenshot. |

Use `pnpm exec ofgui docs schema addComponent --json` for component creation; look up `addController` and `addTransition` for controllers and animation. For relations, query the node’s `relations` and inspect `attachDisplayNode` for new nodes. Don’t assume a standalone relation patch exists.

If the host needs the complete generated model before saving, the installed version provides `readSessionState`; use its returned revision with `readResourceBytes` for the primary assets you need. See the [contract guide](./contracts.md) for response budgets, read diagnostics, and `stale_read` recovery.

## Terminal workflows

For terminal or CI use alone, skip MCP and Skill setup. Run these read-only checks with the bundled CLI, replacing `./MyProject` with the authorized project copy’s path:

```bash
pnpm exec ofgui doctor ./MyProject --json
pnpm exec ofgui inspect ./MyProject --json
pnpm exec ofgui validate ./MyProject --json
```

To publish the saved project, explicitly choose an output directory:

```bash
pnpm exec ofgui publish ./MyProject --output ./release --json
```

Publishing and limited recovery of trusted local artifacts run through CLI / Node workflows; MCP provides session editing. Inspect the actual validation report before publishing. See the [publish and recovery examples](./examples.md) for output, plugin, and recovery boundaries.

## Author on a copy

Host authoring requires an unlocked, saved project. Do not open a session first. If the project is locked, stop and report the conflict. Never discard a dirty session.

For a project with one text node named `title` in `Main/MainView`, save this as `intent.yaml`. Equivalent JSON works too. Use a single UTF-8 data document without duplicate keys, tags, anchors, aliases or non-finite numbers.

```yaml
component: Main/MainView
patch:
  - kind: set
    target: title
    props: {text: Reward}
```

```bash
pnpm exec ofgui author ./MyProject --request intent.yaml --mode plan --json
pnpm exec ofgui author ./MyProject --request intent.yaml --mode draft --plan-id "<draftId>" --json
```

Replace `<draftId>` with `result.draftId` from a `planned` response. On `stale_baseline`, plan again rather than dropping the handle and retrying. A standalone draft can omit `--plan-id`. A file's `mode` must agree with the command line. Without a trusted host, only explicit `plan` and `draft` are available. With the corresponding host authority, `preview` works on a copy, `save` commits sources only, and `publish` or an omitted mode requests a verified commit of sources and outputs. Use `pnpm exec ofgui publish ./MyProject --json` for a separate publication of saved sources. A root `openfairygui.json` requires a trusted host; it never enables publishing by itself.

The CLI authorizes only the selected project. Private storage defaults to `.openfairygui-author` under the user's home directory. The trusted launch environment may set `OPENFAIRYGUI_AUTHOR_STORE` to a separate absolute path. Results give IDs, not copy paths. See [contracts](./contracts.md) for authorization, SDK and optional MCP integration.

## TypeScript SDKs

The extracted directory already has matching Backend, Core and Functions packages. Run examples there to avoid resolving other packages in your host project.

For stateful editing, open an existing project with `createNodeBackendRuntime` and use UAM transactions to preview, apply, and save. The [editing example](./examples.md) includes error handling and rereading; see [Packages and Tools](./packages.md) for browser-host entrypoints.

For document inspection alone, use the lower-level Node I/O API:

```ts
import { NodeIO } from '@openfairygui/core/node';
import { inspect } from '@openfairygui/functions';

const document = await new NodeIO().readProject('./MyProject/MyProject.fairy');
const report = inspect(document);
console.log(report.projectType, report.totals.packages);
```

`Document` is a mutable low-level API; public editing uses UAM transactions. See [Diagnostics and Recovery](./diagnostics.md) for failure handling and the [documentation index](../README.md) for architecture and protocols.

<!-- product-facts:start -->
Package: `0.8.0-preview.1` · Backend contract: `4.0.0` · Capability schema: `16`

Operations: 42 · Backend methods: 18 · CLI commands: 18 · Diagnostic codes: 107
<!-- product-facts:end -->
