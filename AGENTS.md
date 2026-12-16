# Evaluating outside ideas for Luminara Browser

For every repository, demo or idea proposed as inspiration, apply a rolling ten-year review.

1. Identify the user task and inspect the relevant implementation when available. Separate observed behavior, upstream claims and assumptions. Record the source and check licensing before reusing material.
2. Trace the closest existing Luminara workflow. State the gap and an original improvement users can measure in time saved, accuracy, control or recovery. Prefer extending that workflow. Explain when an idea would only duplicate it.
3. Test the design against a browser engine change, a model provider disappearing, a site redesign and a user moving their data elsewhere. Specify what stays usable offline, how failures surface and how data can be exported or migrated.
4. Keep permissions narrow and preserve user approvals, Space boundaries and existing workflows. State retention and deletion behavior. Keep replaceable integrations separate from durable data.
5. Deliver a small end-to-end improvement with regression tests. Record what was verified, what remains speculative, and a measurable condition for expanding or retiring it. Revisit assumptions as the product changes.
