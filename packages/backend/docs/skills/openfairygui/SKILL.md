---
name: openfairygui
description: Use when inspecting, creating, editing, previewing or diagnosing FairyGUI projects with OpenFairyGUI MCP, CLI or SDK, including components, controllers, gears, relations and transitions.
---

# OpenFairyGUI

Use the project's installed contract. Installing this Skill grants no access, locks or writes.

## Discover first

Prefer the configured MCP server. Even with tools only, start with these calls in order:

```js
openfairygui_docs_read({id:'index'})
openfairygui_docs_read({id:'workflow'})
```

Use exact `id` values, not resource URIs. Check the server and index versions, `contracts`, `methods/getCapabilities` and the live `tools/list`. Call the mapped `openfairygui_backend_get_capabilities` if available. Read the indexed `methods/<method>` and `operations/<kind>` schemas needed for the task. Never infer a method ID from a tool name. An advertised tool alone is not a Backend contract.

If MCP is unavailable, use the project-local or explicitly host-selected CLI or SDK. Check `ofgui --version`, `ofgui docs ls --json`, `ofgui docs cat workflow`, then `ofgui docs cat methods/queryEntity` or `ofgui docs schema addController`. SDK: `getInstalledDocumentationIndex()` and `readInstalledDocumentation(id)` from `@openfairygui/backend/docs`. Stop on missing support or version mismatch. Never auto-install, silently switch executables, widen roots or fall back to editing XML.

## Choose a route before opening a session

- **Session:** For queries, dry runs or edits, continue below.
- **Host authoring:** Use an unlocked, saved project. Do not open a session. If locked, stop and report the conflict; never discard a dirty session. Only if `openfairygui_host_author` is registered and authorized, read its own schema. Set `request.mode` explicitly: `plan` for a plan only; `preview` for a rendered copy requiring a preview host. Omitting mode can publish. In this release `runAuthoring` is a Node SDK function, not an indexed Backend method. Report what ran and stop. If rendering is requested but unavailable, report the blocker, not a successful preview.

## Find the session target and operations

Use an authorized session; `openSession` locks the project and requires permission. Use `getProjectOutline`, then `queryEntity` for exact IDs, properties and revision. If two panels share a name, show candidates and ask for the package and component IDs. Stop before planning changes if the target or reference example is unclear.

| Task | Look up in the installed index |
|---|---|
| Create or edit | `addComponent`, `attachDisplayNode`, `setComponentProps`, `setDisplayNodeProps` |
| Button states | `addController` / `updateController` for pages; `addGear` / `updateGear` for page bindings |
| Relations | Query the display node; inspect `attachDisplayNode` for new node relations. Do not assume a relation patch exists. |
| Entrance animation | `addTransition` / `updateTransition`; check target and fps. At 30 fps, 0.4 s is 12 frames. |

Controller and transition updates replace full snapshots. Preserve unrelated fields, IDs and order.

## Preflight the session transaction

Look up `methods/preflightTransaction` even with a partial MCP tool list. If the mapping or tool is missing, stop.

For a three-state button and entrance, build one batch from the queried IDs. Call `openfairygui_backend_preflight_transaction` once with the batch and the queried `revision` as `expectedRevision`. Report `baseRevision`, `projectedRevision`, entity/file impact and diagnostics. This checks changes, not playback or persistence. For preview only, stop. Do not apply or save.

With approval, call `applyTransaction` with the same batch and the preview's `baseRevision` as `expectedRevision`, never `projectedRevision`. Validate (`valid` and complete). Only with separate approval, call `saveSession` with the `revision` returned by `applyTransaction` as `expectedRevision`, then reread. On `stale_write`, refresh and replan. Preserve unsaved work; diagnose with `ofgui doctor [project] --json` or indexed `diagnostics/<code>`.
