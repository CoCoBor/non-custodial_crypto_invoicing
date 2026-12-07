import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");

export function forbidImports({ modules = [], folders = [], files = [], message }) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: { forbidden: `"{{ source }}" is not allowed here. ${message}` },
    },
    create(context) {
      const fileDir = path.dirname(context.physicalFilename);
      const forbiddenDirs = folders.map((folder) => path.resolve(repoRoot, folder));
      const forbiddenFiles = files.map((file) => path.resolve(repoRoot, file));

      function isForbidden(source) {
        if (modules.some((name) => source === name || source.startsWith(`${name}/`))) {
          return true;
        }
        if (!source.startsWith(".")) {
          return false;
        }
        const target = path.resolve(fileDir, source);
        const targetModule = target.replace(/\.[cm]?[jt]s$/, "");
        return (
          forbiddenDirs.some((dir) => target === dir || target.startsWith(dir + path.sep)) ||
          forbiddenFiles.includes(targetModule)
        );
      }

      function check(sourceNode) {
        if (sourceNode?.type !== "Literal" || typeof sourceNode.value !== "string") {
          return;
        }
        if (isForbidden(sourceNode.value)) {
          context.report({ node: sourceNode, messageId: "forbidden", data: { source: sourceNode.value } });
        }
      }

      return {
        ImportDeclaration: (node) => check(node.source),
        ExportNamedDeclaration: (node) => check(node.source),
        ExportAllDeclaration: (node) => check(node.source),
        ImportExpression: (node) => check(node.source),
        TSImportEqualsDeclaration: (node) => check(node.moduleReference?.expression),
      };
    },
  };
}
