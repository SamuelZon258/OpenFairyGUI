import type { AuthorRequest, Blocker, EditPlan, PublishPlan } from '@openfairygui/functions';
import type { PublisherHost, PublishSandbox } from '@openfairygui/functions/node';
import type { CommitHost } from '../services/commit-storage.js';
import type { BackendRuntime, BackendRuntimeOptions } from '../runtime.js';

export type { AuthorRequest };

/** Data only. A plan handle constrains the request; it never grants access to a project. */
export interface AuthorInput {
	projectPath: string;
	request: AuthorRequest;
	planId?: string;
}

/** Private, project-specific authority. Never construct this from tool arguments. */
export interface AuthorWorkflow {
	commit: CommitHost;
	/** Read-only preparation: check assets, unsaved work, exclusive access, renderer and job/inspection availability. */
	check(mode: 'save' | 'publish' | 'saved', plan?: PublishPlan, request?: AuthorRequest): Promise<Blocker[]>;
	/** Only for independent publication. Exact package names or a separately granted sole '*'. */
	selection?: string[];
	/** Prepare an isolated, disposable copy. The retained draft and saved sources must stay untouched. */
	job?(input: {
		projectPath: string;
		baseline: string;
		digest: string;
		changed: string[];
		plan: PublishPlan;
	}): Promise<{ sandbox: PublishSandbox; host: PublisherHost }>;
	/** Private diagnostics, including CommitOutcomeError and its nested causes. */
	diagnose?(error: unknown): void;
}

export interface AuthorHost {
	workflow?: AuthorWorkflow;
	/** Install only with bindPreview from this same Backend Node instance. */
	preview?: (draft: Draft) => Promise<{ ok: boolean; digest: string; evidence: string[] }>;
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

/** Public, path-free index. Detailed logs and images stay with the authorized host. */
export interface PreviewIndex {
	mode: 'web-simulation' | 'unity-target';
	digest: string;
	manifestDigest: string;
	images: Array<{
		id: string;
		page: number;
		viewport: [number, number];
		frame: number;
		pngDigest: string;
		nodes: Array<{
			selector: string;
			bounds: [number, number, number, number];
			visible: boolean;
			alpha: number;
			touchable: boolean;
			grayed: boolean;
		}>;
	}>;
	issues: Array<{
		image: number;
		node: number;
		code: string;
		severity: 'warning' | 'error';
		reason: string;
		observed?: number | boolean | string;
		expected?: number | boolean | string;
		part?: 'node' | 'label';
		overlap?: string;
		receivers?: string[];
		measured?: [number, number];
		allocated?: [number, number];
	}>;
}

export interface AuthorResult {
	preview?: PreviewIndex;
	status: 'blocked' | 'planned' | 'staged' | 'previewed' | 'unchanged' | 'committed';
	blockers: Blocker[];
	draftId?: string;
	commitId?: string;
	outcome?: 'committed' | 'rolledBack' | 'undone' | 'redone' | 'unknown';
	unrecovered?: Array<{ root: string; role: string; path: string }>;
	changes?: Array<{ root: string; path: string; kind: 'create' | 'replace' | 'delete' }>;
	evidence: string[];
}
