# Publish Plugins

This document defines the publish plugin contract currently supported by the OpenFairyGUI Node.js publishing pipeline. These plugins apply only to OpenFairyGUI automation and are not FairyGUI Editor plugins.

## Host boundary

Node's separate `preflightPublish` check neither discovers nor loads plugins. The host supplies the complete inventory for the confined environment (name, publisher, approval and dependency names). It must match the transitive closure required by the policy. Missing, extra, duplicate, wrong-protocol and unapproved entries block the plan. The host must also attest to confinement of global plugins and delayed writes. Inventory is not evidence of loading or successful generation.

The confined `runPublisher` entry never discovers plugins; the copy has no `plugins/` directory. The host pins module identities and dependencies inside confinement. It supplies preloaded hooks only for directly required native plugins. The runner passes them to `publishNode` in policy order, or passes `[]`. Start hooks cannot rewrite the selection, outputs or candidate model. Hook failures abort the run. Each required plugin must have an executable hook. A `genCode`-only plugin blocks native dispatch if global `allowGenCode` is `false`. The native adapter checks the deadline before and after each hook and before promoting staged resources. Official dispatch accepts no Node hooks. The host must confine the project, user and global plugins actually visible to the editor. Do not run if loading or subsequent writes cannot be constrained.

For acceptance, the host supplies `PublisherLease.inspection` when starting the job. Official or custom plugin profiles producing code also need an independent `expectedCode(candidate, plan)`. Before launch, derive complete UTF-8 text and declarations, component URLs and typed members, Binder registration statements per URL and shared enum entries solely from candidate sources and approved rules. One class file maps to one component; block unproven mappings. Acceptance checks the actual code, normalizing only CRLF/LF. Commented-out markers cannot replace code. Built-in generation without plugins uses the source model and target templates with separate API checks. Resource-only jobs need no code contract.

Verified built-in generation checks final C# or TypeScript class, field and type names before editing or dispatch. Use plain ASCII identifiers, not language keywords, fixed template members such as `URL`, or names shadowing generated accessors. Unity also checks every segment of the generated namespace. Invalid names block with `codegen_identifier`. These checks do not compile user code or impose built-in syntax on custom contracts.

Official mode additionally requires a host-supplied, version-verified `parseOfficialLog(bytes)` to parse the complete raw log, not return a success flag. Reject unknown diagnostics. Acceptance requires loading records for all plugins and dependencies before the first package, and exactly one start followed by one end per package. Errors, unknown events and duplicates block acceptance. Only known NullGfxDevice shader events at startup are distinguished. These structured events are not a description of the official log syntax. The repository supplies no default official parser or project plugin implementation.

The authorized smoke harness preserves the original live `authorized()` guard and receiver. The unknown-package trial requires exit 1, no output files and a trusted `{type: "error", reason: "unknown-package"}` event derived from the bound log. The missing-template trial needs a required class or Binder contract discrepancy (`code_contract:<role>:<path>` in addition to `code_contract`); a shared-only mismatch does not qualify. These are offline checks on evidence, not a successful official trial.

Only the Node.js adapter, `publishNode()` from `@openfairygui/functions/node`, automatically discovers and loads publish plugins from a project's `plugins/` directory.

- The low-level `publish()` kernel does not access the Node.js filesystem. It runs only the hooks supplied through `PublishOptions.plugins`.
- `publishBrowser()` does not inject plugins, so browser-safe publishing never loads Node.js plugins.
- `genCode` remains a general post-publish capability. The Node.js adapter enables it by default, while the browser adapter disables it by default.

CLI `ofgui publish project.fairy --no-plugins` disables project plugin discovery and execution; the Node SDK uses `publishNode({ plugins: [] })`. Plugins execute JavaScript with the current process privileges, including side effects during module loading; enable them only for trusted projects. Any unknown `--packages` name fails before workflow hooks run, although default plugin module loading still precedes package-name validation.

With `-o`, the Node adapter stages and commits that output directory. Without `-o`, configured output locations are written without a cross-directory atomicity guarantee. Code generation and plugin writes outside the output directory are also outside rollback coverage.

## Plugin directory

By default, `publishNode()` loads publish plugins from the `plugins/` directory at the project root:

```text
MyProject/
  MyProject.fairy
  assets/
  plugins/
    my-openfairygui-plugin/
      package.json
      index.mjs
```

After reading a project, `publishNode()` first looks for this directory relative to the project root stored by the document. If the document has no project root but `assetsPath` identifies one, that location is used. If neither location is available, no plugins are loaded and publishing continues.

## Manifest

Each OpenFairyGUI publish plugin must live in its own subdirectory and provide a `package.json` manifest:

```json
{
  "name": "my-openfairygui-plugin",
  "main": "index.mjs",
  "required": true
}
```

Current rules:

| Field | Rule |
|---|---|
| `name` | Required; used for logging and plugin identity. |
| `main` | Required; must resolve inside the plugin's own directory. |
| `required` | Optional; when `true`, overrides `failureMode` and aborts publishing on load or execution failure. |
| `failureMode` | Optional, `abort` (default) or `warn`; use `warn` only for an optional plugin that may fail without invalidating the publish. |

A non-OpenFairyGUI plugin directory without `main` is skipped, allowing FairyGUI Editor plugins to coexist. Once `main` is declared, an escaping entrypoint or load/execution failure aborts publishing by default. Only `failureMode: "warn"` records a warning and continues.

## Plugin API

A plugin may use a default object export:

```js
export default {
  async genCode(doc, settings, options) {
    // custom code generation
  },
};
```

It may also use a named export:

```js
export async function genCode(doc, settings, options) {
  // custom code generation
}
```

Supported hooks:

| Hook | Signature | Description |
|---|---|---|
| `onPublishStart` | `(doc, options)` | Runs before the main publish pipeline starts. |
| `genCode` | `(doc, settings, options)` | Runs during code generation. |
| `onPublishEnd` | `(doc, options)` | Runs before the main publish pipeline ends. |

`genCode` arguments:

| Argument | Description |
|---|---|
| `doc` | The current `Document`. |
| `settings` | Resolved code-generation settings with defaults applied. |
| `options` | Code-generation context supplied for this publish, including `fs`, `packages`, `basePath`, and `plugins`. |

## Lifecycle and fallback behavior

Current execution order:

```text
onPublishStart -> built-in publish preflight -> atlas / binary publish -> genCode -> onPublishEnd
```

`onPublishStart` receives the host's writable filesystem and runs before the built-in OpenFairyGUI publish preflight so that changes it makes to the `Document` participate in the current publish. The standard Node adapter maps an explicit `output` to a sibling staging directory, but plugin side effects written through `basePath`, code-generation paths, or any other location outside that output are not rolled back automatically. A plugin that requires zero side effects on failure must write only below `options.output` or provide its own temporary-directory and commit step.

Code-generation behavior:

| Scenario | Behavior |
|---|---|
| No plugin provides `genCode` | Use the built-in OpenFairyGUI code generator. |
| At least one `genCode` plugin succeeds | Treat code generation as plugin-owned and skip the built-in generator. |
| A `genCode` plugin fails | Abort publishing by default; with `failureMode: "warn"`, record a warning and continue. |
| Every `failureMode: "warn"` `genCode` plugin fails | Fall back to the built-in generator. |
| A publish hook fails | Abort publishing by default; with `failureMode: "warn"`, record a warning and continue. |

## Relationship to FairyGUI Editor plugins

OpenFairyGUI publish plugins and FairyGUI Editor plugins use different protocols and are not directly interchangeable.

Both plugin types may coexist in the same `plugins/` directory:

- OpenFairyGUI loads only plugins matching the manifest and API contract in this document.
- FairyGUI Editor loads plugins according to its own plugin rules.
- Directories that do not match the OpenFairyGUI publish plugin contract are skipped and must not affect automated publishing.

When one feature must support both FairyGUI Editor and OpenFairyGUI automation, provide separate plugin entrypoints or adapters. They may share internal business logic, but each plugin entrypoint, lifecycle, and API contract must be implemented independently.

## Current limitations

- Plugin loading requires Node.js.
- Plugins are not part of browser-safe authoring sessions.
- The plugin API follows the current implementation and does not promise compatibility with the FairyGUI Editor plugin API.
