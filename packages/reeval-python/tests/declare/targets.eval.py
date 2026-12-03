from reeval_python import define_environment, evaluate

base = define_environment("base", {"env": {"MODE": "base"}})
skilled = base.extend("skilled", {"env": {"MODE": "skilled"}})


@evaluate("best of", {"trials": {"best_of": 3}, "gate": {"kind": "all-pass"}, "min_score": 0.8})
async def best_of(c): ...


@evaluate("capability reports", {"trials": 3, "min_score": 0.5})
async def capability_reports(c): ...


@evaluate("capability", {"trials": 3, "gate": {"kind": "any-pass"}})
async def capable(c): ...


@evaluate(
    "cases regression",
    {"cases": [{"key": "chat"}, {"key": "rag"}], "gate": {"kind": "all-pass"}, "min_score": 0.8},
)
async def cases_regression(c, case): ...


@evaluate(
    "compare regression",
    {
        "compare": {"baseline": base, "variants": [skilled]},
        "gate": {"kind": "all-pass"},
        "min_score": 0.8,
        "trials": 2,
    },
)
async def compare_regression(c): ...


@evaluate(
    "compare reports",
    {"compare": {"baseline": base, "variants": [skilled]}, "trials": 4},
)
async def compare_reports(c): ...


@evaluate("reports", {"trials": 3})
async def reports(c): ...
