import test from 'ava';
import {
	Document,
	ProjectType,
	UamTransactionError,
	applyUamTransaction,
	liftDocumentToUamProject,
	validateTransactionSupport,
	validateUamProject,
	validateUamReferences,
	type UamListProperties,
	type UamProject,
	type UamTransactionOperation,
	type UamTreeProperties,
} from '../src/index.js';

function listProject(kind: 'list' | 'tree', withSameNameTarget = false) {
	const doc = new Document();
	doc.getRoot().setProjectType(ProjectType.Unity).setProjectId('listTest').setVersion('3.0');
	const pkg = doc.createPackage('Main').setId('main0001');
	const panel = doc.createComponent('Panel').setId('panel').setPath('/').setSize(100, 100);
	const rows = kind === 'list' ? doc.createGList('rows') : doc.createGTree('rows').setIndent(24).setClickToExpand(1);
	rows.setId('rows').setSize(100, 100).setDefaultItem('ui://main0001row');
	rows.setListItems([
		{
			title: 'Row',
			name: 'first',
			url: 'ui://main0001row',
			icon: 'ui://main0001red',
			selectedTitle: null,
			selectedIcon: 'ui://main0001blue',
			level: 0,
			isFolder: kind === 'tree' ? false : null,
			controllers: null,
		},
	]);
	panel.addChild(rows);
	pkg.addResource(panel);
	for (const id of ['row', 'other']) {
		pkg.addResource(doc.createComponent(id).setId(id).setPath('/').setSize(100, 20));
	}
	for (const id of ['red', 'blue']) {
		pkg.addResource(doc.createImageResource(id).setId(id).setFileName(`${id}.png`).setPath('/'));
	}
	if (withSameNameTarget) {
		const shared = doc.createPackage('Shared').setId('shared01');
		shared.addResource(doc.createComponent('other').setId('sharedRow').setPath('/').setSize(120, 30));
	}
	return liftDocumentToUamProject(doc);
}

function rowsNode(project: UamProject) {
	const panel = project.packages[0]!.resources.find((resource) => resource.id === 'panel');
	if (panel?.kind !== 'component') throw new Error('Expected Panel');
	const node = panel.component.displayList[0];
	if (node?.kind !== 'list' && node?.kind !== 'tree') throw new Error('Expected List or Tree');
	return node;
}

function snapshot(project: UamProject): UamListProperties | UamTreeProperties {
	const node = rowsNode(project);
	const props: UamListProperties = {
		layout: node.layout,
		align: node.align,
		vAlign: node.vAlign,
		lineGap: node.lineGap,
		columnGap: node.columnGap,
		lineCount: node.lineCount,
		columnCount: node.columnCount,
		selectionMode: node.selectionMode,
		defaultItem: node.defaultItem,
		autoResizeItem: node.autoResizeItem,
		childrenRenderOrder: node.childrenRenderOrder,
		apexIndex: node.apexIndex,
		src: node.src,
		overflow: node.overflow,
		scrollType: node.scrollType,
		scrollBarDisplay: node.scrollBarDisplay,
		scrollBarFlags: node.scrollBarFlags,
		scrollBarMargin: node.scrollBarMargin,
		vtScrollBarRes: node.vtScrollBarRes,
		hzScrollBarRes: node.hzScrollBarRes,
		headerRes: node.headerRes,
		footerRes: node.footerRes,
		margin: node.margin,
		clipSoftness: node.clipSoftness,
		scrollItemToViewOnClick: node.scrollItemToViewOnClick,
		foldInvisibleItems: node.foldInvisibleItems,
		autoClearItems: node.autoClearItems,
		listItems: node.listItems,
		pageController: node.pageController,
		controllerOverrides: node.controllerOverrides,
		selectionController: node.selectionController,
	};
	if (node.kind === 'tree') {
		const { treeView, indent, clickToExpand } = node;
		return structuredClone({ ...props, treeView, indent, clickToExpand });
	}
	return structuredClone(props);
}

function setRows(listProperties: UamListProperties | UamTreeProperties): UamTransactionOperation {
	return {
		kind: 'setDisplayNodeProps',
		selector: { packageId: 'main0001', componentResourceId: 'panel', displayNodeId: 'rows' },
		props: { listProperties },
	};
}

const componentFields = ['src', 'vtScrollBarRes', 'hzScrollBarRes', 'headerRes', 'footerRes'] as const;

for (const kind of ['list', 'tree'] as const) {
	for (const field of ['defaultItem', ...componentFields, 'url', 'icon', 'selectedIcon'] as const) {
		const itemField = field === 'url' || field === 'icon' || field === 'selectedIcon';
		const path = itemField ? `listItems.0.${field}` : field;
		for (const baseline of ['valid', 'missing'] as const) {
			test(`Unity ${kind} rejects ${path} changes from ${baseline} to a new missing UI target`, (t) => {
				const project = listProject(kind);
				const node = rowsNode(project);
				if (!itemField && field !== 'defaultItem') node[field] = 'ui://main0001row';
				t.is(project.projectType, ProjectType.Unity);
				t.is(node.kind, kind);
				t.deepEqual(validateUamProject(project), []);
				t.deepEqual(validateUamReferences(project), []);
				if (baseline === 'missing') {
					if (itemField) node.listItems[0]![field] = 'ui://main0001missing';
					else node[field] = 'ui://main0001missing';
					t.deepEqual(
						validateUamReferences(project).map((issue) => issue.code),
						['dangling_resource_reference'],
					);
				}
				const before = structuredClone(project);
				const props = snapshot(project);
				if (itemField) props.listItems[0]![field] = 'ui://gone0001row';
				else props[field] = 'ui://gone0001row';
				const operations = [setRows(props)];
				const issues = validateTransactionSupport(project, operations);
				let error: UamTransactionError | undefined;
				try {
					const accepted = applyUamTransaction(project, operations);
					t.log({ accepted: true, issues, references: validateUamReferences(accepted) });
				} catch (cause) {
					if (!(cause instanceof UamTransactionError)) throw cause;
					error = cause;
				}
				t.deepEqual(project, before);
				t.deepEqual(
					issues.map(({ code, path }) => ({ code, path })),
					[
						{
							code: 'invalid_resource_reference',
							path: `packages.main0001.resources.panel.component.displayList.rows.${path}`,
						},
					],
				);
				t.is(error?.code, 'transaction_unsupported');
				t.deepEqual(error?.issues, issues);
			});
		}
	}

	for (const field of componentFields) {
		test(`Unity ${kind} changes only ${field} to a valid package-qualified component`, (t) => {
			const project = listProject(kind, true);
			const node = rowsNode(project);
			for (const key of componentFields) node[key] = key === field ? 'ui://main0001row' : 'ui://Main/other';
			t.is(project.projectType, ProjectType.Unity);
			t.is(node.kind, kind);
			t.deepEqual(validateUamProject(project), []);
			t.deepEqual(validateUamReferences(project), []);
			const before = structuredClone(project);
			const props = snapshot(project);
			props[field] = 'ui://Shared/other';
			const operations = [setRows(props)];
			t.deepEqual(validateTransactionSupport(project, operations), []);
			const result = applyUamTransaction(project, operations);
			t.deepEqual(project, before);
			t.deepEqual(rowsNode(result), { ...node, [field]: 'ui://Shared/other' });
			t.deepEqual(validateUamReferences(result), []);
		});
	}

	for (const edit of ['valid targets', 'ordinary strings', 'unrelated legacy defect'] as const) {
		test(`Unity ${kind} accepts listProperties edits with ${edit}`, (t) => {
			const project = listProject(kind);
			const node = rowsNode(project);
			if (edit === 'unrelated legacy defect') node.listItems[0]!.icon = 'ui://main0001missing';
			const existing = validateUamReferences(project);
			t.is(existing.length, edit === 'unrelated legacy defect' ? 1 : 0);
			const before = structuredClone(project);
			const props = snapshot(project);
			const item = props.listItems[0]!;
			if (edit === 'ordinary strings') {
				item.title = 'ui://gone0001row';
				item.icon = 'local.png';
			} else {
				props.defaultItem = 'ui://main0001other';
				if (edit === 'valid targets') {
					item.url = 'ui://main0001other';
					item.icon = 'ui://main0001blue';
					item.selectedIcon = 'ui://main0001red';
				}
			}
			const operations = [setRows(props)];
			t.deepEqual(validateTransactionSupport(project, operations), []);
			const result = applyUamTransaction(project, operations);
			t.deepEqual(project, before);
			t.deepEqual(rowsNode(result), { ...node, ...props });
			t.deepEqual(validateUamReferences(result), existing);
		});
	}
}
