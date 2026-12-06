import type { ParsedProgram, ParseOptions } from "./ast-types.js";

/**
 * Abstraction over a concrete parser.
 *
 * The rest of the compiler depends on this interface rather than on Acorn (or
 * any other parser). Future adapters (Babel, Meriyah, ...) can be added without
 * touching the IR, bytecode or runtime layers.
 */
export interface ParserAdapter {
  parse(source: string, options: ParseOptions): ParsedProgram;
}
