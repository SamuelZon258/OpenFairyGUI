import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { withNodeSessionLock } from './node-session-lock.js';
import { type BackendFileSystem, ProjectWriteTransactionError } from './runtime/contracts.js';
import { canonical, directory, ensure, readEntry, relative } from './services/commit-storage.js';

type ReplaceComponentFile = NonNullable<BackendFileSystem['replaceComponentFile']>;

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

async function checkedFile(root: string, dev: bigint, file: string, expected: Uint8Array): Promise<BigIntStats> {
	const bytes = await readEntry(root, relative(root, file), dev);
	ensure(Buffer.isBuffer(bytes) && bytes.equals(expected), 'Component save bytes no longer match.');
	const info = await fs.lstat(file, { bigint: true });
	ensure(info.isFile() && info.nlink === 1n && info.dev === dev, 'Invalid component save file.');
	return info;
}

function snapshot({ projectRoot, targetPath, bytes, guards, lock }: Parameters<ReplaceComponentFile>[0]) {
	const parts = relative(projectRoot, targetPath).split('/');
	const name = parts.at(-1)!;
	ensure(
		parts.length >= 3 && parts[0] === 'assets' && /^.+\.xml$/i.test(name) && canonical(name) !== 'package.xml',
		'Component save requires a base-package XML target.',
	);
	const descriptor = path.join(projectRoot, 'assets', parts[1], 'package.xml');
	const originals = new Map<string, Buffer>();
	const seen = new Set<string>();
	for (const guard of guards) {
		const key = canonical(relative(projectRoot, guard.path));
		ensure(!seen.has(key), 'Duplicate component save guard.');
		seen.add(key);
		originals.set(guard.path, Buffer.from(guard.bytes));
	}
	ensure(originals.has(targetPath) && originals.has(descriptor), 'Missing component or package guard.');
	return { projectRoot, targetPath, lock, bytes: Buffer.from(bytes), originals };
}

type Snapshot = ReturnType<typeof snapshot>;

async function verifyGuards(input: Snapshot, root: BigIntStats, previous?: Map<string, BigIntStats>) {
	const { projectRoot, originals } = input;
	ensure(sameFile(await directory(projectRoot), root), 'Project directory changed.');
	const projects = (await fs.readdir(projectRoot)).filter((name) => /\.fairy$/i.test(name));
	ensure(
		projects.length === 1 && originals.has(path.join(projectRoot, projects[0])),
		'Missing or ambiguous project guard.',
	);
	const files = new Map<string, BigIntStats>();
	const identities = new Set<string>();
	for (const [file, expected] of originals) {
		const info = await checkedFile(projectRoot, root.dev, file, expected);
		const identity = `${info.dev}:${info.ino}`;
		ensure(!identities.has(identity), 'Duplicate component save file identity.');
		identities.add(identity);
		const old = previous?.get(file);
		if (old) ensure(sameFile(info, old) && info.mode === old.mode, 'Component save file identity changed.');
		files.set(file, info);
	}
	return files;
}

/** Never unlink a colliding or replaced temporary file, even on the failure path. */
async function cleanupStage(stage: string, owned: BigIntStats | undefined): Promise<string[]> {
	try {
		await directory(path.dirname(stage));
		const current = await fs.lstat(stage, { bigint: true });
		if (!owned || !sameFile(current, owned)) return [stage];
		await fs.unlink(stage);
		return [];
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [stage];
	}
}

async function install(input: Snapshot, root: BigIntStats, assertOwner: () => Promise<void>) {
	const { projectRoot, targetPath, bytes, originals } = input;
	const baseline = await verifyGuards(input, root);
	const target = baseline.get(targetPath)!;
	ensure(!(target.mode & 0o7000n), 'Cannot preserve special mode bits on component XML.');
	const stage = path.join(path.dirname(targetPath), `.component-${randomUUID()}.tmp`);
	const handle = await fs.open(stage, 'wx', 0o600);
	let owned: BigIntStats | undefined;
	try {
		try {
			owned = await handle.stat({ bigint: true });
			await handle.writeFile(bytes);
			await handle.chmod(Number(target.mode & 0o777n));
		} finally {
			await handle.close();
		}
		const staged = await checkedFile(projectRoot, root.dev, stage, bytes);
		ensure(sameFile(staged, owned) && staged.mode === target.mode, 'Staged component identity or mode changed.');
		await verifyGuards(input, root, baseline);
		await assertOwner();
		try {
			await fs.rename(stage, targetPath);
		} catch (error) {
			// A lost acknowledgement is not proof of rollback. Confirm the installed inode and contents,
			// or prove that the original is still present; otherwise require host recovery.
			try {
				ensure(sameFile(await directory(projectRoot), root));
				const current = await fs.lstat(targetPath, { bigint: true });
				const installed = sameFile(current, staged);
				const expected = installed ? bytes : originals.get(targetPath)!;
				const checked = await checkedFile(projectRoot, root.dev, targetPath, expected);
				ensure(sameFile(checked, installed ? staged : target) && checked.mode === target.mode);
				if (installed) return {};
			} catch {
				throw new ProjectWriteTransactionError(error, true, [
					targetPath,
					...(await cleanupStage(stage, owned)),
				]);
			}
			throw error;
		}
		return {};
	} catch (error) {
		if (ProjectWriteTransactionError.is(error)) throw error;
		throw new ProjectWriteTransactionError(error, false, await cleanupStage(stage, owned));
	}
}

/**
 * Requires cooperative writers sharing the Node session lock, stable device/inode identities and atomic
 * same-directory rename. Nested mounts are unsupported: same-device aliases outside the guards can go undetected.
 * Read/check/rename is not OS compare-and-swap: a noncooperating writer can race the last checks. No crash durability.
 */
export const replaceNodeComponentFile: ReplaceComponentFile = async (input) => {
	try {
		const captured = snapshot(input);
		const root = await directory(captured.projectRoot);
		return await withNodeSessionLock(captured.projectRoot, captured.lock, (assertOwner) =>
			install(captured, root, assertOwner),
		);
	} catch (error) {
		if (ProjectWriteTransactionError.is(error)) throw error;
		throw new ProjectWriteTransactionError(error, false);
	}
};
