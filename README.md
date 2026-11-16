<h1 align="center">ChargerDojo OCPI conformance</h1>

<p align="center">
  Test your OCPI endpoint on every pull request. Fail the build on a failed required check.
</p>

<p align="center">
  <a href="https://github.com/chargerdojo/ocpi-conformance-action/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/chargerdojo/ocpi-conformance-action?label=release&color=2e7d32"></a>
  <a href="https://docs.chargerdojo.com/guide/run-a-suite"><img alt="Docs" src="https://img.shields.io/badge/docs-run%20a%20suite-0288d1"></a>
  <a href="https://github.com/chargerdojo/ocpi-conformance-action/blob/main/LICENSE"><img alt="Licence" src="https://img.shields.io/badge/licence-MIT-555"></a>
  <a href="https://chargerdojo.com"><img alt="ChargerDojo" src="https://img.shields.io/badge/chargerdojo.com-informational?color=555"></a>
</p>

---

This Action runs a [ChargerDojo](https://chargerdojo.com) conformance suite against your own OCPI
endpoint before your roaming partner does. ChargerDojo acts as your roaming partner.
The Action waits for the verdict and turns it into an exit code.

Use it to keep your CPO, eMSP, payment terminal system or roaming hub endpoint passing as you
release changes.

The suites run on ChargerDojo's servers. The Action starts a run, polls it to the end, prints the
result with a link to the full per-check report, and publishes the counts as step outputs. It has
no dependencies and nothing to install.

## Before you start

You need three things:

1. **A ChargerDojo plan with API keys.** Keys come with the Integrate plan and every plan above it.
   The free sandbox cannot create them. See [Plans and pricing](https://docs.chargerdojo.com/guide/plans).
2. **An API key in a repository or organisation secret.** Create one under **Settings**, then
   **Credentials**, and save it as `CHARGERDOJO_API_KEY`. See
   [Create an API key](https://docs.chargerdojo.com/guide/create-an-api-key).
3. **Your own registered endpoint.** `GET https://chargerdojo.com/api/v1/connections` lists your
   connections with their ids. See [Connect an endpoint](https://docs.chargerdojo.com/guide/connect-a-partner).
   Store the id as a repository variable, `CHARGERDOJO_CONNECTION_ID`.

The free browser Sandbox tests ChargerDojo's endpoints. You can try this Action against a sandbox
connection too, but it still needs a paid API key and does not test your implementation.
Conformance suites support OCPI 2.1.1, 2.2.1 and 2.3.0. Direct Payment and Bookings against your
own endpoint need Automate or above on their supported versions. A private endpoint can use the
[local connector](https://docs.chargerdojo.com/guide/connect-a-local-endpoint).

## Usage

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
    timeout-minutes: 30
    steps:
      - uses: chargerdojo/ocpi-conformance-action@v1
        with:
          api_key: ${{ secrets.CHARGERDOJO_API_KEY }}
          connection_id: ${{ vars.CHARGERDOJO_CONNECTION_ID }}
```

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
```

`GET https://chargerdojo.com/api/v1/testing/suites` lists what can run.

### Link the report when the build fails

Outputs available for the run are written before the step exits, so a later step can read them
on a failing run:

```yaml
- id: ocpi
  uses: chargerdojo/ocpi-conformance-action@v1
  with:
    api_key: ${{ secrets.CHARGERDOJO_API_KEY }}
    connection_id: ${{ vars.CHARGERDOJO_CONNECTION_ID }}

- if: failure() && steps.ocpi.outputs.report_url != ''
  run: echo "::notice::OCPI report ${{ steps.ocpi.outputs.report_url }}"
```

## Inputs

| Input | Required | Default | Meaning |
| --- | --- | --- | --- |
| `api_key` | Yes | | A `cdojo_` API key. Pass it from a secret, never as a literal. |
| `connection_id` | Yes | | The registered connection to run against. |
| `module` | No | every suite | One protocol module or scenario. Omit it to run every advertised suite your plan covers for the connection's OCPI version. |
| `seed` | No | a new one | Reuse a seed to send the same requests again, down to the object ids. 1 to 128 characters. |
| `base_url` | No | `https://chargerdojo.com` | The ChargerDojo origin to call. |
| `wait` | No | `55` | Seconds each request holds the connection open waiting for the run. The API caps it at 55. |
| `timeout_minutes` | No | `20` | How long to keep polling before giving up and exiting 2. Rate-limit waits count against it, and no single wait is longer than 120 seconds. |

## Outputs

| Output | Meaning |
| --- | --- |
| `report_id` | The report this run produced. |
| `report_url` | Where to read the full per-check report. |
| `status` | The last run status the Action saw. Once the run ended: `completed`, `failed`, `cancelled` or `interrupted`. On exit 2 it can also be an in-flight status such as `running`, when `timeout_minutes` ran out, or a status this release does not know. Empty when the Action stopped before it read a run status (an invalid input, or a start call that failed or named no report) or when a later poll failed. |
| `passed` | Checks that passed. Empty when the Action saw no graded result. |
| `failed` | Checks that failed. Empty when the Action saw no graded result. |

## Exit codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `0` | The run completed, graded at least one check and had no failed required checks. The log names withheld modules and checks that were not tested. | Read the coverage before using this as a release gate. |
| `1` | At least one required check failed. | Open the report and fix your endpoint. |
| `2` | No answer: the API refused the call, the run ended without a verdict, the run graded no checks, or the timeout ran out. This says nothing about the endpoint under test. | Read the log line, then run it again. |

Exit 1 and exit 2 are different problems, and the log says which one you have. Only a failed
required check fails the build as exit 1. A warning means the endpoint declined an OCPI
recommendation, which breaks no rule, so warnings never fail the build.

## How it decides

- A `202` from the API means the run is still going. The Action keeps polling until the run
  reaches a terminal status, up to `timeout_minutes`. A poll that starts just before the deadline
  can finish up to about 7 seconds after it.
- On a `429` it waits as long as `Retry-After` says, between 1 and 120 seconds (5 when the header
  is missing), for up to 3 retries per request, and never past `timeout_minutes`.
- A run that ended without being graded, a run that graded zero checks, and a run that stopped
  early with nothing failing yet all exit 2. Nothing failing is true of a run that asked nothing.
- A pass discloses its scope. Modules your plan does not cover, and checks the response gave
  nothing to grade, are listed in the log as not tested. Untested checks and modules are outside
  the pass; a green job proves only what the run graded.

The same rules, as a shell script you can run anywhere, are in
[Run a conformance suite](https://docs.chargerdojo.com/guide/run-a-suite#gate-your-build-on-it).

## Security

- The key reaches the script as an environment variable, never on a command line. The Action masks
  it before the first request and never prints it.
- The Action calls `base_url` and nothing else. It sends the key only there.
- It runs on the runner's Node 24 with no dependencies, so the code in this repository is all of
  it.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Help

The guide is at [docs.chargerdojo.com](https://docs.chargerdojo.com/guide/run-a-suite). For
technical help, write to [support@chargerdojo.com](mailto:support@chargerdojo.com). For plans
and billing, write to [sales@chargerdojo.com](mailto:sales@chargerdojo.com).
