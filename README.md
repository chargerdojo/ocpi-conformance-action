<h1 align="center">ChargerDojo OCPI conformance</h1>

<p align="center">
  Run OCPI conformance checks from GitHub Actions. Fail the build on a failed required check.
</p>

<p align="center">
  <a href="https://github.com/chargerdojo/ocpi-conformance-action/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/chargerdojo/ocpi-conformance-action?label=release&color=2e7d32"></a>
  <a href="https://github.com/chargerdojo/ocpi-conformance-action/blob/main/LICENSE"><img alt="Licence" src="https://img.shields.io/badge/licence-MIT-555"></a>
</p>

---

This GitHub Action runs [ChargerDojo](https://chargerdojo.com) OCPI conformance suites from your
workflow and fails the build when a required check fails. It is for teams that run a charge point
operator (CPO), eMSP, payment terminal platform or roaming hub endpoint on OCPI 2.1.1, 2.2.1 or
2.3.0. [What ChargerDojo tests](https://docs.chargerdojo.com/guide/coverage) shows which versions,
roles and modules each suite covers.

ChargerDojo plays the other side of the connection, such as the eMSP when you test a CPO. The
suites run on ChargerDojo's servers. The Action starts a run, polls it to the end, prints the
result with a link to the full per-check report, and publishes the counts as step outputs. It
turns the verdict into an exit code, and has no dependencies and nothing to install.

With it you can:

- Gate a pull request or release on OCPI conformance.
- Run every suite your plan covers for the connection's OCPI version, or one module or scenario.
- Reuse a seed to reproduce generated object IDs.
- Read the run status, the report link and the pass and fail counts in a later step.

## Quick start

Paste this under `steps:` in an existing job:

```yaml
- uses: chargerdojo/ocpi-conformance-action@v1
  with:
    api_key: ${{ secrets.CHARGERDOJO_API_KEY }}
    connection_id: ${{ vars.CHARGERDOJO_CONNECTION_ID }}
    timeout_minutes: 40
```

Give that job a `timeout-minutes` above 40; [Usage](#usage) explains why and has a complete
workflow. [Before you start](#before-you-start) lists the key, the connection id and the plan this
needs. The Action is also on the
[GitHub Marketplace](https://github.com/marketplace/actions/chargerdojo-ocpi-conformance).

## Before you start

You need three things:

1. **A ChargerDojo plan with API keys.** Keys come with the Integrate plan and every plan above it.
   The free sandbox cannot create them. See [Plans and pricing](https://docs.chargerdojo.com/guide/plans).
2. **An API key in a repository or organisation secret.** Create one on the **Credentials** tab of
   [Settings](https://chargerdojo.com/settings?tab=credentials). In GitHub, open the repository's
   **Settings**, then **Secrets and variables**, then **Actions**, and save it as
   `CHARGERDOJO_API_KEY`. See
   [Create an API key](https://docs.chargerdojo.com/guide/create-an-api-key).
3. **A registered connection.** This is the endpoint the suite tests: your partner's, your own, or
   a sandbox endpoint: Sandbox CPO, Sandbox eMSP or Sandbox PTP. Each needs the paid API key above.
   `GET https://chargerdojo.com/api/v1/connections` lists yours with their ids. See
   [Connect a partner](https://docs.chargerdojo.com/guide/connect-a-partner). Store the id as a
   repository variable, `CHARGERDOJO_CONNECTION_ID`.

A sandbox connection tests ChargerDojo's own endpoint, not your implementation. Direct Payment and
Bookings against your own endpoint need Automate or above on their supported versions. A private
endpoint can use the
[local connector](https://docs.chargerdojo.com/guide/connect-a-local-endpoint).

## Usage

Save this as `.github/workflows/ocpi-conformance.yml`:

```yaml
name: OCPI conformance

on:
  pull_request:
  workflow_dispatch:

permissions: {}

jobs:
  conformance:
    # Pull requests from forks and Dependabot get no repository secrets, so the key would be empty.
    if: >-
      github.event_name != 'pull_request' ||
      (github.event.pull_request.head.repo.full_name == github.repository &&
      github.actor != 'dependabot[bot]')
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:
      - uses: chargerdojo/ocpi-conformance-action@v1
        with:
          api_key: ${{ secrets.CHARGERDOJO_API_KEY }}
          connection_id: ${{ vars.CHARGERDOJO_CONNECTION_ID }}
          timeout_minutes: 40
```

Set both the job's `timeout-minutes` and the Action's `timeout_minutes`, because the Action's
default of 20 minutes is too short for some runs. On a registered, direct OCPI 2.2.1 test
connection to an external CPO, when ChargerDojo plays the eMSP, a full sweep or a Sessions, CDRs
or Locations suite can wait up to 15 more minutes for CPO pushes. Sandbox, production, local
connector and roaming hub connections do not wait. Budget about 25.5 minutes after the run starts,
plus queue time. The example gives the Action 40 minutes and the job 45. Increase both if your
queue needs more time. See
[Send CPO pushes during a suite](https://docs.chargerdojo.com/guide/run-a-suite#send-cpo-pushes-during-a-suite).

The Action needs no checkout and no token permissions, so `permissions: {}` gives the job's
`GITHUB_TOKEN` none. GitHub withholds secrets from pull requests opened from forks and by
Dependabot, which is why the job skips them rather than failing with no key. `@v1` follows every
compatible release. To pin an exact version, use a release tag from the Releases page or its commit SHA.

### Run one module or scenario

```yaml
- uses: chargerdojo/ocpi-conformance-action@v1
  with:
    api_key: ${{ secrets.CHARGERDOJO_API_KEY }}
    connection_id: ${{ vars.CHARGERDOJO_CONNECTION_ID }}
    module: locations
    timeout_minutes: 40
```

`GET https://chargerdojo.com/api/v1/testing/suites` lists what can run.

### Link the report when the build fails

The Action writes `report_id` and `report_url` as soon as the API names a report, so a later step can
link the report on a failing run. The `if` skips the step when the Action stopped before that:

```yaml
- id: ocpi
  uses: chargerdojo/ocpi-conformance-action@v1
  with:
    api_key: ${{ secrets.CHARGERDOJO_API_KEY }}
    connection_id: ${{ vars.CHARGERDOJO_CONNECTION_ID }}
    timeout_minutes: 40

- if: failure() && steps.ocpi.outputs.report_url != ''
  env:
    REPORT_URL: ${{ steps.ocpi.outputs.report_url }}
  run: echo "::notice::OCPI report $REPORT_URL"
```

## Inputs

| Input | Required | Default | Meaning |
| --- | --- | --- | --- |
| `api_key` | Yes | | A `cdojo_` API key. Pass it from a secret, never as a literal. |
| `connection_id` | Yes | | The registered connection to run against. |
| `module` | No | every suite | One protocol module or scenario. Omit it to run every advertised suite your plan covers for the connection's OCPI version. |
| `seed` | No | a new one | Reuse a seed on the same connection and modules, while ChargerDojo runs the same build, to reproduce generated object IDs. Request ids, timing fields and values your endpoint chose can still differ; see [Repeat a run](https://docs.chargerdojo.com/guide/run-a-suite#repeat-a-run). 1 to 128 characters. |
| `base_url` | No | `https://chargerdojo.com` | The ChargerDojo origin to call: https with no path or query, or http on `127.0.0.1`, `localhost` or `[::1]`. |
| `wait` | No | `55` | Seconds each request holds the connection open waiting for the run. The API caps it at 55. |
| `timeout_minutes` | No | `20` | How long to keep polling before giving up and exiting 2. Retry waits count against it, and no single retry wait is longer than 120 seconds. |

## Outputs

| Output | Meaning |
| --- | --- |
| `report_id` | The report this run produced. Empty when the Action stopped before the API named a report (an invalid input, or a start call that failed). |
| `report_url` | Where to read the full per-check report. Empty when the Action stopped before the API named a report (an invalid input, or a start call that failed). |
| `status` | The last run status the Action saw. Once the run ended: `completed`, `failed`, `cancelled` or `interrupted`. On exit 2 it can also be an in-flight status such as `running`, when `timeout_minutes` ran out, or a status this release does not know when it is a lowercase identifier. Empty when the Action stopped before it read a run status (an invalid input, or a start call that failed or named no report) or when a later poll failed. |
| `passed` | Checks that passed, written once the run ended. Empty when the Action stopped before then, the run carried no counter, or a counter was not a whole number of checks. A run that graded no checks can report 0. |
| `failed` | Checks that failed, written once the run ended. Empty when the Action stopped before then, the run carried no counter, or a counter was not a whole number of checks. A run that graded no checks can report 0. |

## Exit codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `0` | At least one check was graded, and every graded check passed. The log lists withheld modules and counts checks that could not be graded. | Read the coverage before using this as a release gate. |
| `1` | At least one required check failed. That includes a run that stopped early, or that ChargerDojo's run limit stopped, after grading a failure. | Open the report and fix the endpoint, or tell your partner. |
| `2` | No final verdict: the API refused the call, the run ended without a verdict, the run graded no checks, the run stopped early with nothing failing yet, or the timeout ran out. Open the report to inspect any checks graded before the run stopped. | Read the log line. A refused start names the reason (input, key, plan, connection or limit) with its HTTP status, and the plan a run needs when the API names one. Fix that, then run it again. When the log says ChargerDojo could not confirm the run started, check the run history first, because that run may be going. |

Exit 1 and exit 2 are different problems, and the log says which one you have. Only a failed
required check fails the build as exit 1. A warning means the endpoint declined an OCPI
recommendation, which breaks no rule, so warnings never fail the build.

## How it decides

- A `202` start receipt names the original report. If the run has already finished, the Action
  reads that report for the verdict. If the run is still going, the Action polls that report up to
  `timeout_minutes`. A poll that starts just before the deadline can finish up to about 7 seconds
  after it.
- Each request gets up to three retries total across `429` and the temporary access error
  `503 ORGANISATION_ACCESS_UNAVAILABLE`. The Action waits as long as `Retry-After` says, between
  1 and 120 seconds (5 when the header is missing), within `timeout_minutes`.
- A run that stopped early, including an `interrupted` run that ChargerDojo's run limit stopped
  after grading some checks, still fails the build on the checks it failed.
- A run that ended without being graded, a run that graded zero checks, and a run that stopped
  early with nothing failing yet all exit 2. Nothing failing is true of a run that asked nothing.
  An `interrupted` run with no results, such as one cut by a server restart, also exits 2.
- A pass discloses its scope. The log lists withheld modules and counts checks that could not be
  graded. Untested checks and modules are outside the pass; a green job proves only what the run
  graded.

On another CI system, use the [verified download in the suite guide](https://docs.chargerdojo.com/guide/run-a-suite#on-any-other-ci).
The minimum safe release for standalone use is `v1.0.10`.

## Security

- Pass the key from a workflow secret. The Action reads it from the environment and removes it
  from log lines and step outputs before writing them.
- The script never prints a raw API message, a raw input value or Node error text. Each line is a
  fixed sentence around checked values, which
  [SECURITY.md](SECURITY.md#how-the-action-handles-your-key) lists in full. Its writer also
  removes the key, including percent-escaped spellings, and breaks any workflow command marker
  where the runner would read one.
- `base_url` must be an https origin with no user name, password, path or query. Plain http is
  accepted only for `127.0.0.1`, `localhost` and `[::1]`. A `base_url` that holds the key is
  refused before any request. The Action follows HTTP redirects from that origin, so use one you
  trust.
- The report id is checked against the server's id shape before the Action publishes it as an
  output.
- It runs on the runner's Node 24 with no dependencies, so the code in this repository is all of
  it.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Help

The guide is [Run a conformance suite](https://docs.chargerdojo.com/guide/run-a-suite). For
anything else, write to [support@chargerdojo.com](mailto:support@chargerdojo.com).

## Licence

MIT. See [LICENSE](LICENSE). Using the ChargerDojo service it calls needs a ChargerDojo account
and plan.
