import fs from 'node:fs/promises';
import path from 'node:path';
import { isPublishPath, parsePublishProfile } from '@openfairygui/functions';
import type { OwnedFile } from '@openfairygui/functions/node';
import { normalizeComparablePath } from '../path-policy.js';
import type { AuthorHost } from '../runtime/authoring.js';
import type { BackendFileSystem } from '../runtime.js';
import { authorize, hash, statIfPresent } from './authoring-storage.js';
import { checkPublishEnvironment, readPolicyData, type PublishPreflightHost } from './publish-preflight.js';

export type RecoveryAction = 'resume' | 'rollback' | 'undo' | 'redo';
export interface CommitHost {
	author: AuthorHost;
	publish: PublishPreflightHost;
	/** Digest selected before editing; change toolchainId on any publisher or plugin build change. */
	profileDigest: string;
	toolchainId: string;
	/** One dedicated private store per project on the target device, retained across restarts. */
	journalRoot: string;
	/** Independently confirmed obsolete destinations only, never glob patterns. */
	obsolete?: Array<Omit<OutputEntry, 'digest'>>;
	/** Reauthorize this exact operation and exclude all writers through release, including during rollback. */
	acquireExclusive(
		id: string,
		action: 'commit' | RecoveryAction,
	): Promise<{ current(): boolean; release(): Promise<void> }>;
}
export interface OutputEntry extends OwnedFile {
	package?: string;
}
export interface Manifest {
	packages: string[];
	shared: boolean;
	files: OutputEntry[];
}
export interface Step {
	target: string;
	before: string | null;
	after: string | null;
}
export interface Transaction {
	sourceOnly?: true;
	id: string;
	grant: string;
	draftId: string;
	baseline: string;
	digest: string;
	packages: string[];
	sources: [string, string][];
	targets: [string, string | null][];
	steps: Step[];
	ownership: Manifest;
}
export interface Reference {
	id: string;
	digest: string;
}
export interface Pending {
	ref: Reference;
	action: 'commit' | 'undo' | 'redo';
	reverting: boolean;
	count: number;
	inFlight: boolean;
}
export interface Journal {
	project: string;
	revision: string;
	done: Reference[];
	undone: Reference[];
	last?: { ref: Reference; action: Pending['action'] | 'rollback' };
	pending?: Pending;
}
export function ensure(condition: unknown, message = 'Unsafe or stale commit.'): asserts condition {
	if (!condition) throw new Error(message);
}
export const uuid = (id: string) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
export const digest = (value: unknown) => hash(JSON.stringify(value));
export const canonical = (name: string) => normalizeComparablePath(name).normalize('NFC');
export function relative(root: string, child: string) {
	const value = path.relative(root, child).split(path.sep).join('/');
	ensure(isPublishPath(value) && path.join(root, value) === child);
	return value;
}
export function disjoint(...paths: string[]) {
	const names = paths.map((p) => canonical(p) + '/');
	for (const [i, name] of names.entries()) ensure(!names.some((other, j) => i !== j && name.startsWith(other)));
}
export async function directory(dir: string) {
	const { root } = path.parse(dir);
	ensure(
		path.isAbsolute(dir) &&
			path.resolve(dir) === dir &&
			dir !== root &&
			(process.platform !== 'win32' || /^[a-z]:\\$/i.test(root)),
	);
	let current = root;
	for (const segment of dir.slice(root.length).split(path.sep)) {
		current = path.join(current, segment);
		ensure((await fs.lstat(current)).isDirectory());
	}
	ensure((await fs.realpath(dir)) === dir);
	return fs.stat(dir, { bigint: true });
}
/** Exact stored spelling even on folding volumes; no links, devices, nested mounts or short-name aliases. */
export async function readEntry(root: string, name: string, dev: bigint): Promise<Buffer | 'directory' | null> {
	ensure(isPublishPath(name));
	let file = root;
	const parts = name.split('/');
	for (const [index, segment] of parts.entries()) {
		const match = (await fs.readdir(file)).filter((item) => canonical(item) === canonical(segment));
		file = path.join(file, segment);
		const stat = await statIfPresent(file);
		if (!stat) {
			ensure(!match.length);
			return null;
		}
		ensure(
			!stat.isSymbolicLink() && match.length === 1 && match[0] === segment && (await fs.realpath(file)) === file,
		);
		const info = await fs.lstat(file, { bigint: true });
		ensure(info.dev === dev);
		if (info.isDirectory()) continue;
		ensure(index === parts.length - 1 && info.isFile() && info.nlink === 1n);
		const handle = await fs.open(file, 'r');
		try {
			const opened = await handle.stat({ bigint: true });
			ensure(opened.dev === dev && opened.ino === info.ino && opened.nlink === 1n);
			return await handle.readFile();
		} finally {
			await handle.close();
		}
	}
	return 'directory';
}
export function fingerprint(entry: Awaited<ReturnType<typeof readEntry>>) {
	return Buffer.isBuffer(entry) ? hash(entry) : entry;
}
export function grants(host: CommitHost) {
	const { author, publish, profileDigest, toolchainId, journalRoot, obsolete } = host;
	// Grant data is reconstructed on restart. Project keys in a fixed order, never sort permission arrays.
	const { outputRoots, isolation, official } = publish;
	const policy: PublishPreflightHost = {
		permissionId: publish.permissionId,
		projectRoot: publish.projectRoot,
		projectPath: publish.projectPath,
		profilePath: publish.profilePath,
		publisher: publish.publisher,
		target: publish.target,
		branch: publish.branch,
		packages: publish.packages,
		allowFull: publish.allowFull,
		outputRoots: { resource: outputRoots.resource, code: outputRoots.code },
		isolation: {
			project: isolation.project,
			outputs: isolation.outputs,
			globalPlugins: isolation.globalPlugins,
			delayedWrites: isolation.delayedWrites,
		},
		plugins: publish.plugins.map(({ name, publisher, allowed, dependencies }) => ({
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
	return digest({
		roots: author.allowedProjectRoots,
		privateRoot: author.privateRoot,
		permissionId: author.permissionId,
		publish: policy,
		profileDigest,
		toolchainId,
		journalRoot,
		obsolete: obsolete?.map(({ root, path, role, package: owner }) => ({ root, path, role, package: owner })),
	});
}
export async function context(host: CommitHost, system: BackendFileSystem, requirePublisher = true) {
	const grant = grants(host);
	const { publish, author, toolchainId, journalRoot } = host;
	const { projectRoot: root, projectPath, profilePath, outputRoots } = publish;
	ensure(toolchainId?.trim() && publish.permissionId?.trim() && profilePath === path.join(root, 'openfairygui.json'));
	const scope = await authorize(system, projectPath, author);
	ensure(scope.root === root && scope.fairyPath === projectPath);
	disjoint(root, journalRoot, scope.privateRoot);
	const project = await directory(root);
	const store = await directory(journalRoot);
	ensure(
		store.dev === project.dev &&
			(!process.getuid || (store.uid === BigInt(process.getuid()) && !(store.mode & 0o077n))),
	);
	const raw = await readEntry(root, 'openfairygui.json', project.dev);
	ensure(Buffer.isBuffer(raw) && hash(raw) === host.profileDigest);
	const { profile } = parsePublishProfile(readPolicyData(raw.toString('utf8')));
	ensure(
		profile &&
			profile.branch === publish.branch &&
			profile.publisher === publish.publisher &&
			profile.target === publish.target,
	);
	if (requirePublisher)
		await checkPublishEnvironment(publish, profile, () => {
			throw new Error('Publish grant unavailable.');
		});
	const roots = {
		resource: relative(root, outputRoots.resource),
		code: outputRoots.code && relative(root, outputRoots.code),
	};
	if (roots.code) disjoint(roots.resource, roots.code);
	for (const name of Object.values(roots))
		if (name) {
			ensure(!/^(?:assets(?:_[^/]*)?|settings|plugins|[^/]+\.fairy|openfairygui\.json)(?:\/|$)/i.test(name));
			const entry = await readEntry(root, name, project.dev);
			ensure(entry === null || entry === 'directory');
		}
	ensure(grants(host) === grant);
	return {
		grant,
		root,
		roots,
		scope,
		profile,
		journalRoot,
		dev: store.dev,
		project: digest([
			root,
			projectPath,
			roots,
			String(project.dev),
			String(project.ino),
			journalRoot,
			String(store.ino),
		]),
	};
}
export type Context = Awaited<ReturnType<typeof context>>;
export function encodeJournal(state: Journal) {
	return JSON.stringify({ state, checksum: digest(state) });
}
function initialState(ctx: Context, revision = ''): Journal {
	return { project: ctx.project, revision, done: [], undone: [] };
}
/** The only possible pre-head remnant is one complete, empty initial snapshot for this exact store. */
export async function bootstrapRevision(ctx: Context) {
	const entries = await fs.readdir(ctx.journalRoot);
	if (!entries.length) return;
	const [name] = entries;
	const revision = name.slice(0, -4);
	ensure(entries.length === 1 && name.endsWith('.tmp') && uuid(revision), 'Missing journal.');
	const bytes = await readEntry(ctx.journalRoot, name, ctx.dev);
	ensure(
		Buffer.isBuffer(bytes) && bytes.equals(Buffer.from(encodeJournal(initialState(ctx, revision)))),
		'Invalid journal bootstrap.',
	);
	return revision;
}
export async function readJournal(ctx: Context): Promise<Journal> {
	const head = await readEntry(ctx.journalRoot, 'state.json', ctx.dev);
	if (head === null) {
		await bootstrapRevision(ctx);
		return initialState(ctx);
	}
	ensure(Buffer.isBuffer(head));
	const { state, checksum } = JSON.parse(head.toString('utf8'));
	ensure(state.project === ctx.project && uuid(state.revision) && digest(state) === checksum, 'Journal mismatch.');
	return state;
}
export async function readTransaction(ctx: Context, ref: Reference): Promise<Transaction> {
	ensure(uuid(ref.id));
	const bytes = await readEntry(ctx.journalRoot, `${ref.id}/transaction.json`, ctx.dev);
	ensure(Buffer.isBuffer(bytes) && hash(bytes) === ref.digest, 'Transaction mismatch.');
	const transaction: Transaction = JSON.parse(bytes.toString('utf8'));
	ensure(transaction.id === ref.id);
	return transaction;
}
