import assert from "assert";
import { mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import source_map_module from "source-map";
import {
    mergeSourceMaps,
    mergeSourceMapsSync,
    mergeChunkBundle,
    createSourceMapMergeStore,
    AtomicSourceMapStore,
    SourceMapMergeError,
    SourceMapMergeAbortError,
    MERGE_ERROR_CODES,
    IDENTITY_STRATEGIES,
    encodeSourceMapMappings,
    decodeSourceMapMappings,
    mergeSourceMapsToFile,
    minify,
} from "../../main.js";
import * as sourcemapMergeLib from "../../lib/sourcemap-merge.js";

const { SourceMapConsumer } = source_map_module;

assert.strictEqual(sourcemapMergeLib.mergeSourceMaps, mergeSourceMaps);
assert.strictEqual(typeof sourcemapMergeLib.AtomicSourceMapStore, "function");

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const tmpDir = join(repoRoot, "tmp", "sourcemap-merge");

/***********************************************************************
 * Fixed sample
 *
 * Four valid fragments plus one corrupt fragment:
 *
 *   chunk-a  -> src/shared/name.js, content variant A, two mappings
 *   chunk-b  -> src/shared/name.js, content variant B (same name,
 *               different content), three different mappings
 *   empty    -> an empty source map (no sources / no segments)
 *   chunk-c  -> src/only/c.js, a source name no other fragment uses
 *   broken   -> a fragment whose map is not valid JSON (corrupt)
 *
 * With separator "\n" and the fragment codes below, the fragment starts
 * (0-based generated lines) are 0, 2, 5 and 6 respectively.
 */

const CONTENT_A = "// src/shared/name.js - variant A\nconst A = 1;\n";
const CONTENT_B = "// src/shared/name.js - variant B, different file\nconst B = 222;\n";
const CONTENT_C = "// src/only/c.js\nconst C = 3;\n";
const OLD_CONTENT = "// the previously published baseline map\nconst old = true;\n";

const CODE_A = "function a() { return 1; }\nconsole.log(a());";
const CODE_B = "function b() { return 2; }\nconsole.log(b());\nvoid b;";
const CODE_EMPTY = "";
const CODE_C = "var c = 3;";

// Absolute, zero-based decoded segments:
//   [genCol, sourceIdx, origLine, origCol] or + nameIdx
const SEGMENTS_A = [
    [[0, 0, 1, 2, 0]],
    [[0, 0, 3, 4]],
];
const SEGMENTS_B = [
    [[0, 0, 0, 5, 0]],
    [[3, 0, 2, 7, 0]],
    [[0, 0, 5, 0, 0]],
];
const SEGMENTS_C = [
    [[0, 0, 0, 0, 0], [6, 0, 1, 1]],
];

function mapA(overrides) {
    return Object.assign({
        version: 3,
        sources: [ "src/shared/name.js" ],
        names: [ "alpha" ],
        sourcesContent: [ CONTENT_A ],
        mappings: encodeSourceMapMappings(SEGMENTS_A),
    }, overrides);
}

function mapB(overrides) {
    return Object.assign({
        version: 3,
        sources: [ "src/shared/name.js" ],
        names: [ "beta" ],
        sourcesContent: [ CONTENT_B ],
        mappings: encodeSourceMapMappings(SEGMENTS_B),
    }, overrides);
}

function mapC(overrides) {
    return Object.assign({
        version: 3,
        sources: [ "src/only/c.js" ],
        names: [ "gamma" ],
        sourcesContent: [ CONTENT_C ],
        mappings: encodeSourceMapMappings(SEGMENTS_C),
    }, overrides);
}

function emptyMap() {
    return { version: 3, sources: [], names: [], mappings: "" };
}

function goodFragments() {
    return [
        { id: "chunk-a", code: CODE_A, map: mapA() },
        { id: "chunk-b", code: CODE_B, map: mapB() },
        { id: "empty", code: CODE_EMPTY, map: emptyMap() },
        { id: "chunk-c", code: CODE_C, map: mapC() },
    ];
}

function corruptFragments() {
    return [
        { id: "chunk-a", code: CODE_A, map: mapA() },
        { id: "chunk-b", code: CODE_B, map: mapB() },
        { id: "broken", code: "throw 1;", map: "{ this is definitely not json" },
        { id: "chunk-c", code: CODE_C, map: mapC() },
    ];
}

function oldBaselineMap() {
    return {
        version: 3,
        file: "previous-bundle.js",
        sources: [ "old/entry.js" ],
        names: [ "oldName" ],
        sourcesContent: [ OLD_CONTENT ],
        mappings: encodeSourceMapMappings([[[0, 0, 0, 0, 0]]]),
    };
}

// The exact rewritten decoded segment arrays the default ("unique") policy
// must produce after shifting generated coordinates by the geometry above
// and remapping source/name indices into the global space:
//   global sources: [name-A, name-B-disambiguated, c]
//   global names:   [alpha, beta, gamma]
const EXPECTED_DECODED = [
    [[0, 0, 1, 2, 0]],                 // merged line 0 <- A line 0
    [[0, 0, 3, 4]],                    // merged line 1 <- A line 1
    [[0, 1, 0, 5, 1]],                 // merged line 2 <- B line 0 (offset 2)
    [[3, 1, 2, 7, 1]],                 // merged line 3 <- B line 1
    [[0, 1, 5, 0, 1]],                 // merged line 4 <- B line 2
    [],                                // merged line 5: empty fragment slot
    [[0, 2, 0, 0, 2], [6, 2, 1, 1]],   // merged line 6 <- C (offset 6)
];

const EXPECTED_CONSUMER_RECORDS = [
    { gl: 1, gc: 0, source: "src/shared/name.js", ol: 2, oc: 2, name: "alpha" },
    { gl: 2, gc: 0, source: "src/shared/name.js", ol: 4, oc: 4, name: null },
    { gl: 3, gc: 0, source: "src/shared/name.js#2", ol: 1, oc: 5, name: "beta" },
    { gl: 4, gc: 3, source: "src/shared/name.js#2", ol: 3, oc: 7, name: "beta" },
    { gl: 5, gc: 0, source: "src/shared/name.js#2", ol: 6, oc: 0, name: "beta" },
    { gl: 7, gc: 0, source: "src/only/c.js", ol: 1, oc: 0, name: "gamma" },
    { gl: 7, gc: 6, source: "src/only/c.js", ol: 2, oc: 1, name: null },
];

async function consumerRecords(map) {
    const consumer = await new SourceMapConsumer(map);
    const records = [];
    consumer.eachMapping(function(mapping) {
        records.push({
            gl: mapping.generatedLine,
            gc: mapping.generatedColumn,
            source: mapping.source,
            ol: mapping.originalLine,
            oc: mapping.originalColumn,
            name: mapping.name == null ? null : mapping.name,
        });
    });
    return records;
}

function isAbortError(error) {
    return error instanceof SourceMapMergeAbortError ||
        (error && (error.name === "AbortError" || error.code === MERGE_ERROR_CODES.ABORTED));
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise(function(res, rej) {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

describe("atomic identity-preserving source-map merge", function() {
    before(function() {
        rmSync(tmpDir, { recursive: true, force: true });
        mkdirSync(tmpDir, { recursive: true });
    });

    after(function() {
        rmSync(tmpDir, { recursive: true, force: true });
    });

    describe("fixed sample: identity, content, offsets", function() {
        it("merges same-named different-content sources into distinct identities", async function() {
            const merged = await mergeSourceMaps(goodFragments());

            assert.strictEqual(merged.version, 3);
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js",
                "src/shared/name.js#2",
                "src/only/c.js",
            ]);
            assert.deepStrictEqual(merged.names, [ "alpha", "beta", "gamma" ]);
            assert.deepStrictEqual(merged.sourcesContent, [ CONTENT_A, CONTENT_B, CONTENT_C ]);

            // The rewritten VLQ decode must match the hand-computed manifest.
            assert.deepStrictEqual(decodeSourceMapMappings(merged.mappings), EXPECTED_DECODED);

            // An independent standard-library consumer must read the same
            // positions and identities.
            const records = await consumerRecords(merged);
            assert.deepStrictEqual(records, EXPECTED_CONSUMER_RECORDS);

            const consumer = await new SourceMapConsumer(merged);
            assert.strictEqual(consumer.sourceContentFor("src/shared/name.js"), CONTENT_A);
            assert.strictEqual(consumer.sourceContentFor("src/shared/name.js#2"), CONTENT_B);
            assert.strictEqual(consumer.sourceContentFor("src/only/c.js"), CONTENT_C);
        });

        it("returns a JSON-serializable complete map", async function() {
            const merged = await mergeSourceMaps(goodFragments());
            const roundTripped = JSON.parse(JSON.stringify(merged));
            assert.deepStrictEqual(roundTripped, merged);
            assert.strictEqual(typeof roundTripped.mappings, "string");
        });

        it("supports the synchronous entry point with identical output", function() {
            const syncMap = mergeSourceMapsSync(goodFragments());
            return mergeSourceMaps(goodFragments()).then(function(asyncMap) {
                assert.deepStrictEqual(syncMap, asyncMap);
            });
        });

        it("merges chunk code and derives the same offsets for mergeChunkBundle", async function() {
            const bundle = await mergeChunkBundle(goodFragments());
            assert.strictEqual(
                bundle.code,
                [ CODE_A, CODE_B, CODE_EMPTY, CODE_C ].join("\n")
            );
            const direct = await mergeSourceMaps(goodFragments());
            assert.deepStrictEqual(bundle.map, direct);
            const records = await consumerRecords(bundle.map);
            assert.deepStrictEqual(records, EXPECTED_CONSUMER_RECORDS);
        });

        it("exposes a report with per-fragment placements and identities", async function() {
            const result = await mergeSourceMaps(goodFragments(), { report: true });
            assert.ok(result.map);
            assert.strictEqual(result.report.fragmentCount, 4);
            assert.strictEqual(result.report.unitCount, 4);
            assert.strictEqual(result.report.sourceCount, 3);
            assert.strictEqual(result.report.nameCount, 3);
            assert.strictEqual(result.report.segmentCount, 7);
            assert.deepStrictEqual(result.report.placements.map(function(p) {
                return [ p.id, p.lineOffset, p.columnOffset ];
            }), [
                [ "chunk-a", 0, 0 ],
                [ "chunk-b", 2, 0 ],
                [ "empty", 5, 0 ],
                [ "chunk-c", 6, 0 ],
            ]);
        });
    });

    describe("single-fragment compatibility", function() {
        it("keeps the original source identity and mappings for one fragment", async function() {
            for (const original of [ mapA(), mapB(), mapC(), emptyMap() ]) {
                const merged = await mergeSourceMaps([ { id: "solo", code: "x", map: original } ]);
                assert.deepStrictEqual(merged.sources, original.sources);
                assert.deepStrictEqual(merged.names, original.names || []);
                if (original.sourcesContent) {
                    assert.deepStrictEqual(merged.sourcesContent, original.sourcesContent);
                }
                assert.deepStrictEqual(
                    decodeSourceMapMappings(merged.mappings),
                    decodeSourceMapMappings(original.mappings || "")
                );
                const before = await consumerRecords(original);
                const after = await consumerRecords(merged);
                assert.deepStrictEqual(after, before);
            }
        });

        it("does not disambiguate a repeated name when only one fragment is merged", async function() {
            const solo = await mergeSourceMaps([ mapB() ]);
            assert.deepStrictEqual(solo.sources, [ "src/shared/name.js" ]);
            assert.deepStrictEqual(solo.sourcesContent, [ CONTENT_B ]);
        });

        it("accepts a bare map object and a JSON map string as a fragment", async function() {
            const fromObject = await mergeSourceMaps([ mapA() ]);
            const fromString = await mergeSourceMaps([ JSON.stringify(mapA()) ]);
            assert.deepStrictEqual(fromString, fromObject);

            const dataUrl = "data:application/json;charset=utf-8;base64," +
                Buffer.from(JSON.stringify(mapA()), "utf8").toString("base64");
            const fromDataUrl = await mergeSourceMaps([ dataUrl ]);
            assert.deepStrictEqual(fromDataUrl.sources, [ "src/shared/name.js" ]);
        });

        it("agrees with a map produced by Terser itself", async function() {
            const code = "function add(a, b) { return a + b; }\nconsole.log(add(1, 2));";
            const result = await minify(code, {
                compress: false,
                mangle: false,
                sourceMap: true,
            });
            assert.ok(result.map);
            const terserMap = JSON.parse(result.map);
            const merged = await mergeSourceMaps([
                { id: "terser-chunk", code: result.code, map: terserMap },
            ]);
            const originalRecords = await consumerRecords(terserMap);
            const mergedRecords = await consumerRecords(merged);
            assert.deepStrictEqual(mergedRecords, originalRecords);
            assert.deepStrictEqual(merged.sources, terserMap.sources);
        });
    });

    describe("mapping offsets", function() {
        it("honours explicit fragment offsets with first-line column shift", async function() {
            const merged = await mergeSourceMaps([
                { map: mapA(), offset: { line: 10, column: 2 } },
                { map: mapB(), lineOffset: 20 },
            ]);
            const decoded = decodeSourceMapMappings(merged.mappings);
            // A line 0 moves to (10, 2); A line 1 moves to line 11 column 0.
            assert.deepStrictEqual(decoded[10][0], [ 2, 0, 1, 2, 0 ]);
            assert.deepStrictEqual(decoded[11][0], [ 0, 0, 3, 4 ]);
            // B line 0 moves to line 20 (no column offset).
            assert.deepStrictEqual(decoded[20][0], [ 0, 1, 0, 5, 1 ]);
            assert.deepStrictEqual(decoded[21][0], [ 3, 1, 2, 7, 1 ]);
        });

        it("accepts offsets as an array and as a callback", async function() {
            const viaArray = await mergeSourceMaps([ mapA(), mapB() ], {
                offsets: [ { line: 4, column: 0 }, [ 9, 1 ] ],
            });
            const d1 = decodeSourceMapMappings(viaArray.mappings);
            assert.strictEqual(d1[4][0][0], 0);
            assert.strictEqual(d1[9][0][0], 1); // B first segment column + 1

            const viaCallback = await mergeSourceMaps([ mapA(), mapB() ], {
                offsets: function(raw, normalized, index) {
                    return { line: index * 3, column: 0 };
                },
            });
            const d2 = decodeSourceMapMappings(viaCallback.mappings);
            assert.ok(d2[0]);
            assert.ok(d2[3]);
        });

        it("derives column offsets for direct concatenation without a separator", async function() {
            const first = {
                version: 3, sources: [ "a.js" ], names: [],
                mappings: encodeSourceMapMappings([[[0, 0, 0, 0]]]),
            };
            const second = {
                version: 3, sources: [ "b.js" ], names: [],
                mappings: encodeSourceMapMappings([[[0, 0, 0, 0]]]),
            };
            const bundle = await mergeChunkBundle([
                { code: "ab", map: first },
                { code: "cd", map: second },
            ], { separator: "" });
            assert.strictEqual(bundle.code, "abcd");
            const decoded = decodeSourceMapMappings(bundle.map.mappings);
            // Both fragments start on generated line 0; the second starts
            // at column 2 (length of "ab").
            assert.deepStrictEqual(decoded[0], [
                [ 0, 0, 0, 0 ],
                [ 2, 1, 0, 0 ],
            ]);
        });

        it("lets a coded empty fragment advance the line cursor", async function() {
            const first = {
                version: 3, sources: [ "a.js" ], names: [],
                mappings: encodeSourceMapMappings([[[0, 0, 0, 0]]]),
            };
            const afterEmpty = {
                version: 3, sources: [ "b.js" ], names: [],
                mappings: encodeSourceMapMappings([[[0, 0, 0, 0]]]),
            };
            const merged = await mergeSourceMaps([
                { code: "line-one", map: first },
                { code: "console.log(1);\nconsole.log(2);", map: emptyMap() },
                { code: "next", map: afterEmpty },
            ]);
            const decoded = decodeSourceMapMappings(merged.mappings);
            // first at line 0; the empty-map fragment contributes 2 code
            // lines plus the join newline, so the last fragment starts at 3.
            assert.ok(decoded[0][0]);
            assert.ok(decoded[3][0]);
        });

        it("rejects negative or non-integer offsets", async function() {
            await assert.rejects(
                mergeSourceMaps([ { map: mapA(), offset: { line: -1, column: 0 } } ]),
                function(error) {
                    return error.code === MERGE_ERROR_CODES.INVALID_OFFSET;
                }
            );
            await assert.rejects(
                mergeSourceMaps([ mapA() ], { offsets: [ { line: 1.5, column: 0 } ] }),
                function(error) {
                    return error.code === MERGE_ERROR_CODES.INVALID_OFFSET;
                }
            );
        });
    });

    describe("identity strategies", function() {
        it("keep preserves duplicate name strings with separate indices", async function() {
            const merged = await mergeSourceMaps(goodFragments(), { strategy: IDENTITY_STRATEGIES.KEEP });
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js",
                "src/shared/name.js",
                "src/only/c.js",
            ]);
            assert.deepStrictEqual(merged.sourcesContent, [ CONTENT_A, CONTENT_B, CONTENT_C ]);
            const decoded = decodeSourceMapMappings(merged.mappings);
            // B's segments must reference global source index 1 (the second
            // duplicate entry), not index 0.
            assert.strictEqual(decoded[2][0][1], 1);
            assert.strictEqual(decoded[3][0][1], 1);
            assert.strictEqual(decoded[4][0][1], 1);
            assert.strictEqual(decoded[6][0][1], 2);
        });

        it("namespace qualifies colliding identities with the fragment id", async function() {
            const merged = await mergeSourceMaps(goodFragments(), { strategy: IDENTITY_STRATEGIES.NAMESPACE });
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js",
                "chunk-b/src/shared/name.js",
                "src/only/c.js",
            ]);
        });

        it("namespace falls back to chunk-N when the fragment has no id", async function() {
            const fragments = goodFragments().map(function(f) {
                return { code: f.code, map: f.map };
            });
            const merged = await mergeSourceMaps(fragments, { strategy: IDENTITY_STRATEGIES.NAMESPACE });
            assert.strictEqual(merged.sources[1], "chunk-2/src/shared/name.js");
        });

        it("hash strategy produces stable content-hash identities", async function() {
            const first = await mergeSourceMaps(goodFragments(), { strategy: IDENTITY_STRATEGIES.HASH });
            const second = await mergeSourceMaps(goodFragments(), { strategy: IDENTITY_STRATEGIES.HASH });
            assert.strictEqual(first.sources[0], "src/shared/name.js");
            assert.match(first.sources[1], /^src\/shared\/name\.js#[a-z0-9]+$/);
            assert.strictEqual(first.sources[1], second.sources[1]);
            assert.notStrictEqual(first.sources[1], first.sources[0]);
        });

        it("accepts a custom identity resolver", async function() {
            const merged = await mergeSourceMaps(goodFragments(), {
                strategy: function(occurrence) {
                    return occurrence.name + "::f" + occurrence.fragmentIndex;
                },
            });
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js::f0",
                "src/shared/name.js::f1",
                "src/only/c.js::f3",
            ]);
        });

        it("dedupes same name plus identical content onto one identity", async function() {
            const shared = mapA();
            const merged = await mergeSourceMaps([
                { id: "one", code: "a", map: shared },
                { id: "two", code: "b", map: mapA() },
            ]);
            assert.deepStrictEqual(merged.sources, [ "src/shared/name.js" ]);
            assert.deepStrictEqual(merged.sourcesContent, [ CONTENT_A ]);
            const decoded = decodeSourceMapMappings(merged.mappings);
            // Second fragment starts at line 1 (codes "a"/"b" joined by "\n":
            // "a\nb" -> second fragment on line 1).
            assert.strictEqual(decoded[1][0][1], 0);
        });

        it("can force one identity per occurrence even for identical content", async function() {
            const merged = await mergeSourceMaps([ mapA(), mapA() ], {
                dedupeSameContent: false,
            });
            assert.deepStrictEqual(merged.sources, [ "src/shared/name.js", "src/shared/name.js#2" ]);
            assert.deepStrictEqual(merged.sourcesContent, [ CONTENT_A, CONTENT_A ]);
        });
    });

    describe("empty and degenerate inputs", function() {
        it("handles null, empty string and empty maps", async function() {
            const merged = await mergeSourceMaps([ null, "", emptyMap(), mapA() ]);
            assert.deepStrictEqual(merged.sources, [ "src/shared/name.js" ]);
            const records = await consumerRecords(merged);
            assert.strictEqual(records.length, 2);
        });

        it("returns an empty valid map for an empty fragment list", async function() {
            const merged = await mergeSourceMaps([]);
            assert.deepStrictEqual(merged, {
                version: 3,
                sources: [],
                names: [],
                mappings: "",
            });
            const consumer = await new SourceMapConsumer(merged);
            let count = 0;
            consumer.eachMapping(function() { count++; });
            assert.strictEqual(count, 0);
        });

        it("omits sourcesContent when no fragment carries content", async function() {
            const withoutContent = {
                version: 3, sources: [ "a.js" ], names: [],
                mappings: encodeSourceMapMappings([[[0, 0, 0, 0]]]),
            };
            const merged = await mergeSourceMaps([ withoutContent ]);
            assert.ok(!("sourcesContent" in merged));
            const forced = await mergeSourceMaps([ withoutContent ], { includeSourcesContent: true });
            assert.deepStrictEqual(forced.sourcesContent, [ null ]);
        });
    });

    describe("corrupt fragments never publish a merge", function() {
        const corruptCases = [
            [ "invalid JSON string", [ { map: "{nope" } ], MERGE_ERROR_CODES.CORRUPT_FRAGMENT, 0 ],
            [ "non-string mappings", [ { map: { version: 3, sources: [], mappings: 42 } } ], MERGE_ERROR_CODES.CORRUPT_FRAGMENT, 0 ],
            [ "invalid VLQ", [ { map: { version: 3, sources: [ "a.js" ], mappings: "!!!?" } } ], MERGE_ERROR_CODES.CORRUPT_FRAGMENT, 0 ],
            [ "source index out of range", [ { map: { version: 3, sources: [ "a.js" ], mappings: encodeSourceMapMappings([[[0, 9, 0, 0]]]) } } ], MERGE_ERROR_CODES.CORRUPT_FRAGMENT, 0 ],
            [ "sources is not an array", [ { map: { version: 3, sources: "a.js", mappings: "" } } ], MERGE_ERROR_CODES.CORRUPT_FRAGMENT, 0 ],
            [ "bad section", [ { map: { version: 3, sections: [ { offset: { line: 0, column: 0 } } ] } } ], MERGE_ERROR_CODES.CORRUPT_FRAGMENT, 0 ],
        ];

        corruptCases.forEach(function([ label, fragments, code, fragmentIndex ]) {
            it("rejects " + label, async function() {
                await assert.rejects(
                    mergeSourceMaps(fragments),
                    function(error) {
                        assert.ok(error instanceof SourceMapMergeError);
                        assert.strictEqual(error.code, code);
                        assert.strictEqual(error.fragmentIndex, fragmentIndex);
                        return true;
                    }
                );
            });
        });

        it("reports the corrupt fragment position inside the fixed sample", async function() {
            await assert.rejects(
                mergeSourceMaps(corruptFragments()),
                function(error) {
                    return error.code === MERGE_ERROR_CODES.CORRUPT_FRAGMENT && error.fragmentIndex === 2;
                }
            );
        });

        it("leaves a seeded store on its complete old result after corruption", async function() {
            const store = createSourceMapMergeStore({ initialMap: oldBaselineMap() });
            const before = store.download().content;
            await assert.rejects(store.merge(corruptFragments()), function(error) {
                return error.code === MERGE_ERROR_CODES.CORRUPT_FRAGMENT;
            });
            assert.strictEqual(store.revision, 1);
            assert.deepStrictEqual(store.getMap(), oldBaselineMap());
            assert.strictEqual(store.download().content, before);
            assert.strictEqual(store.current.file, "previous-bundle.js");
        });

        it("does not overwrite an existing map file and removes temp files on failure", async function() {
            const target = join(tmpDir, "bundle.js.map");
            const oldJson = JSON.stringify(oldBaselineMap());
            writeFileSync(target, oldJson);
            await assert.rejects(
                mergeSourceMapsToFile(corruptFragments(), target),
                function(error) { return error.code === MERGE_ERROR_CODES.CORRUPT_FRAGMENT; }
            );
            assert.strictEqual(readFileSync(target, "utf8"), oldJson);
            const leftovers = readdirSync(tmpDir).filter(function(name) {
                return name.startsWith(".bundle.js.map.tmp-");
            });
            assert.deepStrictEqual(leftovers, []);
        });

        it("writes the merged map atomically on success", async function() {
            const target = join(tmpDir, "good.js.map");
            const result = await mergeSourceMapsToFile(goodFragments(), target);
            assert.strictEqual(result.path, target);
            const onDisk = JSON.parse(readFileSync(target, "utf8"));
            assert.deepStrictEqual(onDisk.sources, [
                "src/shared/name.js",
                "src/shared/name.js#2",
                "src/only/c.js",
            ]);
            assert.deepStrictEqual(decodeSourceMapMappings(onDisk.mappings), EXPECTED_DECODED);
            assert.deepStrictEqual(
                readdirSync(tmpDir).filter(function(name) { return name.startsWith(".good.js.map.tmp-"); }),
                []
            );
        });
    });

    describe("cancellation and retry lifecycle", function() {
        it("cancel after the second fragment keeps the old published result", async function() {
            const store = createSourceMapMergeStore({ initialMap: oldBaselineMap() });
            const controller = new AbortController();
            let observedDuringMerge = null;

            const pending = store.merge(goodFragments(), {
                signal: controller.signal,
                onFragment: function(info) {
                    if (info.index === 1) {
                        // The second fragment has just been incorporated into
                        // the run-local builder; cancel before publication.
                        controller.abort();
                        observedDuringMerge = {
                            revision: store.revision,
                            map: store.getMap(),
                            download: store.download(),
                        };
                    }
                },
            });

            await assert.rejects(pending, isAbortError);

            // Observers from inside the failing run already saw only the old
            // complete map / download document.
            assert.strictEqual(observedDuringMerge.revision, 1);
            assert.deepStrictEqual(observedDuringMerge.map, oldBaselineMap());
            assert.strictEqual(observedDuringMerge.download.content, JSON.stringify(oldBaselineMap()));

            // After the rejection the store is unchanged.
            assert.strictEqual(store.revision, 1);
            assert.deepStrictEqual(store.getMap(), oldBaselineMap());
            assert.ok(store.current);
        });

        it("retry after cancellation publishes the complete new result with clean identity state", async function() {
            const pristine = await mergeSourceMaps(goodFragments());
            const store = createSourceMapMergeStore({ initialMap: oldBaselineMap() });
            const controller = new AbortController();

            await assert.rejects(
                store.merge(goodFragments(), {
                    signal: controller.signal,
                    onFragment: function(info) {
                        if (info.index === 1) controller.abort();
                    },
                }),
                isAbortError
            );

            const retried = await store.merge(goodFragments());
            assert.strictEqual(store.revision, 2);
            assert.deepStrictEqual(retried, pristine);
            assert.deepStrictEqual(store.getMap(), pristine);
            assert.deepStrictEqual(store.snapshot().map, pristine);

            // The retried identities are exactly the clean-run identities;
            // no alias counter or name cache survived the cancelled attempt.
            assert.deepStrictEqual(store.getMap().sources, [
                "src/shared/name.js",
                "src/shared/name.js#2",
                "src/only/c.js",
            ]);
        });

        it("cancelled-then-retried output is byte-identical to an uninterrupted run, repeatedly", async function() {
            const pristineJson = JSON.stringify(await mergeSourceMaps(goodFragments()));
            for (let attempt = 0; attempt < 2; attempt++) {
                const store = createSourceMapMergeStore({ initialMap: oldBaselineMap() });
                for (let cancelRound = 0; cancelRound < 2; cancelRound++) {
                    const controller = new AbortController();
                    await assert.rejects(
                        store.merge(goodFragments(), {
                            signal: controller.signal,
                            onFragment: function(info) {
                                if (info.index === 1) controller.abort();
                            },
                        }),
                        isAbortError
                    );
                    assert.strictEqual(store.revision, 1);
                    assert.strictEqual(store.download().content, JSON.stringify(oldBaselineMap()));
                }
                const result = await store.merge(goodFragments());
                assert.strictEqual(JSON.stringify(result), pristineJson);
                assert.strictEqual(store.revision, 2);
            }
        });

        it("rejects immediately when the signal is already aborted and changes nothing", async function() {
            const store = createSourceMapMergeStore({ initialMap: oldBaselineMap() });
            const controller = new AbortController();
            controller.abort();
            await assert.rejects(store.merge(goodFragments(), { signal: controller.signal }), isAbortError);
            assert.strictEqual(store.revision, 1);
            assert.deepStrictEqual(store.getMap(), oldBaselineMap());

            await assert.rejects(
                mergeSourceMaps(goodFragments(), { signal: controller.signal }),
                isAbortError
            );
        });

        it("supports cancellation through a gated async iterable", async function() {
            const fragments = goodFragments();
            const releaseSecond = deferred();
            let secondDelivered = false;
            const iterable = {
                [Symbol.asyncIterator]: function() {
                    let index = 0;
                    return {
                        async next() {
                            if (index >= fragments.length) return { done: true, value: undefined };
                            const current = fragments[index++];
                            if (index === 2 && !secondDelivered) {
                                secondDelivered = true;
                                await releaseSecond.promise;
                            }
                            return { done: false, value: current };
                        },
                    };
                },
            };
            const controller = new AbortController();
            const pending = mergeSourceMaps(iterable, {
                signal: controller.signal,
                onFragment: function(info) {
                    if (info.index === 1) controller.abort();
                },
            });
            releaseSecond.resolve();
            await assert.rejects(pending, isAbortError);
        });

        it("works with a loader function and fragmentCount", async function() {
            const fragments = goodFragments();
            const loaded = await mergeSourceMaps(function(index) {
                return Promise.resolve(fragments[index]);
            }, { fragmentCount: fragments.length });
            assert.deepStrictEqual(loaded, await mergeSourceMaps(fragments));
        });

        it("wraps abort reasons and marks the error as an AbortError", async function() {
            const controller = new AbortController();
            controller.abort(new Error("stop-the-merge"));
            try {
                await mergeSourceMaps(goodFragments(), { signal: controller.signal });
                assert.fail("expected abort");
            } catch (error) {
                assert.ok(isAbortError(error));
                assert.strictEqual(error.code, MERGE_ERROR_CODES.ABORTED);
                assert.ok(error.cause && error.cause.message === "stop-the-merge");
            }
        });

        it("never lets callers mutate the published frozen result through getMap/current", async function() {
            const store = new AtomicSourceMapStore();
            const published = await store.merge([ mapA() ]);
            assert.deepStrictEqual(published.sources, [ "src/shared/name.js" ]);
            const snapshot = store.snapshot();
            assert.strictEqual(snapshot.revision, 1);
            assert.ok(Object.isFrozen(store.current));
            assert.throws(function() {
                store.current.sources.push("mutated.js");
            }, TypeError);
            // The value returned by merge() is an independent copy.
            published.sources.push("mutated.js");
            assert.deepStrictEqual(store.getMap().sources, [ "src/shared/name.js" ]);
        });

        it("exposes the store through the documented factory and aliases", function() {
            const store = createSourceMapMergeStore();
            assert.ok(store instanceof AtomicSourceMapStore);
            assert.strictEqual(typeof store.merge, "function");
            assert.strictEqual(typeof store.download, "function");
            assert.strictEqual(store.download(), null);
            const withInitial = createSourceMapMergeStore({ initialMap: oldBaselineMap() });
            const download = withInitial.download();
            assert.ok(download.filename.endsWith(".map"));
            assert.strictEqual(download.content, JSON.stringify(oldBaselineMap()));
            assert.strictEqual(download.contentType, "application/json; charset=utf-8");
        });
    });

    describe("input forms and validation", function() {
        it("accepts the options-bag form", async function() {
            const merged = await mergeSourceMaps({
                fragments: goodFragments(),
                strategy: IDENTITY_STRATEGIES.KEEP,
            });
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js",
                "src/shared/name.js",
                "src/only/c.js",
            ]);
        });

        it("accepts an array of promises", async function() {
            const fragments = goodFragments().map(function(fragment) {
                return Promise.resolve(fragment);
            });
            const merged = await mergeSourceMaps(fragments);
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js",
                "src/shared/name.js#2",
                "src/only/c.js",
            ]);
        });

        it("rejects an unknown strategy", async function() {
            await assert.rejects(
                mergeSourceMaps([ mapA() ], { strategy: "nope" }),
                function(error) { return error.code === MERGE_ERROR_CODES.INVALID_ARGUMENT; }
            );
        });

        it("rejects a malformed signal", async function() {
            await assert.rejects(
                mergeSourceMaps([ mapA() ], { signal: {} }),
                function(error) { return error.code === MERGE_ERROR_CODES.INVALID_ARGUMENT; }
            );
        });

        it("does not mutate the fragment maps it receives", async function() {
            const fragment = { id: "a", code: CODE_A, map: mapA() };
            const snapshot = JSON.stringify(fragment);
            await mergeSourceMaps([ fragment ]);
            assert.strictEqual(JSON.stringify(fragment), snapshot);
            assert.strictEqual(fragment.map.sources[0], "src/shared/name.js");
        });        it("supports sectioned input maps by flattening sections", async function() {
            const sectioned = {
                version: 3,
                file: "sections.js",
                sections: [
                    { offset: { line: 0, column: 0 }, map: mapA() },
                    { offset: { line: 2, column: 0 }, map: mapB() },
                ],
            };
            const merged = await mergeSourceMaps([ sectioned ]);
            assert.deepStrictEqual(merged.sources, [
                "src/shared/name.js",
                "src/shared/name.js#2",
            ]);
            const decoded = decodeSourceMapMappings(merged.mappings);
            // A occupies lines 0-1; B's section offset line 2 shifts B's
            // first segment to merged line 2.
            assert.strictEqual(decoded[0][0][2], 1);
            assert.strictEqual(decoded[2][0][1], 1);
        });
    });

    describe("end-to-end with independently minified Terser chunks", function() {
        it("keeps two real foo.js chunks with different contents as distinct stack identities", async function() {
            const sourceA = 'function greetA() { return "hello-from-A"; }\nconsole.log(greetA());\n';
            const sourceB = 'function greetB() { return "hello-from-B-different-file"; }\nconsole.log(greetB());\n';
            const resultA = await minify({ "foo.js": sourceA }, { sourceMap: { includeSources: true } });
            const resultB = await minify({ "foo.js": sourceB }, { sourceMap: { includeSources: true } });
            const mapA = JSON.parse(resultA.map);
            const mapB = JSON.parse(resultB.map);
            assert.deepStrictEqual(mapA.sources, [ "foo.js" ]);
            assert.deepStrictEqual(mapB.sources, [ "foo.js" ]);

            const merged = await mergeSourceMaps([
                { id: "pkg-a", code: resultA.code, map: mapA },
                { id: "pkg-b", code: resultB.code, map: mapB },
            ]);
            assert.deepStrictEqual(merged.sources, [ "foo.js", "foo.js#2" ]);
            assert.ok(merged.sourcesContent[0].includes("hello-from-A"));
            assert.ok(merged.sourcesContent[1].includes("hello-from-B"));

            const consumer = await new SourceMapConsumer(merged);
            const bySource = { "foo.js": [], "foo.js#2": [] };
            consumer.eachMapping(function(mapping) {
                if (bySource[mapping.source]) bySource[mapping.source].push(mapping);
            });
            assert.ok(bySource["foo.js"].length > 0);
            assert.ok(bySource["foo.js#2"].length > 0);

            for (const pair of [ [ "foo.js", "hello-from-A" ], [ "foo.js#2", "hello-from-B" ] ]) {
                const identity = pair[0];
                const marker = pair[1];
                const sample = bySource[identity][0];
                const resolved = consumer.originalPositionFor({
                    line: sample.generatedLine,
                    column: sample.generatedColumn,
                });
                assert.strictEqual(resolved.source, identity);
                assert.ok(consumer.sourceContentFor(identity).includes(marker));
            }
        });
    });
});
