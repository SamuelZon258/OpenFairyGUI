import fs from 'node:fs/promises';
import path from 'node:path';
import { ProjectType } from '@openfairygui/core';
import { ProjectReader } from '@openfairygui/core/project-io';
import { liftDocumentToUamProject, type UamProject } from '@openfairygui/core/uam';
import {
	isPublishPath,
	parsePublishProfile,
	planPublish,
	type Blocker,
	type PublishPlan,
	type PublishProfile,
} from '@openfairygui/functions';
import { assertProjectPathContained, normalizeComparablePath } from '../path-policy.js';
import type { BackendFileSystem } from '../runtime.js';
import { statIfPresent } from './authoring-storage.js';
import { createProjectReaderFileSystem } from './runtime-service.js';

/** Trusted host grants and probe results. Not project settings or model input. */
export interface PublishPreflightHost {
	permissionId: string;
	projectRoot: string;
	projectPath: string;
	profilePath: string;
	publisher: PublishProfile['publisher'];
	target: string;
	branch: string;
	packages: string[];
	allowFull: boolean;
	outputRoots: { resource: string; code?: string };
	isolation: { project: boolean; outputs: boolean; globalPlugins: boolean; delayedWrites: boolean };
	/** Complete selected execution inventory, including transitive modules. */
	plugins: { name: string; publisher: PublishProfile['publisher']; allowed: boolean; dependencies: string[] }[];
	official?: { executable: string; version: string; licensed: boolean };
}

export interface PublishPreflight {
	plan?: PublishPlan;
	blockers: Blocker[];
	fullProposal: string[];
}

type Report = (code: string, target: string, next: string) => void;

/** Check every existing component, including links whose destination is still within the root. */
async function checkPath(file: string, kind: 'file' | 'directory' | 'output') {
	if (!path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('Expected an absolute canonical path.');
	const { root } = path.parse(file);
	let current = root;
	for (const part of file.slice(root.length).split(path.sep)) {
		current = path.join(current, part);
		const stat = await statIfPresent(current);
		if (!stat && kind !== 'file') return;
		const leaf = current === file && kind !== 'directory';
		if (!stat || stat.isSymbolicLink() || (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))
			throw new Error('Unexpected file identity.');
	}
	if (normalizeComparablePath(await fs.realpath(file), true) !== normalizeComparablePath(file, true))
		throw new Error('Unexpected path alias.');
}

export async function checkPublishEnvironment(
	host: PublishPreflightHost,
	profile: PublishProfile | undefined,
	report: Report,
) {
	const publisher = profile?.publisher ?? host.publisher;
	if (!host.permissionId?.trim() || publisher !== host.publisher || (profile && host.target !== profile.target))
		report('publisher_not_allowed', 'publisher', 'Grant the exact project publisher and target.');
	if (profile && profile.branch !== host.branch) report('branch_not_allowed', 'branch', 'Grant the selected branch.');
	for (const key of ['project', 'outputs', 'globalPlugins', 'delayedWrites'] as const)
		if (host.isolation?.[key] !== true)
			report(
				'isolation_required',
				key,
				'Prove isolation of sources, outputs, global plugins and delayed writes.',
			);
	const plugins = host.plugins ?? [];
	const selected = new Set(profile?.requiredPlugins ?? []);
	const byName = new Map(plugins.map((plugin) => [plugin.name, plugin]));
	for (const name of selected) for (const dep of byName.get(name)?.dependencies ?? []) selected.add(dep);
	for (const name of selected)
		if (!byName.has(name)) report('plugin_missing', name, 'Supply every required plugin and dependency.');
	if (!Array.isArray(host.plugins) || byName.size !== plugins.length)
		report('plugin_not_allowed', 'plugins', 'Provide a complete, unique plugin inventory.');
	for (const plugin of plugins) {
		if (plugin.publisher !== publisher || plugin.allowed !== true || !selected.has(plugin.name))
			report('plugin_not_allowed', plugin.name, 'Grant only the selected publisher’s exact plugin closure.');
		for (const dep of plugin.dependencies)
			if (!byName.has(dep)) report('plugin_missing', dep, 'Supply every required plugin and dependency.');
	}
	if (publisher === 'official') {
		const editor = host.official;
		if (editor?.licensed !== true)
			report('license_required', 'official', 'Provide authorized editor license evidence.');
		try {
			if (process.platform !== 'win32' || editor?.version !== '6.1.4' || !/\.exe$/i.test(editor.executable))
				throw new Error('Unsupported editor.');
			await checkPath(editor.executable, 'file');
		} catch {
			report('editor_unavailable', 'official', 'Provide a verified Windows Editor 6.1.4 installation.');
		}
	}
}

async function checkOutputs(
	project: UamProject,
	host: PublishPreflightHost,
	plan: PublishPlan | undefined,
	fileSystem: BackendFileSystem,
	report: Report,
) {
	const invalid = (target: string) =>
		report(
			'path_not_allowed',
			target,
			'Grant separate, link-free project-relative output roots and exact file mappings.',
		);
	const roots = host.outputRoots;
	const granted = new Set<string>();
	for (const key of ['resource', 'code'] as const) {
		const dir = roots?.[key];
		if (!dir && key === 'code') continue;
		try {
			if (!dir) throw new Error('Missing root.');
			const relative = path.relative(host.projectRoot, dir).split(path.sep).join('/');
			if (
				!isPublishPath(relative) ||
				/^(?:assets(?:_[^/]*)?|settings|plugins|[^/]+\.fairy|openfairygui\.json)(?:\/|$)/i.test(relative)
			)
				throw new Error('Source overlap.');
			await checkPath(dir, 'directory');
			await assertProjectPathContained(fileSystem, host.projectRoot, dir);
			const comparable = normalizeComparablePath(dir);
			for (const other of granted)
				if (other === comparable || other.startsWith(comparable + '/') || comparable.startsWith(other + '/'))
					throw new Error('Root overlap.');
			granted.add(comparable);
		} catch {
			invalid(key);
		}
	}
	function configured(value: unknown, key: 'resource' | 'code', target: string) {
		if (value === undefined || value === '') return;
		if (!isPublishPath(value) || path.join(host.projectRoot, value) !== roots?.[key]) invalid(target);
	}
	const settings = project.settings.publish;
	configured(settings?.path, 'resource', 'publish.path');
	configured(settings?.branchPath, 'resource', 'publish.branchPath');
	configured(settings?.codeGeneration?.codePath, 'code', 'publish.codePath');
	for (const pkg of project.packages) {
		configured(pkg.publish?.path, 'resource', pkg.name + '.path');
		configured(pkg.publish?.branchPath, 'resource', pkg.name + '.branchPath');
		configured(pkg.publish?.codePath, 'code', pkg.name + '.codePath');
		if (!plan?.publishPackages.includes(pkg.name)) continue;
		if (host.publisher === 'official' && !(pkg.publish?.path || settings?.path)) invalid(pkg.name + '.path');
		if (
			pkg.publish?.genCode &&
			settings?.codeGeneration?.allowGenCode !== false &&
			!(pkg.publish.codePath || settings?.codeGeneration?.codePath)
		)
			invalid(pkg.name + '.codePath');
	}
	for (const output of plan?.outputs ?? []) {
		const dir = roots?.[output.root];
		if (!dir || !granted.has(normalizeComparablePath(dir)) || !isPublishPath(output.path)) {
			invalid(output.role);
			continue;
		}
		try {
			const file = path.join(dir, output.path);
			await checkPath(file, 'output');
			await assertProjectPathContained(fileSystem, dir, file);
		} catch {
			invalid(output.role);
		}
	}
}

/** Only hydrate dependencies identified by the selected package closure. Never accept a path from a blocker. */
async function hydrateBitmapFonts(project: UamProject, plan: PublishPlan, root: string, fileSystem: BackendFileSystem) {
	const required = new Set(
		plan.blockers.filter((issue) => issue.code === 'font_source_required').map((issue) => issue.target),
	);
	if (!required.size) return false;
	for (const pkg of project.packages) {
		if (!plan.publishPackages.includes(pkg.name)) continue;
		for (const font of pkg.resources) {
			if (font.kind !== 'font' || !required.has(`${pkg.id}/${font.id}`)) continue;
			const { branch, fileName, path: folder } = font;
			const assets = branch ? `assets_${branch}` : 'assets';
			const parts = [assets, pkg.name, fileName];
			if (
				!fileName ||
				!/\.fnt$/i.test(fileName) ||
				parts.some((p) => !isPublishPath(p) || p.includes('/')) ||
				!folder.startsWith('/') ||
				!folder.endsWith('/')
			)
				continue;
			const relative = `${pkg.name}${folder}${fileName}`;
			if (!isPublishPath(relative)) continue;
			const file = path.join(root, assets, relative);
			try {
				await checkPath(file, 'file');
				await assertProjectPathContained(fileSystem, root, file);
				const stat = await fs.lstat(file, { bigint: true });
				if (!stat.isFile() || stat.nlink !== 1n) continue;
				const handle = await fs.open(file, 'r');
				try {
					const actual = await handle.stat({ bigint: true });
					if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1n) continue;
					await assertProjectPathContained(fileSystem, root, file);
					font.sourceBytes = new Uint8Array(await handle.readFile());
				} finally {
					await handle.close();
				}
			} catch {
				// Leave the exact source requirement blocked on any failed identity or read check.
				delete font.sourceBytes;
			}
		}
	}
	return true;
}

export function readPolicyData(raw: string) {
	const value = JSON.parse(raw);
	// JSON.parse keeps the last duplicate, including escaped spellings. Count member
	// separators outside strings before and after parsing to reject ambiguous grants.
	const members = (text: string) => text.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g)?.length ?? 0;
	if (members(raw) !== members(JSON.stringify(value))) throw new SyntaxError('Duplicate policy field.');

	return value;
}

/** Read only the explicitly selected source and policy. No session, launch, plugin load, probe or mkdir. */
export async function preflightNodePublish(
	projectPath: string,
	changed: string[],
	host: PublishPreflightHost,
	fileSystem: BackendFileSystem,
	{ projected, exactSelection }: { projected?: UamProject; exactSelection?: boolean } = {},
): Promise<PublishPreflight> {
	const result: PublishPreflight = { blockers: [], fullProposal: [] };
	const report: Report = (code, target, next) => {
		if (!result.blockers.some((b) => b.code === code && b.target === target))
			result.blockers.push({ code, target, next, candidates: [] });
	};
	const root = host.projectRoot;
	let project: UamProject | undefined;
	try {
		if (
			!host.permissionId?.trim() ||
			projectPath !== host.projectPath ||
			path.dirname(projectPath) !== root ||
			!projectPath.endsWith('.fairy')
		)
			throw new Error('Not granted.');
		await checkPath(projectPath, 'file');
		await assertProjectPathContained(fileSystem, root, projectPath);
		await fileSystem.validateProjectRoot?.(root);
		const reader = new ProjectReader(createProjectReaderFileSystem(fileSystem, root));
		const read = await reader.readDetailed(projectPath);
		if (!read.complete || !read.document) throw new Error('Incomplete source.');
		project = liftDocumentToUamProject(read.document);
		const target = read.projectTypeName === 'Layabox' ? 'LayaBox' : read.projectTypeName;
		if (!target || target !== ProjectType[project.projectType])
			report('target_mismatch', 'target', 'Use a recognized saved project type.');
	} catch {
		report('project_not_allowed', 'project', 'Select the exact authorized and completely readable saved project.');
		return result;
	}
	let profile: PublishProfile | undefined;
	try {
		if (host.profilePath !== path.join(root, 'openfairygui.json')) throw new Error('No explicit selection.');
		await checkPath(host.profilePath, 'file');
		await assertProjectPathContained(fileSystem, root, host.profilePath);
		const raw = await fs.readFile(host.profilePath, 'utf8');
		const value = readPolicyData(raw);
		const parsed = parsePublishProfile(value);
		profile = parsed.profile;
		result.blockers.push(...parsed.blockers);
		// A malformed policy grants nothing, but independent decisions should still be visible.
		if (!profile) {
			if (typeof value?.branch === 'string' && value.branch !== host.branch)
				report('branch_not_allowed', 'branch', 'Grant the selected branch.');
			if (Array.isArray(value?.requiredPlugins)) {
				for (const name of value.requiredPlugins)
					if (typeof name === 'string' && !host.plugins?.some((plugin) => plugin.name === name))
						report('plugin_missing', name, 'Supply every required plugin and dependency.');
			}
		}
	} catch (error) {
		report(
			error instanceof SyntaxError ? 'profile_invalid' : 'profile_missing',
			'openfairygui.json',
			'Explicitly select a readable root project profile.',
		);
	}
	await checkPublishEnvironment(host, profile, report);
	if (host.branch !== '' && project.branches.filter((b) => b === host.branch).length !== 1)
		report('branch_ambiguous', 'branch', 'Grant a unique saved branch.');
	function checkScope(plan: PublishPlan) {
		// A saved publication may not expand its fixed selection, even when another check also denies execution.
		if (
			exactSelection &&
			plan.scope === 'selection' &&
			(plan.publishPackages.length !== changed.length ||
				plan.publishPackages.some((name) => !changed.includes(name)))
		)
			report('scope_unknown', 'packages', 'Authorize an exact selection including all required consumers.');
		if (plan.scope === 'full' && host.allowFull !== true)
			report('full_not_allowed', 'packages', 'Grant an explicit full publish.');
		for (const name of plan.publishPackages)
			if (!Array.isArray(host.packages) || !host.packages.includes(name))
				report('package_not_allowed', name, 'Grant all required rebuilds.');
	}
	// Only the internal P2 projection may override the model, never the saved target, settings or grants.
	if (projected) project = structuredClone(projected);
	let plan = profile && planPublish(project, changed, profile);
	if (plan) {
		checkScope(plan);
		if (
			!result.blockers.length &&
			!plan.blockers.some((b) =>
				['package_not_allowed', 'target_mismatch', 'branch_ambiguous', 'branch_unverified'].includes(b.code),
			) &&
			(await hydrateBitmapFonts(project, plan, root, fileSystem))
		) {
			plan = planPublish(project, changed, plan.profile);
			checkScope(plan);
		}
		for (const blocker of plan.blockers) report(blocker.code, blocker.target, blocker.next);
		result.fullProposal = plan.fullProposal;
	}
	await checkOutputs(project, host, plan, fileSystem, report);
	if (!result.blockers.length && plan && plan.scope !== 'unknown') result.plan = plan;
	return result;
}
