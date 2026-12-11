/// <reference lib="es2015" />

import { SectionedSourceMapInput, EncodedSourceMap, DecodedSourceMap } from '@jridgewell/source-map';

export type ECMA = 5 | 2015 | 2016 | 2017 | 2018 | 2019 | 2020 | 2021 | 2022 | 2023 | 2024 | 2025;

export type ConsoleProperty = keyof typeof console;
type DropConsoleOption = boolean | ConsoleProperty[];

export interface ParseOptions {
    bare_returns?: boolean;
    /** @deprecated legacy option. Currently, all supported EcmaScript is valid to parse. */
    ecma?: ECMA;
    html5_comments?: boolean;
    shebang?: boolean;
}

export interface CompressOptions {
    arguments?: boolean;
    arrows?: boolean;
    booleans_as_integers?: boolean;
    booleans?: boolean;
    collapse_vars?: boolean;
    comparisons?: boolean;
    computed_props?: boolean;
    conditionals?: boolean;
    dead_code?: boolean;
    defaults?: boolean;
    directives?: boolean;
    drop_console?: DropConsoleOption;
    drop_debugger?: boolean;
    ecma?: ECMA;
    builtins_ecma?: ECMA;
    builtins_pure?: boolean;
    evaluate?: boolean;
    expression?: boolean;
    global_defs?: object;
    hoist_funs?: boolean;
    hoist_props?: boolean;
    hoist_vars?: boolean;
    ie8?: boolean;
    if_return?: boolean;
    inline?: boolean | InlineFunctions;
    join_vars?: boolean;
    keep_classnames?: boolean | RegExp;
    keep_fargs?: boolean;
    keep_fnames?: boolean | RegExp;
    keep_infinity?: boolean;
    lhs_constants?: boolean;
    loops?: boolean;
    module?: boolean;
    negate_iife?: boolean;
    passes?: number;
    properties?: boolean;
    pure_funcs?: string[];
    pure_new?: boolean;
    pure_getters?: boolean | 'strict';
    reduce_funcs?: boolean;
    reduce_vars?: boolean;
    sequences?: boolean | number;
    side_effects?: boolean;
    switches?: boolean;
    toplevel?: boolean;
    top_retain?: null | string | string[] | RegExp;
    typeofs?: boolean;
    unsafe_arrows?: boolean;
    unsafe?: boolean;
    unsafe_comps?: boolean;
    unsafe_Function?: boolean;
    unsafe_math?: boolean;
    unsafe_symbols?: boolean;
    unsafe_methods?: boolean;
    unsafe_proto?: boolean;
    unsafe_regexp?: boolean;
    unsafe_undefined?: boolean;
    unused?: boolean;
}

export enum InlineFunctions {
    Disabled = 0,
    SimpleFunctions = 1,
    WithArguments = 2,
    WithArgumentsAndVariables = 3
}

export interface MangleOptions {
    eval?: boolean;
    keep_classnames?: boolean | RegExp;
    keep_fnames?: boolean | RegExp;
    module?: boolean;
    nth_identifier?: SimpleIdentifierMangler | WeightedIdentifierMangler;
    properties?: boolean | ManglePropertiesOptions;
    reserved?: string[];
    safari10?: boolean;
    toplevel?: boolean;
}

/**
 * An identifier mangler for which the output is invariant with respect to the source code.
 */
export interface SimpleIdentifierMangler {
    /**
     * Obtains the nth most favored (usually shortest) identifier to rename a variable to.
     * The mangler will increment n and retry until the return value is not in use in scope, and is not a reserved word.
     * This function is expected to be stable; Evaluating get(n) === get(n) should always return true.
     * @param n The ordinal of the identifier.
     */
    get(n: number): string;
}

/**
 * An identifier mangler that leverages character frequency analysis to determine identifier precedence.
 */
export interface WeightedIdentifierMangler extends SimpleIdentifierMangler {
    /**
     * Modifies the internal weighting of the input characters by the specified delta.
     * Will be invoked on the entire printed AST, and then deduct mangleable identifiers.
     * @param chars The characters to modify the weighting of.
     * @param delta The numeric weight to add to the characters.
     */
    consider(chars: string, delta: number): number;
    /**
     * Resets character weights.
     */
    reset(): void;
    /**
     * Sorts identifiers by character frequency, in preparation for calls to get(n).
     */
    sort(): void;
}

export interface ManglePropertiesOptions {
    builtins?: boolean;
    debug?: boolean;
    keep_quoted?: boolean | 'strict';
    nth_identifier?: SimpleIdentifierMangler | WeightedIdentifierMangler;
    regex?: RegExp | string;
    reserved?: string[];
}

export interface FormatOptions {
    ascii_only?: boolean;
    /** @deprecated Not implemented anymore */
    beautify?: boolean;
    braces?: boolean;
    comments?: boolean | 'all' | 'some' | RegExp | ( (node: any, comment: {
        value: string,
        type: 'comment1' | 'comment2' | 'comment3' | 'comment4',
        pos: number,
        line: number,
        col: number,
    }) => boolean );
    ecma?: ECMA;
    ie8?: boolean;
    keep_numbers?: boolean;
    indent_level?: number;
    indent_start?: number;
    inline_script?: boolean;
    keep_quoted_props?: boolean;
    max_line_len?: number | false;
    preamble?: string;
    preserve_annotations?: boolean;
    quote_keys?: boolean;
    quote_style?: OutputQuoteStyle;
    safari10?: boolean;
    semicolons?: boolean;
    shebang?: boolean;
    shorthand?: boolean;
    source_map?: SourceMapOptions;
    webkit?: boolean;
    width?: number;
    wrap_iife?: boolean;
    wrap_func_args?: boolean;
}

export enum OutputQuoteStyle {
    PreferDouble = 0,
    AlwaysSingle = 1,
    AlwaysDouble = 2,
    AlwaysOriginal = 3
}

export interface MinifyOptions {
    compress?: boolean | CompressOptions;
    ecma?: ECMA;
    enclose?: boolean | string;
    ie8?: boolean;
    keep_classnames?: boolean | RegExp;
    keep_fnames?: boolean | RegExp;
    mangle?: boolean | MangleOptions;
    module?: boolean;
    nameCache?: object;
    format?: FormatOptions;
    /** @deprecated */
    output?: FormatOptions;
    parse?: ParseOptions;
    safari10?: boolean;
    sourceMap?: boolean | SourceMapOptions;
    toplevel?: boolean;
}

export interface MinifyOutput {
    code?: string;
    map?: EncodedSourceMap | string;
    decoded_map?: DecodedSourceMap | null;
}

export interface SourceMapOptions {
    /** Source map object, 'inline' or source map file content */
    content?: SectionedSourceMapInput | string;
    includeSources?: boolean;
    filename?: string;
    root?: string;
    asObject?: boolean;
    url?: string | 'inline';
}

export function minify(files: string | string[] | { [file: string]: string }, options?: MinifyOptions): Promise<MinifyOutput>;
export function minify_sync(files: string | string[] | { [file: string]: string }, options?: MinifyOptions): MinifyOutput;

/***********************************************************************
 * Atomic identity-preserving source-map merging (lib/sourcemap-merge.js)
 */

export type SourceMapMergeErrorCode =
    | "SOURCE_MAP_MERGE_INVALID_ARGUMENT"
    | "SOURCE_MAP_MERGE_CORRUPT_FRAGMENT"
    | "SOURCE_MAP_MERGE_ABORTED"
    | "SOURCE_MAP_MERGE_INVALID_OFFSET"
    | "SOURCE_MAP_MERGE_UNSUPPORTED_MAP";

export declare const MERGE_ERROR_CODES: {
    readonly INVALID_ARGUMENT: "SOURCE_MAP_MERGE_INVALID_ARGUMENT";
    readonly CORRUPT_FRAGMENT: "SOURCE_MAP_MERGE_CORRUPT_FRAGMENT";
    readonly ABORTED: "SOURCE_MAP_MERGE_ABORTED";
    readonly INVALID_OFFSET: "SOURCE_MAP_MERGE_INVALID_OFFSET";
    readonly UNSUPPORTED_MAP: "SOURCE_MAP_MERGE_UNSUPPORTED_MAP";
};

export type SourceIdentityStrategyName = "unique" | "keep" | "namespace" | "hash";

/** A decoded VLQ segment: `[genCol]`, `[genCol, src, origLine, origCol]` or with name index. */
export type DecodedMapSegment =
    | [number]
    | [number, number, number, number]
    | [number, number, number, number, number];
export type DecodedSourceMapMappings = DecodedMapSegment[][];

export interface SourceMapMergeOffset {
    /** Zero-based generated line offset. */
    line: number;
    /** Zero-based column offset applied to the fragment's first line. */
    column: number;
}

/**
 * One minified chunk plus its own SourceMap.  `map` may be a map object,
 * a JSON string, a `data:application/json;base64,...` URL, or null for an
 * empty fragment.  `code` is the chunk's generated text used to derive
 * offsets when no explicit offset is given.
 */
export interface SourceMapFragment {
    id?: string;
    name?: string;
    code?: string;
    map?: EncodedSourceMap | SectionedSourceMapInput | string | null;
    offset?: SourceMapMergeOffset | [number, number];
    lineOffset?: number;
    columnOffset?: number;
}

export interface SourceIdentityOccurrence {
    name: string;
    content: string | null;
    fragmentIndex: number;
    fragmentId: string | null;
    sourceIndex: number;
    registry: SourceIdentityRegistry;
}

export type SourceIdentityResolver = (occurrence: SourceIdentityOccurrence) => string;

export type SourceIdentityStrategy = SourceIdentityStrategyName | SourceIdentityResolver;

export interface SourceMapFragmentProgress {
    index: number;
    id: string | null;
    placement: SourceMapMergeOffset;
    fragment: SourceMapFragment;
}

export interface SourceMapMergeOptions {
    /** Join separator used when deriving offsets from fragment `code`. Default: `"\n"`. */
    separator?: string;
    /** Duplicate source-name policy. Default: `"unique"`. */
    strategy?: SourceIdentityStrategy;
    /** Reuse one identity for same name + identical content. Default: true. */
    dedupeSameContent?: boolean;
    /** Carry `sourcesContent`: true / false / `"auto"` (default). */
    includeSourcesContent?: boolean | "auto";
    /** `file` field of the merged map. */
    file?: string;
    /** `sourceRoot` field of the merged map. */
    sourceRoot?: string;
    /** Abort between fragments; a failed merge never returns a partial map. */
    signal?: AbortSignal;
    /** Per-fragment offsets (array or callback); overrides code geometry. */
    offsets?: SourceMapMergeOffset[] | Array<[number, number]> |
        ((rawFragment: unknown, normalized: SourceMapFragment, index: number) =>
            SourceMapMergeOffset | [number, number] | null | undefined | Promise<SourceMapMergeOffset | [number, number] | null | undefined>);
    /** Called after each fragment is incorporated; may be async. */
    onFragment?: (progress: SourceMapFragmentProgress) => void | Promise<void>;
    /** Number of fragments when the input is a loader function. */
    fragmentCount?: number;
    /** Resolve `{ map, report }` instead of the map. Default: false. */
    report?: boolean;
}

export interface SourceMapMergePlacementReport extends SourceMapMergeOffset {
    fragmentIndex: number;
    id: string | null;
    units: number;
}

export interface SourceMapIdentityReport {
    index: number;
    identity: string;
    contentLength: number | null;
}

export interface SourceMapMergeReport {
    fragmentCount: number;
    unitCount: number;
    sourceCount: number;
    nameCount: number;
    segmentCount: number;
    mappingsLength: number;
    placements: SourceMapMergePlacementReport[];
    identities: SourceMapIdentityReport[];
}

export interface SourceMapMergeResultWithReport {
    map: EncodedSourceMap;
    report: SourceMapMergeReport;
}

export type SourceMapFragmentLike =
    | SourceMapFragment
    | EncodedSourceMap
    | SectionedSourceMapInput
    | string
    | null
    | undefined;

export type SourceMapFragmentStream =
    | SourceMapFragmentLike[]
    | Iterable<SourceMapFragmentLike | Promise<SourceMapFragmentLike>>
    | AsyncIterable<SourceMapFragmentLike>
    | ((index: number, all?: number) => SourceMapFragmentLike | Promise<SourceMapFragmentLike>);

export interface SourceMapMergeBag extends SourceMapMergeOptions {
    fragments?: SourceMapFragmentStream;
    input?: SourceMapFragmentStream;
    list?: SourceMapFragmentStream;
    load?: (index: number, all?: number) => SourceMapFragmentLike | Promise<SourceMapFragmentLike>;
}

export type SourceMapMergeInput = SourceMapFragmentStream | SourceMapMergeBag;

export declare class SourceMapMergeError extends Error {
    name: "SourceMapMergeError";
    code: SourceMapMergeErrorCode | string;
    fragmentIndex?: number;
    fragmentId?: string;
    reason?: string;
    cause?: unknown;
    constructor(message: string, info?: {
        code?: SourceMapMergeErrorCode | string;
        fragmentIndex?: number;
        fragmentId?: string | null;
        reason?: string;
        cause?: unknown;
    });
}

export declare class SourceMapMergeAbortError extends SourceMapMergeError {
    name: "AbortError";
    code: "SOURCE_MAP_MERGE_ABORTED";
}

export declare function isSourceMapMergeAbortError(error: unknown): boolean;

export declare function decodeSourceMapMappings(mappings: string, context?: string): DecodedSourceMapMappings;
export declare function encodeSourceMapMappings(decoded: DecodedSourceMapMappings): string;

export declare class SourceIdentityRegistry {
    constructor(options?: {
        strategy?: SourceIdentityStrategy;
        dedupeSameContent?: boolean;
    });
    readonly sources: string[];
    readonly contents: (string | null)[];
    readonly names: string[];
    readonly records: SourceMapIdentityReport[];
    name_index_for(name: string): number;
    source_index_for(occurrence: SourceIdentityOccurrence): number;
}

/**
 * Merge multiple chunk source maps into one SourceMap v3 document while
 * preserving the identity of same-named but differently-content sources.
 * The merge is atomic: corruption or abort rejects and no partial map is
 * returned. All identity state is local to the call.
 */
export declare function mergeSourceMaps(
    fragments: SourceMapMergeInput | SourceMapFragment | EncodedSourceMap | string | null | undefined,
    options?: SourceMapMergeOptions
): Promise<EncodedSourceMap>;
export declare function mergeSourceMaps(
    fragments: SourceMapMergeInput,
    options: SourceMapMergeOptions & { report: true }
): Promise<SourceMapMergeResultWithReport>;

/** Synchronous variant for materialized arrays / synchronous iterables. */
export declare function mergeSourceMapsSync(
    fragments: SourceMapFragment[] | EncodedSourceMap[] | Iterable<SourceMapFragment | EncodedSourceMap>,
    options?: SourceMapMergeOptions
): EncodedSourceMap;

export interface MergedChunkBundle {
    code: string;
    map: EncodedSourceMap;
}

export interface MergedChunkBundleWithReport extends MergedChunkBundle {
    report: SourceMapMergeReport;
}

/** Concatenate chunk code with `separator` and merge maps with matching offsets. */
export declare function mergeChunkBundle(
    chunks: Array<SourceMapFragment | string>,
    options?: SourceMapMergeOptions & { report?: false }
): Promise<MergedChunkBundle>;
export declare function mergeChunkBundle(
    chunks: Array<SourceMapFragment | string>,
    options: SourceMapMergeOptions & { report: true }
): Promise<MergedChunkBundleWithReport>;

export interface SourceMapDownloadArtifact {
    filename: string;
    contentType: string;
    content: string;
}

/**
 * Stateful atomic publisher: holds the last fully published map. A merge is
 * built in local state and the reference is swapped only on full success,
 * so readers observe either the complete old result or the complete new
 * result. The store keeps no cross-merge name/identity cache.
 */
export declare class AtomicSourceMapStore {
    constructor(options?: {
        initialMap?: EncodedSourceMap;
        initial?: EncodedSourceMap;
        current?: EncodedSourceMap;
        mergeOptions?: SourceMapMergeOptions;
    });
    readonly revision: number;
    readonly publishedAt: string | null;
    readonly current: EncodedSourceMap | null;
    hasResult(): boolean;
    getMap(): EncodedSourceMap | null;
    snapshot(): { revision: number; publishedAt: string | null; map: EncodedSourceMap } | null;
    download(filename?: string): SourceMapDownloadArtifact | null;
    merge(fragments: SourceMapMergeInput | SourceMapFragment | EncodedSourceMap | string, options?: SourceMapMergeOptions): Promise<EncodedSourceMap>;
    replace(fragments: SourceMapMergeInput | SourceMapFragment | EncodedSourceMap | string, options?: SourceMapMergeOptions): Promise<EncodedSourceMap>;
    atomicMerge(fragments: SourceMapMergeInput | SourceMapFragment | EncodedSourceMap | string, options?: SourceMapMergeOptions): Promise<EncodedSourceMap>;
    reset(map?: EncodedSourceMap | null): EncodedSourceMap | null;
}

export declare function createSourceMapMergeStore(options?: ConstructorParameters<typeof AtomicSourceMapStore>[0]): AtomicSourceMapStore;

/** Atomically write a map document to `filePath` via temp file + rename. */
export declare function publishSourceMapFile(filePath: string, map: EncodedSourceMap | string): Promise<string>;
export declare function mergeSourceMapsToFile(
    fragments: SourceMapMergeInput,
    filePath: string,
    options?: SourceMapMergeOptions
): Promise<{ path: string; map: EncodedSourceMap }>;

/* Convenience aliases exported from main.js. */
export declare const mergeSourceMap: typeof mergeSourceMaps;
export declare const mergeSourceMapsAsync: typeof mergeSourceMaps;
export declare const atomicMergeSourceMaps: typeof mergeSourceMaps;
export declare const SourceMapMergeStore: typeof AtomicSourceMapStore;
export declare const SourceMapMergeService: typeof AtomicSourceMapStore;
export declare const SourceMapMerger: typeof AtomicSourceMapStore;
export declare function createAtomicSourceMapMerger(options?: ConstructorParameters<typeof AtomicSourceMapStore>[0]): AtomicSourceMapStore;

