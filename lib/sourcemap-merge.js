/***********************************************************************

  A JavaScript tokenizer / parser / beautifier / compressor.
  https://github.com/terser/terser

  -------------------------------- (C) ---------------------------------

                           Author: Mihai Bazon
                         <mihai.bazon@gmail.com>
                       http://mihai.bazon.net/blog

  Distributed under the BSD license:

    Copyright 2012 (c) Mihai Bazon <mihai.bazon@gmail.com>

    Redistribution and use in source and binary forms, with or without
    modification, are permitted provided that the following conditions
    are met:

        * Redistributions of source code must retain the above
          copyright notice, this list of conditions and the following
          disclaimer.

        * Redistributions in binary form must reproduce the above
          copyright notice, this list of conditions and the following
          disclaimer in the documentation and/or other materials
          provided with the distribution.

    THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDER “AS IS” AND ANY
    EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
    IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR
    PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER BE
    LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY,
    OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
    PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
    PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
    THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
    (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE
    USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH
    DAMAGE.

 ***********************************************************************/

"use strict";

// Atomic, identity-preserving merging of source maps belonging to several
// independently minified chunks ("fragments").
//
// Why this module exists
// ----------------------
//
// Concatenating chunk output and concatenating (or indexing by name) the
// chunks' SourceMaps is not enough when two chunks contain different source
// files that happen to share a `sources` entry such as "src/foo.js".  A
// naive merge collapses the duplicate name onto a single source index, so
// every segment from every chunk resolves to the first chunk's source and
// error stacks point at the wrong file/content.
//
// The merge below:
//
//   1. decodes every fragment map with a strict VLQ codec (corrupt maps
//      are reported instead of producing a broken result);
//   2. shifts generated positions by each fragment's placement in the
//      concatenated output (explicit offsets, or offsets derived from the
//      fragment code and the join separator);
//   3. rewrites source/name indices into one global index space;
//   4. gives every distinct (source name, source content) pair its own
//      stable source identity -- same name + different content is never
//      collapsed, while a single-fragment merge keeps the original names
//      byte-for-byte;
//   5. builds the complete merged map in local state and only returns /
//      publishes it once every fragment has been processed.
//
// All identity caches are created per merge run.  A cancelled or corrupt
// merge throws and leaves any previously published result untouched; a
// retry starts from empty state and therefore can never reuse an alias
// assigned by an earlier failed attempt.
//
// The core is dependency-free and synchronous apart from the async
// fragment-stream plumbing; the optional file publisher lazily imports
// `node:fs/promises`.

const VLQ_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
// 255 marks characters outside the VLQ alphabet (Uint8Array defaults to 0,
// which would otherwise look like a valid digit).
const VLQ_CHAR_TO_INT = new Uint8Array(128).fill(255);
for (let i = 0; i < VLQ_ALPHABET.length; i++) {
    VLQ_CHAR_TO_INT[VLQ_ALPHABET.charCodeAt(i)] = i;
}

const MERGE_ERROR_CODES = Object.freeze({
    INVALID_ARGUMENT: "SOURCE_MAP_MERGE_INVALID_ARGUMENT",
    CORRUPT_FRAGMENT: "SOURCE_MAP_MERGE_CORRUPT_FRAGMENT",
    ABORTED: "SOURCE_MAP_MERGE_ABORTED",
    INVALID_OFFSET: "SOURCE_MAP_MERGE_INVALID_OFFSET",
    UNSUPPORTED_MAP: "SOURCE_MAP_MERGE_UNSUPPORTED_MAP",
});

const IDENTITY_STRATEGIES = Object.freeze({
    // First content bucket keeps the declared name; later buckets with the
    // same name but different content get deterministic "#2", "#3" ...
    UNIQUE: "unique",
    // Every source occurrence keeps its declared name; duplicate strings
    // become separate entries with their own index and content.
    KEEP: "keep",
    // Colliding identities are qualified with the fragment id/index,
    // e.g. "chunk-2/src/foo.js".
    NAMESPACE: "namespace",
    // Colliding identities get a short content hash suffix.
    HASH: "hash",
});

const NULL_CONTENT_KEY = "\u0000source-map-null-content";

function has_own(obj, key) {
    return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function is_plain_object(value) {
    return value != null && typeof value === "object" && !Array.isArray(value);
}

function is_source_map_object(value) {
    return is_plain_object(value) && (
        has_own(value, "mappings") ||
        has_own(value, "sources") ||
        has_own(value, "sections") ||
        has_own(value, "version")
    );
}

function is_iterable(value) {
    return value != null && typeof value === "object" &&
        (typeof value[Symbol.iterator] === "function" ||
            typeof value[Symbol.asyncIterator] === "function");
}

function clone_json(value) {
    return JSON.parse(JSON.stringify(value));
}

function deep_freeze(value) {
    if (value == null || typeof value !== "object" || Object.isFrozen(value)) return value;
    for (const key of Object.keys(value)) {
        deep_freeze(value[key]);
    }
    return Object.freeze(value);
}

function short_content_hash(content) {
    // Small deterministic FNV-1a style hash rendered as base36.  It only
    // needs to distinguish contents inside one merge; it is not a
    // cryptographic fingerprint.
    let hash = 0x811c9dc5;
    const string = String(content);
    for (let i = 0; i < string.length; i++) {
        hash ^= string.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return (hash >>> 0).toString(36);
}

/***********************************************************************
 * Errors
 */

class SourceMapMergeError extends Error {
    constructor(message, info) {
        super(message);
        this.name = "SourceMapMergeError";
        info = info || {};
        this.code = info.code || MERGE_ERROR_CODES.INVALID_ARGUMENT;
        if (info.fragmentIndex !== undefined) this.fragmentIndex = info.fragmentIndex;
        if (info.fragmentId !== undefined && info.fragmentId !== null) this.fragmentId = info.fragmentId;
        if (info.reason) this.reason = info.reason;
        if (info.cause !== undefined) this.cause = info.cause;
    }
}

class SourceMapMergeAbortError extends SourceMapMergeError {
    constructor(message, info) {
        super(message, info || { code: MERGE_ERROR_CODES.ABORTED });
        this.name = "AbortError";
        this.code = MERGE_ERROR_CODES.ABORTED;
    }
}

function is_source_map_merge_abort_error(error) {
    return error instanceof SourceMapMergeAbortError ||
        (error != null && (error.name === "AbortError" || error.code === MERGE_ERROR_CODES.ABORTED));
}

function create_abort_error(signal) {
    const reason = signal && signal.reason;
    if (reason instanceof SourceMapMergeError) return reason;
    const error = new SourceMapMergeAbortError("Atomic source-map merge was aborted", {
        code: MERGE_ERROR_CODES.ABORTED,
        cause: reason,
        reason: reason && reason.message ? reason.message : "aborted",
    });
    if (reason && typeof reason === "object" && typeof reason.name === "string" && reason.name) {
        error.name = reason.name;
    } else if (reason instanceof Error && reason.name) {
        error.name = reason.name;
    }
    return error;
}

function throw_if_aborted(signal) {
    if (signal != null && signal.aborted) throw create_abort_error(signal);
}

function assert_signal(signal) {
    if (signal === undefined || signal === null) return;
    if (typeof signal !== "object" || typeof signal.aborted !== "boolean") {
        throw new SourceMapMergeError("options.signal must be an AbortSignal", {
            code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
        });
    }
}

/***********************************************************************
 * Strict VLQ codec.
 *
 * Decoded segments are absolute, zero-based coordinates, exactly like
 * `@jridgewell/sourcemap-codec`:
 *
 *   [generatedColumn]
 *   [generatedColumn, sourceIndex, originalLine, originalColumn]
 *   [generatedColumn, sourceIndex, originalLine, originalColumn, nameIndex]
 *
 * Unlike a lenient decoder, every VLQ character is validated and a
 * truncated VLQ is rejected, so a corrupted `mappings` string surfaces as
 * a merge error instead of producing garbage positions.
 */

function decode_vlq_segment(segment, context) {
    const values = [];
    let accumulated = 0;
    let shift = 0;
    let reading = false;
    for (let i = 0; i < segment.length; i++) {
        const char = segment[i];
        const char_code = char.charCodeAt(0);
        const digit = char_code < 128 ? VLQ_CHAR_TO_INT[char_code] : 255;
        if (digit === 255) {
            throw new SourceMapMergeError("Invalid VLQ character " + JSON.stringify(char) + " in mappings", {
                code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
                reason: context,
            });
        }
        reading = true;
        const continuation = digit & 32;
        accumulated |= (digit & 31) << shift;
        if (continuation) {
            shift += 5;
            continue;
        }
        const negate = accumulated & 1;
        const magnitude = accumulated >>> 1;
        values.push(negate ? -magnitude : magnitude);
        accumulated = 0;
        shift = 0;
        reading = false;
    }
    if (reading && shift > 0) {
        throw new SourceMapMergeError("Truncated VLQ value in mappings", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            reason: context,
        });
    }
    return values;
}

function decode_source_map_mappings(mappings, context) {
    if (typeof mappings !== "string") {
        throw new SourceMapMergeError("Source map mappings must be a string", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            reason: context,
        });
    }
    const lines = mappings.split(";");
    const decoded = [];
    // Delta state is cumulative across the whole map for source / original /
    // name fields; the generated column delta resets at every line.
    let source_index = 0;
    let original_line = 0;
    let original_column = 0;
    let name_index = 0;
    for (let line_index = 0; line_index < lines.length; line_index++) {
        const line_text = lines[line_index];
        const line = [];
        let generated_column = 0;
        if (line_text.length > 0) {
            const segments = line_text.split(",");
            for (let segment_index = 0; segment_index < segments.length; segment_index++) {
                const segment_text = segments[segment_index];
                if (segment_text.length === 0) {
                    throw new SourceMapMergeError(
                        "Empty mapping segment at line " + (line_index + 1),
                        { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, reason: context }
                    );
                }
                const fields = decode_vlq_segment(segment_text, context);
                if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
                    throw new SourceMapMergeError(
                        "Mapping segment must contain 1, 4 or 5 VLQ fields, got " + fields.length,
                        { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, reason: context }
                    );
                }
                generated_column += fields[0];
                const segment = [generated_column];
                if (fields.length >= 4) {
                    source_index += fields[1];
                    original_line += fields[2];
                    original_column += fields[3];
                    segment.push(source_index, original_line, original_column);
                    if (fields.length === 5) {
                        name_index += fields[4];
                        segment.push(name_index);
                    }
                }
                line.push(segment);
            }
        }
        decoded.push(line);
    }
    return decoded;
}

function encode_vlq_value(value) {
    let encoded = value < 0 ? ((-value) << 1) | 1 : value << 1;
    let output = "";
    do {
        let digit = encoded & 31;
        encoded >>>= 5;
        if (encoded > 0) digit |= 32;
        output += VLQ_ALPHABET[digit];
    } while (encoded > 0);
    return output;
}

function encode_source_map_mappings(decoded) {
    let previous_source = 0;
    let previous_original_line = 0;
    let previous_original_column = 0;
    let previous_name = 0;
    const lines = [];
    for (let line_index = 0; line_index < decoded.length; line_index++) {
        const line = decoded[line_index] || [];
        const encoded_segments = [];
        let previous_generated_column = 0;
        for (const segment of line) {
            const generated_column = segment[0] | 0;
            const fields = [encode_vlq_value(generated_column - previous_generated_column)];
            previous_generated_column = generated_column;
            if (segment.length >= 4) {
                const source_index = segment[1] | 0;
                const original_line = segment[2] | 0;
                const original_column = segment[3] | 0;
                fields.push(
                    encode_vlq_value(source_index - previous_source),
                    encode_vlq_value(original_line - previous_original_line),
                    encode_vlq_value(original_column - previous_original_column)
                );
                previous_source = source_index;
                previous_original_line = original_line;
                previous_original_column = original_column;
                if (segment.length === 5) {
                    const name_index = segment[4] | 0;
                    fields.push(encode_vlq_value(name_index - previous_name));
                    previous_name = name_index;
                }
            }
            encoded_segments.push(fields.join(""));
        }
        lines.push(encoded_segments.join(","));
    }
    return lines.join(";");
}

/***********************************************************************
 * Per-run source identity registry.
 *
 * A fresh registry is created for every merge.  There is deliberately no
 * module-level or store-level cache of assigned identities: a cancelled
 * attempt must not influence the retry.
 */

class SourceIdentityRegistry {
    constructor(options) {
        options = options || {};
        this.strategy = options.strategy || IDENTITY_STRATEGIES.UNIQUE;
        this.dedupeSameContent = options.dedupeSameContent !== false;
        this.customResolver = typeof this.strategy === "function" ? this.strategy : null;
        if (this.customResolver) this.strategy = "custom";

        this._sources = [];
        this._contents = [];
        this._identity_index = new Map();
        this._groups = new Map();
        this._names = [];
        this._names_index = new Map();
        this.records = [];
    }

    get sources() {
        return this._sources;
    }

    get contents() {
        return this._contents;
    }

    get names() {
        return this._names;
    }

    name_index_for(name) {
        if (typeof name !== "string") {
            throw new SourceMapMergeError("Source map names must be strings", {
                code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            });
        }
        let index = this._names_index.get(name);
        if (index === undefined) {
            index = this._names.length;
            this._names.push(name);
            this._names_index.set(name, index);
        }
        return index;
    }

    _append(identity, content, force_new) {
        const existing = this._identity_index.get(identity);
        if (!force_new && existing !== undefined) return existing;
        const index = this._sources.length;
        this._sources.push(identity);
        this._contents.push(content === undefined ? null : content);
        if (existing === undefined) this._identity_index.set(identity, index);
        this.records.push({
            index,
            identity,
            contentLength: typeof content === "string" ? content.length : null,
        });
        return index;
    }

    _unique_identity(base) {
        if (!this._identity_index.has(base)) return base;
        let suffix = 2;
        while (this._identity_index.has(base + "#" + suffix)) suffix++;
        return base + "#" + suffix;
    }

    source_index_for(occurrence) {
        const name = occurrence.name;
        if (typeof name !== "string") {
            throw new SourceMapMergeError("Source map sources must be strings", {
                code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
                fragmentIndex: occurrence.fragmentIndex,
                fragmentId: occurrence.fragmentId,
            });
        }
        const content = occurrence.content;
        const content_key = content == null ? NULL_CONTENT_KEY : content;

        if (this.strategy === "custom") {
            const identity = this.customResolver({
                name,
                content: content === undefined ? null : content,
                fragmentIndex: occurrence.fragmentIndex,
                fragmentId: occurrence.fragmentId,
                sourceIndex: occurrence.sourceIndex,
                registry: this,
            });
            if (typeof identity !== "string" || identity.length === 0) {
                throw new SourceMapMergeError("resolveSourceIdentity must return a non-empty string", {
                    code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
                    fragmentIndex: occurrence.fragmentIndex,
                });
            }
            const known = this._identity_index.get(identity);
            if (known !== undefined && this._contents[known] === (content === undefined ? null : content)) {
                return known;
            }
            return this._append(identity, content, true);
        }

        if (this.strategy === IDENTITY_STRATEGIES.KEEP) {
            // Distinct entries may share the declared name; segment indices
            // keep every occurrence bound to its own content.
            return this._append(name, content, true);
        }

        let group = this._groups.get(name);
        if (!group) {
            group = { buckets: new Map(), count: 0 };
            this._groups.set(name, group);
        }

        if (this.dedupeSameContent) {
            const existing = group.buckets.get(content_key);
            if (existing !== undefined) return existing;
        }

        group.count++;
        const ordinal = group.count;
        let identity;
        if (ordinal === 1 && !this._identity_index.has(name)) {
            // The first source carrying this declared name keeps it exactly,
            // which also makes a single-fragment merge output identical to
            // the fragment's own map.
            identity = name;
        } else if (this.strategy === IDENTITY_STRATEGIES.NAMESPACE) {
            const label = occurrence.fragmentId != null && occurrence.fragmentId !== ""
                ? String(occurrence.fragmentId)
                : "chunk-" + (occurrence.fragmentIndex + 1);
            identity = this._unique_identity(label + "/" + name);
        } else if (this.strategy === IDENTITY_STRATEGIES.HASH) {
            identity = this._unique_identity(name + "#" + short_content_hash(content_key));
        } else {
            identity = this._unique_identity(name + "#" + ordinal);
        }

        const index = this._append(identity, content);
        group.buckets.set(content_key, index);
        return index;
    }
}

/***********************************************************************
 * Fragment normalization and placement geometry
 */

function parse_map_json(text, fragment_index, fragment_id) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        throw new SourceMapMergeError(
            "Fragment " + fragment_label(fragment_index, fragment_id) + " contains a corrupt source map: " + error.message,
            {
                code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
                fragmentIndex: fragment_index,
                fragmentId: fragment_id,
                cause: error,
                reason: "invalid JSON",
            }
        );
    }
    return parsed;
}

function decode_data_url(text) {
    const match = /^data:application\/json(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/i.exec(text);
    if (!match) return null;
    const base64 = match[1];
    try {
        if (typeof Buffer !== "undefined") {
            return Buffer.from(base64, "base64").toString("utf8");
        }
        if (typeof atob === "function") {
            const binary = atob(base64);
            const bytes = Uint8Array.from(binary, function(char) { return char.charCodeAt(0); });
            if (typeof TextDecoder !== "undefined") {
                return new TextDecoder().decode(bytes);
            }
            return binary;
        }
    } catch (error) {
        throw new SourceMapMergeError("Invalid base64 data-URL source map", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            cause: error,
        });
    }
    return null;
}

function fragment_label(index, id) {
    return id != null && id !== "" ? JSON.stringify(id) + " (index " + index + ")" : "index " + index;
}

function normalize_offset(offset, fragment_index, fragment_id, option_name) {
    if (offset === undefined || offset === null) return null;
    let line;
    let column;
    if (Array.isArray(offset)) {
        line = offset[0];
        column = offset[1];
    } else if (is_plain_object(offset)) {
        line = offset.line;
        column = offset.column;
    } else {
        throw new SourceMapMergeError(
            option_name + " must be an { line, column } object or [line, column] array",
            { code: MERGE_ERROR_CODES.INVALID_OFFSET, fragmentIndex: fragment_index, fragmentId: fragment_id }
        );
    }
    if (line === undefined || line === null) line = 0;
    if (column === undefined || column === null) column = 0;
    line = Number(line);
    column = Number(column);
    if (!Number.isInteger(line) || line < 0 || !Number.isInteger(column) || column < 0) {
        throw new SourceMapMergeError(
            option_name + " coordinates must be non-negative integers, got line=" + line + " column=" + column,
            { code: MERGE_ERROR_CODES.INVALID_OFFSET, fragmentIndex: fragment_index, fragmentId: fragment_id }
        );
    }
    return { line, column };
}

function validate_map_shape(map, fragment_index, fragment_id) {
    if (!is_plain_object(map)) {
        throw new SourceMapMergeError(
            "Fragment " + fragment_label(fragment_index, fragment_id) + " map must be a source map object",
            { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, fragmentIndex: fragment_index, fragmentId: fragment_id }
        );
    }
    if (has_own(map, "sources") && map.sources !== undefined && !Array.isArray(map.sources)) {
        throw new SourceMapMergeError("Fragment " + fragment_label(fragment_index, fragment_id) + " has invalid sources", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            fragmentIndex: fragment_index,
            fragmentId: fragment_id,
        });
    }
    if (Array.isArray(map.sources)) {
        for (let i = 0; i < map.sources.length; i++) {
            if (typeof map.sources[i] !== "string") {
                throw new SourceMapMergeError(
                    "Fragment " + fragment_label(fragment_index, fragment_id) + " sources[" + i + "] must be a string",
                    { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, fragmentIndex: fragment_index, fragmentId: fragment_id }
                );
            }
        }
    }
    if (has_own(map, "names") && map.names !== undefined && map.names !== null && !Array.isArray(map.names)) {
        throw new SourceMapMergeError("Fragment " + fragment_label(fragment_index, fragment_id) + " has invalid names", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            fragmentIndex: fragment_index,
            fragmentId: fragment_id,
        });
    }
    if (Array.isArray(map.names)) {
        for (let i = 0; i < map.names.length; i++) {
            if (typeof map.names[i] !== "string") {
                throw new SourceMapMergeError(
                    "Fragment " + fragment_label(fragment_index, fragment_id) + " names[" + i + "] must be a string",
                    { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, fragmentIndex: fragment_index, fragmentId: fragment_id }
                );
            }
        }
    }
    if (has_own(map, "mappings") && map.mappings !== undefined && typeof map.mappings !== "string") {
        throw new SourceMapMergeError("Fragment " + fragment_label(fragment_index, fragment_id) + " mappings must be a string", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            fragmentIndex: fragment_index,
            fragmentId: fragment_id,
        });
    }
    if (has_own(map, "sections") && map.sections !== undefined && !Array.isArray(map.sections)) {
        throw new SourceMapMergeError("Fragment " + fragment_label(fragment_index, fragment_id) + " sections must be an array", {
            code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
            fragmentIndex: fragment_index,
            fragmentId: fragment_id,
        });
    }
}

function map_from_value(value, fragment_index, fragment_id) {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
        const data_url = decode_data_url(value);
        const text = data_url !== null ? data_url : value;
        const parsed = parse_map_json(text, fragment_index, fragment_id);
        validate_map_shape(parsed, fragment_index, fragment_id);
        return parsed;
    }
    if (is_plain_object(value)) {
        validate_map_shape(value, fragment_index, fragment_id);
        return value;
    }
    throw new SourceMapMergeError("Fragment " + fragment_label(fragment_index, fragment_id) + " map has an unsupported type", {
        code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
        fragmentIndex: fragment_index,
        fragmentId: fragment_id,
    });
}

function units_from_map(map, fragment_index, fragment_id) {
    if (map === null || map === undefined) return [];
    if (Array.isArray(map.sections)) {
        return map.sections.map(function(section, section_index) {
            if (!is_plain_object(section) || !is_source_map_object(section.map)) {
                throw new SourceMapMergeError(
                    "Fragment " + fragment_label(fragment_index, fragment_id) + " section " + section_index + " is missing a valid map",
                    { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, fragmentIndex: fragment_index, fragmentId: fragment_id }
                );
            }
            validate_map_shape(section.map, fragment_index, fragment_id);
            const offset = normalize_offset(section.offset, fragment_index, fragment_id, "section.offset") || { line: 0, column: 0 };
            return { map: section.map, extraLine: offset.line, extraColumn: offset.column };
        });
    }
    if (!is_source_map_object(map)) {
        throw new SourceMapMergeError(
            "Fragment " + fragment_label(fragment_index, fragment_id) + " is not a SourceMap v3 object",
            { code: MERGE_ERROR_CODES.UNSUPPORTED_MAP, fragmentIndex: fragment_index, fragmentId: fragment_id }
        );
    }
    return [{ map, extraLine: 0, extraColumn: 0 }];
}

function normalize_fragment(raw, index) {
    if (raw === null || raw === undefined || raw === "") {
        return { index, id: null, code: "", explicitOffset: null, units: [] };
    }
    if (typeof raw === "string") {
        const map = map_from_value(raw, index, null);
        return { index, id: null, code: "", explicitOffset: null, units: units_from_map(map, index, null) };
    }
    if (typeof raw !== "object") {
        throw new SourceMapMergeError("Fragment " + fragment_label(index, null) + " must be an object, map JSON string or null", {
            code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
            fragmentIndex: index,
        });
    }

    let descriptor = raw;
    let map_value;
    if (Array.isArray(raw)) {
        // Convenience tuple: [code, map, offset?].
        descriptor = { code: raw[0], map: raw[1], offset: raw[2] };
    } else if (has_own(raw, "map") || has_own(raw, "sourceMap") || has_own(raw, "sourcemap")) {
        map_value = raw.map !== undefined ? raw.map : (raw.sourceMap !== undefined ? raw.sourceMap : raw.sourcemap);
    } else if (is_source_map_object(raw)) {
        map_value = raw;
    } else {
        // Descriptor without an explicit map key (code/offset/id only), or
        // an unknown object that we try to interpret as a map.
        map_value = has_own(raw, "code") || has_own(raw, "offset") ||
            has_own(raw, "lineOffset") || has_own(raw, "columnOffset") || has_own(raw, "id")
            ? (raw.map || null)
            : raw;
    }

    const id = typeof descriptor.id === "string" ? descriptor.id
        : (typeof descriptor.name === "string" ? descriptor.name : null);
    const code = typeof descriptor.code === "string" ? descriptor.code
        : (descriptor.code === undefined || descriptor.code === null ? "" : String(descriptor.code));

    let explicitOffset = null;
    if (descriptor.offset !== undefined && descriptor.offset !== null) {
        explicitOffset = normalize_offset(descriptor.offset, index, id, "fragment.offset");
    } else if (has_own(descriptor, "lineOffset") || has_own(descriptor, "columnOffset")) {
        explicitOffset = normalize_offset({
            line: descriptor.lineOffset,
            column: descriptor.columnOffset,
        }, index, id, "fragment lineOffset/columnOffset");
    }

    const map = map_from_value(map_value, index, id);
    return {
        index,
        id,
        code,
        explicitOffset,
        units: units_from_map(map, index, id),
    };
}

function advance_cursor(cursor, code, separator) {
    const text = (code || "") + (separator || "");
    let newline_count = 0;
    let last_newline = -1;
    for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) {
            newline_count++;
            last_newline = i;
        }
    }
    if (newline_count > 0) {
        cursor.line += newline_count;
        cursor.column = text.length - last_newline - 1;
    } else {
        cursor.column += text.length;
    }
}

/***********************************************************************
 * Merge state and segment incorporation
 */

function create_merge_state(options) {
    return {
        options,
        registry: new SourceIdentityRegistry(options),
        lines: [],
        placements: [],
        fragment_count: 0,
        unit_count: 0,
        segment_count: 0,
    };
}

function validate_decoded_indices(decoded, map, fragment_index, fragment_id) {
    const source_count = Array.isArray(map.sources) ? map.sources.length : 0;
    const name_count = Array.isArray(map.names) ? map.names.length : 0;
    for (let line_index = 0; line_index < decoded.length; line_index++) {
        const line = decoded[line_index];
        for (const segment of line) {
            if (segment[0] < 0) {
                throw new SourceMapMergeError("Negative generated column in fragment " + fragment_label(fragment_index, fragment_id), {
                    code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
                    fragmentIndex: fragment_index,
                    fragmentId: fragment_id,
                });
            }
            if (segment.length >= 4) {
                if (segment[1] < 0 || segment[1] >= source_count) {
                    throw new SourceMapMergeError(
                        "Mapping source index " + segment[1] + " is out of range for fragment " + fragment_label(fragment_index, fragment_id),
                        { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, fragmentIndex: fragment_index, fragmentId: fragment_id }
                    );
                }
                if (segment[2] < 0 || segment[3] < 0) {
                    throw new SourceMapMergeError("Negative original position in fragment " + fragment_label(fragment_index, fragment_id), {
                        code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
                        fragmentIndex: fragment_index,
                        fragmentId: fragment_id,
                    });
                }
                if (segment.length === 5 && (segment[4] < 0 || segment[4] >= name_count)) {
                    throw new SourceMapMergeError(
                        "Mapping name index " + segment[4] + " is out of range for fragment " + fragment_label(fragment_index, fragment_id),
                        { code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT, fragmentIndex: fragment_index, fragmentId: fragment_id }
                    );
                }
            }
        }
    }
}

function incorporate_fragment(state, fragment, placement) {
    const registry = state.registry;
    for (const unit of fragment.units) {
        const map = unit.map;
        const mappings_text = typeof map.mappings === "string" ? map.mappings : "";
        const context = "fragment " + fragment_label(fragment.index, fragment.id);
        let decoded;
        try {
            decoded = decode_source_map_mappings(mappings_text, context);
        } catch (error) {
            // Annotate low-level mapping failures with the fragment they
            // belong to so callers can point at the corrupt chunk.
            if (error instanceof SourceMapMergeError) {
                if (error.fragmentIndex === undefined) error.fragmentIndex = fragment.index;
                if (error.fragmentId === undefined && fragment.id !== null) error.fragmentId = fragment.id;
                throw error;
            }
            throw new SourceMapMergeError(
                "Fragment " + fragment_label(fragment.index, fragment.id) + " has unreadable mappings: " + error.message,
                {
                    code: MERGE_ERROR_CODES.CORRUPT_FRAGMENT,
                    fragmentIndex: fragment.index,
                    fragmentId: fragment.id,
                    cause: error,
                }
            );
        }
        validate_decoded_indices(decoded, map, fragment.index, fragment.id);

        const local_sources = Array.isArray(map.sources) ? map.sources : [];
        const local_contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : null;
        const local_names = Array.isArray(map.names) ? map.names : [];

        // Register every declared source up front so the merged source list
        // (and its content alignment) matches the fragment manifest even
        // for sources no segment references.
        const global_source_indices = local_sources.map(function(name, source_index) {
            return registry.source_index_for({
                name,
                content: local_contents ? local_contents[source_index] : undefined,
                fragmentIndex: fragment.index,
                fragmentId: fragment.id,
                sourceIndex: source_index,
            });
        });
        const global_name_indices = local_names.map(function(name) {
            return registry.name_index_for(name);
        });

        const base_line = placement.line + unit.extraLine;
        const base_column = placement.column + unit.extraColumn;

        for (let local_line = 0; local_line < decoded.length; local_line++) {
            const segments = decoded[local_line];
            if (segments.length === 0) continue;
            const merged_line_index = base_line + local_line;
            // A column shift only applies to the first line of the mapped
            // unit; later lines start at column 0 of their own line.
            const column_shift = local_line === 0 ? base_column : 0;
            let merged_line = state.lines[merged_line_index];
            if (!merged_line) {
                merged_line = [];
                state.lines[merged_line_index] = merged_line;
            }
            for (const segment of segments) {
                const rewritten = [segment[0] + column_shift];
                if (segment.length >= 4) {
                    rewritten.push(
                        global_source_indices[segment[1]],
                        segment[2],
                        segment[3]
                    );
                    if (segment.length === 5) {
                        rewritten.push(global_name_indices[segment[4]]);
                    }
                }
                merged_line.push(rewritten);
                state.segment_count++;
            }
        }
        state.unit_count++;
    }
    state.fragment_count++;
    state.placements.push({
        fragmentIndex: fragment.index,
        id: fragment.id,
        lineOffset: placement.line,
        columnOffset: placement.column,
        units: fragment.units.length,
    });
}

function build_report(state, mappings) {
    return {
        fragmentCount: state.fragment_count,
        unitCount: state.unit_count,
        sourceCount: state.registry.sources.length,
        nameCount: state.registry.names.length,
        segmentCount: state.segment_count,
        mappingsLength: mappings.length,
        placements: state.placements.map(function(p) { return Object.assign({}, p); }),
        identities: state.registry.records.map(function(record) {
            return {
                index: record.index,
                identity: record.identity,
                contentLength: record.contentLength,
            };
        }),
    };
}

function finalize_merge(state, options) {
    const lines = state.lines;
    for (const line of lines) {
        if (line && line.length > 1) {
            line.sort(function(a, b) { return a[0] - b[0]; });
        }
    }
    let effective_length = lines.length;
    while (effective_length > 0) {
        const last = lines[effective_length - 1];
        if (!last || last.length === 0) effective_length--;
        else break;
    }
    const mappings = encode_source_map_mappings(lines.slice(0, effective_length));

    const map = {
        version: 3,
        sources: state.registry.sources,
        names: state.registry.names,
        mappings,
    };

    const has_content = state.registry.contents.some(function(content) { return content != null; });
    if (options.includeSourcesContent === true ||
        (options.includeSourcesContent !== false && has_content)) {
        map.sourcesContent = state.registry.contents.slice();
    }
    if (options.file !== undefined && options.file !== null) map.file = String(options.file);
    if (options.sourceRoot !== undefined && options.sourceRoot !== null) map.sourceRoot = String(options.sourceRoot);

    if (options.report) {
        return { map, report: build_report(state, mappings) };
    }
    return map;
}

/***********************************************************************
 * Option parsing and fragment streams
 */

function normalize_options(options) {
    options = options || {};
    if (typeof options !== "object" || Array.isArray(options)) {
        throw new SourceMapMergeError("options must be an object", {
            code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
        });
    }
    const strategy = options.strategy === undefined ? IDENTITY_STRATEGIES.UNIQUE : options.strategy;
    if (typeof strategy !== "function" &&
        [IDENTITY_STRATEGIES.UNIQUE, IDENTITY_STRATEGIES.KEEP, IDENTITY_STRATEGIES.NAMESPACE, IDENTITY_STRATEGIES.HASH]
            .indexOf(strategy) === -1) {
        throw new SourceMapMergeError("Unknown identity strategy: " + String(strategy), {
            code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
        });
    }
    assert_signal(options.signal);
    if (options.separator !== undefined && typeof options.separator !== "string") {
        throw new SourceMapMergeError("options.separator must be a string", {
            code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
        });
    }
    return {
        separator: options.separator === undefined ? "\n" : options.separator,
        strategy,
        dedupeSameContent: options.dedupeSameContent !== false,
        includeSourcesContent: options.includeSourcesContent === undefined ? "auto" : options.includeSourcesContent,
        file: options.file,
        sourceRoot: options.sourceRoot,
        signal: options.signal,
        offsets: options.offsets,
        onFragment: options.onFragment,
        fragmentCount: options.fragmentCount,
        report: options.report === true,
    };
}

const KNOWN_OPTION_KEYS = [
    "separator", "strategy", "dedupeSameContent", "includeSourcesContent",
    "file", "sourceRoot", "signal", "offsets", "onFragment", "fragmentCount",
    "report", "mergeOptions",
];

function parse_args(input, options) {
    let source = input;
    let bag = null;
    if (input != null && typeof input === "object" && !Array.isArray(input) && typeof input !== "function" &&
        !is_source_map_object(input)) {
        const has_list = Array.isArray(input.fragments) || is_iterable(input.fragments) ||
            typeof input.load === "function" || input.input != null || input.list != null;
        const has_option = KNOWN_OPTION_KEYS.some(function(key) { return has_own(input, key); });
        // A descriptor without a map key (e.g. `{ code, id }`) is a fragment,
        // not an options bag; only treat the object as a bag when it carries
        // a fragment list or a merge option.
        if (has_list || has_option) {
            bag = input;
            source = bag.fragments !== undefined ? bag.fragments
                : (bag.input !== undefined ? bag.input : (bag.list !== undefined ? bag.list : bag.load));
        }
    }
    const merged_options = bag ? Object.assign({}, bag, options || {}) : (options || {});
    const opts = normalize_options(merged_options);
    return { source, opts };
}

async function* fragment_stream(source, opts) {
    if (source === null || source === undefined) return;
    if (Array.isArray(source)) {
        for (const item of source) yield await item;
        return;
    }
    if (typeof source === "function") {
        const count = Number.isInteger(opts.fragmentCount) ? opts.fragmentCount : undefined;
        let index = 0;
        if (count !== undefined) {
            for (; index < count; index++) {
                yield await source(index, index);
            }
        } else {
            while (true) {
                const item = await source(index, index);
                if (item === null || item === undefined) break;
                yield item;
                index++;
            }
        }
        return;
    }
    if (typeof source[Symbol.asyncIterator] === "function") {
        yield* source;
        return;
    }
    if (typeof source[Symbol.iterator] === "function") {
        for (const item of source) yield await item;
        return;
    }
    throw new SourceMapMergeError(
        "fragments must be an array, iterable, async iterable or loader function",
        { code: MERGE_ERROR_CODES.INVALID_ARGUMENT }
    );
}

function placement_from_options(opts, raw_fragment, fragment, index, cursor) {
    if (fragment.explicitOffset) {
        return { line: fragment.explicitOffset.line, column: fragment.explicitOffset.column };
    }
    if (Array.isArray(opts.offsets)) {
        return normalize_offset(opts.offsets[index], index, fragment.id, "options.offsets[" + index + "]") ||
            { line: 0, column: 0 };
    }
    if (typeof opts.offsets === "function") {
        return normalize_offset(
            opts.offsets(raw_fragment, fragment, index),
            index, fragment.id, "options.offsets callback"
        ) || { line: 0, column: 0 };
    }
    return { line: cursor.line, column: cursor.column };
}

async function placement_from_options_async(opts, raw_fragment, fragment, index, cursor) {
    if (typeof opts.offsets === "function" && !fragment.explicitOffset && !Array.isArray(opts.offsets)) {
        const offset = await opts.offsets(raw_fragment, fragment, index);
        return normalize_offset(offset, index, fragment.id, "options.offsets callback") || { line: 0, column: 0 };
    }
    return placement_from_options(opts, raw_fragment, fragment, index, cursor);
}

/***********************************************************************
 * Public merge entry points
 */

/**
 * Merge any number of chunk source maps into one identity-preserving map.
 *
 * @param {Array|Iterable|AsyncIterable|Function|object} input fragments or
 *   an options bag `{ fragments, signal, ... }`. Each fragment is a map
 *   object / JSON string / `null`, or a descriptor
 *   `{ id, code, map, offset?: {line, column}, lineOffset?, columnOffset? }`.
 * @param {object} [options]
 * @param {AbortSignal} [options.signal] abort between fragments; a failed
 *   merge never returns a partial map.
 * @param {string} [options.separator="\n"] join separator used to derive
 *   offsets from fragment `code`.
 * @param {"unique"|"keep"|"namespace"|"hash"|Function} [options.strategy="unique"]
 *   duplicate-source identity policy.
 * @param {boolean} [options.dedupeSameContent=true] reuse one identity for
 *   same name + identical content.
 * @param {boolean|"auto"} [options.includeSourcesContent="auto"] carry
 *   `sourcesContent` (auto includes it when any fragment provides content).
 * @param {Array|Function} [options.offsets] explicit `[line,column]` offsets
 *   per fragment or a callback `(rawFragment, normalized, index) => offset`.
 * @param {Function} [options.onFragment] async callback after a fragment is
 *   incorporated; receiving `{ index, id, placement }`.
 * @param {boolean} [options.report=false] resolve `{ map, report }`.
 * @returns {Promise<object>} the merged SourceMap v3 object (or
 *   `{ map, report }` when `report` is true).
 */
async function merge_source_maps(input, options) {
    const parsed = parse_args(input, options);
    const opts = parsed.opts;
    throw_if_aborted(opts.signal);

    const state = create_merge_state(opts);
    const cursor = { line: 0, column: 0 };
    let index = 0;

    // A single map/descriptor is a convenient one-fragment merge.
    let stream_source = parsed.source;
    if (stream_source != null && typeof stream_source !== "function" &&
        !Array.isArray(stream_source) && !is_iterable(stream_source)) {
        stream_source = [stream_source];
    }

    for await (const raw_fragment of fragment_stream(stream_source, opts)) {
        throw_if_aborted(opts.signal);
        const fragment = normalize_fragment(raw_fragment, index);
        const placement = await placement_from_options_async(opts, raw_fragment, fragment, index, cursor);
        incorporate_fragment(state, fragment, placement);
        advance_cursor(cursor, fragment.code, opts.separator);

        if (typeof opts.onFragment === "function") {
            await opts.onFragment({
                index,
                id: fragment.id,
                placement: { line: placement.line, column: placement.column },
                fragment,
            });
        }
        throw_if_aborted(opts.signal);
        index++;
    }

    throw_if_aborted(opts.signal);
    return finalize_merge(state, opts);
}

/**
 * Synchronous variant for materialized fragment arrays/iterables.  Per-run
 * state is still created fresh and signal state is checked at every
 * boundary; cancellation driven by another task should use the async entry
 * point so abort can land between fragments.
 */
function merge_source_maps_sync(fragments, options) {
    const opts = normalize_options(options);
    throw_if_aborted(opts.signal);
    const state = create_merge_state(opts);
    const cursor = { line: 0, column: 0 };
    const list = Array.isArray(fragments) ? fragments
        : (is_iterable(fragments) && typeof fragments[Symbol.iterator] === "function" ? Array.from(fragments) : [fragments]);
    list.forEach(function(raw_fragment, index) {
        throw_if_aborted(opts.signal);
        const fragment = normalize_fragment(raw_fragment, index);
        const placement = placement_from_options(opts, raw_fragment, fragment, index, cursor);
        incorporate_fragment(state, fragment, placement);
        advance_cursor(cursor, fragment.code, opts.separator);
    });
    throw_if_aborted(opts.signal);
    return finalize_merge(state, opts);
}

/**
 * Concatenate chunk code with `separator` and merge the chunk maps with
 * offsets derived from that same geometry.  Returns `{ code, map }`; when
 * `options.report` is true returns `{ code, map, report }`.
 */
async function merge_chunk_bundle(chunks, options) {
    const opts = options || {};
    const separator = typeof opts.separator === "string" ? opts.separator : "\n";
    const list = Array.isArray(chunks) ? chunks : [];
    const code = list.map(function(chunk) {
        if (typeof chunk === "string") return chunk;
        return chunk && typeof chunk.code === "string" ? chunk.code : "";
    }).join(separator);

    if (opts.report) {
        const result = await merge_source_maps(list, opts);
        return { code, map: result.map, report: result.report };
    }
    const map = await merge_source_maps(list, opts);
    return { code, map };
}

/***********************************************************************
 * Atomic published-result store.
 *
 * The store keeps the last fully published map.  A merge is built entirely
 * in the merge call's local state and the reference is swapped only after
 * the complete map is available, so readers always observe either the
 * previous complete result or the new complete result -- never a half map.
 * The store keeps no identity/name cache across merges.
 */

class AtomicSourceMapStore {
    constructor(options) {
        options = options || {};
        this._merge_options = is_plain_object(options.mergeOptions) ? Object.assign({}, options.mergeOptions) : {};
        this._current = null;
        this._revision = 0;
        this._published_at = null;
        const initial = options.initialMap !== undefined ? options.initialMap
            : (options.initial !== undefined ? options.initial : options.current);
        if (initial !== undefined && initial !== null) {
            this._current = deep_freeze(clone_json(initial));
            this._revision = 1;
            this._published_at = new Date().toISOString();
        }
    }

    get revision() {
        return this._revision;
    }

    get publishedAt() {
        return this._published_at;
    }

    /** The frozen, currently published map (or null before the first success). */
    get current() {
        return this._current;
    }

    hasResult() {
        return this._current !== null;
    }

    /** A mutable deep copy of the published map, safe for callers to edit. */
    getMap() {
        return this._current ? clone_json(this._current) : null;
    }

    snapshot() {
        if (!this._current) return null;
        return {
            revision: this._revision,
            publishedAt: this._published_at,
            map: clone_json(this._current),
        };
    }

    /**
     * Render the published map as a download-ready artifact.  Always reflects
     * a complete map; callers never receive a partially merged document.
     */
    download(filename) {
        const map = this.getMap();
        if (map === null) return null;
        const default_name = typeof map.file === "string" && map.file ? map.file + ".map" : "merged.sourcemap.json";
        return {
            filename: filename || default_name,
            contentType: "application/json; charset=utf-8",
            content: JSON.stringify(map),
        };
    }

    async merge(fragments, options) {
        // The store publishes a map document; never leak the { map, report }
        // envelope that `report: true` produces.
        const merge_options = Object.assign({}, this._merge_options, options || {}, { report: false });
        const merged = await merge_source_maps(fragments, merge_options);
        // Single atomic publication point.  Anything thrown above (abort,
        // corrupt fragment, bad offset) skips this swap entirely.
        this._current = deep_freeze(clone_json(merged));
        this._revision += 1;
        this._published_at = new Date().toISOString();
        return this.getMap();
    }

    replace(fragments, options) {
        return this.merge(fragments, options);
    }

    atomicMerge(fragments, options) {
        return this.merge(fragments, options);
    }

    /** Replace the published baseline (mainly for tests / migration). */
    reset(map) {
        if (map === undefined || map === null) {
            this._current = null;
            this._revision = 0;
            this._published_at = null;
        } else {
            this._current = deep_freeze(clone_json(map));
            this._revision += 1;
            this._published_at = new Date().toISOString();
        }
        return this.getMap();
    }
}

function create_source_map_merge_store(options) {
    return new AtomicSourceMapStore(options);
}

/***********************************************************************
 * Atomic file publication (temp file + rename).  The core merge never
 * touches the filesystem, so a corrupt/cancelled merge leaves any existing
 * target file and its directory untouched.
 */

async function publish_source_map_file(file_path, map) {
    if (typeof file_path !== "string" || file_path.length === 0) {
        throw new SourceMapMergeError("file path must be a non-empty string", {
            code: MERGE_ERROR_CODES.INVALID_ARGUMENT,
        });
    }
    const fsp = await import("node:fs/promises");
    const node_path = await import("node:path");
    const json = typeof map === "string" ? map : JSON.stringify(map);
    const directory = node_path.dirname(file_path);
    await fsp.mkdir(directory, { recursive: true });
    const random = Math.random().toString(36).slice(2) + Date.now().toString(36);
    const temporary = node_path.join(directory, "." + node_path.basename(file_path) + ".tmp-" + process.pid + "-" + random);
    try {
        await fsp.writeFile(temporary, json, "utf8");
        await fsp.rename(temporary, file_path);
    } catch (error) {
        await fsp.rm(temporary, { force: true }).catch(function() {});
        throw error;
    }
    return file_path;
}

async function merge_source_maps_to_file(fragments, file_path, options) {
    const map = await merge_source_maps(fragments, Object.assign({}, options || {}, { report: false }));
    await publish_source_map_file(file_path, map);
    return { path: file_path, map };
}

export {
    MERGE_ERROR_CODES,
    IDENTITY_STRATEGIES,
    SourceMapMergeError,
    SourceMapMergeAbortError,
    is_source_map_merge_abort_error as isSourceMapMergeAbortError,
    decode_source_map_mappings as decodeSourceMapMappings,
    encode_source_map_mappings as encodeSourceMapMappings,
    SourceIdentityRegistry,
    normalize_fragment as normalizeSourceMapFragment,
    merge_source_maps as mergeSourceMaps,
    merge_source_maps_sync as mergeSourceMapsSync,
    merge_chunk_bundle as mergeChunkBundle,
    AtomicSourceMapStore,
    create_source_map_merge_store as createSourceMapMergeStore,
    publish_source_map_file as publishSourceMapFile,
    merge_source_maps_to_file as mergeSourceMapsToFile,
    // Conventional aliases for callers that prefer other entry-point names.
    merge_source_maps as mergeSourceMap,
    merge_source_maps as mergeSourceMapsAsync,
    merge_source_maps as atomicMergeSourceMaps,
    AtomicSourceMapStore as SourceMapMergeStore,
    AtomicSourceMapStore as SourceMapMergeService,
    AtomicSourceMapStore as SourceMapMerger,
    create_source_map_merge_store as createAtomicSourceMapMerger,
};
