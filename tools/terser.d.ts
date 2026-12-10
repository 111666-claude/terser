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
    /** Top-level alias for `sourceMap.urlPolicy`. */
    urlPolicy?: SourceMapUrlPolicy;
    /** Flat alias for `sourceMap.urlPolicy`. */
    sourceMapUrlPolicy?: SourceMapUrlPolicy;
    toplevel?: boolean;
}

export interface MinifyOutput {
    code?: string;
    map?: EncodedSourceMap | string;
    decoded_map?: DecodedSourceMap | null;
}

export type SourceMapUrlPolicyAction = "throw" | "strip" | "warn";

export type SourceMapUrlPolicyPredicate = (url: string, parsed?: unknown) => boolean | void;

/**
 * Security policy for `sourceMappingURL` values written into the output
 * code.  When omitted (or `true`), the secure default is used: relative
 * paths and Terser-generated inline `data:application/json` maps are
 * allowed; dangerous schemes (`javascript:`, `vbscript:`, `file:`,
 * non-JSON `data:` URLs), URLs containing credentials and external
 * origins are rejected with an error naming the original URL.
 *
 * `false` disables the policy entirely (trusted builds only). A function
 * is used as a custom predicate (return `false` to deny). An array is
 * shorthand for `allowedHosts`.
 */
export interface SourceMapUrlPolicyOptions {
    /** Allow relative references (`out.js.map`, `./a/b.map`, `/x.map`). Default: true. */
    allowRelative?: boolean;
    /** Allow inline `data:application/json` source maps (including `url: "inline"`). Default: true. */
    allowInlineData?: boolean;
    /** Allow absolute http(s) URLs whose origin matches `origin`. Default: true when `origin` is set. */
    allowSameOrigin?: boolean;
    /** Reference origin for the same-origin rule, e.g. `"https://app.example.com"`. */
    origin?: string;
    /** Explicit allowed hosts/origins, e.g. `["cdn.example.com", "*.static.example.com", "https://secure.example.com:8443"]`. */
    allowedHosts?: string[];
    /** Extra schemes permitted for absolute URLs, e.g. `["ftp"]`. */
    allowedSchemes?: string[];
    /** Allow `user:pass@host` credentials in URLs. Default: false. */
    allowCredentials?: boolean;
    /** Allow any `data:` URL (not only inline application/json maps). Default: false. */
    allowDataUrls?: boolean;
    /** Allow any http(s) host (disables the external-origin default deny). Default: false. */
    allowExternal?: boolean;
    /** Regular expressions matched against the trimmed URL; a match allows it (credentials still blocked). */
    patterns?: (RegExp | string)[];
    /** What to do with a violating directive: `"throw"` (default), `"strip"` or `"warn"`. */
    onViolation?: SourceMapUrlPolicyAction;
    /** Custom predicate; return `false` to deny the URL. */
    urlValidator?: SourceMapUrlPolicyPredicate;
}

export type SourceMapUrlPolicy =
    | boolean
    | SourceMapUrlPolicyOptions
    | SourceMapUrlPolicyPredicate
    | string
    | string[];

export class SourceMapUrlPolicyError extends Error {
    code: "SOURCE_MAP_URL_NOT_ALLOWED";
    url: string;
    reason: string;
}

export interface SourceMapOptions {
    /** Source map object, 'inline' or source map file content */
    content?: SectionedSourceMapInput | string;
    includeSources?: boolean;
    filename?: string;
    root?: string;
    asObject?: boolean;
    url?: string | 'inline';
    /** Security policy for the emitted `sourceMappingURL` (see SourceMapUrlPolicyOptions). */
    urlPolicy?: SourceMapUrlPolicy;
    /** Alias for `urlPolicy`. */
    sourceMapUrlPolicy?: SourceMapUrlPolicy;
    /** Flat shorthand for `urlPolicy: { allowedHosts: [...] }`. */
    urlAllowlist?: string[];
}

export function createSourceMapUrlPolicy(options?: SourceMapUrlPolicy): {
    check(url: string): { allowed: boolean; url: string; reason?: string; message?: string };
    assert(url: string): void;
};
export function isSourceMapUrlAllowed(url: string, options?: SourceMapUrlPolicy): boolean;
export function assertSourceMapUrlAllowed(url: string, options?: SourceMapUrlPolicy): void;

export function minify(files: string | string[] | { [file: string]: string }, options?: MinifyOptions): Promise<MinifyOutput>;
export function minify_sync(files: string | string[] | { [file: string]: string }, options?: MinifyOptions): MinifyOutput;
