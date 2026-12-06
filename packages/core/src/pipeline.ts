import { resolveDirective } from "./frontend/ast/directives.js";
import type { DirectiveKind } from "./frontend/ast/directives.js";
import { collectFunctions } from "./frontend/ast/visitor.js";
import { checkEligibility } from "./analysis/eligibility.js";
import { warning, type Diagnostic } from "./diagnostics/diagnostic.js";
import { AcornParserAdapter } from "./frontend/parser/acorn-adapter.js";
import type {
  CommentNode,
  FunctionLikeNode,
  ParseOptions,
  SourceType,
} from "./frontend/parser/ast-types.js";

export interface FunctionCandidate {
  readonly name: string | null;
  readonly start: number;
  readonly end: number;
  readonly paramCount: number;
  readonly directive: DirectiveKind | null;
  readonly eligible: boolean;
  readonly reason?: string;
}

export interface CandidateReport {
  readonly sourceType: SourceType;
  readonly functions: readonly FunctionCandidate[];
  readonly diagnostics: readonly Diagnostic[];
}

export interface FindCandidatesOptions {
  readonly sourceType?: SourceType;
  readonly ecmaVersion?: ParseOptions["ecmaVersion"];
}

const DEFAULT_PARSE_OPTIONS: ParseOptions = {
  sourceType: "module",
  ecmaVersion: "latest",
  preserveComments: true,
};

/**
 * M0 capability: parse a source file and report virtualizable function
 * candidates together with the reason each candidate is accepted or rejected.
 */
export function findVirtualizationCandidates(
  source: string,
  options: FindCandidatesOptions = {},
): CandidateReport {
  const parseOptions: ParseOptions = {
    ...DEFAULT_PARSE_OPTIONS,
    sourceType: options.sourceType ?? DEFAULT_PARSE_OPTIONS.sourceType,
    ecmaVersion: options.ecmaVersion ?? DEFAULT_PARSE_OPTIONS.ecmaVersion,
  };

  const parser = new AcornParserAdapter();
  const { ast, comments } = parser.parse(source, parseOptions);
  const functions = collectFunctions(ast);

  const diagnostics: Diagnostic[] = [];
  const candidates: FunctionCandidate[] = functions.map((fn) =>
    toCandidate(fn, comments, source, diagnostics),
  );

  return {
    sourceType: parseOptions.sourceType,
    functions: candidates,
    diagnostics,
  };
}

function toCandidate(
  fn: FunctionLikeNode,
  comments: readonly CommentNode[],
  source: string,
  diagnostics: Diagnostic[],
): FunctionCandidate {
  const directive = resolveDirective(fn, comments, source);
  const eligibility = checkEligibility(fn);

  if (directive === "virtualize" && !eligibility.eligible) {
    diagnostics.push(
      warning(
        "BYV001",
        `function "${functionName(fn)}" marked @virtualize but is not eligible: ${eligibility.reason}`,
        { start: fn.start, end: fn.end },
      ),
    );
  }

  return {
    name: functionName(fn),
    start: fn.start,
    end: fn.end,
    paramCount: fn.params.length,
    directive,
    eligible: eligibility.eligible,
    reason: eligibility.reason,
  };
}

function functionName(fn: FunctionLikeNode): string {
  const id = fn.id as { name?: unknown } | null;
  return id && typeof id.name === "string" ? id.name : "<anonymous>";
}
