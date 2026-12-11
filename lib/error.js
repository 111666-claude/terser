/***********************************************************************

  A JavaScript tokenizer / parser / beautifier / compressor.
  https://github.com/mishoo/UglifyJS2

  -------------------------------- (C) ---------------------------------

                           Author: Mihai Bazon
                         <mihai.bazon@gmail.com>
                       http://mihai.bazon.net/blog

  Distributed under the BSD license:

    Copyright 2012 (c) Mihai Bazon <mihai.bazon@gmail.com>

    Redistribution and use in source and binary forms, with or without
    modification, are permitted provided that the following conditions
    are met:

        * Redistributions of source code must retain the above
          copyright notice, this list of conditions and the following
          disclaimer.

        * Redistributions in binary form must reproduce the above
          copyright notice, this list of conditions and the following
          disclaimer in the documentation and/or other materials
          provided with the distribution.

    THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDER “AS IS” AND ANY
    EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
    IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
    PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER BE
    LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY,
    OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
    PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA,
    OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
    THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR
    TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF
    THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF
    SUCH DAMAGE.

 ***********************************************************************/

// Stable, machine-readable error codes for failures that occur while Terser
// is parsing or compressing input.
//
// Batch callers (build queues, CI wrappers, ...) must branch on these
// `code` values together with the positional fields (`line`/`col`/`pos`)
// instead of matching against `error.message`: messages are human-facing
// and may change between releases, while codes are part of the public API.
export const TerserErrorCode = {
    // A constant expression could not be evaluated to a value during
    // compression. This is a compression/evaluation failure, not a syntax
    // error: parse errors keep `name === "SyntaxError"` (JS_Parse_Error).
    CONSTANT_EVALUATION_FAILED: "CONSTANT_EVALUATION_FAILED",
    // Evaluating `left % right` where both sides are BigInt and `right`
    // is zero. The JavaScript engine raises a native RangeError
    // ("Division by zero") for this at runtime and during constant folding.
    BIGINT_MODULO_BY_ZERO: "BIGINT_MODULO_BY_ZERO",
    // Evaluating BigInt `/` with a zero divisor. The compressor currently
    // leaves such expressions untouched, but the code is reserved for
    // callers that want to classify the same class of failure.
    BIGINT_DIVISION_BY_ZERO: "BIGINT_DIVISION_BY_ZERO",
};

// Extract terser token coordinates from an AST node. `line` is 1-based and
// `col`/`pos` are 0-based, matching JS_Parse_Error and the CLI output.
function position_from_node(node) {
    const start = node && node.start;
    if (!start) return null;
    return {
        filename: start.file == null ? undefined : start.file,
        line: start.line,
        col: start.col,
        pos: start.pos,
    };
}

// Base class for all public, coded Terser errors. Unlike the native
// RangeError leaked by the BigInt arithmetic, instances carry a stable
// `code` and the source location of the offending expression.
class TerserError extends Error {
    constructor(message, options) {
        super(message);
        options = options || {};

        this.name = "TerserError";
        this.code = options.code || TerserErrorCode.CONSTANT_EVALUATION_FAILED;

        const position = options.node ? position_from_node(options.node) : null;
        const filename = options.filename != null
            ? options.filename
            : position && position.filename;
        const line = options.line != null ? options.line : position && position.line;
        const col = options.col != null ? options.col : position && position.col;
        const pos = options.pos != null ? options.pos : position && position.pos;

        if (filename != null) this.filename = filename;
        if (line != null) this.line = line;
        if (col != null) {
            // Terser's native coordinate is 0-based (`col`); `column` is the
            // same location in the 1-based convention used by many editors.
            this.col = col;
            this.column = col + 1;
        }
        if (pos != null) this.pos = pos;
        if (options.operator != null) this.operator = options.operator;
        if (options.cause != null) this.cause = options.cause;

        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, TerserError);
        }
    }
}

// Raised when constant folding encounters an expression whose evaluation is
// invalid (for example `1n % 0n`). It is intentionally a distinct type from
// JS_Parse_Error so build queues can tell syntax errors apart from constant
// evaluation failures.
class ConstantEvaluationError extends TerserError {
    constructor(message, options) {
        super(message, Object.assign({
            code: TerserErrorCode.CONSTANT_EVALUATION_FAILED,
        }, options));
        this.name = "ConstantEvaluationError";
    }
}

// Specific failure for BigInt modulo by zero. `node` should be the
// AST_Binary expression (its `start` token anchors the reported position);
// `cause` optionally carries the original native RangeError.
class BigIntModuloByZeroError extends ConstantEvaluationError {
    constructor(node, cause) {
        super("BigInt modulo by zero", {
            code: TerserErrorCode.BIGINT_MODULO_BY_ZERO,
            node,
            operator: "%",
            cause,
        });
        this.name = "BigIntModuloByZeroError";
    }
}

export {
    TerserError,
    ConstantEvaluationError,
    BigIntModuloByZeroError,
    position_from_node,
};
