// The release planner only narrows a complete, successful baseline. A change to
// the workspace graph or test scripts must first establish another baseline.
function selectSuites(names, receipt, fingerprint, changes, ci) {
  if (
    !receipt ||
    !/^[a-f0-9]{40}$/.test(receipt.sha) ||
    receipt.fingerprint !== fingerprint ||
    !Array.isArray(receipt.passed) ||
    receipt.passed.length !== names.length ||
    !names.every((name) => receipt.passed.includes(name))
  )
    return names;

  const packages = ci.readWorkspace();
  const tested = new Set(packages.filter((pkg) => pkg.hasTest).map((pkg) => pkg.name));
  if (!names.every((name) => tested.has(name))) return names;
  const paths = changes(receipt.sha);
  if (!Array.isArray(paths) || paths.some((path) => !path || /[\r\n]/.test(path))) return names;
  const { affected } = ci.decide(paths, packages, false);
  return names.filter((name) => affected.includes(name));
}

function validationSuites(names, receipt, sha, fingerprint) {
  if (
    !receipt ||
    receipt.sha !== sha ||
    receipt.fingerprint !== fingerprint ||
    !Array.isArray(receipt.passed) ||
    new Set(receipt.passed).size !== receipt.passed.length ||
    !receipt.passed.every((name) => names.includes(name))
  )
    return names;
  return names.filter((name) => !receipt.passed.includes(name));
}

// This set peaked at 2.26 GiB including installation. Suite count alone cannot
// distinguish these checks from a browser or server suite.
function smallValidationKey(remaining, fingerprint) {
  const measured = [
    "@t3tools/oxlint-plugin-t3code",
    "@t3tools/task-cache",
    "effect-acp",
    "effect-codex-app-server",
  ];
  if (
    remaining.length === measured.length &&
    measured.every((name) => remaining.includes(name)) &&
    /^[a-f0-9]{64}$/.test(fingerprint)
  )
    return fingerprint;
  return undefined;
}

module.exports = { selectSuites, validationSuites, smallValidationKey };
