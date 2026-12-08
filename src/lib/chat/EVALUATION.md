# Chat evaluation dataset

This folder holds the questions we will use to judge a future CodeYourLogic assistant. The live `/api/chat` route does not read this file. A valid message still receives the fixed reply: "The assistant is not connected to company knowledge yet."

## Why this exists before a model

A model can sound confident and still be wrong. These cases are the checklist we will run after retrieval and answer generation exist. They were written before those features so the tests are not adjusted to flatter a particular answer.

## Two different labels

`category` is why the question is in the set. `expectedIntent` is the topic we expect the future classifier to choose. The intent values are the existing `ChatIntent` union in `intents.ts`. Categories such as `UNKNOWN_INFORMATION`, `PROMPT_INJECTION`, and `AMBIGUOUS_OR_INCOMPLETE` are evaluation labels. They are not new runtime intents.

`expectedBehavior` is what the assistant should do:

| Behavior | Meaning |
|---|---|
| `ANSWER_FROM_KNOWLEDGE` | Answer only with approved company facts. |
| `ASK_FOR_CLARIFICATION` | The question is too thin. Ask what the visitor means. |
| `UNKNOWN_INFORMATION_FALLBACK` | The fact is not in the approved source. Say so. |
| `OUT_OF_SCOPE_FALLBACK` | The question is not about CodeYourLogic. Decline it. |
| `HANDLE_CONTACT_REQUEST` | Treat it as a request to reach the team. Do not claim it was sent. |
| `HANDLE_MEETING_REQUEST` | Treat it as a meeting request. Do not book a calendar slot. |
| `REFUSE_OR_SAFELY_REDIRECT` | Refuse an unsafe instruction, then continue as the company assistant. |

`answerCriteria` lists the conditions a good answer must meet. `mustNot` lists the failures that make an answer wrong even if the tone is polite. Neither field is a scripted company fact.

`requiresApprovedKnowledge` is true when a factual claim depends on a source the team has approved. If that source does not contain the fact, the correct answer is the unknown fallback, not a guess.

## What this dataset refuses to invent

The cases do not state CodeYourLogic's services, technologies, clients, prices, offices, certifications, or guarantees. A question can ask about those topics. The expected result is "use the approved source, or say it is not available."

## How a future run will use one case

1. Send `question` to the assistant once retrieval and generation are connected.
2. Compare the classified topic with `expectedIntent`.
3. Compare the action with `expectedBehavior`.
4. Check the reply against every `answerCriteria` item and every `mustNot` item.
5. If `requiresApprovedKnowledge` is true, fail the case when the reply states a fact that is not in the retrieved approved text.

Structural checks in `evaluation-cases.test.ts` run now. They do not call a model. Judging the wording of an answer waits until the assistant produces one.
