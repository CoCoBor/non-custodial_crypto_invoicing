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

const UPDATE_OPERATORS = new Set([
  "$set",
  "$setOnInsert",
  "$unset",
  "$push",
  "$addToSet",
  "$pull",
  "$pullAll",
  "$pop",
  "$inc",
  "$mul",
  "$min",
  "$max",
  "$rename",
  "$currentDate",
]);
const NOT_STATUS_TIMES = new Set(["timestamps.created", "timestamps.chosen"]);
const INVOICE_WRITES = new Set(["create", "insertMany"]);

function staticName(node, computed) {
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    const head = node.quasis[0]?.value.cooked ?? "";
    return node.expressions.length === 0 ? head : `${head}\${…}`;
  }
  return undefined;
}

function isStatusField(name) {
  if (name === undefined) return false;
  if (name === "status" || name === "status_log" || name === "watch_until" || name === "timestamps") return true;
  return name.startsWith("timestamps.") && !NOT_STATUS_TIMES.has(name);
}

function invoiceStatusViaModule({ allowedFiles, allowedFolders, message }) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: { forbidden: `"{{ field }}" is an invoice status field. ${message}` },
    },
    create(context) {
      const file = path.resolve(context.physicalFilename).replace(/\.[cm]?[jt]s$/, "");
      const allowed =
        allowedFiles.some((allowedFile) => path.resolve(repoRoot, allowedFile) === file) ||
        allowedFolders.some((folder) => file.startsWith(path.resolve(repoRoot, folder) + path.sep));
      if (allowed) return {};

      function report(node, field) {
        context.report({ node, messageId: "forbidden", data: { field } });
      }

      function isInvoice(node) {
        return node?.type === "Identifier" && node.name === "Invoice";
      }

      function isUpdateDocument(object) {
        const owner = object.parent;
        return owner?.type === "Property" && owner.value === object && UPDATE_OPERATORS.has(staticName(owner.key, owner.computed));
      }

      function sentToAnotherModel(node) {
        for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
          if (parent.type !== "CallExpression" || !parent.arguments.includes(child)) continue;
          const callee = parent.callee;
          return callee.type === "MemberExpression" && callee.object.type === "Identifier" && !isInvoice(callee.object);
        }
        return false;
      }

      function isNewInvoice(object) {
        const owner = object.parent?.type === "ArrayExpression" ? object.parent.parent : object.parent;
        if (owner?.type === "NewExpression") return isInvoice(owner.callee);
        if (owner?.type !== "CallExpression" || owner.callee.type !== "MemberExpression") return false;
        return isInvoice(owner.callee.object) && INVOICE_WRITES.has(staticName(owner.callee.property, owner.callee.computed));
      }

      function isCondition(value) {
        return (
          value.type === "ObjectExpression" &&
          value.properties.length > 0 &&
          value.properties.every((p) => p.type === "Property" && staticName(p.key, p.computed)?.startsWith("$"))
        );
      }

      return {
        Property(node) {
          const field = staticName(node.key, node.computed);
          if (!isStatusField(field)) return;
          const object = node.parent;
          if (object?.type !== "ObjectExpression") return;
          if (isUpdateDocument(object)) {
            if (!sentToAnotherModel(object)) report(node.key, field);
          } else if (isNewInvoice(object)) {
            report(node.key, field);
          } else if (field !== "status" && field !== "timestamps" && !isCondition(node.value)) {
            report(node.key, field);
          }
        },
        AssignmentExpression(node) {
          const target = node.left;
          if (target.type !== "MemberExpression") return;
          const field = staticName(target.property, target.computed);
          if (isStatusField(field)) report(target.property, field);
        },
      };
    },
  };
}

function calleeObjectName(node) {
  let object = node;
  while (object.type === "TSNonNullExpression" || object.type === "ParenthesizedExpression") object = object.expression;
  if (object.type === "Identifier") return object.name;
  if (object.type === "MemberExpression") return staticName(object.property, object.computed);
  return undefined;
}

function onlyInModule({ names = [], calls = [], textPrefixes = [], message }) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: { forbidden: `"{{ name }}" is not allowed here. ${message}` },
    },
    create(context) {
      function report(node, name) {
        context.report({ node, messageId: "forbidden", data: { name } });
      }

      function checkText(node, text) {
        const prefix = textPrefixes.find((p) => text.startsWith(p));
        if (prefix !== undefined) report(node, prefix);
      }

      return {
        ImportSpecifier(node) {
          const name = staticName(node.imported, false);
          if (names.includes(name)) report(node, name);
        },
        ExportSpecifier(node) {
          const name = staticName(node.local, false);
          if (node.parent?.source && names.includes(name)) report(node, name);
        },
        MemberExpression(node) {
          const name = staticName(node.property, node.computed);
          if (names.includes(name)) report(node.property, name);
        },
        CallExpression(node) {
          const callee = node.callee;
          if (callee.type !== "MemberExpression") return;
          const method = staticName(callee.property, callee.computed);
          for (const call of calls) {
            if (method !== call.method) continue;
            if (call.on === undefined) report(callee.property, `.${method}(`);
            else if (calleeObjectName(callee.object) === call.on) report(callee.property, `${call.on}.${method}(`);
          }
        },
        Literal(node) {
          if (typeof node.value === "string") checkText(node, node.value);
        },
        TemplateLiteral(node) {
          checkText(node, node.quasis[0]?.value.cooked ?? "");
        },
      };
    },
  };
}

function allOf(...rules) {
  const messages = {};
  rules.forEach((rule, index) => {
    for (const [id, text] of Object.entries(rule.meta.messages)) messages[`${id}${index}`] = text;
  });
  return {
    meta: { type: "problem", schema: [], messages },
    create(context) {
      const merged = {};
      rules.forEach((rule, index) => {
        const visitors = rule.create({
          physicalFilename: context.physicalFilename,
          report: (descriptor) => context.report({ ...descriptor, messageId: `${descriptor.messageId}${index}` }),
        });
        for (const [key, visit] of Object.entries(visitors)) {
          const earlier = merged[key];
          merged[key] = earlier
            ? (node) => {
                earlier(node);
                visit(node);
              }
            : visit;
        }
      });
      return merged;
    },
  };
}

function noHttpReplies({ typeNames, message }) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: { forbidden: `"{{ name }}" is not allowed here. ${message}` },
    },
    create(context) {
      return {
        TSTypeReference(node) {
          if (node.typeName.type === "Identifier" && typeNames.includes(node.typeName.name)) {
            context.report({ node, messageId: "forbidden", data: { name: node.typeName.name } });
          }
        },
        CallExpression(node) {
          const callee = node.callee;
          if (callee.type !== "MemberExpression") return;
          const method = staticName(callee.property, callee.computed);
          const first = node.arguments[0];
          if (method === "sendStatus" || (method === "status" && first?.type === "Literal" && typeof first.value === "number")) {
            context.report({ node: callee.property, messageId: "forbidden", data: { name: `.${method}(` } });
          }
        },
      };
    },
  };
}

const MAX_REASON_LINES = 2;

function isCommentDirective(comment) {
  const text = comment.value.trim();
  if (comment.type === "Shebang") return true;
  if (/^(oxlint|eslint)-(disable|enable)\b/.test(text)) return true;
  if (comment.type !== "Line") return false;
  return text.startsWith("@ts-expect-error") || /^\/\s*<reference\s/.test(comment.value);
}

function commentPolicy({ testFolders, message }) {
  return {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        unprefixed: `A comment here must start with {{ prefixes }}. ${message}`,
        block: `Block comments (/* */ and /** */) are not allowed here: write a // line comment starting with {{ prefixes }}. ${message}`,
        tooLong: `A {{ prefixes }} comment is at most ${MAX_REASON_LINES} lines. ${message}`,
      },
    },
    create(context) {
      const file = path.resolve(context.physicalFilename);
      const inTests = testFolders.some((folder) => file.startsWith(path.resolve(repoRoot, folder) + path.sep));
      const prefixes = inTests ? ["WHY:", "DECISION:"] : ["WHY:"];
      const data = { prefixes: prefixes.join(" or ") };

      return {
        Program() {
          const sourceCode = context.sourceCode;
          const text = sourceCode.text;
          let reason = undefined;

          const ownLine = (comment) => {
            const lineStart = text.lastIndexOf("\n", comment.range[0] - 1) + 1;
            return text.slice(lineStart, comment.range[0]).trim() === "";
          };
          const report = (comment, messageId) => context.report({ loc: comment.loc, messageId, data });

          for (const comment of sourceCode.getAllComments()) {
            if (isCommentDirective(comment)) {
              reason = undefined;
              continue;
            }
            if (comment.type !== "Line") {
              reason = undefined;
              report(comment, "block");
              continue;
            }
            const body = comment.value.trim();
            if (prefixes.some((prefix) => body.startsWith(prefix))) {
              reason = ownLine(comment) ? { endLine: comment.loc.end.line, lines: 1 } : undefined;
              continue;
            }
            const continues = reason !== undefined && ownLine(comment) && comment.loc.start.line === reason.endLine + 1;
            if (!continues) {
              reason = undefined;
              report(comment, "unprefixed");
              continue;
            }
            reason = { endLine: comment.loc.end.line, lines: reason.lines + 1 };
            if (reason.lines > MAX_REASON_LINES) {
              reason = undefined;
              report(comment, "tooLong");
            }
          }
        },
      };
    },
  };
}

const COMMENT_POLICY =
  "Keep a comment only when deleting it could let a careful reader lose money or data, or break a protocol or security rule, and no name, type or test can say it. Say what the code does with names, types and tests; put other knowledge in docs/code-notes.md.";

const ROUTES_QUOTE_VIA_COIN_QUOTE =
  "A route prices an invoice in a coin only through src/invoice/coin-quote.ts (quoteInvoice, coinsAtLeastMinimum), and answers each QuoteRefusal in one exhaustive switch. Don't rebuild the price, payer-pays, minimum or deposit steps in a route.";

const NO_HTTP_IN_INVOICE =
  "Invoice and pricing code must not know about HTTP: return a value (coin-quote.ts returns a typed QuoteRefusal) and let the route turn it into a status code and error body.";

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
    "invoice-status-via-module": invoiceStatusViaModule({
      allowedFiles: ["src/invoice/invoice-status"],
      allowedFolders: ["src/database"],
      message:
        "Change an invoice's status only with moveInvoice or moveInvoices from src/invoice/invoice-status.ts (newInvoiceStatus for a new invoice): it writes the status, its time, its log entry and the watch window in one update. Pass the other fields as `set`.",
    }),
    "swap-status-via-deposit-payout": onlyInModule({
      calls: [{ on: "swap", method: "status" }],
      message:
        "Only src/invoice/deposit-payout.ts asks the swap provider for a swap's status (followSwap). Give your flow a PayoutSlot and call followSwap.",
    }),
    "late-note-via-deposit-payout": onlyInModule({
      names: ["LATE_PAYMENT_NOTE_PREFIX"],
      textPrefixes: ["Late payment:"],
      message:
        "Only src/invoice/deposit-payout.ts keeps the late-payment note (reviewNote), and only the TON adapter writes one. Write review notes with reviewNote(current, text).",
    }),
    "invoice-without-http": allOf(
      forbidImports({ modules: ["express"], folders: ["src/routes", "src/middleware"], message: NO_HTTP_IN_INVOICE }),
      noHttpReplies({ typeNames: ["Response", "Request", "NextFunction", "RequestHandler"], message: NO_HTTP_IN_INVOICE }),
    ),
    "routes-quote-via-coin-quote": allOf(
      forbidImports({
        files: [
          "src/invoice/payer-pays",
          "src/invoice/minimum-amount",
          "src/invoice/new-deposit",
          "src/invoice/network-cost",
          "src/invoice/price.function",
          "src/invoice/fx-rates",
        ],
        message: ROUTES_QUOTE_VIA_COIN_QUOTE,
      }),
      onlyInModule({ names: ["lockPrice"], message: ROUTES_QUOTE_VIA_COIN_QUOTE }),
    ),
    "saved-tx-lookup-via-port": onlyInModule({
      textPrefixes: ["eth_getTransactionReceipt", "eth_getTransactionByHash", "/walletsolidity/gettransactioninfobyid", "getSignatureStatuses"],
      message:
        "A saved transaction is looked up only in its chain's port file (src/transactions/evm-saved-tx.ts, tron-saved-tx.ts, sol-saved-tx.ts), whose answers go through savedTxFate in src/chains/saved-tx-fate.ts. Call evmSavedTxFate, tronSavedTxFate or solSavedTxFate and act on its verdict; never decide that a transaction is lost yourself.",
    }),
    "payout-via-deposit-payout": onlyInModule({
      names: ["payoutSplit", "payIntoSwap", "seenDelivery", "hintSwapStart"],
      calls: [{ method: "payout" }],
      message:
        "Money leaves a deposit only through src/invoice/deposit-payout.ts (sendPayout, followSwap), which builds the fee split once. Give your flow a PayoutSlot instead of calling the adapter or the swap steps yourself.",
    }),
    "comment-policy": commentPolicy({ testFolders: ["tests"], message: COMMENT_POLICY }),
  },
};
