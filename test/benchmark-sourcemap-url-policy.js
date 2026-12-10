#!/usr/bin/env node
// -*- js -*-
//
// Performance / memory check for the source map URL security policy.
//
// Runs 1,000 distinct minify configurations that exercise every policy
// path (relative urls, inline data urls, explicit host allowlists and
// preserved legacy comments) and reports wall time plus heap growth.
//
// It never touches the network.  Run with `node --expose-gc
// test/benchmark-sourcemap-url-policy.js` for GC-stable memory numbers.
// Set TERSER_ROOT to benchmark another checkout (e.g. a baseline worktree).

"use strict";

import { performance } from "perf_hooks";
import { dirname, join } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = process.env.TERSER_ROOT || join(here, "..");
const CONFIG_COUNT = 1000;
const ROUNDS = Number(process.env.ROUNDS || 3);
// WORKLOAD=compat uses only option shapes the pre-feature baseline also
// understands (relative / inline / legacy comments), so the same 1000
// builds can be timed on both checkouts for an overhead A/B.
const COMPAT = process.env.WORKLOAD === "compat";

const SOURCE = [
    "var Greeter = function(name) {",
    "    this.name = name;",
    "};",
    "Greeter.prototype.greet = function() {",
    '    return "hello, " + this.name + "!";',
    "};",
    'var g = new Greeter("world");',
    "console.log(g.greet());",
    "",
].join("\n");

const LEGACY_SOURCE = SOURCE + "//# sourceMappingURL=legacy.js.map\n";

function build_config(i) {
    var kind = i % 10;
    if (kind < 4) {
        // Relative path: allowed by the secure default policy.
        return {
            code: SOURCE,
            options: {
                compress: {},
                mangle: {},
                sourceMap: { url: "maps/app-" + i + ".js.map" },
            },
        };
    }
    if (kind < 7) {
        // Self-generated inline application/json data URL.
        return {
            code: SOURCE,
            options: {
                compress: {},
                mangle: {},
                sourceMap: { url: "inline", includeSources: i % 2 === 0 },
            },
        };
    }
    if (kind === 7 || kind === 8) {
        if (COMPAT) {
            // Baseline-compatible relative variant for the A/B timing run.
            return {
                code: SOURCE,
                options: {
                    compress: {},
                    mangle: {},
                    sourceMap: { url: "maps/app-" + i + ".js.map" },
                },
            };
        }
        // Explicit host allowlist with a compiled policy.
        return {
            code: SOURCE,
            options: {
                compress: {},
                mangle: {},
                sourceMap: {
                    url: "https://cdn.example.com/maps/app-" + i + ".js.map",
                    urlPolicy: { allowedHosts: [ "cdn.example.com" ] },
                },
            },
        };
    }
    // kind === 9: legacy relative sourceMappingURL comment preserved from
    // the input (supported by both baseline and the new policy).
    return {
        code: LEGACY_SOURCE,
        options: {
            compress: {},
            mangle: {},
            format: { comments: true },
            sourceMap: { url: "maps/bundle-" + i + ".js.map" },
        },
    };
}

async function run_round(minify, count) {
    var configs = [];
    for (var i = 0; i < count; i++) configs.push(build_config(i));
    var start = performance.now();
    for (var j = 0; j < configs.length; j++) {
        var config = configs[j];
        var result = await minify(config.code, config.options);
        if (!result.code || result.error) {
            throw new Error("benchmark build failed at config " + j);
        }
    }
    return performance.now() - start;
}

function policy_layer_cost(policyModule) {
    var code = "var x=1;\n//# sourceMappingURL=ok.js.map\n//# sourceMappingURL=https://cdn.example.com/a.map\n";
    var start = performance.now();
    for (var i = 0; i < CONFIG_COUNT; i++) {
        var policy = policyModule.createSourceMapUrlPolicy({ allowedHosts: [ "cdn.example.com" ] });
        policyModule.enforce_source_map_urls(code, policy);
        policyModule.createSourceMapUrlPolicy().check("javascript:alert(1)");
    }
    return performance.now() - start;
}

function median(values) {
    var sorted = values.slice().sort(function(a, b) { return a - b; });
    return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
    var minifyModule = await import(pathToFileURL(join(root, "main.js")).href);
    // The policy layer is measured from this script's own checkout so the
    // benchmark can drive a baseline `minify` via TERSER_ROOT for A/B.
    var policyModule = await import(
        pathToFileURL(join(here, "..", "lib", "sourcemap-url-policy.js")).href
    );
    var minify = minifyModule.minify;

    if (typeof global.gc === "function") global.gc();
    var mem_before = process.memoryUsage();

    // Warmup (includes JIT and module caching).
    await run_round(minify, 100);
    if (typeof global.gc === "function") global.gc();

    var timings = [];
    for (var round = 0; round < ROUNDS; round++) {
        if (typeof global.gc === "function") global.gc();
        timings.push(await run_round(minify, CONFIG_COUNT));
    }

    if (typeof global.gc === "function") global.gc();
    var mem_after = process.memoryUsage();
    var policy_ms = policy_layer_cost(policyModule);

    var report = {
        root: root,
        workload: COMPAT ? "compat" : "full",
        configs: CONFIG_COUNT,
        rounds: ROUNDS,
        round_ms: timings.map(function(x) { return Number(x.toFixed(2)); }),
        median_ms: Number(median(timings).toFixed(2)),
        per_config_us: Number((median(timings) * 1000 / CONFIG_COUNT).toFixed(2)),
        policy_layer_ms_1000: Number(policy_ms.toFixed(2)),
        heap_used_delta_mib: Number(((mem_after.heapUsed - mem_before.heapUsed) / 1024 / 1024).toFixed(3)),
        heap_used_after_mib: Number((mem_after.heapUsed / 1024 / 1024).toFixed(2)),
        rss_mib: Number((mem_after.rss / 1024 / 1024).toFixed(2)),
        gc: typeof global.gc === "function",
    };

    console.log(JSON.stringify(report, null, 2));
    console.log("");
    console.log("Budget check (feature overhead must be <= 5% time and <= 32 MiB extra memory;");
    console.log("compare median_ms against the same benchmark on the pre-feature baseline):");
    console.log("  policy layer for 1000 configs: " + report.policy_layer_ms_1000 + " ms");
    console.log("  heap delta across measured rounds: " + report.heap_used_delta_mib + " MiB");
}

main().catch(function(error) {
    console.error(error);
    process.exit(1);
});
