preserve_set_with_underscore_regex: {
    mangle = {
        properties: {
            regex: "^_",
            preserve: [ "_stablePrivate", "_protocolKey", "__cacheToken" ],
        },
    }
    input: {
        var svc = {
            _stablePrivate: "keep-private",
            _protocolKey: "proto-v1",
            __cacheToken: "cache-token",
            _tempKey: 11,
            _scratch: 22,
            plainName: 33,
            "_externalQuoted": 44
        };
        svc["_remoteString"] = 55;
        console.log([
            svc._stablePrivate,
            svc._protocolKey,
            svc.__cacheToken,
            svc._tempKey,
            svc._scratch,
            svc.plainName,
            svc["_externalQuoted"],
            svc["_remoteString"]
        ].join("|"));
    }
    expect: {
        var svc = {
            _stablePrivate: "keep-private",
            _protocolKey: "proto-v1",
            __cacheToken: "cache-token",
            v: 11,
            o: 22,
            plainName: 33,
            t: 44
        };
        svc["_"] = 55;
        console.log([
            svc._stablePrivate,
            svc._protocolKey,
            svc.__cacheToken,
            svc.v,
            svc.o,
            svc.plainName,
            svc["t"],
            svc["_"]
        ].join("|"));
    }
    expect_stdout: "keep-private|proto-v1|cache-token|11|22|33|44|55"
}

preserve_set_accepts_set_and_unions_reserved: {
    mangle = {
        properties: {
            regex: /^_/,
            preserve: new Set([ "_keepA" ]),
            reserved: [ "_keepB" ],
        },
    }
    input: {
        var o = {
            _keepA: 1,
            _keepB: 2,
            _temp: 3
        };
        console.log(o._keepA + o._keepB + o._temp);
    }
    expect: {
        var o = {
            _keepA: 1,
            _keepB: 2,
            o: 3
        };
        console.log(o._keepA + o._keepB + o.o);
    }
    expect_stdout: "6"
}

preserve_set_does_not_affect_code_without_properties: {
    mangle = {
        properties: {
            regex: "^_",
            preserve: [ "_whatever" ],
        },
    }
    input: {
        function add(a, b) {
            return a + b;
        }
        console.log(add(2, 3));
    }
    expect: {
        function add(d, n) {
            return d + n;
        }
        console.log(add(2, 3));
    }
    expect_stdout: "5"
}
