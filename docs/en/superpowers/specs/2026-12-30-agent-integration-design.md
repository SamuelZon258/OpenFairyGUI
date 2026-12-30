# Pi, Antigravity CLI and Cursor integration design

## Purpose and boundaries

Developers using the GitHub preview should be able to install the OpenFairyGUI Skill once and connect a local stdio server in Pi, Antigravity CLI (`agy`), Cursor IDE and Agent CLI. Verify versions and tools before accessing an authorized FairyGUI project. Document both project and user scope in Chinese and English. Installing the Skill does not install executables, grant access to additional directories or authorize writes.

## Approaches

- Manual copying alone is simple but makes discovery and updates harder. Keep it for offline use.
- **Use a standard Skill directory and the Skills CLI.** Maintain only `packages/backend/docs/skills/openfairygui/`. Generate the root `skills/openfairygui/` distribution and detect drift with the existing contract generator. Clients can share `.agents/skills/openfairygui/` but register MCP separately.
- Do not build an installer that rewrites personal configuration. Keep personal hooks, machine paths, credentials and workspace policies out of public packages.

## Experience and acceptance

Direct readers to the release asset for `headless/v0.8.0-preview.1`, distinguishing this fork from upstream npm. Leave the ZIP's navigation Skill untouched. The independently installed guide must consult the actual installed capabilities. Do not change historical assets or versions. Cover Windows and POSIX paths, merging configuration, reloads, read-only checks and troubleshooting. Use a reproducible example to show discovery, exact targeting, preflight, authorized execution, validation and rereading. Point to creation, controllers, relations and transitions when relevant. Hand-editing XML is not a fallback for tool failures.

Verify against a baseline with and without the Skill. Check generated contracts, installed consumers, bilingual docs and the repository suite. Distinguish documentation checks, real MCP calls and actual client loading. Merge only verified commits, retain the working branch, and create no tag, Release or npm publication.
