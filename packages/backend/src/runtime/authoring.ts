import type { AuthorRequest, Blocker, EditPlan } from '@openfairygui/functions';
import type { BackendRuntime, BackendRuntimeOptions } from '../runtime.js';

export type { AuthorRequest };

/** Data only. A plan handle constrains the request; it never grants access to a project. */
export interface AuthorInput {
	projectPath: string;
	request: AuthorRequest;
	planId?: string;
}

export interface AuthorHost {
	allowedProjectRoots: readonly string[];
	/** Host-controlled, private directory outside the project. Its parent must already exist. */
	privateRoot: string;
	/** Change when authorization changes, even if the root list stays the same. */
	permissionId: string;
	createRuntime?: (options: BackendRuntimeOptions) => BackendRuntime;
	planId?: string;
}

/** Host only. Never serialize this as a CLI or MCP result. */
export interface Draft {
	id: string;
	baseline: string;
	digest: string;
	projectPath: string;
	plan: EditPlan;
}

export interface AuthorResult {
	status: 'blocked' | 'planned' | 'staged' | 'unchanged' | 'committed';
	blockers: Blocker[];
	draftId?: string;
	evidence: string[];
}
