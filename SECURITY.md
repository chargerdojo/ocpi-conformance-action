# Security

## Reporting a vulnerability

Report it privately through this repository's **Security** tab, under **Report a vulnerability**.
Do not open a public issue. If you cannot use GitHub, write to
[support@chargerdojo.com](mailto:support@chargerdojo.com) with "Security" in the subject.

Say which release you ran, what you saw, and how to reproduce it.

## Supported versions

Fixes ship in a new release of the newest major version and move its major tag, so `@v1` carries
them while v1 is the newest major. An older major receives no fixes once a newer one exists. A
pinned `@v1.x.y` or commit SHA does not change: move it to the latest release to pick up a fix.

## Scope

This repository is the Action: `action.yml`, `github-entry.js` and `run-conformance.js`. A problem with the
ChargerDojo service itself, such as the API or the app at chargerdojo.com, is in scope too. Report
it the same way.

## How the Action handles your key

Pass the key from a workflow secret. The Action reads it from an environment variable and
removes it from log lines and step outputs before writing them. The GitHub entry requires the
runner markers `GITHUB_ACTIONS=true` and a regular, writable `GITHUB_OUTPUT` file. It exits 2
before reading inputs if either is missing.

The script never prints a raw API message, a raw input value or Node error text. Each line is a
fixed sentence around values checked first, and these are all of them:

- a known run status, or an unknown one that is a short lowercase identifier;
- whole-number counts, and the timeout as the number of minutes it read;
- on a rate limit, the wait in whole seconds, which the Action clamps to between 1 and 120 seconds
  from `Retry-After`, the retry number and the retry cap of 3;
- a 24-character hex report id, and the report link made from it and the `base_url` origin, once
  that origin passed the checks below;
- an HTTP status code, the API's error code when it is a plain identifier, a fixed name for a
  failed request and the name of the plan a run needs;
- module names that are plain identifiers, and a stopped-run reason as fixed text;
- a Gireve workbook rehearsal's role, its revision number, its source URL on `www.gireve.com` and
  its outcome counts, each checked against its expected form.

As a second layer, its one writer removes the key, including percent-escaped spellings, and breaks
any workflow command marker where the runner would read one.

`base_url` must be an https origin with no user name, password, path or query. Plain http is
accepted only for `127.0.0.1`, `localhost` and `[::1]`, so a ChargerDojo running on the same
machine can be tested. A `base_url` that holds the key is refused before any request. The Action
follows HTTP redirects from `base_url`, so use one you trust. Pass the key from a secret, never
as a literal in a workflow file.
