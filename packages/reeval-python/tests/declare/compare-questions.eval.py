from reeval_python import define_environment, evaluate

base = define_environment("base", {"env": {"MODE": "base"}})
skilled = base.extend("skilled", {"env": {"MODE": "skilled"}})
terse = base.extend("terse", {"env": {"MODE": "terse"}})


@evaluate(
    "one question",
    {
        "compare": {"baseline": base, "variants": [skilled]},
        "questions": [{"question": "Which handles state more cleanly?", "pairwise": True}],
    },
)
async def one_question(c): ...


@evaluate(
    "two questions, one with its own model",
    {
        "compare": {"baseline": base, "variants": [skilled, terse]},
        "questions": [
            "How do the variants differ in how they handle state?",
            {
                "question": "Which follows the house style more closely?",
                "pairwise": True,
                "model": "google/gemini-3.8-flash",
            },
        ],
    },
)
async def two_questions(c): ...


@evaluate(
    "pinned",
    {
        "compare": {"baseline": base, "variants": [skilled]},
        "questions": [{"question": "Which is shorter?", "pairwise": True}],
        "pin": ["compare"],
    },
)
async def pinned(c): ...
