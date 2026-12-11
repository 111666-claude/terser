#!/usr/bin/env node
// UID-407 acceptance gate for property mangling with a preserve set and
// transactional nameCache publication.
//
// Run: node test/acceptance-propmangle-preserve.mjs
//
// This script is intentionally dependency-free beyond the repository sources
// and exits non-zero if either acceptance gate fails. The mocha suite in
// test/mocha/propmangle-preserve.js covers the same checks inside the repo
// test runner; this file gives the acceptance/recording pipeline one direct
// command with an explicit per-check report.

import assert from "node:assert";
import { minify, PropertyMangleCancelled } from "../main.js";
import { mangle_properties } from "../lib/propmangle.js";
import "../lib/transform.js";
import { parse } from "../lib/parse.js";
import { OutputStream } from "../lib/output.js";
import { run_code } from "./sandbox.js";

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

function safeNth(tag) {
    return { get(n) { return "u407" + tag + "_" + n; } };
}

const EXPECTED_MAP = {
    _tempKey: "u407p_0",
    _scratch: "u407p_1",
    _externalQuoted: "u407p_2",
    _remoteString: "u407p_3",
};

function options(overrides) {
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

function logicalCache(nameCache) {
    const props = nameCache && nameCache.props && nameCache.props.props;
    if (props instanceof Map) return Object.fromEntries(props);
    const out = {};
    for (const key of Object.keys(props || {})) {
        out[key.charAt(0) === "$" ? key.slice(1) : key] = props[key];
    }
    return out;
}

const checks = [];
async function check(name, fn) {
    try {
        await fn();
        checks.push({ name, ok: true });
        console.log("PASS  " + name);
    } catch (error) {
        checks.push({ name, ok: false, detail: error && error.stack ? error.stack : String(error) });
        console.log("FAIL  " + name);
        console.log(String(error && error.message || error).split("\n").map(line => "      " + line).join("\n"));
    }
}

async function main() {
await check("gate1: preserved keys verbatim, matching keys mangled, behavior identical", async () => {
    const nameCache = {};
    const result = await minify(FIXTURE, options({ nameCache }));
    for (const name of PRESERVE) {
        assert.ok(result.code.includes(name), "missing preserved key " + name);
    }
    for (const name of [ "_tempKey", "_scratch", "_externalQuoted", "_remoteString" ]) {
        assert.ok(!result.code.includes(name), "mangled key still present: " + name);
    }
    assert.ok(result.code.includes("plainName"));
    assert.ok(result.code.includes('"_dynamicString"'));
    assert.deepStrictEqual(logicalCache(nameCache), EXPECTED_MAP);
    assert.strictEqual(run_code(result.code), FIXTURE_STDOUT);
});

await check("gate1: preserve accepts Set and unions with reserved", async () => {
    const code = "var o = { _keepA: 1, _keepB: 2, _temp: 3 }; console.log(o._keepA + o._keepB + o._temp);";
    const expected = run_code(code);
    const result = await minify(code, {
        compress: false,
        mangle: {
            properties: {
                regex: /^_/,
                preserve: new Set([ "_keepA" ]),
                reserved: [ "_keepB" ],
                nth_identifier: safeNth("u"),
            },
        },
    });
    assert.ok(result.code.includes("_keepA"));
    assert.ok(result.code.includes("_keepB"));
    assert.ok(!result.code.includes("_temp"));
    assert.ok(result.code.includes("u407u_0"));
    assert.strictEqual(run_code(result.code), expected);
    assert.strictEqual(expected, "6\n");
});

await check("gate1: string/bracket external keys rename consistently", async () => {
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
                nth_identifier: safeNth("e"),
            },
        },
    });
    assert.ok(!result.code.includes("_externalProto"));
    assert.ok((result.code.match(/\bu407e_0\b/g) || []).length >= 3, result.code);
    assert.strictEqual(run_code(result.code), expected);
    assert.strictEqual(expected, "8\n");
});

await check("gate1: policy survives the compression phase", async () => {
    const nameCache = {};
    const result = await minify(FIXTURE, options({
        compress: { hoist_props: false },
        nameCache,
    }));
    for (const name of PRESERVE) assert.ok(result.code.includes(name), name);
    for (const name of [ "_tempKey", "_scratch", "_externalQuoted", "_remoteString" ]) {
        assert.ok(!result.code.includes(name), name);
    }
    assert.deepStrictEqual(logicalCache(nameCache), EXPECTED_MAP);
    assert.strictEqual(run_code(result.code), FIXTURE_STDOUT);

    // Full default compression folds some assignments but keeps the policy
    // and the same mapping order.
    const fullCache = {};
    const full = await minify(FIXTURE, options({ compress: {}, nameCache: fullCache }));
    for (const name of PRESERVE) assert.ok(full.code.includes(name), "full compress preserved " + name);
    for (const name of [ "_tempKey", "_scratch", "_externalQuoted", "_remoteString" ]) {
        assert.ok(!full.code.includes(name), "full compress left " + name);
    }
    assert.ok(full.code.includes('"_dynamicString"'));
    assert.deepStrictEqual(logicalCache(fullCache), EXPECTED_MAP);
    assert.strictEqual(run_code(full.code), FIXTURE_STDOUT);
});

await check("gate1: ordinary property-free code is unchanged by the policy options", async () => {
    const code = "function add(a, b) { return a + b; }\nconsole.log(add(2, 3));";
    const baseline = await minify(code, { compress: {}, mangle: { toplevel: true } });
    const withPolicy = await minify(code, {
        compress: {},
        mangle: { toplevel: true, properties: { regex: /^_/, preserve: [ "_whatever" ] } },
    });
    assert.strictEqual(withPolicy.code, baseline.code);
    assert.strictEqual(run_code(withPolicy.code), "5\n");
});

await check("gate2: exported nameCache reflects the preserve policy and is reusable", async () => {
    const nameCache = { props: { props: { "$_stablePrivate": "stale", "$_unrelatedCrossRun": "keepme" } } };
    const result = await minify(FIXTURE, options({ nameCache }));
    const exported = nameCache.props.props;
    assert.ok(!("$_stablePrivate" in exported));
    assert.strictEqual(exported["$_unrelatedCrossRun"], "keepme");
    assert.strictEqual(exported["$_tempKey"], EXPECTED_MAP._tempKey);
    assert.strictEqual(run_code(result.code), FIXTURE_STDOUT);

    const second = "var o = { _tempKey: 1, _stablePrivate: 2 }; console.log(o._tempKey, o._stablePrivate);";
    const reused = await minify(second, {
        compress: false,
        nameCache,
        mangle: { properties: { regex: /^_/, preserve: [ "_stablePrivate" ], nth_identifier: safeNth("x") } },
    });
    assert.ok(reused.code.includes(EXPECTED_MAP._tempKey), reused.code);
    assert.ok(reused.code.includes("_stablePrivate"));
    assert.strictEqual(run_code(reused.code), "1 2\n");
});

await check("gate2: failure publishes no partial map and retry uses the same policy", async () => {
    const nameCache = { props: { props: { "$_stablePrivate": "seed" } } };
    let calls = 0;
    const failing = {
        get(n) {
            calls++;
            if (calls >= 2) throw new Error("injected mangler failure");
            return "f" + n;
        },
    };
    await assert.rejects(
        () => minify(FIXTURE, {
            compress: false,
            nameCache,
            mangle: { properties: { regex: "^_", preserve: PRESERVE.slice(), nth_identifier: failing } },
        }),
        /injected mangler failure/
    );
    assert.deepStrictEqual(logicalCache(nameCache), { _stablePrivate: "seed" });

    const retry = await minify(FIXTURE, options({ nameCache }));
    assert.strictEqual(run_code(retry.code), FIXTURE_STDOUT);
    assert.deepStrictEqual(logicalCache(nameCache), EXPECTED_MAP);

    const fresh = {};
    const freshResult = await minify(FIXTURE, options({ nameCache: fresh }));
    assert.deepStrictEqual(logicalCache(fresh), EXPECTED_MAP);
    assert.strictEqual(run_code(freshResult.code), FIXTURE_STDOUT);
});

await check("gate2: pre-aborted signal publishes nothing and a live retry succeeds", async () => {
    const nameCache = { props: { props: { "$_stablePrivate": "seed" } } };
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
        () => minify(FIXTURE, options({
            nameCache,
            mangle: { properties: { regex: "^_", preserve: PRESERVE.slice(), signal: aborted.signal, nth_identifier: safeNth("p") } },
        })),
        /aborted/i
    );
    assert.deepStrictEqual(logicalCache(nameCache), { _stablePrivate: "seed" });

    const live = new AbortController();
    const retry = await minify(FIXTURE, options({
        nameCache,
        mangle: { properties: { regex: "^_", preserve: PRESERVE.slice(), signal: live.signal, nth_identifier: safeNth("p") } },
    }));
    assert.strictEqual(run_code(retry.code), FIXTURE_STDOUT);
    assert.deepStrictEqual(logicalCache(nameCache), EXPECTED_MAP);
});

await check("gate2: mid-run cancellation throws the public error without partial publish", async () => {
    const nameCache = { props: { props: { "$_stablePrivate": "seed" } } };
    let aborted = false;
    const token = {
        get aborted() { return aborted; },
        reason: new Error("user requested cancel"),
        throwIfAborted() { if (aborted) throw new PropertyMangleCancelled(this.reason); },
    };
    const trigger = { get(n) { if (n >= 1) aborted = true; return "c" + n; } };
    await assert.rejects(
        () => minify(FIXTURE, {
            compress: false,
            nameCache,
            mangle: { properties: { regex: "^_", preserve: PRESERVE.slice(), signal: token, nth_identifier: trigger } },
        }),
        error => error instanceof PropertyMangleCancelled
            && error.code === "TERSER_PROP_MANGLE_CANCELLED"
            && /user requested cancel/.test(error.message)
    );
    assert.deepStrictEqual(logicalCache(nameCache), { _stablePrivate: "seed" });
});

await check("gate2: direct mangle_properties cache is transactional", () => {
    const code = "var o = { _keep: 1, _temp: 2 }; o._keep; o._temp; o[\"_ext\"];";
    const published = new Map([ [ "_keep", "stale" ] ]);
    const cache = { props: published };
    let calls = 0;
    const failing = { get(n) { calls++; if (calls === 2) throw new Error("direct failure"); return "d" + n; } };
    assert.throws(
        () => mangle_properties(parse(code, {}), { regex: /^_/, preserve: [ "_keep" ], cache, nth_identifier: failing }),
        /direct failure/
    );
    assert.deepStrictEqual([ ...published.entries() ], [ [ "_keep", "stale" ] ]);

    const transformed = mangle_properties(parse(code, {}), {
        regex: /^_/, preserve: [ "_keep" ], cache, nth_identifier: safeNth("z"),
    });
    const stream = OutputStream();
    transformed.print(stream);
    const output = stream.get();
    assert.ok(output.includes("_keep"), output);
    assert.ok(!output.includes("_temp"), output);
    assert.ok(output.includes("u407z_0") && output.includes("u407z_1"), output);
    assert.deepStrictEqual([ ...published.entries() ], [
        [ "_temp", "u407z_0" ],
        [ "_ext", "u407z_1" ],
    ]);
});

const failed = checks.filter(check => !check.ok);
console.log("\nGATE REPORT: " + (checks.length - failed.length) + "/" + checks.length + " checks passed");
console.log(JSON.stringify({
    uid: "407",
    ok: failed.length === 0,
    checks: checks.map(check => ({ name: check.name, ok: check.ok, detail: check.detail || null })),
}, null, 2));
return failed.length === 0 ? 0 : 1;
}

main().then(
    code => process.exit(code),
    error => {
        console.error(error);
        process.exit(1);
    }
);
