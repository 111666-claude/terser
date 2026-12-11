import assert from "assert";
import { execFile } from "child_process";
import { rmSync, mkdirSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import {
    minify,
    minify_sync,
    PropertyMangleCancelled,
} from "../../main.js";
import { mangle_properties } from "../../lib/propmangle.js";
import "../../lib/transform.js";
import { parse } from "../../lib/parse.js";
import { OutputStream } from "../../lib/output.js";
import { run_code } from "../sandbox.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const cliBin = join(repoRoot, "bin", "terser");
const tmpDir = join(repoRoot, "tmp", "uid407-preserve");

// One object carrying all three kinds of property named in the task:
//   - long-lived private keys that must stay verbatim (the preserve set),
//   - temporary underscore keys that the regex would normally mangle,
//   - properties reached through string literals / bracket access.
const PRESERVE = [
    "_stablePrivate",
    "_protocolKey",
    "__cacheToken",
];

const FIXTURE = `
function buildReport() {
    var record = {
        _stablePrivate: "keep-private",
        _protocolKey: "proto-v1",
        __cacheToken: "cache-token",
        _tempKey: 11,
        _scratch: 22,
        plainName: 33,
        "_externalQuoted": 44
    };
    record["_remoteString"] = 55;
    var dynamicKey = "_dynamicString";
    record[dynamicKey] = 66;
    return [
        record._stablePrivate,
        record._protocolKey,
        record.__cacheToken,
        record._tempKey,
        record._scratch,
        record.plainName,
        record["_externalQuoted"],
        record["_remoteString"],
        record[dynamicKey]
    ].join("|");
}
console.log(buildReport());
`;

const FIXTURE_STDOUT = "keep-private|proto-v1|cache-token|11|22|33|44|55|66\n";

// Deterministic property-name allocator so exact cache mappings can be
// asserted without depending on character-frequency ordering. `fixedNth`
// uses short tokens for tiny snippets; `safeNth` picks names outside the
// default domprops/reserved set (which reserves e.g. p1..p4) so the ordinal
// sequence is not skipped by collision avoidance.
function fixedNth(prefix) {
    return {
        get(n) {
            return prefix + n;
        },
    };
}

function safeNth(tag) {
    return {
        get(n) {
            return "u407" + tag + "_" + n;
        },
    };
}

const FIXED_MAP = {
    _tempKey: "u407p_0",
    _scratch: "u407p_1",
    _externalQuoted: "u407p_2",
    _remoteString: "u407p_3",
};

function preserveOptions(overrides) {
    return {
        compress: false,
        mangle: {
            properties: {
                regex: "^_",
                preserve: PRESERVE.slice(),
                nth_identifier: safeNth("p"),
            },
        },
        ...overrides,
    };
}

// Read the logical old-name -> mangled-name map from a nameCache whether it
// is the exported plain shape ({ props: { $old: new } }) or the internal
// holder whose props is a Map (the state left after a failed run).
function logicalPropsCache(nameCache) {
    const props = nameCache && nameCache.props && nameCache.props.props;
    if (props instanceof Map) return Object.fromEntries(props);
    const result = {};
    for (const key of Object.keys(props || {})) {
        result[key.charAt(0) === "$" ? key.slice(1) : key] = props[key];
    }
    return result;
}

function runCli(args, input) {
    const inputFile = join(tmpDir, "input.js");
    mkdirSync(tmpDir, { recursive: true });
    writeFileSync(inputFile, input, "utf8");
    return new Promise(function(resolve, reject) {
        execFile(process.execPath, [ cliBin ].concat(args, [ inputFile ]), {
            cwd: repoRoot,
            timeout: 30000,
        }, function(error, stdout, stderr) {
            if (error) {
                error.stdout = stdout;
                error.stderr = stderr;
                reject(error);
                return;
            }
            resolve({ stdout, stderr });
        });
    });
}

describe("UID-407 property mangling preserve set", function() {
    after(function() {
        rmSync(tmpDir, { recursive: true, force: true });
    });

    it("runs the fixture with the same behavior before and after mangling", function() {
        assert.strictEqual(run_code(FIXTURE), FIXTURE_STDOUT);
    });

    describe("gate 1: functional correctness and compatibility", function() {
        it("keeps preserve-set keys verbatim while other regex-matching keys are mangled", async function() {
            const nameCache = {};
            const result = await minify(FIXTURE, preserveOptions({ nameCache }));
            const code = result.code;

            // Preserved private/protocol keys survive character-for-character.
            for (const name of PRESERVE) {
                assert.ok(code.includes(name), "preserved key missing in output: " + name + "\n" + code);
            }

            // Matching temporary keys and string keys are renamed everywhere.
            for (const name of [ "_tempKey", "_scratch", "_externalQuoted", "_remoteString" ]) {
                assert.ok(!code.includes(name), "mangled key still present: " + name + "\n" + code);
            }
            // Non-matching ordinary keys are untouched by the regex policy.
            assert.ok(code.includes("plainName"), "non-matching key should remain\n" + code);
            // The variable-driven string key is not a literal member access and
            // stays an external protocol string.
            assert.ok(code.includes('"_dynamicString"'), "dynamic string key should remain\n" + code);

            // Exact deterministic mapping: allocation order follows the tree.
            assert.deepStrictEqual(logicalPropsCache(nameCache), FIXED_MAP);
            const exported = nameCache.props.props;
            assert.deepStrictEqual(Object.keys(exported).sort(), [
                "$_externalQuoted",
                "$_remoteString",
                "$_scratch",
                "$_tempKey",
            ]);
            for (const name of PRESERVE) {
                assert.ok(!("$" + name in exported), "preserved key leaked into nameCache: " + name);
            }

            // Behavioral verification on the compressed output.
            assert.strictEqual(run_code(code), FIXTURE_STDOUT,
                "mangled output changed runtime behavior\n" + code);
        });

        it("accepts the preserve set as a Set and merges it with reserved", async function() {
            const code = "var o = { _keepA: 1, _keepB: 2, _temp: 3 }; console.log(o._keepA + o._keepB + o._temp);";
            const originalStdout = run_code(code);
            assert.strictEqual(originalStdout, "6\n");

            const nameCache = {};
            const result = await minify(code, {
                compress: false,
                nameCache,
                mangle: {
                    properties: {
                        regex: /^_/,
                        preserve: new Set([ "_keepA" ]),
                        reserved: [ "_keepB" ],
                        nth_identifier: fixedNth("q"),
                    },
                },
            });
            assert.ok(result.code.includes("_keepA"), result.code);
            assert.ok(result.code.includes("_keepB"), result.code);
            assert.ok(!result.code.includes("_temp"), result.code);
            assert.ok(result.code.includes("q0"), result.code);
            assert.deepStrictEqual(logicalPropsCache(nameCache), { _temp: "q0" });
            assert.strictEqual(run_code(result.code), originalStdout);

            // A single string is accepted as a one-name preserve set. Only
            // _keepA is protected here; _keepB matches the regex and mangles.
            const single = minify_sync(code, {
                compress: false,
                mangle: {
                    properties: {
                        regex: "^_",
                        preserve: "_keepA",
                        nth_identifier: safeNth("s"),
                    },
                },
            });
            assert.ok(single.code.includes("_keepA"), single.code);
            assert.ok(!single.code.includes("_keepB"), single.code);
            assert.ok(!single.code.includes("_temp"), single.code);
            assert.ok(single.code.includes("u407s_0"), single.code);
            assert.ok(single.code.includes("u407s_1"), single.code);
            assert.strictEqual(run_code(single.code), originalStdout);
        });

        it("mangles quoted string keys and bracket accesses consistently", async function() {
            const code = [
                'var box = { "_externalProto": 7 };',
                'box["_externalProto"] = box["_externalProto"] + 1;',
                'console.log(box["_externalProto"]);',
            ].join("\n");
            const expected = run_code(code);
            const result = await minify(code, {
                compress: false,
                mangle: {
                    properties: {
                        regex: /^_external/,
                        preserve: [ "_stableOther" ],
                        nth_identifier: fixedNth("s"),
                    },
                },
            });
            assert.ok(!result.code.includes("_externalProto"), result.code);
            assert.ok(result.code.includes("s0"), result.code);
            // Both the literal key and every bracket access share one name.
            const occurrences = result.code.match(/\bs0\b/g) || [];
            assert.ok(occurrences.length >= 3, "expected shared mangled name everywhere: " + result.code);
            assert.strictEqual(run_code(result.code), expected);
            assert.strictEqual(expected, "8\n");
        });

        it("keeps the same policy when compression is enabled", async function() {
            // Run the real Compressor first (with hoist_props disabled so the
            // property shape survives) and then property mangling.
            const nameCache = {};
            const result = await minify(FIXTURE, {
                compress: { hoist_props: false },
                nameCache,
                mangle: {
                    properties: {
                        regex: /^_/,
                        preserve: PRESERVE.slice(),
                        nth_identifier: fixedNth("c"),
                    },
                },
            });
            for (const name of PRESERVE) {
                assert.ok(result.code.includes(name), "preserved after compress: " + name + "\n" + result.code);
            }
            for (const name of [ "_tempKey", "_scratch", "_externalQuoted", "_remoteString" ]) {
                assert.ok(!result.code.includes(name), "mangled key survived compression: " + name);
            }
            assert.deepStrictEqual(logicalPropsCache(nameCache), {
                _tempKey: "c0",
                _scratch: "c1",
                _externalQuoted: "c2",
                _remoteString: "c3",
            });
            assert.strictEqual(run_code(result.code), FIXTURE_STDOUT);
        });

        it("applies the same preserve policy under the default compressor", async function() {
            // Full compression (all defaults, including folding of the
            // bracket assignment into the object literal) must not change
            // which keys are preserved or the mapping order.
            const nameCache = {};
            const result = await minify(FIXTURE, preserveOptions({
                compress: {},
                nameCache,
            }));
            for (const name of PRESERVE) {
                assert.ok(result.code.includes(name), "preserved after full compress: " + name + "\n" + result.code);
            }
            for (const name of [ "_tempKey", "_scratch", "_externalQuoted", "_remoteString" ]) {
                assert.ok(!result.code.includes(name), "mangled key survived full compression: " + name);
            }
            // The variable-driven external string stays a literal protocol key.
            assert.ok(result.code.includes('"_dynamicString"'), result.code);
            assert.deepStrictEqual(logicalPropsCache(nameCache), FIXED_MAP);
            assert.strictEqual(run_code(result.code), FIXTURE_STDOUT);
        });

        it("does not change ordinary code without properties", async function() {
            const code = "function add(a, b) { return a + b; }\nconsole.log(add(2, 3));";
            const baseline = await minify(code, { compress: {}, mangle: { toplevel: true } });
            const withPolicy = await minify(code, {
                compress: {},
                mangle: {
                    toplevel: true,
                    properties: {
                        regex: /^_/,
                        preserve: [ "_whatever" ],
                    },
                },
            });
            assert.strictEqual(withPolicy.code, baseline.code);
            assert.strictEqual(run_code(withPolicy.code), "5\n");
        });

        it("works through the CLI with preserve and regex options", async function() {
            const input = 'var o = { _stableCli: "a", _tempCli: 1 };\n'
                + "console.log(o._stableCli + o._tempCli);\n";
            const { stdout } = await runCli([
                "--mangle-props",
                "regex=/^_/,preserve=[_stableCli]",
            ], input);
            assert.ok(stdout.includes("_stableCli"), stdout);
            assert.ok(!stdout.includes("_tempCli"), stdout);
            assert.strictEqual(run_code(stdout), run_code(input));
            assert.strictEqual(run_code(input), "a1\n");
        });
    });

    describe("gate 2: nameCache state lifecycle", function() {
        it("exports a nameCache that applies the same preserve policy", async function() {
            // Simulate a nameCache written by an older run that had no
            // preserve set: the protected name carries a stale mapping.
            const nameCache = {
                props: {
                    props: {
                        "$_stablePrivate": "stale",
                        "$_unrelatedCrossRun": "keepme",
                    },
                },
            };
            const result = await minify(FIXTURE, preserveOptions({ nameCache }));

            assert.ok(result.code.includes("_stablePrivate"));
            const exported = nameCache.props.props;
            // The stale mapping for a now-preserved key is reconciled away.
            assert.ok(!("$_stablePrivate" in exported),
                "preserved key must not be exported as a mapping: " + JSON.stringify(exported));
            // Unrelated entries for names absent from this input are retained
            // so multi-file / incremental cache use keeps working.
            assert.strictEqual(exported["$_unrelatedCrossRun"], "keepme");
            assert.strictEqual(exported["$_tempKey"], FIXED_MAP._tempKey);
            assert.strictEqual(exported["$_remoteString"], FIXED_MAP._remoteString);
            assert.strictEqual(run_code(result.code), FIXTURE_STDOUT);

            // Reusing the exported cache on a second snippet keeps mappings and
            // still honors the preserve policy.
            const second = "var o = { _tempKey: 1, _stablePrivate: 2 }; console.log(o._tempKey, o._stablePrivate);";
            const secondResult = await minify(second, {
                compress: false,
                nameCache,
                mangle: {
                    properties: {
                        regex: /^_/,
                        preserve: [ "_stablePrivate" ],
                        nth_identifier: fixedNth("other"),
                    },
                },
            });
            assert.ok(secondResult.code.includes(FIXED_MAP._tempKey),
                "cached mapping should be reused: " + secondResult.code);
            assert.ok(secondResult.code.includes("_stablePrivate"));
            assert.strictEqual(run_code(secondResult.code), "1 2\n");
        });

        it("publishes no partial mappings after a failure and retries with the same policy", async function() {
            const nameCache = {
                props: { props: { "$_stablePrivate": "seed" } },
            };
            let calls = 0;
            const failingNth = {
                get(n) {
                    calls++;
                    if (calls >= 2) throw new Error("injected mangler failure");
                    return "f" + n;
                },
            };
            const failingOptions = {
                compress: false,
                nameCache,
                mangle: {
                    properties: {
                        regex: "^_",
                        preserve: PRESERVE.slice(),
                        nth_identifier: failingNth,
                    },
                },
            };

            await assert.rejects(
                () => minify(FIXTURE, failingOptions),
                /injected mangler failure/
            );
            // The private staging Map held a partial _tempKey -> f0 entry, but
            // the published cache must contain only the pre-run seed.
            assert.deepStrictEqual(logicalPropsCache(nameCache), {
                _stablePrivate: "seed",
            });

            // Retry the same source, same cache object and same preserve set,
            // with a healthy identifier allocator.
            const retry = await minify(FIXTURE, preserveOptions({ nameCache }));
            assert.strictEqual(run_code(retry.code), FIXTURE_STDOUT);
            assert.deepStrictEqual(logicalPropsCache(nameCache), FIXED_MAP);

            // A fresh cache with the same preserve policy and allocator derives
            // the same property mapping on retry.
            const fresh = {};
            const freshResult = await minify(FIXTURE, preserveOptions({ nameCache: fresh }));
            assert.deepStrictEqual(logicalPropsCache(fresh), FIXED_MAP);
            assert.deepStrictEqual(logicalPropsCache(fresh), logicalPropsCache(nameCache));
            assert.strictEqual(run_code(freshResult.code), FIXTURE_STDOUT);
        });

        it("does not publish partial mappings when an AbortSignal is pre-aborted", async function() {
            const nameCache = {
                props: { props: { "$_stablePrivate": "seed" } },
            };
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(
                () => minify(FIXTURE, preserveOptions({
                    nameCache,
                    mangle: {
                        properties: {
                            regex: "^_",
                            preserve: PRESERVE.slice(),
                            signal: controller.signal,
                            nth_identifier: fixedNth("p"),
                        },
                    },
                })),
                /aborted/i
            );
            assert.deepStrictEqual(logicalPropsCache(nameCache), {
                _stablePrivate: "seed",
            });

            // Retry with a live signal and the same preserve policy succeeds.
            const live = new AbortController();
            const retry = await minify(FIXTURE, preserveOptions({
                nameCache,
                mangle: {
                    properties: {
                        regex: "^_",
                        preserve: PRESERVE.slice(),
                        signal: live.signal,
                        nth_identifier: safeNth("p"),
                    },
                },
            }));
            assert.strictEqual(run_code(retry.code), FIXTURE_STDOUT);
            assert.deepStrictEqual(logicalPropsCache(nameCache), FIXED_MAP);
        });

        it("cancels mid-run through a token and throws the public cancellation error", async function() {
            const nameCache = {
                props: { props: { "$_stablePrivate": "seed" } },
            };
            let aborted = false;
            const token = {
                get aborted() {
                    return aborted;
                },
                reason: new Error("user requested cancel"),
                throwIfAborted() {
                    if (aborted) throw new PropertyMangleCancelled(this.reason);
                },
            };
            const triggerNth = {
                get(n) {
                    if (n >= 1) aborted = true;
                    return "c" + n;
                },
            };
            await assert.rejects(
                () => minify(FIXTURE, {
                    compress: false,
                    nameCache,
                    mangle: {
                        properties: {
                            regex: "^_",
                            preserve: PRESERVE.slice(),
                            signal: token,
                            nth_identifier: triggerNth,
                        },
                    },
                }),
                (error) => error instanceof PropertyMangleCancelled
                    && error.code === "TERSER_PROP_MANGLE_CANCELLED"
                    && /user requested cancel/.test(error.message)
            );
            assert.deepStrictEqual(logicalPropsCache(nameCache), {
                _stablePrivate: "seed",
            });
        });

        it("forwards a top-level AbortSignal to property mangling", async function() {
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(
                () => minify(FIXTURE, {
                    compress: false,
                    signal: controller.signal,
                    mangle: {
                        properties: {
                            regex: "^_",
                            preserve: PRESERVE.slice(),
                        },
                    },
                }),
                /aborted/i
            );
        });

        it("keeps the transactional contract at the mangle_properties API", function() {
            const code = "var o = { _keep: 1, _temp: 2 }; o._keep; o._temp; o[\"_ext\"];";
            const published = new Map([ [ "_keep", "stale" ] ]);
            const cache = { props: published };
            let calls = 0;
            const failing = {
                get(n) {
                    calls++;
                    if (calls === 2) throw new Error("direct failure");
                    return "d" + n;
                },
            };
            const ast = parse(code, {});
            assert.throws(
                () => mangle_properties(ast, {
                    regex: /^_/,
                    preserve: [ "_keep" ],
                    cache,
                    nth_identifier: failing,
                }),
                /direct failure/
            );
            assert.deepStrictEqual([ ...published.entries() ], [ [ "_keep", "stale" ] ]);

            // Retry on a fresh AST with the same cache and preserve policy.
            const retryAst = parse(code, {});
            const transformed = mangle_properties(retryAst, {
                regex: /^_/,
                preserve: [ "_keep" ],
                cache,
                nth_identifier: fixedNth("z"),
            });
            const stream = OutputStream();
            transformed.print(stream);
            const output = stream.get();
            assert.ok(output.includes("_keep"), output);
            assert.ok(!output.includes("_temp"), output);
            assert.ok(output.includes("z0") && output.includes("z1"), output);
            // The protected stale entry is reconciled out on commit.
            assert.deepStrictEqual([ ...published.entries() ], [
                [ "_temp", "z0" ],
                [ "_ext", "z1" ],
            ]);
        });
    });
});
