import { parse } from "acorn";

import type {
  CommentNode,
  Node,
  ParsedProgram,
  ParseOptions,
  ProgramNode,
} from "./ast-types.js";
import type { ParserAdapter } from "./parser-adapter.js";

/**
 * Acorn-backed {@link ParserAdapter} for standard ECMAScript.
 *
 * Acorn is a build-time-only dependency: it never ships inside the generated
 * VM runtime. The adapter normalises Acorn's ESTree output into the minimal
 * project node shapes consumed by the compiler.
 */
export class AcornParserAdapter implements ParserAdapter {
  parse(source: string, options: ParseOptions): ParsedProgram {
    const comments: CommentNode[] = [];

    const ast = parse(source, {
      // Acorn's `ecmaVersion` is a numeric literal union | "latest"; our public
      // type widens it to `number`, so cast at the adapter boundary.
      ecmaVersion: options.ecmaVersion as "latest",
      sourceType: options.sourceType,
      locations: false,
      allowHashBang: options.allowHashBang ?? true,
      checkPrivateFields: options.checkPrivateFields ?? true,
      onComment:
        options.preserveComments === false
          ? undefined
          : (block, text, start, end) => {
              comments.push({
                type: block ? "Block" : "Line",
                value: text,
                start,
                end,
              });
            },
    });

    const program = ast as unknown as ProgramNode & Node;

    return {
      ast: program,
      comments,
      sourceType: options.sourceType,
    };
  }
}
