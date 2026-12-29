import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { findReuse, indexProject, type Candidate, type ProjectIndex, type ReuseQuery } from '@openfairygui/functions';
import type { AuthorHost } from '../runtime/authoring.js';
import type { BackendFileSystem } from '../runtime.js';
import { requestData, validatedProject, withSession } from './authoring-draft.js';
import { authorize, DraftFailure, hash, inventory } from './authoring-storage.js';

/** A host choice, never inferred from caller-supplied index metadata. Empty means the base branch. */
export interface AuthoringIndexHost extends AuthorHost {
	branch: string;
}

function stale(): never {
	throw new DraftFailure('stale_baseline', 'Refresh the index with a current project, branch and read grant.');
}

export async function readNodeIndex(
	projectPath: string,
	host: AuthoringIndexHost,
	fileSystem: BackendFileSystem,
	createRuntime: NonNullable<AuthorHost['createRuntime']>,
	mode: 'discover' | 'resolve' = 'discover',
): Promise<ProjectIndex> {
	const { branch, permissionId, privateRoot } = host;
	const roots = [...host.allowedProjectRoots];
	function current() {
		if (
			host.branch !== branch ||
			typeof branch !== 'string' ||
			(host.workflow && host.workflow.commit.publish.branch !== branch) ||
			host.permissionId !== permissionId ||
			host.privateRoot !== privateRoot ||
			!isDeepStrictEqual(roots, host.allowedProjectRoots)
		)
			stale();
	}
	current();
	const scope = await authorize(fileSystem, projectPath, host);
	const { root, fairyPath } = scope;
	const fairy = path.basename(fairyPath);
	const files = await inventory(root, fairy);
	current();
	const runtime = createRuntime({ allowedProjectRoots: [root] });
	const index = await withSession(runtime, fairyPath, async (sessionId, revision) => {
		function readableProject() {
			const state = runtime.readSessionState({ sessionId, expectedRevision: revision });
			if (!state.ok || !state.data.readComplete || state.data.dirty || state.data.revision !== revision)
				throw new DraftFailure('validation_incomplete', 'Use a complete, clean saved session.');
			return state.data.project;
		}
		const project = mode === 'resolve' ? validatedProject(runtime, sessionId, revision) : readableProject();
		if (branch !== '' && project.branches.filter((b) => b === branch).length !== 1)
			throw new DraftFailure('branch_ambiguous', 'Select a unique saved branch.');
		// Session revisions restart on reopen. Bind the exact granted root and all raw source bytes as well.
		return indexProject(project, {
			projectId: project.projectId,
			branch,
			digest: hash(JSON.stringify({ scope, files: [...files] })),
		});
	});
	if (
		!isDeepStrictEqual(scope, await authorize(fileSystem, projectPath, host)) ||
		!isDeepStrictEqual(files, await inventory(root, fairy))
	)
		stale();
	current();
	return index;
}

/** Re-run the requested page and require an explicit exact identity. Never trust cached facts or usable flags. */
export async function resolveNodeReuse(
	query: ReuseQuery,
	selection: Pick<Candidate, 'key' | 'identity'>,
	read: () => Promise<ProjectIndex>,
): Promise<Candidate> {
	const requested = requestData(query) as ReuseQuery;
	const selected = requestData(selection) as typeof selection;
	const index = await read();
	if (!isDeepStrictEqual(selected.key, index.key)) stale();
	const matches = findReuse(index, requested).filter((candidate) =>
		isDeepStrictEqual(candidate.identity, selected.identity),
	);
	if (matches.length !== 1 || !matches[0].usable)
		throw new DraftFailure('reuse_unavailable', 'Choose a unique compatible source from the current page.');
	return matches[0];
}
