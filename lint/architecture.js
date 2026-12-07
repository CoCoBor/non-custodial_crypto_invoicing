import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

function forbidImports({ modules = [], folders = [], files = [], message }) {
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

export default {
  meta: { name: "architecture" },
  rules: {
    "src-not-import-tests": forbidImports({
      folders: ["tests"],
      message: "App code must not depend on tests. Move what you need into src/ and import it from both.",
    }),
    "core-not-import-express": forbidImports({
      modules: ["express"],
      message: "Chain, transaction and money code must not know about HTTP. Keep express in the routes and middleware, and pass plain values in.",
    }),
    "adapters-not-import-payout-split": forbidImports({
      files: ["src/money/payout-split"],
      message: "Chain adapters get the fee split ready-made: use `request.split(received, networkCost)` from the PayoutRequest. Only core code builds it, with payoutSplit.",
    }),
  },
};
