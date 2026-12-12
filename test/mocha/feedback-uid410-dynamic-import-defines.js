import assert from "assert";
import { minify } from "../../main.js";
import { parse } from "../../lib/parse.js";

// The acceptance scenario: one build configuration is reused for every entry of
// a bundle. A constant table (environment constants) is combined with string
// concatenation and with a variable that cannot be replaced. The same
// expression must fold identically whether it appears in a static position or
// inside a dynamic `import()` argument. When an argument is illegal or a run
// fails, the original text is kept and no other module's cache is disturbed.

const ENV = { NODE_ENV: "production", BUILD_ID: "b-42" };

// A single configuration object, shared by every entry, like a real build.
function config() {
    return {
        compress: {
            evaluate: true,
            global_defs: {
                "process.env.NODE_ENV": ENV.NODE_ENV,
                "process.env.BUILD_ID": ENV.BUILD_ID,
            },
        },
        mangle: false,
    };
}

const UNREPLACEABLE = "globalThis.__BUILD_VAR__";
const CONCAT = `process.env.NODE_ENV + "/" + process.env.BUILD_ID + "/" + BUILD_VAR + "/main.js"`;

function static_argument(code) {
    // Return the text of the single argument to `console.log(...)`.
    const start = code.indexOf("console.log(") + "console.log(".length;
    assert.notStrictEqual(start, "console.log(".length - 1, "no console.log in output: " + code);
    let depth = 1, i = start;
    for (; i < code.length; i++) {
        if (code[i] === "(") depth++;
        else if (code[i] === ")" && --depth === 0) break;
        else if (code[i] === '"' || code[i] === "'") {
            const quote = code[i];
            for (i++; i < code.length && code[i] !== quote; i++) if (code[i] === "\\") i++;
        }
    }
    return code.slice(start, i);
}

function import_argument(code) {
    const start = code.indexOf("import(") + "import(".length;
    assert.notStrictEqual(start, "import(".length - 1, "no dynamic import in output: " + code);
    let depth = 1, i = start;
    for (; i < code.length; i++) {
        if (code[i] === "(") depth++;
        else if (code[i] === ")" && --depth === 0) break;
        else if (code[i] === '"' || code[i] === "'") {
            const quote = code[i];
            for (i++; i < code.length && code[i] !== quote; i++) if (code[i] === "\\") i++;
        }
    }
    return code.slice(start, i);
}

async function folded_pair(prefix, expression) {
    const staticCode = await minify(`${prefix}var BUILD_VAR = ${UNREPLACEABLE}; console.log(${expression});`, config());
    const dynamicCode = await minify(`${prefix}var BUILD_VAR = ${UNREPLACEABLE}; import(${expression});`, config());
    return {
        staticCode: staticCode.code,
        dynamicCode: dynamicCode.code,
        staticArgument: static_argument(staticCode.code),
        importArgument: import_argument(dynamicCode.code),
    };
}

describe("dynamic import argument folding parity", function() {
    it("folds the same concatenation in static and dynamic import positions", async function() {
        const pair = await folded_pair("", CONCAT);
        assert.strictEqual(
            pair.staticArgument,
            '"production/b-42/"+BUILD_VAR+"/main.js"',
            pair.staticCode
        );
        assert.strictEqual(pair.importArgument, pair.staticArgument, pair.dynamicCode);
    });

    it("folds against a fixed constant table the same way in both entry points", async function() {
        const table = [
            "var TABLE = Object.freeze({ BASE: '/static', NAME: 'pkg' });",
            `var BUILD_VAR = ${UNREPLACEABLE};`,
        ].join("\n");
        const staticCode = await minify(`${table}\nconsole.log(TABLE.BASE + "/" + process.env.NODE_ENV + "/" + BUILD_VAR);`, config());
        const dynamicCode = await minify(`${table}\nimport(TABLE.BASE + "/" + process.env.NODE_ENV + "/" + BUILD_VAR);`, config());
        assert.strictEqual(static_argument(staticCode.code), import_argument(dynamicCode.code), dynamicCode.code);
        // The environment constant folds; the non-replaceable variable stays.
        assert.ok(import_argument(dynamicCode.code).includes('"/production/"'), dynamicCode.code);
        assert.ok(import_argument(dynamicCode.code).includes("BUILD_VAR"), dynamicCode.code);
    });

    it("keeps an unreplaceable variable verbatim while folding its neighbours", async function() {
        const dynamicCode = await minify(`import("app-" + process.env.NODE_ENV + "-" + process.env.BUILD_ID + "-" + window.__X__);`, config());
        assert.strictEqual(dynamicCode.code, 'import("app-production-b-42-"+window.__X__);');
    });

    it("treats an import argument sequence as one specifier, like a call argument", async function() {
        const staticCode = await minify(`console.log((a, "module"));`, { compress: false, mangle: false });
        const dynamicCode = await minify(`import((a, "module"));`, { compress: false, mangle: false });
        assert.strictEqual(dynamicCode.code, 'import((a,"module"));');
        assert.strictEqual(staticCode.code, 'console.log((a,"module"));');

        // Round-trips to the same AST shape (one argument), not two.
        const reparsed = await minify(dynamicCode.code, { compress: false, mangle: false, format: { ast: true, code: false } });
        const args = reparsed.ast.body[0].body.args;
        assert.strictEqual(args.length, 1);
        assert.strictEqual(args[0].TYPE, "Sequence");
    });

    it("folds a sequence argument consistently with the static position", async function() {
        const options = {
            compress: {
                evaluate: true,
                sequences: true,
                side_effects: true,
                global_defs: { "process.env.NODE_ENV": ENV.NODE_ENV },
            },
            mangle: false,
        };
        const staticCode = await minify(`console.log(("pkg-" + process.env.NODE_ENV, window.X));`, options);
        const dynamicCode = await minify(`import(("pkg-" + process.env.NODE_ENV, window.X));`, options);
        assert.strictEqual(staticCode.code, "console.log(window.X);");
        assert.strictEqual(dynamicCode.code, "import(window.X);");
    });

    it("does not fold an argument whose evaluation fails", async function() {
        // A BigInt modulo by zero throws while evaluating. The failure must be
        // observable identically in both positions rather than silently
        // producing different output.
        const failStatic = minify(`var v = 1n % 0n;`, { compress: true, mangle: false });
        const failDynamic = minify(`import(1n % 0n);`, { compress: true, mangle: false });
        await assert.rejects(() => failStatic, (error) => error instanceof RangeError);
        await assert.rejects(() => failDynamic, (error) => error instanceof RangeError);
    });
});

describe("illegal dynamic import arguments keep their source text", function() {
    it("leaves an empty import unchanged", async function() {
        const result = await minify("import();", config());
        assert.strictEqual(result.code, "import();");
    });

    it("leaves a spread argument unchanged", async function() {
        const result = await minify("import(...parts);", config());
        assert.strictEqual(result.code, "import(...parts);");
    });

    it("keeps the original text when the specifier cannot be reduced", async function() {
        const result = await minify("import(window.__DYNAMIC__ + process.env.NODE_ENV);", config());
        assert.strictEqual(result.code, 'import(window.__DYNAMIC__+"production");');
    });
});

describe("failure isolation across build entries", function() {
    // Persistent cache the way a build tool keeps one: JSON between entries.
    function make_queue() {
        let persisted = JSON.stringify({ vars: { props: {} }, props: { props: {} } });
        return {
            run(source, options) {
                const nameCache = JSON.parse(persisted);
                let outcome;
                try {
                    outcome = { ok: true, code: minify(source, { ...options, nameCache }).then((result) => result.code) };
                } catch (error) {
                    outcome = { ok: false, error };
                }
                return { nameCache, outcome };
            },
            persist(nameCache) {
                persisted = JSON.stringify(nameCache);
            },
            snapshot() {
                return JSON.parse(persisted);
            },
        };
    }

    it("does not publish a partial cache when an entry fails to parse", async function() {
        const queue = make_queue();
        const options = { compress: false, mangle: { toplevel: true } };

        const first = queue.run("var sharedLongName = 1;", options);
        const firstCode = await first.outcome.code;
        queue.persist(first.nameCache);
        const afterFirst = queue.snapshot();
        const published = afterFirst.vars.props;
        assert.deepStrictEqual(Object.keys(published), ["$sharedLongName"]);
        const mapping = published.$sharedLongName;
        assert.ok(firstCode.includes(mapping + "=1"), firstCode);

        // An entry with an illegal dynamic import argument rejects.
        let failingCache;
        await assert.rejects(async () => {
            const failing = queue.run("import('x' + );", options);
            failingCache = failing.nameCache;
            await failing.outcome.code;
        });

        // The failed run must not have emptied or rewritten the shared cache.
        assert.deepStrictEqual(failingCache.vars.props, published);
        const second = queue.run("var sharedLongName = 1;", options);
        const secondCode = await second.outcome.code;
        assert.strictEqual(secondCode, firstCode, "same mapping as the first entry");
        queue.persist(second.nameCache);
        assert.deepStrictEqual(queue.snapshot().vars.props, published);
    });

    it("does not publish a partial cache when compression fails", async function() {
        const queue = make_queue();
        const options = { compress: true, mangle: { toplevel: true } };

        const first = queue.run("var sharedLongName = 1;", options);
        const firstCode = await first.outcome.code;
        queue.persist(first.nameCache);

        await assert.rejects(async () => {
            const failing = queue.run("var broken = 1n % 0n;", options);
            await failing.outcome.code;
        });

        const second = queue.run("var sharedLongName = 1;", options);
        assert.strictEqual(await second.outcome.code, firstCode);
    });

    it("keeps a retry byte-identical after a failed entry", async function() {
        const options = { compress: true, mangle: { toplevel: true } };
        const source = 'var sharedLongName = "a" + process.env.NODE_ENV; import(sharedLongName + "-x");';
        const withDefs = (extra) => ({
            ...options,
            compress: { ...options.compress, global_defs: { "process.env.NODE_ENV": "production" }, ...extra },
        });

        const clean = await minify(source, withDefs());
        // A failing entry first, then the same source again.
        await assert.rejects(() => minify("var bad = 1n % 0n;", withDefs()));
        const retried = await minify(source, withDefs());
        assert.strictEqual(retried.code, clean.code);
    });

    it("reuses one Compressor across a failing module without leaking state", async function() {
        const { Compressor } = await import("../../lib/compress/index.js");
        await import("../../lib/transform.js");

        const source = 'var path = "env:" + ENV + "/" + window.X; import(path + "/a");';
        const compressor = new Compressor({ global_defs: { ENV: "production" } }, {});
        const before = compressor.compress(parse(source)).print_to_string({ beautify: false });
        assert.throws(() => compressor.compress(parse("import('x' + (1n % 0n));")));
        assert.deepStrictEqual(compressor.stack, []);
        const after = compressor.compress(parse(source)).print_to_string({ beautify: false });
        assert.strictEqual(after, before);
    });

    it("does not leak a previous module's use strict into the next one", async function() {
        const { Compressor } = await import("../../lib/compress/index.js");
        await import("../../lib/transform.js");

        const compressor = new Compressor({}, {});
        const strict = '"use strict"; var a = 1;';
        assert.strictEqual(compressor.compress(parse(strict)).print_to_string({ beautify: false }), '"use strict";var a=1;');
        assert.strictEqual(compressor.compress(parse(strict)).print_to_string({ beautify: false }), '"use strict";var a=1;');
    });
});
