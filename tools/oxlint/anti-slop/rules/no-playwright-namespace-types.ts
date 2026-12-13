import { defineRule } from "@oxlint/plugins";
import { resolveVariable } from "../shared/scope.ts";

import type { ESTree } from "@oxlint/plugins";

const playwrightPackages = new Set(["playwright", "playwright-core"]);

function leftmostIdentifier(node: ESTree.TSQualifiedName): ESTree.IdentifierReference | null {
	let current: ESTree.TSTypeName = node.left;
	while (current.type === "TSQualifiedName") {
		current = current.left;
	}
	return current.type === "Identifier" ? current : null;
}

function qualifiedName(node: ESTree.TSImportTypeQualifier): string {
	if (node.type === "Identifier") return node.name;
	return `${qualifiedName(node.left)}.${node.right.name}`;
}

function qualifiedTail(node: ESTree.TSQualifiedName): string {
	const parts: string[] = [node.right.name];
	let current: ESTree.TSTypeName = node.left;
	while (current.type === "TSQualifiedName") {
		parts.push(current.right.name);
		current = current.left;
	}
	return parts.reverse().join(".");
}

function isInsideTypeQuery(node: ESTree.Node): boolean {
	let current: ESTree.Node | null | undefined = node.parent;
	while (current) {
		if (current.type === "TSTypeQuery") return true;
		if (current.type !== "TSQualifiedName") return false;
		current = current.parent;
	}
	return false;
}

/** Ban namespace-qualified Playwright types (e.g. `playwright.Page`) in favor of named type imports. */
export const noPlaywrightNamespaceTypesRule = defineRule({
	meta: {
		type: "problem",
		docs: {
			description:
				"Disallow namespace-qualified Playwright types (such as `playwright.Page`) and namespace type imports from `playwright` / `playwright-core`; use named type imports instead.",
		},
		messages: {
			namespaceTypeImport:
				"Use named type imports from '{{source}}' (e.g. `import type { Page } from '{{source}}'`) instead of a namespace type import.",
			namespaceTypeRef:
				"Use a named type import from '{{source}}' and refer to `{{typeName}}` directly instead of `{{namespace}}.{{typeName}}`.",
			inlineImportType:
				"Use a named type import from '{{source}}' and refer to `{{typeName}}` directly instead of `import('{{source}}').{{typeName}}`.",
		},
	},
	createOnce(context) {
		return {
			ImportDeclaration(node) {
				const source = node.source.value;
				if (node.importKind !== "type" || !playwrightPackages.has(source)) return;
				if (node.specifiers.some(specifier => specifier.type === "ImportNamespaceSpecifier"))
					context.report({ node, messageId: "namespaceTypeImport", data: { source } });
			},
			TSQualifiedName(node) {
				if (node.parent?.type === "TSQualifiedName") return;
				if (isInsideTypeQuery(node)) return;
				const root = leftmostIdentifier(node);
				if (root === null) return;
				const binding = resolveVariable(context.sourceCode, root)?.defs[0];
				if (binding?.type !== "ImportBinding" || binding.node.type !== "ImportNamespaceSpecifier") return;
				if (binding.parent?.type !== "ImportDeclaration") return;
				const source = binding.parent.source.value;
				if (!playwrightPackages.has(source)) return;
				context.report({
					node,
					messageId: "namespaceTypeRef",
					data: {
						source,
						namespace: root.name,
						typeName: qualifiedTail(node),
					},
				});
			},
			TSImportType(node) {
				if (!node.qualifier || isInsideTypeQuery(node)) return;
				const source = node.source.value;
				if (!playwrightPackages.has(source)) return;
				context.report({
					node,
					messageId: "inlineImportType",
					data: { source, typeName: qualifiedName(node.qualifier) },
				});
			},
		};
	},
});
