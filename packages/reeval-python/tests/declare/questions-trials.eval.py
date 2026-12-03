from reeval_python import define_environment, evaluate

base = define_environment("base", {"env": {"MODE": "base"}})
skilled = base.extend("skilled", {"env": {"MODE": "skilled"}})


@evaluate(
    "asked of each trial",
    {"questions": ["How did the agent find the failing test?"]},
)
async def asked_of_each_trial(c): ...


@evaluate(
    "with choices",
    {
        "trials": 2,
        "gate": {"kind": "all-pass"},
        "min_score": 0.5,
        "questions": ["Did the agent run the tests first?"],
    },
)
async def with_choices(c): ...


@evaluate(
    "beside a compare",
    {
        "compare": {"baseline": base, "variants": [skilled]},
        "questions": [
            "What did the agent read first?",
            {"question": "Which is cleaner?", "pairwise": True},
        ],
    },
)
async def beside_a_compare(c): ...


@evaluate(
    "across harnesses without a compare",
    {
        "questions": ["How did the agents differ in how they explained their changes?"],
    },
)
async def across_harnesses_without_a_compare(c): ...
