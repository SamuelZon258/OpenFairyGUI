import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { PublishPlan } from '../../publish/impact.js';
import type { PublishSandbox } from './run-publisher.js';

/** Prepared by the host, including license evidence. No ambient spawn or probe. */
export interface OfficialPublisher {
	executable: string;
	version: string;
	licensed: boolean;
	/** Launch directly in this lease's confined job with a private, verified environment. */
	spawn(executable: string, args: string[], options: { cwd: string; shell: false }): ChildProcess;
}

export async function runOfficial(plan: PublishPlan, sandbox: PublishSandbox, editor: OfficialPublisher) {
	if (plan.profile.branch || (plan.scope !== 'full' && plan.scope !== 'selection') || !plan.publishPackages.length)
		throw new Error('Unsupported official publishing scope.');
	const args = ['-batchmode', '-nographics', '-p', sandbox.projectPath, '-logFile', sandbox.logPath];
	if (plan.scope === 'selection') args.push('-b', plan.publishPackages.join(','));
	const child = editor.spawn(editor.executable, args, { cwd: path.dirname(sandbox.projectPath), shell: false });
	return new Promise<number>((resolve, reject) => {
		child.once('error', reject);
		child.once('close', (code, signal) => {
			if (code === null || signal !== null) reject(new Error('Official publisher did not exit normally.'));
			else resolve(code);
		});
	});
}
