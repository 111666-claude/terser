
transform_dynamic_import: {
    options = {
        evaluate: true
    }
    input: {
        import("operation " + "inside dynamic import")
    }
    expect: {
        import("operation inside dynamic import")
    }
}

dynamic_import_env_constants_match_static: {
    options = {
        evaluate: true,
        global_defs: {
            "process.env.NODE_ENV": "production",
            "process.env.BUILD_ID": "b-42"
        }
    }
    input: {
        console.log("pkg-" + process.env.NODE_ENV + "-" + process.env.BUILD_ID + "-" + BUILD_VAR);
        import("pkg-" + process.env.NODE_ENV + "-" + process.env.BUILD_ID + "-" + BUILD_VAR + "/main.js");
    }
    expect: {
        console.log("pkg-production-b-42-" + BUILD_VAR);
        import("pkg-production-b-42-" + BUILD_VAR + "/main.js");
    }
}

dynamic_import_folds_fixed_table_with_unreplaceable: {
    options = {
        evaluate: true,
        global_defs: {
            "@ENV": "'production'"
        }
    }
    input: {
        import("pkg-" + ENV + window.X);
    }
    expect: {
        import("pkg-production" + window.X);
    }
}

dynamic_import_matches_static_concatenation: {
    options = {
        evaluate: true,
        global_defs: {
            "@ENV": "'production'"
        }
    }
    input: {
        console.log("pkg-" + ENV + window.X);
        import("pkg-" + ENV + window.X);
    }
    expect: {
        console.log("pkg-production" + window.X);
        import("pkg-production" + window.X);
    }
}

sequence_argument_keeps_parens: {
    options = {
        evaluate: true
    }
    input: {
        import((a, "module"));
    }
    expect: {
        import((a, "module"));
    }
}

sequence_argument_both_kept: {
    options = {
        evaluate: true
    }
    input: {
        import((a, b));
    }
    expect: {
        import((a, b));
    }
}

sequence_argument_with_options_keeps_parens: {
    options = {
        evaluate: true
    }
    input: {
        import(("module"), (a, b));
    }
    expect: {
        import("module", (a, b));
    }
}

sequence_folding_static_position: {
    options = {
        evaluate: true,
        side_effects: true,
        sequences: true,
        global_defs: {
            "@ENV": "'production'"
        }
    }
    input: {
        console.log(("pkg-" + ENV, window.X));
    }
    expect: {
        console.log(window.X);
    }
}

sequence_folding_dynamic_import_position: {
    options = {
        evaluate: true,
        side_effects: true,
        sequences: true,
        global_defs: {
            "@ENV": "'production'"
        }
    }
    input: {
        import(("pkg-" + ENV, window.X));
    }
    expect: {
        import(window.X);
    }
}

sequence_with_side_effect_kept_in_dynamic_import: {
    options = {
        evaluate: true
    }
    input: {
        import((sideEffect(), "module"));
    }
    expect_exact: 'import((sideEffect(),"module"));'
}
