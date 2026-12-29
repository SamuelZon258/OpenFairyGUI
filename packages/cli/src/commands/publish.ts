import path from 'node:path';
import { NodeIO } from '@openfairygui/core/node';
import { resolvePublishOptions } from '@openfairygui/functions';
import { publishNode } from '@openfairygui/functions/node';
import { InvalidArgumentError, type Command } from 'commander';
import fs from 'node:fs/promises';
import { runSavedPublish } from '@openfairygui/backend/node';
import { cliAuthorHost, printAuthorResult } from './author.js';
import { resolveFairyPath } from '../utils/project-input.js';
import { parseProjectType } from '../utils/project-type.js';
import { printJson } from '../utils/json-output.js';

type PublishCommandOptions = {
	output?: string;
	compressed?: boolean;
	packages?: string;
	branch?: string;
	projectType?: string;
	json?: boolean;
	plugins?: boolean;
};

export function registerPublishCommand(program: Command): void {
	program
		.command('publish')
		.description('Publish saved sources; profiled projects require a trusted host and forbid overrides')
		.argument('<project-dir>', 'Project root directory or .fairy file')
		.option(
			'--json',
			'Print one JSON result or error (exit 0: success, 1: workflow failure, 2: invalid arguments, 3: incomplete validation in verified mode)',
		)
		.option('-o, --output <dir>', 'Override project or package publish output directory')
		.option('-c, --compressed', 'Compress binary data (overrides project setting)')
		.option('-p, --packages <a,b,c>', 'Only publish specific packages (comma-separated)')
		.option('--no-plugins', 'Disable project plugin discovery and execution')
		.option('-b, --branch <name>', 'Active branch used by "主干合并活跃分支"; omit for main branch')
		.option(
			'-t, --project-type <name|id>',
			'Override project type (for example: unity, layabox, cocoscreator, 0, 4, 3)',
		)
		.action(async (projectDir: string, options: PublishCommandOptions) => {
			const host = cliAuthorHost();
			if (host) {
				if (
					options.output !== undefined ||
					options.compressed !== undefined ||
					options.packages !== undefined ||
					options.branch !== undefined ||
					options.projectType !== undefined ||
					options.plugins === false
				)
					throw new InvalidArgumentError('The host fixes all publication options.');
				return printAuthorResult(
					'publish',
					await runSavedPublish(path.resolve(projectDir), host),
					options.json,
				);
			}
			const fairyPath = await resolveFairyPath(projectDir);
			const projectRootDir = path.dirname(fairyPath);
			// Even an unreadable, mis-cased or dangling profile is not permission to use legacy native discovery.
			const input = path.resolve(projectDir);
			const selectedRoot = (await fs.stat(input)).isDirectory() ? input : path.dirname(input);
			for (const root of new Set([selectedRoot, projectRootDir])) {
				if ((await fs.readdir(root)).some((name) => name.toLowerCase() === 'openfairygui.json'))
					throw new Error('A project profile requires an authorized publishing host.');
			}
			const outputDir = options.output ? path.resolve(options.output) : undefined;

			console.log(`Reading project: ${fairyPath}`);
			const io = new NodeIO();
			const doc = await io.readProject(fairyPath);
			const projectType = parseProjectType(options.projectType);
			if (projectType !== undefined) {
				doc.getRoot().setProjectType(projectType);
			}

			const pkgFilter = options.packages?.split(',').map((value) => value.trim());
			const resolved = resolvePublishOptions(doc, {
				compressed: options.compressed,
				packages: pkgFilter,
				targetProjectType: projectType,
			});

			console.log(`Settings: ext=${resolved.fileExtension}, compressed=${resolved.compressed}`);
			if (options.branch) {
				console.log(`Active branch: ${options.branch}`);
			}

			const result = await publishNode({
				document: doc,
				output: outputDir,
				compressed: resolved.compressed,
				fileExtension: resolved.fileExtension,
				packages: resolved.packages,
				assetsPath: path.join(projectRootDir, 'assets'),
				atlas: resolved.atlas,
				branch: options.branch,
				plugins: options.plugins === false ? [] : undefined,
			});
			if (options.json) {
				printJson('publish', result);
				return;
			}

			console.log(`\nDone!${outputDir ? ` Output override: ${outputDir}` : ''}`);
		});
}
