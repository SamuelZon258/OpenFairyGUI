import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectPathContained, resolveCanonicalProjectRoot } from '../path-policy.js';
import type { BackendFileSystem } from '../runtime.js';
import type { AuthorHost } from '../runtime/authoring.js';

export class DraftFailure extends Error {
	constructor(
		readonly code: string,
		readonly next: string,
	) {
		super(code);
	}
}

export function hash(data: string | Uint8Array) {
	return createHash('sha256').update(data).digest('hex');
}

function unsafe(): never {
	throw new DraftFailure('path_not_allowed', 'Check the authorized project, private storage and file identities.');
}

export async function statIfPresent(file: string) {
	try {
		return await fs.lstat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
}

async function noLinks(file: string) {
	const { root } = path.parse(file);
	let current = root;
	for (const part of file.slice(root.length).split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		if ((await fs.lstat(current)).isSymbolicLink()) unsafe();
	}
}

function contains(parent: string, child: string) {
	const rel = path.relative(parent, child);
	return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

export async function authorize(fileSystem: BackendFileSystem, input: string, host: AuthorHost) {
	if (!input || !host.permissionId?.trim() || !path.isAbsolute(host.privateRoot)) unsafe();
	const roots = [];
	for (const root of host.allowedProjectRoots) {
		if (!root.trim()) unsafe();
		await noLinks(path.resolve(root));
		if (!(await fs.stat(root)).isDirectory()) unsafe();
		roots.push(await fileSystem.resolvePath(root));
	}
	const selected = path.resolve(input);
	// Refuse even metadata probes for caller-selected paths outside the host's roots.
	if (!host.allowedProjectRoots.some((root) => contains(path.resolve(root), selected))) unsafe();
	await noLinks(selected);
	const canonical = await fileSystem.resolvePath(selected);
	const allowed = roots.find((root) => contains(root, canonical));
	if (!allowed) unsafe();
	if ((await fs.lstat(selected)).isDirectory()) {
		const entries = (await fs.readdir(selected)).filter((name) => name.endsWith('.fairy'));
		if (entries.length !== 1 || !(await fs.lstat(path.join(selected, entries[0]))).isFile()) unsafe();
	}
	const { fairyPath, canonicalProjectPath: root } = await resolveCanonicalProjectRoot(fileSystem, selected);
	if (!contains(allowed, root) || (canonical !== root && canonical !== fairyPath)) unsafe();
	await assertProjectPathContained(fileSystem, allowed, root);
	const store = path.resolve(host.privateRoot);
	await noLinks(path.dirname(store));
	const stat = await statIfPresent(store);
	if (
		stat &&
		(!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)))
	)
		unsafe();
	const privateRoot = await fileSystem.resolvePath(store);
	if (contains(privateRoot, root) || contains(root, privateRoot)) unsafe();
	if (await statIfPresent(fileSystem.getSessionLockPath!(root)))
		throw new DraftFailure('lock_conflict', 'Close the active project session first.');
	return { root, fairyPath, privateRoot, roots: roots.sort(), permissionId: host.permissionId };
}

export function checkEntry(name: string) {
	if (
		!name ||
		/[\\/:\p{Cc}]/u.test(name) ||
		/[. ]$/.test(name) ||
		/^(?:aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
	)
		unsafe();
}

/** Inventory the selected source tree, not unrelated siblings, plugins or outputs. Private copies admit no extras. */
export async function inventory(root: string, selectedFairy?: string, destination?: string) {
	const files = new Map<string, string>();
	async function visit(directory: string) {
		const current = path.join(root, directory);
		if (!(await fs.lstat(current)).isDirectory()) unsafe();
		if (destination) await fs.mkdir(path.join(destination, directory), { mode: 0o700 });
		for (const name of (await fs.readdir(current)).sort()) {
			if (
				!directory &&
				selectedFairy &&
				name !== selectedFairy &&
				name !== 'assets' &&
				name !== 'settings' &&
				!(name.startsWith('assets_') && name.length > 'assets_'.length)
			) {
				if (/^(?:assets|settings)$/i.test(name)) unsafe();
				continue;
			}
			checkEntry(name);
			const relative = directory ? `${directory}/${name}` : name;
			const file = path.join(root, relative);
			const stat = await fs.lstat(file, { bigint: true });
			if (stat.isDirectory()) {
				files.set(relative, 'directory');
				await visit(relative);
			} else {
				if (!stat.isFile() || stat.nlink !== 1n) unsafe();
				const handle = await fs.open(file, 'r');
				try {
					const actual = await handle.stat({ bigint: true });
					if (actual.ino !== stat.ino || actual.dev !== stat.dev || !contains(root, await fs.realpath(file)))
						unsafe();
					const bytes = await handle.readFile();
					files.set(relative, hash(bytes));
					if (destination)
						await fs.writeFile(path.join(destination, relative), bytes, { flag: 'wx', mode: 0o600 });
				} finally {
					await handle.close();
				}
			}
		}
	}
	await visit('');
	if (selectedFairy && (!files.has(selectedFairy) || files.get(selectedFairy) === 'directory')) unsafe();
	return files;
}

export async function checkPlan(privateRoot: string, planId: string, baseline: string) {
	try {
		if (typeof planId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(planId)) unsafe();
		const file = path.join(privateRoot, planId, 'manifest.json');
		await noLinks(file);
		const stat = await fs.lstat(file);
		if (!stat.isFile() || stat.nlink !== 1) unsafe();
		const record = JSON.parse(await fs.readFile(file, 'utf8'));
		if (record.id === planId && record.status === 'planned' && record.baseline === baseline) return;
	} catch {
		/* Reject inaccessible, malformed and missing handles identically. */
	}
	throw new DraftFailure('stale_baseline', 'Plan again against the saved project and current authorization.');
}
