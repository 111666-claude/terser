import assert from "assert";
import {
    minify,
    minify_sync,
    TerserError,
    ConstantEvaluationError,
    BigIntModuloByZeroError,
    TerserErrorCode,
} from "../../main.js";
import { parse, JS_Parse_Error } from "../../lib/parse.js";
import { Compressor } from "../../lib/compress/index.js";

// The acceptance scenario from the task: a build queue feeds expressions to
// the compressor one at a time. The three representative inputs run in order:
//   1. an ordinary expression,
//   2. a non-zero BigInt modulo (constant-foldable),
//   3. a BigInt modulo by zero (constant-evaluation failure).
const PLAIN_EXPRESSION = "var ordinary = 1 + 2;";
const BIGINT_MOD_NONZERO = "var nonzero = 10n % 3n;";
const BIGINT_MOD_ZERO = "var zero = 1n % 0n;";
const NEXT_VALID = "var next = 2 + 3;";

// Read only the public error object. Never branch on the exception text:
// `message` is human-facing and not a stability contract.
function describe_error(error) {
    return {
        name: error && error.name,
        code: error && error.code,
        line: error && error.line,
        col: error && error.col,
        pos: error && error.pos,
        filename: error && error.filename,
        operator: error && error.operator,
    };
}

function run_sync(code) {
    try {
        return { status: "fulfilled", value: minify_sync(code, { compress: true }) };
    } catch (error) {
        return { status: "rejected", error };
    }
}

// A minimal sequential build queue around the synchronous public API.
// Each item is isolated: one failure is captured as a result and never
// prevents the following item from being processed.
class SequentialBuildQueue {
    constructor() {
        this.calls = 0;
    }

    run_batch(inputs) {
        return inputs.map((code) => {
            this.calls++;
            return run_sync(code);
        });
    }
}

// Async counterpart with cooperative cancellation. Cancellation is checked
// between items; a cancelled batch must not leave any shared compressor
// state behind.
class AsyncBuildQueue {
    async run_batch(inputs, signal) {
        const results = [];
        for (const code of inputs) {
            if (signal && signal.cancelled) {
                results.push({ status: "cancelled", code });
                continue;
            }
            try {
                const result = await minify(code, { compress: true });
                results.push({ status: "fulfilled", code: result.code });
            } catch (error) {
                results.push({ status: "rejected", error: describe_error(error) });
            }
        }
        return results;
    }
}

function assert_stable_mod_zero_error(error, source) {
    assert.ok(error instanceof Error, "thrown value must be an Error");
    assert.ok(error instanceof TerserError, "must be a public TerserError");
    assert.ok(
        error instanceof ConstantEvaluationError,
        "must classify as a constant evaluation failure"
    );
    assert.ok(
        error instanceof BigIntModuloByZeroError,
        "must be the BigInt modulo-by-zero error subtype"
    );

    // Stable machine-readable code (the queue branches on this, not message).
    assert.strictEqual(error.name, "BigIntModuloByZeroError");
    assert.strictEqual(error.code, TerserErrorCode.BIGINT_MODULO_BY_ZERO);
    assert.strictEqual(error.code, "BIGINT_MODULO_BY_ZERO");
    assert.notStrictEqual(error.name, "SyntaxError");

    // Stable location in the source. Terser coordinates: line is 1-based,
    // col/pos are 0-based and anchor at the start of the modulo expression.
    assert.ok(Number.isInteger(error.line) && error.line >= 1, "line");
    assert.ok(Number.isInteger(error.col) && error.col >= 0, "col");
    assert.ok(Number.isInteger(error.pos) && error.pos >= 0, "pos");
    assert.strictEqual(error.column, error.col + 1);
    assert.strictEqual(error.operator, "%");
    assert.strictEqual(source.charAt(error.pos), "1", "position anchors the expression");

    // The public fields survive structured serialization, like a queue
    // persisting the failure record.
    const serialized = JSON.parse(JSON.stringify(error));
    assert.strictEqual(serialized.code, error.code);
    assert.strictEqual(serialized.line, error.line);
    assert.strictEqual(serialized.col, error.col);
    assert.strictEqual(serialized.pos, error.pos);

    // The same input always yields the same code and location.
    let second;
    try {
        minify_sync(source);
        throw new Error("second evaluation should have failed");
    } catch (again) {
        second = again;
    }
    assert.deepStrictEqual(describe_error(second), describe_error(error));
}

describe("BigInt modulo by zero error semantics", function() {
    it("folds ordinary expressions and non-zero BigInt modulo", function() {
        assert.strictEqual(minify_sync(PLAIN_EXPRESSION).code, "var ordinary=3;");
        assert.strictEqual(minify_sync(BIGINT_MOD_NONZERO).code, "var nonzero=1n;");
        assert.strictEqual(minify_sync("var still_nonzero = 1n % 2n;").code, "var still_nonzero=1n;");
        // A computed non-zero divisor is folded through the same path.
        assert.strictEqual(
            minify_sync("var computed = 10n % (2n + 1n);").code,
            "var computed=1n;"
        );
    });

    it("throws a coded, positioned public error for BigInt modulo zero (sync)", function() {
        assert.throws(
            () => minify_sync(BIGINT_MOD_ZERO),
            (error) => {
                assert_stable_mod_zero_error(error, BIGINT_MOD_ZERO);
                return true;
            }
        );
    });

    it("rejects with the same coded error through the async minify API", async function() {
        await assert.rejects(
            () => minify(BIGINT_MOD_ZERO),
            (error) => {
                assert_stable_mod_zero_error(error, BIGINT_MOD_ZERO);
                return true;
            }
        );
    });

    it("reports the position on later lines correctly", function() {
        const source = "var first = 1;\nvar bad =\n  1n % 0n;";
        try {
            minify_sync(source);
            throw new Error("expected throw");
        } catch (error) {
            assert.strictEqual(error.code, "BIGINT_MODULO_BY_ZERO");
            assert.strictEqual(error.line, 3);
            assert.strictEqual(error.col, 2);
            assert.strictEqual(error.pos, source.indexOf("1n % 0n"));
        }
    });

    it("does not confuse the evaluation failure with a syntax error", function() {
        assert.throws(
            () => minify_sync("var broken = ;"),
            (error) => error instanceof JS_Parse_Error
                && error.name === "SyntaxError"
                && error.code === undefined
        );
        assert.throws(
            () => minify_sync(BIGINT_MOD_ZERO),
            (error) => !(error instanceof JS_Parse_Error)
                && error.name !== "SyntaxError"
                && typeof error.code === "string"
        );
    });

    it("returns no partial code on failure and keeps the compressor usable", async function() {
        const outcome = run_sync(BIGINT_MOD_ZERO);
        assert.strictEqual(outcome.status, "rejected");
        assert.strictEqual(outcome.value, undefined);
        assert.ok(outcome.error);

        // The next valid input through the same entrypoint succeeds with the
        // expected optimized output and is not affected by the failure.
        assert.strictEqual(minify_sync(NEXT_VALID).code, "var next=5;");
        const asyncResult = await minify(PLAIN_EXPRESSION);
        assert.strictEqual(asyncResult.code, "var ordinary=3;");
    });

    it("lets one Compressor instance continue after a failed compression", function() {
        const compressor = new Compressor({}, {});

        assert.throws(
            () => compressor.compress(parse(BIGINT_MOD_ZERO)),
            (error) => error instanceof BigIntModuloByZeroError
                && error.code === "BIGINT_MODULO_BY_ZERO"
        );
        // Walker/scope state was reset by the failed run.
        assert.strictEqual(compressor.stack.length, 0);

        const nonzero = compressor.compress(parse(BIGINT_MOD_NONZERO));
        assert.strictEqual(nonzero.print_to_string(), "var nonzero=1n;");

        const plain = compressor.compress(parse(PLAIN_EXPRESSION));
        assert.strictEqual(plain.print_to_string(), "var ordinary=3;");

        // And a further failing input on the same instance still reports the
        // stable error rather than a state-corruption failure.
        assert.throws(
            () => compressor.compress(parse("1n % 0n;")),
            (error) => error.code === "BIGINT_MODULO_BY_ZERO" && error.pos === 0
        );
    });
});

describe("build queue lifecycle around BigInt modulo zero", function() {
    it("runs plain, non-zero mod and zero mod in order and isolates each item", function() {
        const queue = new SequentialBuildQueue();
        const outcomes = queue.run_batch([
            PLAIN_EXPRESSION,
            BIGINT_MOD_NONZERO,
            BIGINT_MOD_ZERO,
            NEXT_VALID,
        ]);

        assert.deepStrictEqual(outcomes.map((o) => o.status), [
            "fulfilled",
            "fulfilled",
            "rejected",
            "fulfilled",
        ]);
        assert.strictEqual(outcomes[0].value.code, "var ordinary=3;");
        assert.strictEqual(outcomes[1].value.code, "var nonzero=1n;");
        assert.strictEqual(outcomes[2].error.code, "BIGINT_MODULO_BY_ZERO");
        assert.strictEqual(outcomes[2].error.line, 1);
        assert.strictEqual(outcomes[3].value.code, "var next=5;");

        // The queue (and the compressor behind it) handles another batch.
        const follow_up = queue.run_batch([PLAIN_EXPRESSION, NEXT_VALID]);
        assert.strictEqual(follow_up[0].value.code, "var ordinary=3;");
        assert.strictEqual(follow_up[1].value.code, "var next=5;");
    });

    it("keeps async batch results independent of the illegal expression", async function() {
        const queue = new AsyncBuildQueue();
        const results = await queue.run_batch([
            PLAIN_EXPRESSION,
            BIGINT_MOD_NONZERO,
            BIGINT_MOD_ZERO,
            NEXT_VALID,
        ], { cancelled: false });

        assert.strictEqual(results[0].status, "fulfilled");
        assert.strictEqual(results[0].code, "var ordinary=3;");
        assert.strictEqual(results[1].code, "var nonzero=1n;");
        assert.strictEqual(results[2].status, "rejected");
        assert.strictEqual(results[2].error.code, "BIGINT_MODULO_BY_ZERO");
        assert.strictEqual(results[3].status, "fulfilled");
        assert.strictEqual(results[3].code, "var next=5;");
    });

    it("treats a pre-cancelled batch as skipped without touching compression state", async function() {
        const queue = new AsyncBuildQueue();
        const signal = { cancelled: true };
        const results = await queue.run_batch([PLAIN_EXPRESSION, BIGINT_MOD_ZERO], signal);
        assert.deepStrictEqual(results.map((r) => r.status), ["cancelled", "cancelled"]);

        // A later, live batch on the same queue/process is unaffected.
        const live = await queue.run_batch([PLAIN_EXPRESSION, BIGINT_MOD_ZERO, NEXT_VALID], {
            cancelled: false,
        });
        assert.strictEqual(live[0].code, "var ordinary=3;");
        assert.strictEqual(live[1].status, "rejected");
        assert.strictEqual(live[1].error.code, "BIGINT_MODULO_BY_ZERO");
        assert.strictEqual(live[2].code, "var next=5;");

        // And the synchronous entrypoint still works after all of the above.
        assert.strictEqual(minify_sync("var last = 1 + 1;").code, "var last=2;");
    });
});
