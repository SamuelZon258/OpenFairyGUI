import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Logger, Verbosity, type Document, type FileSystem } from '@openfairygui/core';
import { ProjectReader } from '@openfairygui/core/project-io';
import { liftDocumentToUamProject, type UamProject } from '@openfairygui/core/uam';
import { resolveCodeGenerationSettings } from '../../codegen-settings.js';
import type { LoadedPlugin, Plugin } from '../../plugins/types.js';
import { codeContract, type CodeContract } from '../../publish/code-contract.js';
import { planPublish, type PublishPlan } from '../../publish/impact.js';
import { onPackageWritten } from '../../publish/options.js';
import { isPublishPath, isPublishSegment, type PublishProfile } from '../../publish/profile.js';
import { type OfficialPublisher, runOfficial } from './official.js';
import type { OutputInspection } from './inspect-output.js';
import { beforePromotion, publishNode } from './publish.js';

export interface PublishSandbox {
	projectPath: string;
	resourceRoot: string;
	codeRoot: string;
	logPath: string;
	digest: string;
}

export interface PublisherHost {
	/** Additional live workflow authority. Does not replace lease verification or grant execution. */
	authorized?(): boolean;
	/** Acquire a fresh exclusive, already confined job. Never construct grants from the request. */
	acquire(): Promise<PublisherLease>;
}

/** Trusted host capabilities, not serializable preflight results. */
export interface PublisherLease {
	sandbox: PublishSandbox;
	baseline: string;
	/** Pinned publisher and plugin builds. Required for formal commit, not execution alone. */
	toolchainId?: string;
	profile: PublishProfile;
	changed: string[];
	packages: string[];
	allowFull: boolean;
	plugins: Array<{
		name: string;
		publisher: PublishProfile['publisher'];
		allowed: boolean;
		dependencies: string[];
		/** Only top-level native plugins receive preloaded hooks. */
		hooks?: Plugin;
	}>;
	official?: OfficialPublisher;
	/** Optional for execution-only callers. Required to inspect this job after release. */
	inspection?: OutputInspection;
	timeoutMs: number;
	/** Recheck authorization, confinement (including this Node process), inventory and hard deadline. */
	verify(): Promise<boolean>;
	/** Stop this job on cancellation and prove all writers, descendants and delayed work are quiescent. */
	drain(cancel: boolean): Promise<boolean>;
	/** Retain isolation through inspection; quarantine on uncertain termination. */
	release(): Promise<void>;
}

/** Execution evidence only. Missing events or outputs are not success evidence. */
export interface PublishRun {
	publisher: PublishProfile['publisher'];
	digest: string;
	exitCode: number;
	timedOut: boolean;
	files: Array<{ root: 'resource' | 'code'; path: string; digest: string }>;
	events: Array<{ package: string; type: 'binary-written' }>;
	/** Private host record for independent official log inspection. */
	log?: { path: string; digest: string };
}

function requireGrant(condition: unknown, reason: string): asserts condition {
	if (!condition) throw new Error(`runPublisher: ${reason}`);
}

export function hash(data: string | Uint8Array) {
	return createHash('sha256').update(data).digest('hex');
}

function absolute(file: string) {
	requireGrant(path.isAbsolute(file) && file === path.resolve(file), 'noncanonical path');
	const { root } = path.parse(file);
	requireGrant(process.platform !== 'win32' || /^[a-z]:\\$/i.test(root), 'local volume required');
	requireGrant(file.slice(root.length).split(path.sep).every(isPublishSegment), 'unsafe path');
}

async function checkAncestors(directory: string) {
	absolute(directory);
	const { root } = path.parse(directory);
	let current = root;
	for (const segment of directory.slice(root.length).split(path.sep)) {
		current = path.join(current, segment);
		requireGrant((await fs.lstat(current)).isDirectory(), 'linked or missing ancestor');
	}
	requireGrant((await fs.realpath(directory)) === directory, 'aliased path');
}

async function fileDigest(file: string) {
	const stat = await fs.lstat(file, { bigint: true });
	requireGrant(stat.isFile() && stat.nlink === 1n, 'not a private regular file');
	const handle = await fs.open(file, 'r');
	try {
		const actual = await handle.stat({ bigint: true });
		requireGrant(
			actual.dev === stat.dev && actual.ino === stat.ino && actual.nlink === 1n,
			'file identity changed',
		);
		return hash(await handle.readFile());
	} finally {
		await handle.close();
	}
}

function layout(sandbox: PublishSandbox) {
	const { projectPath, resourceRoot, codeRoot, logPath } = sandbox;
	for (const file of [projectPath, resourceRoot, codeRoot, logPath]) absolute(file);
	const project = path.dirname(projectPath);
	const workspace = path.dirname(project);
	requireGrant(
		projectPath.endsWith('.fairy') &&
			path.dirname(logPath) === workspace &&
			logPath.toLowerCase() !== project.toLowerCase(),
		'expected separate project and log',
	);
	const roots = { resource: resourceRoot, code: codeRoot };
	for (const output of Object.values(roots)) {
		const relative = path.relative(project, output).split(path.sep).join('/');
		requireGrant(
			isPublishPath(relative) &&
				path.join(project, relative) === output &&
				!/^(?:assets(?:_[^/]*)?|settings|plugins|[^/]+\.fairy|openfairygui\.json)(?:\/|$)/i.test(relative),
			'invalid output root',
		);
	}
	const [a, b] = Object.values(roots).map((dir) => dir.toLowerCase() + path.sep);
	requireGrant(!a.startsWith(b) && !b.startsWith(a), 'overlapping outputs');
	return { project, workspace, roots };
}

/** Mirror the P2 Draft inventory framing, excluding only the separately granted empty output trees. */
export async function inventory(sandbox: PublishSandbox, baseline: string, completed?: PublishPlan) {
	const { project, workspace, roots } = layout(sandbox);
	await checkAncestors(project);
	let log: PublishRun['log'];
	for (const name of await fs.readdir(workspace)) {
		const file = path.join(workspace, name);
		if (file === project) continue;
		requireGrant(
			completed?.profile.publisher === 'official' && file === sandbox.logPath,
			'unexpected workspace entry',
		);
		log = { path: file, digest: await fileDigest(file) };
	}
	const sources = new Map<string, string>();
	const files: PublishRun['files'] = [];
	const seen = new Set<string>();
	const remaining = new Set(Object.values(roots));
	async function walk(dir: string, root?: 'code' | 'resource') {
		const names = (await fs.readdir(dir)).sort();
		if (root && !completed) requireGrant(!names.length, 'output must be empty');
		for (const name of names) {
			const file = path.join(dir, name);
			requireGrant(isPublishSegment(name) && !seen.has(file.toLowerCase()), 'unsafe or colliding name');
			seen.add(file.toLowerCase());
			const stat = await fs.lstat(file);
			if (!root && Object.values(roots).some((output) => output === file || output.startsWith(file + path.sep))) {
				requireGrant(stat.isDirectory(), 'invalid output ancestor');
				remaining.delete(file);
				await walk(file, file === roots.code ? 'code' : file === roots.resource ? 'resource' : undefined);
				continue;
			}
			const relative = path
				.relative(root ? roots[root] : project, file)
				.split(path.sep)
				.join('/');
			if (root) {
				requireGrant(
					completed?.outputs.some(
						(output) =>
							output.root === root &&
							(stat.isDirectory() ? output.path.startsWith(relative + '/') : output.path === relative),
					),
					'undeclared output',
				);
				if (!stat.isDirectory()) files.push({ root, path: relative, digest: await fileDigest(file) });
			} else {
				const first = relative.split('/')[0];
				requireGrant(
					file === sandbox.projectPath
						? stat.isFile()
						: (first === 'settings' || /^assets(?:_.+)?$/.test(first)) &&
								(dir !== project || stat.isDirectory()),
					'unexpected candidate entry',
				);
				sources.set(relative, stat.isDirectory() ? 'directory' : await fileDigest(file));
			}
			if (stat.isDirectory()) await walk(file, root);
		}
	}
	await walk(project);
	requireGrant(!remaining.size && sources.has(path.basename(sandbox.projectPath)), 'missing sandbox paths');
	requireGrant(
		hash(JSON.stringify({ baseline, files: [...sources] })) === sandbox.digest,
		'candidate digest mismatch',
	);
	return { sources, files, log };
}

// Reader paths can originate in XML. Only open members of the checked source inventory.
export function reader(project: string, sources: Map<string, string>) {
	const relative = (file: string) => path.relative(project, file).split(path.sep).join('/');
	function checked(file: string) {
		requireGrant(file === project || sources.has(relative(file)), 'outside candidate inventory');
		return file;
	}
	async function readOnly(): Promise<never> {
		throw new Error('Read-only candidate.');
	}
	const system: FileSystem = {
		join: path.join,
		dirname: path.dirname,
		mkdir: readOnly,
		writeFile: readOnly,
		writeFileRaw: readOnly,
		readFile: (file) => fs.readFile(checked(file), 'utf8'),
		readFileRaw: (file) => fs.readFile(checked(file)),
		async exists(file) {
			const name = relative(file);
			if (sources.has(name)) return true;
			// A case-insensitive lookup may find a saved setting or package that an exact
			// inventory lookup misses. Never let the reader silently substitute defaults.
			requireGrant(isPublishPath(name), 'outside candidate inventory');
			try {
				await fs.lstat(path.join(project, name));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
				throw error;
			}
			throw new Error('Noncanonical candidate path.');
		},
		readdir: async (dir) =>
			(await fs.readdir(checked(dir))).filter(
				(name) => sources.get(relative(path.join(dir, name))) === 'directory',
			),
	};
	return new ProjectReader(system);
}

function checkSettings(project: UamProject, sandbox: PublishSandbox, plan: PublishPlan) {
	const { roots, project: base } = layout(sandbox);
	function configured(value: string | undefined, root: 'code' | 'resource') {
		if (value === undefined || value === '') return;
		requireGrant(isPublishPath(value) && path.join(base, value) === roots[root], 'ungranted configured path');
	}
	const settings = project.settings.publish;
	const prefix = settings?.codeGeneration?.classNamePrefix;
	requireGrant(!prefix || isPublishSegment(prefix + 'Component'), 'unsafe generated class prefix');
	configured(settings?.path, 'resource');
	configured(settings?.branchPath, 'resource');
	configured(settings?.codeGeneration?.codePath, 'code');
	for (const pkg of project.packages) {
		configured(pkg.publish?.path, 'resource');
		configured(pkg.publish?.branchPath, 'resource');
		configured(pkg.publish?.codePath, 'code');
		if (plan.publishPackages.includes(pkg.name)) {
			if (plan.profile.publisher === 'official')
				requireGrant(pkg.publish?.path || settings?.path, 'missing official output path');
			if (pkg.publish?.genCode && settings?.codeGeneration?.allowGenCode !== false)
				requireGrant(pkg.publish.codePath || settings?.codeGeneration?.codePath, 'missing code path');
		}
		for (const item of pkg.resources) {
			const file =
				item.kind === 'component' ? item.name : item.fileName || ('file' in item && item.file) || item.name;
			requireGrant(
				(!item.branch || isPublishSegment(item.branch)) &&
					isPublishSegment(file) &&
					isPublishSegment(item.name) &&
					item.path.startsWith('/') &&
					item.path.endsWith('/') &&
					isPublishPath(pkg.name + item.path + file),
				'unsafe resource path',
			);
		}
	}
}

function verifiedHooks(
	lease: PublisherLease,
	profile: PublishProfile,
	allowGenCode: boolean,
	checkDeadline: () => void,
) {
	const plugins = new Map(lease.plugins.map((plugin) => [plugin.name, plugin]));
	const required = new Set(profile.requiredPlugins);
	const hooks: LoadedPlugin[] = [];
	for (const name of required) {
		const entry = plugins.get(name);
		requireGrant(
			entry?.allowed === true && entry.publisher === profile.publisher && Array.isArray(entry.dependencies),
			'unapproved plugin or dependency',
		);
		for (const dependency of entry.dependencies) required.add(dependency);
		if (profile.publisher === 'native' && profile.requiredPlugins.includes(name)) {
			const { onPublishStart, onPublishEnd, genCode } = entry.hooks ?? {};
			const bound: Plugin = {};
			if (allowGenCode && typeof genCode === 'function')
				bound.genCode = async (...args) => {
					checkDeadline();
					await genCode(...args);
					checkDeadline();
				};
			if (typeof onPublishEnd === 'function')
				bound.onPublishEnd = async (...args) => {
					checkDeadline();
					await onPublishEnd(...args);
					checkDeadline();
				};
			if (typeof onPublishStart === 'function')
				bound.onPublishStart = async (document, options) => {
					// Low-level start hooks can rewrite the publish request. An authorized run cannot.
					const before = liftDocumentToUamProject(document);
					const dir = document.getProjectDir();
					Object.freeze(options.packages);
					Object.freeze(options.atlas);
					Object.freeze(options.fs);
					checkDeadline();
					await onPublishStart(document, Object.freeze(options));
					checkDeadline();
					requireGrant(
						document.getProjectDir() === dir &&
							isDeepStrictEqual(before, liftDocumentToUamProject(document)),
						'plugin changed candidate',
					);
				};
			requireGrant(bound.onPublishStart || bound.onPublishEnd || bound.genCode, 'missing executable native hook');
			hooks.push(Object.freeze({ name, plugin: Object.freeze(bound), failureMode: 'abort' }));
		} else requireGrant(!entry.hooks, 'unexpected native hooks');
	}
	requireGrant(required.size === lease.plugins.length, 'unexpected plugin inventory');
	Object.freeze(hooks);
	return hooks;
}

async function native(
	document: Document,
	plan: PublishPlan,
	sandbox: PublishSandbox,
	plugins: LoadedPlugin[],
	events: PublishRun['events'],
	checkDeadline: () => void,
) {
	const options = {
		document,
		output: sandbox.resourceRoot,
		packages: [...plan.publishPackages],
		branch: plan.profile.branch,
		plugins,
		[beforePromotion]: checkDeadline,
		[onPackageWritten](name: string) {
			checkDeadline();
			events.push({ package: name, type: 'binary-written' });
		},
	};
	await publishNode(options);
	return 0;
}

async function execute(lease: PublisherLease, start: (checkDeadline: () => void) => Promise<number>) {
	// The host must also enforce a hard deadline even when the Node event loop is blocked.
	const expires = performance.now() + lease.timeoutMs;
	let timer: NodeJS.Timeout;
	let expired = false;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			expired = true;
			reject(new Error('runPublisher: publisher timed out'));
		}, lease.timeoutMs);
	});
	const checkDeadline = () => requireGrant(!expired && performance.now() < expires, 'publisher timed out');
	const running = Promise.resolve().then(() => start(checkDeadline));
	let failed = true;
	try {
		const code = await Promise.race([running, deadline]);
		checkDeadline();
		failed = false;
		return code;
	} finally {
		clearTimeout(timer!);
		// A timer is not termination. Cancel just this lease, then join the in-flight task before release.
		requireGrant((await lease.drain(failed)) === true, 'publisher termination unconfirmed');
		if (expired) await running.catch(() => undefined);
		if (!failed) checkDeadline();
	}
}

function grants(lease: PublisherLease) {
	const { sandbox, baseline, profile, changed, packages, allowFull, plugins, official } = lease;
	return {
		sandbox,
		baseline,
		profile,
		changed,
		packages,
		allowFull,
		toolchainId: lease.toolchainId,
		timeoutMs: lease.timeoutMs,
		plugins: plugins.map(({ name, publisher, allowed, dependencies }) => ({
			name,
			publisher,
			allowed,
			dependencies,
		})),
		official: official && {
			executable: official.executable,
			version: official.version,
			licensed: official.licensed,
		},
	};
}

export interface RunInspection {
	snapshot: ReturnType<typeof grants>;
	plan: PublishPlan;
	acquire: OutputInspection['acquire'];
	parseOfficialLog?: OutputInspection['parseOfficialLog'];
	expectedCode: CodeContract[];
	matches(plan: PublishPlan, run?: PublishRun): boolean;
}

function prepareInspection(lease: PublisherLease, plan: PublishPlan) {
	const host = lease.inspection;
	if (host === undefined) return;
	const snapshot = structuredClone(grants(lease));
	requireGrant(
		typeof host.acquire === 'function' &&
			(plan.profile.publisher !== 'official' || typeof host.parseOfficialLog === 'function'),
		'missing inspection capability',
	);
	const { acquire, parseOfficialLog, expectedCode } = host;
	const launcher = lease.official?.spawn;
	const hooks = lease.plugins.map(({ hooks }) => [hooks?.onPublishStart, hooks?.genCode, hooks?.onPublishEnd]);
	const current = () =>
		lease.inspection === host &&
		host.acquire === acquire &&
		host.parseOfficialLog === parseOfficialLog &&
		host.expectedCode === expectedCode &&
		lease.official?.spawn === launcher &&
		hooks.every(([start, generate, end], index) => {
			const plugin = lease.plugins[index]?.hooks;
			return plugin?.onPublishStart === start && plugin?.genCode === generate && plugin?.onPublishEnd === end;
		}) &&
		isDeepStrictEqual(snapshot, grants(lease));
	return {
		check() {
			requireGrant(current(), 'inspection grant changed');
		},
		derive: expectedCode?.bind(host),
		bind(run: PublishRun, code: CodeContract[]) {
			const original = structuredClone(run);
			inspections.set(run, {
				snapshot,
				plan,
				acquire: acquire.bind(host),
				parseOfficialLog: parseOfficialLog?.bind(host),
				expectedCode: code,
				matches: (requested, execution) =>
					(execution === undefined || execution === run) &&
					isDeepStrictEqual(run, original) &&
					isDeepStrictEqual(requested, plan) &&
					current(),
			});
		},
	};
}

const inspections = new WeakMap<PublishRun, RunInspection>();

export function takeInspection(run: PublishRun) {
	const binding = inspections.get(run);
	inspections.delete(run);
	return binding;
}

const used = new WeakSet<PublisherLease>();

/** Dispatch only under a fresh host lease; this does not verify or commit the resulting files. */
export async function runPublisher(
	plan: PublishPlan,
	sandbox: PublishSandbox,
	host: PublisherHost,
): Promise<PublishRun> {
	plan = structuredClone(plan);
	sandbox = structuredClone(sandbox);
	requireGrant(
		(plan.scope === 'full' || plan.scope === 'selection') && plan.publishPackages.length && !plan.blockers.length,
		'non-executable plan',
	);
	requireGrant(typeof host?.acquire === 'function', 'trusted isolation host required');
	const { authorized } = host;
	const checkAuthority = () =>
		requireGrant(
			host.authorized === authorized && (authorized === undefined || authorized.call(host) === true),
			'workflow authorization unavailable',
		);
	checkAuthority();
	const lease = await host.acquire();
	requireGrant(lease && !used.has(lease) && typeof lease.release === 'function', 'fresh isolation lease required');
	used.add(lease);
	try {
		const inspection = prepareInspection(lease, plan);
		requireGrant(
			typeof lease.verify === 'function' &&
				typeof lease.drain === 'function' &&
				isDeepStrictEqual(lease.sandbox, sandbox) &&
				/^[a-f0-9]{64}$/.test(lease.baseline),
			'missing containment or candidate grant',
		);
		requireGrant((await lease.verify()) === true, 'isolation or authorization unavailable');
		checkAuthority();
		const { project, workspace } = layout(sandbox);
		const { sources } = await inventory(sandbox, lease.baseline);
		const read = await reader(project, sources).readDetailed(sandbox.projectPath, { hydrateResourceBytes: true });
		const target = read.projectTypeName === 'Layabox' ? 'LayaBox' : read.projectTypeName;
		requireGrant(
			read.document &&
				read.complete &&
				!read.diagnostics.some((d) => d.severity === 'error') &&
				target === plan.profile.target,
			'invalid candidate',
		);
		const document = read.document;
		// Verified jobs return structured evidence. The default logger would leak private paths onto MCP stdout.
		if (inspection && plan.profile.publisher === 'native') document.setLogger(new Logger(Verbosity.SILENT));
		const candidate = liftDocumentToUamProject(document);
		checkSettings(candidate, sandbox, plan);
		const publisher = plan.profile.publisher;
		requireGrant((await lease.verify()) === true, 'isolation or authorization unavailable');
		checkAuthority();
		await inventory(sandbox, lease.baseline);
		requireGrant(
			isDeepStrictEqual(lease.sandbox, sandbox) &&
				isDeepStrictEqual(planPublish(candidate, lease.changed, lease.profile), plan),
			'candidate plan or scope mismatch',
		);
		requireGrant(
			Array.isArray(lease.packages) &&
				plan.publishPackages.every((name) => lease.packages.includes(name)) &&
				(plan.scope !== 'full' || lease.allowFull === true),
			'package grant required',
		);
		requireGrant(
			Number.isInteger(lease.timeoutMs) && lease.timeoutMs > 0 && lease.timeoutMs <= 2147483647,
			'bounded deadline required',
		);
		let official: OfficialPublisher | undefined;
		if (publisher === 'official') {
			const editor = lease.official;
			requireGrant(
				process.platform === 'win32' &&
					editor?.licensed === true &&
					editor.version === '6.1.4' &&
					/\.exe$/i.test(editor.executable) &&
					typeof editor.spawn === 'function',
				'verified official installation and license required',
			);
			// Never reread a mutable command or launcher after checking its path.
			official = {
				executable: editor.executable,
				version: editor.version,
				licensed: editor.licensed,
				spawn: editor.spawn.bind(editor),
			};
			absolute(official.executable);
			requireGrant(
				!official.executable.toLowerCase().startsWith(workspace.toLowerCase() + path.sep),
				'executable inside sandbox',
			);
			await checkAncestors(path.dirname(official.executable));
			const stat = await fs.lstat(official.executable);
			requireGrant(stat.isFile() && stat.nlink === 1, 'invalid official executable');
		}
		// Derive the independent contract before dispatch, while both output roots are empty.
		inspection?.check();
		const expectedCode = inspection ? codeContract(document, candidate, plan, inspection.derive) : [];
		if (inspection?.derive) {
			inspection.check();
			await inventory(sandbox, lease.baseline);
		}
		const events: PublishRun['events'] = [];
		const exitCode = await execute(lease, (deadline) => {
			const checkDeadline = () => {
				deadline();
				checkAuthority();
			};
			inspection?.check();
			const hooks = verifiedHooks(
				lease,
				plan.profile,
				resolveCodeGenerationSettings(document).allowGenCode,
				checkDeadline,
			);
			checkDeadline();
			return publisher === 'official'
				? runOfficial(plan, sandbox, official!)
				: native(document, plan, sandbox, hooks, events, checkDeadline);
		});
		const { files, log } = await inventory(sandbox, lease.baseline, plan);
		const run = {
			publisher,
			digest: sandbox.digest,
			exitCode,
			timedOut: false,
			files,
			events,
			...(log && { log }),
		};
		inspection?.bind(run, expectedCode);
		return run;
	} finally {
		await lease.release();
	}
}
