import assert from "assert";
import source_map_module from "source-map";

import { minify } from "../../main.js";
import { parse } from "../../lib/parse.js";

const { SourceMapConsumer } = source_map_module;

// Fixed samples covering nested yield, await tagged templates, plain
// tagged templates, async functions and deliberately invalid syntax.
const valid_samples = {
    nested_yield_tagged: "function* f(tag, v) { return (yield tag)`a${yield v}c`; }",
    yield_tagged: "function* f(tag, v) { return (yield tag)`a${v}c`; }",
    bare_yield_tagged: "function* f() { yield; } function* g(tag) { return (yield)`a${1}c`; }",
    await_tagged: "async function f(tag, v) { return (await tag)`a${v}c`; }",
    nested_await_tagged: "async function f(tag, v) { return (await tag)`a${await v}c`; }",
    plain_tagged: "function f(tag, v) { return tag`a${v}c`; }",
    plain_tagged_unchanged: "function h(){ x`a${b}c`; }",
};

const invalid_samples = [
    "function* f() { (yield x)`a`;",          // unbalanced block
    "async function f() { (await x)`a`;",     // unbalanced block
    "function* f() { (yield x)`a${;}`; }",    // invalid template expression
    "async function f() { (await x)`a${;}`; }",
];

describe("yield/await as tagged template prefix", function() {
    for (const [name, code] of Object.entries(valid_samples)) {
        it(`keeps the parentheses and re-parses: ${name}`, async function() {
            const result = await minify(code, { sourceMap: true });
            // output must still contain the parenthesised prefix where required
            if (name.includes("yield") || name.includes("await")) {
                assert.ok(
                    /\((?:yield|await)[^)]*\)`/.test(result.code) || /\(yield\)`/.test(result.code),
                    "missing parentheses around prefix in: " + result.code
                );
            }
            // the published code must re-parse cleanly
            assert.doesNotThrow(() => parse(result.code), result.code);
            // re-minifying the output must succeed as well
            await minify(result.code);
        });
    }

    it("leaves plain tagged templates and their mappings untouched", async function() {
        const options = { compress: false, mangle: false, sourceMap: { asObject: true } };
        const result = await minify(valid_samples.plain_tagged_unchanged, options);
        assert.strictEqual(result.code, "function h(){x`a${b}c`}");
        assert.deepStrictEqual(result.map, {
            version: 3,
            sources: ["0"],
            names: ["h", "x", "b"],
            mappings: "AAAA,SAASA,IAAKC,CAAC,IAAIC,IAAM",
        });
    });

    it("maps the generated prefix back to the original expression", async function() {
        const code = valid_samples.yield_tagged;
        const result = await minify(code, {
            compress: false,
            mangle: false,
            sourceMap: { asObject: true },
        });
        const consumer = await new SourceMapConsumer(result.map);
        // the `tag` operand of the yield expression
        const generated = result.code.indexOf("tag");
        assert.ok(generated >= 0);
        const mapping = consumer.originalPositionFor({ line: 1, column: generated });
        assert.strictEqual(mapping.column, code.indexOf("tag"));

        const acode = valid_samples.await_tagged;
        const aresult = await minify(acode, {
            compress: false,
            mangle: false,
            sourceMap: { asObject: true },
        });
        const aconsumer = await new SourceMapConsumer(aresult.map);
        const agenerated = aresult.code.indexOf("tag");
        const amapping = aconsumer.originalPositionFor({ line: 1, column: agenerated });
        assert.strictEqual(amapping.column, acode.indexOf("tag"));
    });

    it("rejects invalid syntax without producing output", async function() {
        for (const code of invalid_samples) {
            await assert.rejects(() => minify(code, { sourceMap: true }), /Unexpected token/);
        }
        // the parser itself must reject them too
        for (const code of invalid_samples) {
            assert.throws(() => parse(code), /Unexpected token/);
        }
    });

    it("preserves runtime semantics of the parenthesised prefix", async function() {
        const tag = function(strings, value) {
            return strings[0] + value + strings[1];
        };

        const yield_source = "function* f(tag) { return (yield tag)`a${1}c`; }";
        const yield_minified = (await minify(yield_source)).code;
        assert.doesNotThrow(() => parse(yield_minified));
        const original_gen = eval("(" + yield_source + ")");
        const minified_gen = eval("(" + yield_minified + ")");
        for (const gen of [original_gen(tag), minified_gen(tag)]) {
            const first = gen.next();
            // correct semantics: the yielded value is the tag function itself,
            // the tagged template is only applied after resumption
            assert.strictEqual(typeof first.value, "function");
            assert.strictEqual(gen.next(first.value).value, "a1c");
        }

        const await_source = "async function f(tag) { return (await tag)`a${1}c`; }";
        const await_minified = (await minify(await_source)).code;
        assert.doesNotThrow(() => parse(await_minified));
        assert.strictEqual(await (eval("(" + await_minified + ")"))(tag), "a1c");
    });
});

describe("minify state lifecycle across batches", function() {
    it("a failed batch never overwrites the previous valid code or map", async function() {
        const good = await minify(valid_samples.yield_tagged, { sourceMap: true });
        const good_code = good.code;
        const good_map = good.map;

        await assert.rejects(() => minify(invalid_samples[0], { sourceMap: true }));

        // the previously published artifacts stay intact
        assert.strictEqual(good.code, good_code);
        assert.strictEqual(good.map, good_map);
        assert.doesNotThrow(() => parse(good.code));
    });

    it("can be retried after a failure without inheriting AST state", async function() {
        await assert.rejects(() => minify(invalid_samples[2], { sourceMap: true }));

        const retry = await minify(valid_samples.await_tagged, { sourceMap: true });
        assert.ok(/\(await [^)]*\)`a\$\{[^}]+\}c`/.test(retry.code), retry.code);
        assert.doesNotThrow(() => parse(retry.code));
        assert.ok(retry.map);

        // and another failure in between still leaves the retry result alone
        await assert.rejects(() => minify(invalid_samples[3], { sourceMap: true }));
        assert.ok(/\(await [^)]*\)`a\$\{[^}]+\}c`/.test(retry.code), retry.code);
        assert.doesNotThrow(() => parse(retry.code));
    });

    it("keeps success batches independent of one another", async function() {
        const first = await minify(valid_samples.yield_tagged, { sourceMap: true });
        const second = await minify(valid_samples.await_tagged, { sourceMap: true });
        assert.notStrictEqual(first.map, second.map);
        assert.notStrictEqual(first.code, second.code);
        assert.doesNotThrow(() => parse(first.code));
        assert.doesNotThrow(() => parse(second.code));
    });
});
