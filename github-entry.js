/**
 * The entry point `action.yml` names for GitHub annotations and `GITHUB_OUTPUT` writes.
 * A GitHub step supplies both runner markers and a writable output file. Without them, the
 * entry exits 2 before reading inputs so a misplaced invocation fails early.
 */
const fs = require('node:fs');
const { EXIT_NO_ANSWER, main } = require('./run-conformance.js');

function hasRunnerMarkers(env) {
  const output = env.GITHUB_OUTPUT;
  if (env.GITHUB_ACTIONS !== 'true' || typeof output !== 'string' || output === '') return false;
  try {
    if (!fs.statSync(output).isFile()) return false;
    fs.accessSync(output, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

if (hasRunnerMarkers(process.env)) {
  main({ github: true }).then((code) => {
    process.exitCode = code;
  });
} else {
  process.stdout.write(
    'github-entry.js runs only as a step on a GitHub Actions runner. On any other CI, run run-conformance.js. Treat this as no answer.\n'
  );
  process.exitCode = EXIT_NO_ANSWER;
}
