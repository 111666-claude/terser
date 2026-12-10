/* global beforeEach */
import assert from "assert";
import { execFile } from "child_process";
import { readFileSync, rmSync, mkdirSync, writeFileSync, existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import {
    minify,
    minify_sync,
    createSourceMapUrlPolicy,
    isSourceMapUrlAllowed,
    assertSourceMapUrlAllowed,
    SourceMapUrlPolicyError,
    find_source_map_directives,
    enforce_source_map_urls,
} from "../../main.js";
import {
    createSourceMapUrlPolicy as createPolicyFromLib,
} from "../../lib/sourcemap-url-policy.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const cliBin = join(repoRoot, "bin", "terser");
const tmpDir = join(repoRoot, "tmp", "sourcemap-url-policy");

function b64json(value) {
    return Buffer.from(JSON.stringify(value)).toString("base64");
}

function run_cli(args) {
    return new Promise(function(resolve, reject) {
        execFile(process.execPath, [ cliBin ].concat(args), {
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

describe("source map URL security policy", function() {
    after(function() {
        rmSync(tmpDir, { recursive: true, force: true });
    });

    describe("policy decisions", function() {
        it("allows relative paths by default", function() {
            var policy = createSourceMapUrlPolicy();
            [
                "out.js.map",
                "simple.min.js",
                "./out.js.map",
                "./maps/app.js.map",
                "../maps/app.js.map",
                "/maps/app.js.map",
                "maps/app.js.map?version=2",
                "app.js.map#section-1",
            ].forEach(function(url) {
                assert.strictEqual(policy.check(url).allowed, true, url + " should be allowed");
                assert.strictEqual(isSourceMapUrlAllowed(url), true);
            });
        });

        it("allows Terser-generated inline application/json data URLs by default", function() {
            var inline = "data:application/json;charset=utf-8;base64," +
                b64json({ version: 3, sources: [ "0" ], mappings: "AAAA" });
            var policy = createSourceMapUrlPolicy();
            assert.strictEqual(policy.check(inline).allowed, true);
            assert.strictEqual(
                policy.check("data:application/json;base64," + b64json({ version: 3 })).allowed,
                true
            );
            assert.strictEqual(policy.check("DATA:APPLICATION/JSON;CHARSET=UTF-8;BASE64,AA==").allowed, true);
        });

        it("denies dangerous schemes and points at the original URL", function() {
            var policy = createSourceMapUrlPolicy();
            [
                "javascript:alert(1)",
                "javascript:alert(document.cookie)",
                "JavaScript:alert(1)",
                "vbscript:msgbox(1)",
                "livescript:alert(1)",
                "file:///etc/passwd",
                "data:text/html,<script>alert(1)</script>",
                "data:text/javascript,alert(1)",
            ].forEach(function(url) {
                var verdict = policy.check(url);
                assert.strictEqual(verdict.allowed, false, url + " should be denied");
                assert.strictEqual(verdict.url, url, "verdict must keep the original URL");
                assert.ok(/scheme/.test(verdict.reason), "reason should be scheme for " + url);
                assert.ok(verdict.message.includes(url), "message must quote the original URL: " + verdict.message);
            });
        });

        it("rejects scheme smuggling via ASCII tab/newline normalization", function() {
            var policy = createSourceMapUrlPolicy();
            [
                "java\tscript:alert(1)",
                "java\nscript:alert(1)",
                "java\r\nscript:alert(1)",
                "\tjavascript:alert(1)",
            ].forEach(function(url) {
                var verdict = policy.check(url);
                assert.strictEqual(verdict.allowed, false, JSON.stringify(url) + " should be denied");
                assert.strictEqual(verdict.reason, "scheme");
                assert.ok(verdict.message.includes("javascript"), verdict.message);
            });
        });

        it("denies URLs containing credentials even when the host is allowed", function() {
            var policy = createSourceMapUrlPolicy({ allowedHosts: [ "cdn.example.com" ] });
            var url = "https://user:secret@cdn.example.com/app.js.map";
            var verdict = policy.check(url);
            assert.strictEqual(verdict.allowed, false);
            assert.strictEqual(verdict.reason, "credentials");
            assert.strictEqual(verdict.url, url);
            assert.ok(verdict.message.includes(url));
        });

        it("denies external origins by default", function() {
            var policy = createSourceMapUrlPolicy();
            [
                "https://evil.example.com/app.js.map",
                "http://evil.com/app.js.map",
                "//cdn.example.com/app.js.map",
                "https://cdn.example.com.evil.com/app.js.map",
            ].forEach(function(url) {
                var verdict = policy.check(url);
                assert.strictEqual(verdict.allowed, false, url);
                assert.strictEqual(verdict.reason, "external");
                assert.ok(verdict.message.includes(url));
            });
        });

        it("allows same-origin URLs when an origin is configured", function() {
            var policy = createSourceMapUrlPolicy({
                sameOrigin: true,
                origin: "https://app.example.com",
            });
            assert.strictEqual(policy.check("https://app.example.com/maps/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://app.example.com:443/maps/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://app.example.com").allowed, true);
            assert.strictEqual(policy.check("http://app.example.com/maps/a.js.map").allowed, false);
            assert.strictEqual(policy.check("https://other.example.com/a.js.map").allowed, false);
            // Providing `origin` alone enables the same-origin rule.
            assert.strictEqual(
                createSourceMapUrlPolicy({ origin: "https://app.example.com" })
                    .check("https://app.example.com/x.map").allowed,
                true
            );
        });

        it("allows explicit hosts with exact, port, origin and wildcard entries", function() {
            var policy = createSourceMapUrlPolicy({
                allowedHosts: [
                    "cdn.example.com",
                    "assets.example.com:8443",
                    "https://secure.example.com",
                    "*.static.example.com",
                ],
            });
            assert.strictEqual(policy.check("https://cdn.example.com/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://cdn.example.com:9000/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://assets.example.com:8443/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://assets.example.com:9000/a.js.map").allowed, false);
            assert.strictEqual(policy.check("https://secure.example.com/a.js.map").allowed, true);
            assert.strictEqual(policy.check("http://secure.example.com/a.js.map").allowed, false);
            assert.strictEqual(policy.check("https://x.static.example.com/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://a.b.static.example.com/a.js.map").allowed, true);
            assert.strictEqual(policy.check("https://static.example.com/a.js.map").allowed, true);
            // Suffix lookalikes must not match.
            assert.strictEqual(policy.check("https://cdn.example.com.evil.com/a.js.map").allowed, false);
            assert.strictEqual(policy.check("https://evilstatic.example.com/a.js.map").allowed, false);
        });

        it("accepts configuration aliases and predicate functions", function() {
            var aliased = createSourceMapUrlPolicy({
                same_origin: true,
                baseUrl: "https://app.example.com",
                hosts: [ "cdn.example.com" ],
            });
            assert.strictEqual(aliased.check("https://app.example.com/a.map").allowed, true);
            assert.strictEqual(aliased.check("https://cdn.example.com/a.map").allowed, true);

            var predicate = createSourceMapUrlPolicy(function(url) {
                return /\.map$/.test(url);
            });
            assert.strictEqual(predicate.check("maps/a.js.map").allowed, true);
            var denied = predicate.check("evil.txt");
            assert.strictEqual(denied.allowed, false);
            assert.strictEqual(denied.reason, "custom");

            // A policy array is shorthand for allowedHosts.
            var arrayPolicy = createSourceMapUrlPolicy([ "cdn.example.com" ]);
            assert.strictEqual(arrayPolicy.check("https://cdn.example.com/x.map").allowed, true);
            assert.strictEqual(arrayPolicy.check("https://evil.com/x.map").allowed, false);

            // false disables the policy entirely (trusted-build escape hatch).
            var disabled = createSourceMapUrlPolicy(false);
            assert.strictEqual(disabled.check("javascript:alert(1)").allowed, true);
        });

        it("assertSourceMapUrlAllowed throws a typed error with the original URL", function() {
            assert.throws(
                function() { assertSourceMapUrlAllowed("javascript:alert(1)"); },
                function(error) {
                    return error instanceof SourceMapUrlPolicyError
                        && error instanceof Error
                        && error.name === "SourceMapUrlPolicyError"
                        && error.code === "SOURCE_MAP_URL_NOT_ALLOWED"
                        && error.url === "javascript:alert(1)"
                        && /javascript:alert\(1\)/.test(error.message);
                }
            );
            assert.doesNotThrow(function() {
                assertSourceMapUrlAllowed("out.js.map");
            });
        });

        it("does not import network or filesystem modules", function() {
            var source = readFileSync(
                join(repoRoot, "lib", "sourcemap-url-policy.js"),
                "utf8"
            );
            assert.doesNotMatch(source, /\b(?:require|import)\s*\(?\s*["'](?:node:)?(?:http|https|net|dns|tls|fs|child_process)["']/);
            assert.doesNotMatch(source, /\bfetch\s*\(/);
            assert.strictEqual(createPolicyFromLib, createSourceMapUrlPolicy);
        });
    });

    describe("minify integration", function() {
        it("rejects the verbatim sourceMap.url javascript injection (async)", async function() {
            await assert.rejects(
                () => minify("var x = 1;", {
                    sourceMap: { url: "javascript:alert(1)" },
                }),
                function(error) {
                    return error instanceof SourceMapUrlPolicyError
                        && error.url === "javascript:alert(1)"
                        && /javascript:alert\(1\)/.test(error.message);
                }
            );
        });

        it("rejects the document.cookie PoC and works through minify_sync", function() {
            var url = "javascript:alert(document.cookie)";
            assert.throws(
                function() {
                    minify_sync("var x = 1;", { sourceMap: { url: url } });
                },
                function(error) {
                    return error instanceof SourceMapUrlPolicyError && error.url === url;
                }
            );
        });

        it("rejects tab-smuggled schemes through the minify pipeline", async function() {
            var url = "java\tscript:alert(1)";
            await assert.rejects(
                () => minify("var x = 1;", { sourceMap: { url: url } }),
                function(error) {
                    return error instanceof SourceMapUrlPolicyError && error.url === url;
                }
            );
        });

        it("keeps legitimate relative urls and generated maps untouched", async function() {
            var result = await minify("var a = function(foo) { return foo; };", {
                sourceMap: { url: "app.js.map" },
            });
            assert.strictEqual(
                result.code,
                "var a=function(n){return n};\n//# sourceMappingURL=app.js.map"
            );
            var map = JSON.parse(result.map);
            assert.strictEqual(map.version, 3);
            assert.deepStrictEqual(map.names, [ "a", "foo" ]);
        });

        it("allows configured same-origin and explicit-host urls end to end", async function() {
            var sameOrigin = await minify("var x=1;", {
                sourceMap: {
                    url: "https://app.example.com/maps/app.js.map",
                    urlPolicy: { sameOrigin: true, origin: "https://app.example.com" },
                },
            });
            assert.ok(sameOrigin.code.endsWith(
                "\n//# sourceMappingURL=https://app.example.com/maps/app.js.map"
            ));

            var hosted = await minify("var x=1;", {
                sourceMap: {
                    url: "https://cdn.example.com/app.js.map",
                    urlPolicy: { allowedHosts: [ "cdn.example.com" ] },
                },
            });
            assert.ok(hosted.code.includes("//# sourceMappingURL=https://cdn.example.com/app.js.map"));

            await assert.rejects(
                () => minify("var x=1;", {
                    sourceMap: {
                        url: "https://evil.example.com/app.js.map",
                        urlPolicy: { allowedHosts: [ "cdn.example.com" ] },
                    },
                }),
                /https:\/\/evil\.example\.com\/app\.js\.map/
            );
        });

        it("keeps the inline url=inline data URL and its map content byte-stable", async function() {
            var code = "var tëst = '→unicode←';\nalert(tëst);\n";
            var result = await minify(code, {
                sourceMap: { url: "inline", includeSources: true },
            });
            var directive = result.code.match(
                /\/\/# sourceMappingURL=data:application\/json;charset=utf-8;base64,([A-Za-z0-9+/=]+)$/
            );
            assert.ok(directive, "inline data directive must be present");
            var embedded = JSON.parse(Buffer.from(directive[1], "base64").toString("utf8"));
            var returned = typeof result.map === "string" ? JSON.parse(result.map) : result.map;
            assert.deepStrictEqual(embedded.sourcesContent, returned.sourcesContent);
            assert.deepStrictEqual(embedded.sourcesContent, [ code ]);
            // Round-trip the emitted inline map through the input-map path.
            var roundTripped = await minify(result.code, {
                sourceMap: { content: "inline", includeSources: true },
            });
            var map = JSON.parse(roundTripped.map);
            assert.strictEqual(map.sourcesContent.length, 1);
            assert.strictEqual(map.sourcesContent[0], code);
        });

        it("allows an explicit application/json data url without rewriting it", async function() {
            var dataUrl = "data:application/json;base64," + b64json({
                version: 3,
                sources: [ "custom.js" ],
                mappings: "",
            });
            var result = await minify("var x=1;", { sourceMap: { url: dataUrl } });
            assert.ok(result.code.includes("//# sourceMappingURL=" + dataUrl));
            // The generated map is still produced independently and intact.
            assert.strictEqual(JSON.parse(result.map).version, 3);

            await assert.rejects(
                () => minify("var x=1;", {
                    sourceMap: { url: "data:text/html,<script>alert(1)</script>" },
                }),
                /data:text\/html/
            );
            var allowedOtherData = await minify("var x=1;", {
                sourceMap: {
                    url: "data:text/plain,hello",
                    urlPolicy: { allowDataUrls: true },
                },
            });
            assert.ok(allowedOtherData.code.includes("//# sourceMappingURL=data:text/plain,hello"));
        });

        it("covers legacy sourceMappingURL comments preserved by comment filters", async function() {
            var evil = "var x=1;\n//# sourceMappingURL=javascript:alert(1)\n";

            await assert.rejects(
                () => minify(evil, { format: { comments: true } }),
                /javascript:alert\(1\)/
            );
            await assert.rejects(
                () => minify(evil, { format: { comments: /sourceMappingURL/ } }),
                /javascript:alert\(1\)/
            );
            await assert.rejects(
                () => minify(evil, { format: { comments: function() { return true; } } }),
                /javascript:alert\(1\)/
            );

            // Block-comment and legacy @ forms are covered too.
            await assert.rejects(
                () => minify("var x=1;\n/*# sourceMappingURL=javascript:alert(2) */\n", {
                    format: { comments: true },
                }),
                /javascript:alert\(2\)/
            );
            await assert.rejects(
                () => minify("var x=1;\n//@ sourceMappingURL=vbscript:msgbox(1)\n", {
                    format: { comments: true },
                }),
                /vbscript:msgbox/
            );

            // A legitimate legacy relative comment is preserved verbatim.
            // (Terser does not add a trailing newline after an EOF comment.)
            var good = "var x=1;\n//# sourceMappingURL=legacy.js.map\n";
            var result = await minify(good, { format: { comments: true } });
            assert.ok(result.code.includes("//# sourceMappingURL=legacy.js.map"));
            assert.strictEqual(result.code, "var x=1;\n//# sourceMappingURL=legacy.js.map");

            // When comments are dropped by default the directive never reaches
            // the artifact and the build stays successful.
            var dropped = await minify(evil, {});
            assert.strictEqual(dropped.code, "var x=1;");
            assert.ok(!dropped.code.includes("sourceMappingURL"));
        });

        it("covers the full includeSources + input content + legacy comment + inline combo", async function() {
            var inputMap = {
                version: 3,
                sources: [ "index.js" ],
                names: [],
                mappings: ";;AAAA,IAAI,MAAM,SAAN,GAAM;AAAA,SAAK,SAAS,CAAd;AAAA,CAAV;AACA,QAAQ,GAAR,CAAY,IAAI,KAAJ,CAAZ",
                sourcesContent: [
                    'let foo = x => "foo " + x;\nconsole.log(foo("bar"));',
                ],
            };
            var source = [
                '"use strict";',
                "var foo = function foo(x) {",
                '  return "foo " + x;',
                "};",
                'console.log(foo("bar"));',
                "",
                "//# sourceMappingURL=legacy.js.map",
                "",
            ].join("\n");

            var result = await minify(source, {
                compress: { toplevel: true },
                format: { comments: true },
                sourceMap: {
                    content: inputMap,
                    includeSources: true,
                    url: "inline",
                },
            });

            if (result.error) throw result.error;

            // The legacy relative directive survives unchanged.
            assert.ok(
                result.code.includes("//# sourceMappingURL=legacy.js.map"),
                "legacy comment should be preserved: " + JSON.stringify(result.code)
            );
            // The new inline directive is present and decodes to a map that
            // carries the input map's sourcesContent (no leak/rewrite).
            var match = result.code.match(
                /\/\/# sourceMappingURL=data:application\/json;charset=utf-8;base64,([A-Za-z0-9+/=]+)/
            );
            assert.ok(match, "inline directive expected");
            var embedded = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
            assert.deepStrictEqual(embedded.sources, [ "index.js" ]);
            assert.deepStrictEqual(embedded.sourcesContent, inputMap.sourcesContent);
            var outputMap = JSON.parse(result.map);
            assert.deepStrictEqual(outputMap.sourcesContent, inputMap.sourcesContent);
        });

        it("supports strip and warn violation actions", async function() {
            var evil = "var x=1;\n//# sourceMappingURL=javascript:alert(1)\n";

            var stripped = await minify(evil, {
                format: { comments: true },
                sourceMap: { urlPolicy: { onViolation: "strip" } },
            });
            assert.ok(!stripped.code.includes("javascript:"));
            assert.ok(!stripped.code.includes("sourceMappingURL"));
            // The offending EOF directive and its separating line break are
            // removed, leaving the minified code untouched.
            assert.strictEqual(stripped.code, "var x=1;");

            // Stripping the appended option URL removes the whole directive line.
            var strippedOption = await minify("var x=1;", {
                sourceMap: {
                    url: "javascript:alert(1)",
                    urlPolicy: { onViolation: "strip" },
                },
            });
            assert.strictEqual(strippedOption.code, "var x=1;");

            var warnings = [];
            var originalWarn = console.warn;
            console.warn = function(message) { warnings.push(message); };
            try {
                var warned = await minify(evil, {
                    format: { comments: true },
                    sourceMap: { urlPolicy: { onViolation: "warn" } },
                });
                assert.ok(warned.code.includes("javascript:alert(1)"));
                assert.strictEqual(warnings.length, 1);
                assert.ok(warnings[0].includes("javascript:alert(1)"));
            } finally {
                console.warn = originalWarn;
            }
        });

        it("honors a predicate policy passed at sourceMap.urlPolicy", async function() {
            var result = await minify("var x=1;", {
                sourceMap: {
                    url: "maps/app.js.map",
                    urlPolicy: function(url) { return url.indexOf("maps/") === 0; },
                },
            });
            assert.ok(result.code.includes("//# sourceMappingURL=maps/app.js.map"));

            await assert.rejects(
                () => minify("var x=1;", {
                    sourceMap: {
                        url: "https://evil.example.com/x.map",
                        urlPolicy: function() { return false; },
                    },
                }),
                /https:\/\/evil\.example\.com\/x\.map/
            );
        });

        it("can be disabled with urlPolicy: false for trusted builds", async function() {
            var result = await minify("var x=1;", {
                sourceMap: { url: "javascript:alert(1)", urlPolicy: false },
            });
            assert.ok(result.code.includes("//# sourceMappingURL=javascript:alert(1)"));
        });

        it("accepts the flat sourceMapUrlPolicy alias at top level and inside sourceMap", async function() {
            var topLevel = await minify("var x=1;", {
                sourceMap: { url: "https://cdn.example.com/m.js" },
                sourceMapUrlPolicy: { allowedHosts: [ "cdn.example.com" ] },
            });
            assert.ok(topLevel.code.includes("//# sourceMappingURL=https://cdn.example.com/m.js"));

            var nested = await minify("var x=1;", {
                sourceMap: {
                    url: "https://cdn.example.com/m.js",
                    sourceMapUrlPolicy: { allowedHosts: [ "cdn.example.com" ] },
                },
            });
            assert.ok(nested.code.includes("//# sourceMappingURL=https://cdn.example.com/m.js"));

            await assert.rejects(
                () => minify("var x=1;", {
                    sourceMap: { url: "https://evil.example.com/m.js" },
                    sourceMapUrlPolicy: { allowedHosts: [ "cdn.example.com" ] },
                }),
                /evil\.example\.com\/m\.js/
            );
        });

        it("accepts policy fields supplied flat on the sourceMap options bag", async function() {
            var hosted = await minify("var x=1;", {
                sourceMap: {
                    url: "https://cdn.example.com/m.js",
                    allowedHosts: [ "cdn.example.com" ],
                },
            });
            assert.ok(hosted.code.includes("//# sourceMappingURL=https://cdn.example.com/m.js"));

            var sameOrigin = await minify("var x=1;", {
                sourceMap: {
                    url: "https://app.example.com/m.js",
                    sameOrigin: true,
                    baseUrl: "https://app.example.com",
                },
            });
            assert.ok(sameOrigin.code.includes("https://app.example.com/m.js"));

            // Flat configuration must not weaken the secure defaults.
            await assert.rejects(
                () => minify("var x=1;", {
                    sourceMap: { url: "javascript:alert(1)", allowedHosts: [ "cdn.example.com" ] },
                }),
                /javascript:alert\(1\)/
            );
        });
    });

    describe("directive scanning", function() {
        it("extracts line, legacy @ and block directives in order", function() {
            var code = [
                "var a=1;",
                "//# sourceMappingURL=first.js.map",
                "var b=2;",
                "//@ sourceMappingURL=second.js.map",
                "/*# sourceMappingURL=third.js.map */",
            ].join("\n");
            var directives = find_source_map_directives(code);
            assert.deepStrictEqual(directives.map(function(d) { return d.url; }), [
                "first.js.map",
                "second.js.map",
                "third.js.map",
            ]);
            assert.deepStrictEqual(directives.map(function(d) { return d.kind; }), [
                "line",
                "line",
                "block",
            ]);
        });

        it("enforce_source_map_urls strips violations when asked", function() {
            var code = "var x=1;\n//# sourceMappingURL=ok.js.map\n//# sourceMappingURL=javascript:bad\n";
            var result = enforce_source_map_urls(code, createSourceMapUrlPolicy({ action: "strip" }));
            assert.strictEqual(result.violations.length, 1);
            assert.ok(result.code.includes("ok.js.map"));
            assert.ok(!result.code.includes("javascript:bad"));
        });
    });

    describe("CLI", function() {
        beforeEach(function() {
            mkdirSync(tmpDir, { recursive: true });
        });

        it("fails the build and prints the original URL for a javascript url", async function() {
            var outPath = join(tmpDir, "evil.js");
            await assert.rejects(
                () => run_cli([
                    "test/input/issue-1323/sample.js",
                    "--source-map",
                    'url="javascript:alert(1)"',
                    "-o",
                    outPath,
                ]),
                function(error) {
                    assert.strictEqual(error.code, 1);
                    assert.ok(error.stderr.includes("javascript:alert(1)"), error.stderr);
                    assert.ok(/SourceMapUrlPolicyError|Refusing sourceMappingURL/.test(error.stderr));
                    return true;
                }
            );
            // The build fails before the output file is written.
            assert.strictEqual(existsSync(outPath), false);
        });

        it("allows a host configured through a JSON config file and writes the directive", async function() {
            var configPath = join(tmpDir, "config.json");
            var outPath = join(tmpDir, "out.js");
            writeFileSync(configPath, JSON.stringify({
                compress: false,
                mangle: false,
                sourceMap: {
                    url: "https://cdn.example.com/app.js.map",
                    urlPolicy: { allowedHosts: [ "cdn.example.com" ] },
                },
            }));
            var result = await run_cli([
                "test/input/issue-1323/sample.js",
                "--config-file",
                configPath,
                "-o",
                outPath,
            ]);
            assert.strictEqual(result.stderr, "");
            var code = readFileSync(outPath, "utf8");
            assert.ok(code.includes("//# sourceMappingURL=https://cdn.example.com/app.js.map"));
        });

        it("rejects a preserved legacy evil comment with --comments all", async function() {
            var inputPath = join(tmpDir, "legacy-evil.js");
            var outPath = join(tmpDir, "legacy-out.js");
            writeFileSync(inputPath, "var x=1;\n//# sourceMappingURL=javascript:alert(1)\n");
            await assert.rejects(
                () => run_cli([ inputPath, "--comments", "all", "-o", outPath ]),
                function(error) {
                    assert.strictEqual(error.code, 1);
                    assert.ok(error.stderr.includes("javascript:alert(1)"));
                    return true;
                }
            );
        });
    });
});
