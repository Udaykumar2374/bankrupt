# Security

## Reporting a problem

Report a security problem privately, through GitHub: on this repository's **Security** tab, choose **Report a vulnerability** ([direct link](https://github.com/Udaykumar2374/bankrupt/security/advisories/new)). Please do not open a public issue for it.

Include the version (`node skills/bankrupt/scripts/bankrupt.mjs --version`), what you ran, and what happened. Do not include API keys or code you may not share: a small made-up project that shows the problem is best.

## What counts

- The scanner running, importing or evaluating any of the scanned project's code, or running its package scripts.
- The scanner or the skill sending anything over the network.
- A report, `--explain`, `--review` or `--json` output that prints a secret value from the scanned code.
- The scanner writing any file other than the one named with `--out`, or the skill writing anything other than `.bankrupt.json`.
- Text in a scanned project that makes the agent do something the skill does not allow (prompt injection).

A missed leak or a wrong verdict is a bug, not a security problem: open an issue for it.

## Supported versions

Only the latest release gets fixes.
