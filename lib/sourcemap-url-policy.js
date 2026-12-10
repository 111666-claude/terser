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
    PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY
    OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
    (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE
    USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH
    DAMAGE.

 ***********************************************************************/

"use strict";

// Source map URL security policy.
//
// Every `//# sourceMappingURL=...` value that reaches the generated code
// passes through this module:
//
//   1. the URL appended from `sourceMap.url` (including the `"inline"`
//      sentinel, which becomes a self-generated `data:application/json`
//      URL), and
//   2. legacy `//# sourceMappingURL=...` comments carried over from the
//      input and printed by the comment filter.
//
// The policy is synchronous and dependency-free.  It only parses strings;
// it never performs I/O, DNS lookups or network requests, and it keeps no
// per-URL state, so compiling and running it for thousands of build
// configurations costs a negligible amount of time and memory.

var SAFE_NETWORK_SCHEMES = { http: true, https: true };
var DEFAULT_PORTS = { http: 80, https: 443 };

var DIRECTIVE_LINE_RE = /\/\/[ \t]*[#@]?[ \t]*sourceMappingURL[ \t]*=[ \t]*([^\r\n]*)/gi;
var DIRECTIVE_BLOCK_RE = /\/\*[ \t]*[#@]?[ \t]*sourceMappingURL[ \t]*=[ \t]*([\s\S]*?)\*\//gi;
var SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

class SourceMapUrlPolicyError extends Error {
    constructor(message, info) {
        super(message);
        this.name = "SourceMapUrlPolicyError";
        this.code = "SOURCE_MAP_URL_NOT_ALLOWED";
        if (info) {
            this.url = info.url;
            this.reason = info.reason;
            if (info.policy) this.policy = info.policy;
        }
    }
}

function has_own(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

function pick(obj, keys) {
    if (!obj || typeof obj !== "object") return undefined;
    for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (has_own(obj, key) && obj[key] !== undefined && obj[key] !== null) {
            return obj[key];
        }
    }
    return undefined;
}

function to_bool(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0;
    if (typeof value === "string") {
        var normalized = value.trim().toLowerCase();
        if (normalized === "true" || normalized === "yes" || normalized === "1" || normalized === "on") return true;
        if (normalized === "false" || normalized === "no" || normalized === "0" || normalized === "off") return false;
    }
    return Boolean(value);
}

function to_string_array(value) {
    if (value == null) return [];
    if (Array.isArray(value)) {
        return value.reduce(function(result, item) {
            if (item != null) {
                if (typeof item === "object") {
                    if (item.host) result.push(item.host + (item.port ? ":" + item.port : ""));
                } else {
                    result.push(String(item));
                }
            }
            return result;
        }, []);
    }
    if (typeof value === "string") {
        return value.split(",").map(function(item) {
            return item.trim();
        }).filter(Boolean);
    }
    return [ String(value) ];
}

function normalize_action(value) {
    if (value == null) return "throw";
    var action = String(value).trim().toLowerCase();
    if (action === "strip" || action === "remove" || action === "drop" || action === "delete" || action === "sanitize") {
        return "strip";
    }
    if (action === "warn" || action === "warning" || action === "report" || action === "log") {
        return "warn";
    }
    // "throw", "error", "fail", "deny" and anything unrecognized default
    // to failing the build, which is the secure choice.
    return "throw";
}

function normalize_host(host) {
    return String(host == null ? "" : host).toLowerCase().replace(/\.$/, "");
}

// Parse the authority component (`[userinfo@]host[:port]`).
function parse_authority(authority) {
    var result = { userinfo: null, host: null, port: null };
    if (!authority) return result;
    var host_part = authority;
    var at = authority.lastIndexOf("@");
    if (at !== -1) {
        result.userinfo = authority.slice(0, at);
        host_part = authority.slice(at + 1);
    }
    if (host_part.charAt(0) === "[") {
        var closing = host_part.indexOf("]");
        if (closing !== -1) {
            result.host = host_part.slice(1, closing);
            var rest = host_part.slice(closing + 1);
            if (rest.charAt(0) === ":" && /^\d+$/.test(rest.slice(1))) {
                result.port = rest.slice(1);
            }
            return result;
        }
    }
    var colon = host_part.indexOf(":");
    if (colon !== -1) {
        result.host = host_part.slice(0, colon);
        var port = host_part.slice(colon + 1);
        if (/^\d+$/.test(port)) result.port = port;
    } else {
        result.host = host_part;
    }
    return result;
}

// Parse a URL reference without touching the network.  The returned object
// keeps the original string for error reporting.
function parse_url_reference(raw) {
    var original = raw == null ? "" : String(raw);
    // The URL parser used by browsers strips ASCII tab and newline
    // characters before parsing (so `java\tscript:` cannot smuggle a
    // `javascript:` scheme past a naive scheme check).  Outer whitespace
    // is trimmed as well.
    var url = original.trim().replace(/[\t\n\r]/g, "");
    var parsed = {
        original: original,
        url: url,
        scheme: null,
        scheme_lower: null,
        authority: null,
        userinfo: null,
        host: null,
        port: null,
        protocol_relative: false,
        relative: false,
    };

    var rest = url;
    var scheme_match = SCHEME_RE.exec(url);
    if (scheme_match) {
        parsed.scheme = scheme_match[1];
        parsed.scheme_lower = scheme_match[1].toLowerCase();
        rest = url.slice(scheme_match[0].length);
    }

    if (rest.charAt(0) === "/" && rest.charAt(1) === "/") {
        parsed.protocol_relative = !parsed.scheme_lower;
        var after = rest.slice(2);
        var terminator = after.search(/[/?#]/);
        var authority = terminator === -1 ? after : after.slice(0, terminator);
        parsed.authority = authority;
        var auth = parse_authority(authority);
        parsed.userinfo = auth.userinfo;
        parsed.host = auth.host;
        parsed.port = auth.port;
    } else if (!parsed.scheme_lower) {
        // No scheme and no `//authority`: relative reference (including
        // `/root-relative`, `?query` and `#fragment`).
        parsed.relative = true;
    }

    return parsed;
}

// Terser itself emits `data:application/json;charset=utf-8;base64,...`
// for `sourceMap.url === "inline"`.  Accept any `application/json` data
// URL (with or without parameters/base64) as a legitimate inline map.
function is_json_inline_data(url) {
    return /^data:application\/json(?:;[^,]*)?,/i.test(url);
}

function compile_host_entry(text) {
    var entry_text = String(text).trim();
    if (!entry_text) return null;
    var scheme = null;
    var host_text = entry_text;
    var scheme_match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(entry_text);
    if (scheme_match) {
        scheme = scheme_match[1].toLowerCase();
        host_text = entry_text.slice(scheme_match[0].length);
    }
    var cut = host_text.search(/[/?#]/);
    if (cut !== -1) host_text = host_text.slice(0, cut);

    var wildcard = false;
    if (host_text.charAt(0) === "*" && host_text.charAt(1) === ".") {
        wildcard = true;
        host_text = host_text.slice(2);
    }
    var auth = parse_authority(host_text);
    if (!auth.host) return null;
    return {
        raw: entry_text,
        scheme: scheme,
        host: normalize_host(auth.host),
        port: auth.port ? Number(auth.port) : null,
        wildcard: wildcard,
    };
}

function compile_host_entries(values) {
    return to_string_array(values).map(compile_host_entry).filter(Boolean);
}

function normalize_origin(value) {
    if (value == null) return null;
    if (typeof value === "object") {
        if (value.origin != null) return normalize_origin(value.origin);
        if (!value.host) return null;
        return {
            scheme: String(value.scheme || "https").toLowerCase(),
            host: normalize_host(value.host),
            port: value.port ? Number(value.port) : null,
        };
    }
    var parsed = parse_url_reference(String(value));
    if (!parsed.host) return null;
    return {
        scheme: parsed.scheme_lower || "https",
        host: normalize_host(parsed.host),
        port: parsed.port ? Number(parsed.port) : null,
    };
}

function effective_port(parsed, scheme) {
    if (parsed.port) return Number(parsed.port);
    return DEFAULT_PORTS[scheme] || null;
}

function origin_matches(parsed, origin) {
    if (!origin || !origin.host || !parsed.host) return false;
    var scheme = parsed.scheme_lower || origin.scheme;
    if (scheme !== origin.scheme) return false;
    if (normalize_host(parsed.host) !== origin.host) return false;
    return effective_port(parsed, scheme) === (origin.port || DEFAULT_PORTS[origin.scheme] || null);
}

function host_entry_matches(parsed, entry) {
    if (!entry || !parsed.host) return false;
    var host = normalize_host(parsed.host);
    if (entry.wildcard) {
        if (host !== entry.host && !host.endsWith("." + entry.host)) return false;
    } else if (host !== entry.host) {
        return false;
    }
    if (entry.scheme && parsed.scheme_lower && entry.scheme !== parsed.scheme_lower) {
        return false;
    }
    if (entry.port != null && effective_port(parsed, parsed.scheme_lower || "https") !== entry.port) {
        return false;
    }
    return true;
}

function compile_patterns(value) {
    if (value == null) return [];
    var list = Array.isArray(value) ? value : [ value ];
    return list.map(function(pattern) {
        if (pattern instanceof RegExp) {
            // Drop the global flag so `.test` has no stateful lastIndex.
            return new RegExp(pattern.source, pattern.flags.replace(/g/g, ""));
        }
        return new RegExp(String(pattern));
    });
}

function default_message(reason, url) {
    switch (reason) {
      case "credentials":
        return "Refusing to emit sourceMappingURL containing credentials: " + JSON.stringify(url);
      case "scheme":
        return "Refusing sourceMappingURL with a dangerous or disallowed URL scheme: " + JSON.stringify(url);
      case "external":
        return "Refusing external source map URL not matched by the source map URL policy: " + JSON.stringify(url);
      case "relative":
        return "Relative source map URLs are disabled by the source map URL policy: " + JSON.stringify(url);
      case "custom":
        return "Source map URL rejected by the configured urlPolicy function: " + JSON.stringify(url);
      default:
        return "Source map URL is not allowed by the source map URL policy: " + JSON.stringify(url);
    }
}

function evaluate_url(raw, policy) {
    var original = raw == null ? "" : String(raw);
    if (policy.disabled) {
        return { allowed: true, url: original };
    }
    if (typeof policy.custom === "function") {
        var verdict;
        try {
            verdict = policy.custom(original, parse_url_reference(original));
        } catch (error) {
            if (error instanceof SourceMapUrlPolicyError) throw error;
            throw new SourceMapUrlPolicyError(
                "Source map URL policy function threw while checking " + JSON.stringify(original) + ": " + (error && error.message),
                { url: original, reason: "custom" }
            );
        }
        if (verdict === false) {
            return {
                allowed: false,
                url: original,
                reason: "custom",
                message: default_message("custom", original),
            };
        }
        return { allowed: true, url: original };
    }

    var parsed = parse_url_reference(original);

    function deny(reason, message) {
        return {
            allowed: false,
            url: original,
            reason: reason,
            message: message || default_message(reason, original),
        };
    }
    function allow() {
        return { allowed: true, url: original };
    }

    // Explicit regular-expression allow rules are deliberate operator
    // decisions.  Credentials are still blocked unless explicitly allowed.
    if (!parsed.userinfo && policy.patterns.some(function(re) {
        return re.test(parsed.url);
    })) {
        return allow();
    }

    // 1. Credentials (`https://user:pass@host/...`) leak secrets into the
    //    artifact and are rejected by default.
    if (parsed.userinfo && !policy.allowCredentials) {
        return deny("credentials",
            "Refusing to emit sourceMappingURL with credentials (userinfo) in the URL: " +
            JSON.stringify(original) +
            ". Configure sourceMap.urlPolicy.allowCredentials = true to permit this.");
    }

    // 2. Relative references are the default, safe case: the map sits next
    //    to the bundle (or is addressed relative to it).
    if (!parsed.scheme_lower && !parsed.authority) {
        return policy.allowRelative
            ? allow()
            : deny("relative",
                "Relative source map URLs are disabled by sourceMap.urlPolicy.allowRelative: " +
                JSON.stringify(original));
    }

    // 3. Inline source maps use `data:application/json;base64,...`, which
    //    is generated by Terser itself for `url: "inline"` and carries the
    //    map content rather than pointing at an external resource.
    if (parsed.scheme_lower === "data") {
        if (is_json_inline_data(parsed.url) && policy.allowInlineData) return allow();
        if (policy.allowDataUrls || policy.allowedSchemes.has("data")) return allow();
        return deny("scheme",
            'Refusing sourceMappingURL with a disallowed "data:" URL: ' + JSON.stringify(original) +
            " (only inline `data:application/json` source maps are allowed by default; " +
            "configure sourceMap.urlPolicy.allowDataUrls or allowedSchemes to permit other data URLs).");
    }

    // 4. Dangerous / unsupported schemes (`javascript:`, `vbscript:`,
    //    `file:`, ...) are rejected unless explicitly added to
    //    `allowedSchemes`.
    if (parsed.scheme_lower
        && !SAFE_NETWORK_SCHEMES[parsed.scheme_lower]
        && !policy.allowedSchemes.has(parsed.scheme_lower)) {
        return deny("scheme",
            "Refusing sourceMappingURL with dangerous or disallowed scheme " +
            JSON.stringify(parsed.scheme) + ": " + JSON.stringify(original) +
            ". Allowed by default are relative paths, inline application/json data URLs, " +
            "and http(s) URLs matching the same-origin or allowedHosts policy.");
    }

    // 5. Network URLs (http/https and protocol-relative `//host/...`) must
    //    match the same-origin rule or an explicit host allowlist.  Any
    //    other origin is an external source and is denied by default.
    if (parsed.host) {
        if (policy.allowExternal) return allow();
        if (policy.allowSameOrigin && policy.origin && origin_matches(parsed, policy.origin)) {
            return allow();
        }
        if (policy.allowedHosts.some(function(entry) {
            return host_entry_matches(parsed, entry);
        })) {
            return allow();
        }
        return deny("external",
            "Refusing external source map URL " + JSON.stringify(original) +
            ' (host "' + (parsed.host || "") + '"): it does not match the relative-path, ' +
            "same-origin (sourceMap.urlPolicy.origin) or explicit allowedHosts policy.");
    }

    // 6. Scheme-only URLs without an authority (e.g. `mailto:`) can only
    //    pass through an explicit scheme allowlist.
    if (parsed.scheme_lower && policy.allowedSchemes.has(parsed.scheme_lower)) {
        return allow();
    }
    return deny("scheme");
}

var DISABLED_POLICY = {
    disabled: true,
    action: "throw",
    check: function(url) {
        return { allowed: true, url: url == null ? "" : String(url) };
    },
    assert: function() {
        // The policy is explicitly disabled; nothing to assert.
    },
};

// Compile a policy configuration into a fast checker.  `input` may be:
//   - undefined / null / true  -> secure default policy
//   - false                    -> disable all URL checks (trusted builds)
//   - function(url, parsed)    -> custom predicate; return false to deny
//   - string                   -> preset ("default"/"strict"/"off"/...)
//   - array                    -> shorthand for `{ allowedHosts: [...] }`
//   - object                   -> policy options (many key aliases accepted)
function createSourceMapUrlPolicy(input) {
    if (input === false) return DISABLED_POLICY;
    if (typeof input === "function") {
        return make_policy({ custom: input, action: "throw" });
    }
    if (Array.isArray(input)) {
        return createSourceMapUrlPolicy({ allowedHosts: input });
    }
    if (typeof input === "string") {
        var preset = input.trim().toLowerCase();
        if (preset === "off" || preset === "none" || preset === "disabled" || preset === "false") {
            return DISABLED_POLICY;
        }
        // "default", "strict" and unknown preset names all mean the secure
        // default policy.
        return createSourceMapUrlPolicy({});
    }

    var options = input === true || input == null ? {} : input;
    if (typeof options !== "object") options = {};

    var same_origin_value = pick(options, [
        "allowSameOrigin", "allow_same_origin", "sameOrigin", "same_origin", "sameOriginOnly",
    ]);
    var origin = normalize_origin(pick(options, [
        "origin", "baseUrl", "baseURL", "base_url", "sameOriginBase", "originUrl", "publicOrigin", "base",
    ]));

    var policy = {
        disabled: false,
        action: normalize_action(pick(options, [
            "onViolation", "on_violation", "action", "mode", "enforcement",
        ])),
        allowRelative: to_bool(pick(options, [
            "allowRelative", "allow_relative", "relative", "relativePaths", "allowRelativePaths", "relativeUrls",
        ]), true),
        allowInlineData: to_bool(pick(options, [
            "allowInlineData", "allow_inline_data", "inlineData", "allowInline", "inline",
        ]), true),
        allowSameOrigin: to_bool(same_origin_value, Boolean(origin)),
        allowCredentials: to_bool(pick(options, [
            "allowCredentials", "allow_credentials", "credentials",
        ]), false),
        allowDataUrls: to_bool(pick(options, [
            "allowDataUrls", "allow_data_urls", "allowData", "dataUrls",
        ]), false),
        allowExternal: to_bool(pick(options, [
            "allowExternal", "allow_external", "allowAnyHost", "allowAllHosts",
            "allowAllOrigins", "allowAll", "external",
        ]), false),
        origin: origin,
        allowedHosts: compile_host_entries(to_string_array(pick(options, [
            "allowedHosts", "allowHosts", "hosts", "host", "allowed_hosts",
            "hostAllowlist", "allowedOrigins", "allowed_origins", "trustedHosts",
            "trustedOrigins", "allowlist", "whitelist", "urlAllowlist",
        ]))),
        allowedSchemes: new Set(to_string_array(pick(options, [
            "allowedSchemes", "allowSchemes", "schemes", "allowed_schemes", "schemeAllowlist",
        ])).map(function(scheme) {
            return scheme.toLowerCase().replace(/:+$/, "");
        })),
        patterns: compile_patterns(pick(options, [
            "patterns", "urlPatterns", "allowedPatterns", "urlPattern", "match",
        ])),
        custom: typeof options.urlValidator === "function" ? options.urlValidator
            : typeof options.urlFilter === "function" ? options.urlFilter
            : typeof options.validateUrl === "function" ? options.validateUrl
            : null,
    };

    return make_policy(policy);
}

function make_policy(policy) {
    var checker = {
        options: policy,
        action: policy.action || "throw",
        enabled: !policy.disabled,
        check: function(url) {
            return evaluate_url(url, policy);
        },
        assert: function(url) {
            var verdict = checker.check(url);
            if (!verdict.allowed) {
                throw new SourceMapUrlPolicyError(verdict.message, {
                    url: verdict.url,
                    reason: verdict.reason,
                    policy: checker,
                });
            }
            return verdict;
        },
    };
    return checker;
}

function isSourceMapUrlAllowed(url, options) {
    return createSourceMapUrlPolicy(options).check(url).allowed;
}

function assertSourceMapUrlAllowed(url, options) {
    return createSourceMapUrlPolicy(options).assert(url);
}

// Find every sourceMappingURL directive in generated code.  Returns
// `{ kind, url, index, length }` descriptors in document order.
function find_source_map_directives(code) {
    var directives = [];
    if (typeof code !== "string") return directives;

    DIRECTIVE_LINE_RE.lastIndex = 0;
    var match;
    while ((match = DIRECTIVE_LINE_RE.exec(code))) {
        directives.push({
            kind: "line",
            url: match[1].replace(/[ \t]+$/, ""),
            index: match.index,
            length: match[0].length,
        });
    }

    DIRECTIVE_BLOCK_RE.lastIndex = 0;
    while ((match = DIRECTIVE_BLOCK_RE.exec(code))) {
        directives.push({
            kind: "block",
            url: match[1].trim(),
            index: match.index,
            length: match[0].length,
        });
    }

    directives.sort(function(a, b) {
        return a.index - b.index;
    });
    return directives;
}

function check_source_map_code(code, policy) {
    var checker = policy && typeof policy.check === "function"
        ? policy
        : createSourceMapUrlPolicy(policy);
    return find_source_map_directives(code).map(function(directive) {
        return {
            directive: directive,
            verdict: checker.check(directive.url),
        };
    }).filter(function(entry) {
        return !entry.verdict.allowed;
    });
}

// Remove offending directive comments.  Ranges are removed from the end of
// the string backwards so original indices stay valid.  Line directives
// also consume the adjacent line break so no empty line is left behind.
function strip_source_map_directives(code, violations) {
    var ranges = violations
        .map(function(entry) { return entry.directive; })
        .sort(function(a, b) { return b.index - a.index; });
    var output = code;
    for (var i = 0; i < ranges.length; i++) {
        var directive = ranges[i];
        var start = directive.index;
        var end = directive.index + directive.length;
        if (directive.kind === "line") {
            if (output.charAt(end) === "\r" && output.charAt(end + 1) === "\n") {
                end += 2;
            } else if (output.charAt(end) === "\n" || output.charAt(end) === "\r") {
                end += 1;
            } else if (output.charAt(start - 1) === "\n") {
                start -= 1;
                if (output.charAt(start - 1) === "\r") start -= 1;
            } else if (output.charAt(start - 1) === "\r") {
                start -= 1;
            }
        }
        output = output.slice(0, start) + output.slice(end);
    }
    return output;
}

// Audit all sourceMappingURL directives in final output code.
//   - action "throw" (default): throws SourceMapUrlPolicyError naming the
//     original URL of the first violation;
//   - action "strip": removes the offending directives and returns the
//     sanitized code;
//   - action "warn": logs each violation and keeps the code unchanged.
// Returns `{ code, violations }` (in throw mode it throws instead).
function enforce_source_map_urls(code, policy) {
    var checker = policy && typeof policy.check === "function"
        ? policy
        : createSourceMapUrlPolicy(policy);
    var violations = check_source_map_code(code, checker);
    if (violations.length === 0) {
        return { code: code, violations: violations };
    }
    if (checker.action === "strip") {
        return {
            code: strip_source_map_directives(code, violations),
            violations: violations,
        };
    }
    if (checker.action === "warn") {
        violations.forEach(function(entry) {
            // eslint-disable-next-line no-console
            console.warn(entry.verdict.message);
        });
        return { code: code, violations: violations };
    }
    var first = violations[0];
    throw new SourceMapUrlPolicyError(first.verdict.message, {
        url: first.directive.url,
        reason: first.verdict.reason,
        policy: checker,
    });
}

export {
    SourceMapUrlPolicyError,
    createSourceMapUrlPolicy,
    isSourceMapUrlAllowed,
    assertSourceMapUrlAllowed,
    parse_url_reference as parseSourceMapUrl,
    find_source_map_directives,
    check_source_map_code,
    strip_source_map_directives,
    enforce_source_map_urls,
};
