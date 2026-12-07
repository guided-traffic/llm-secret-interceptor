// Verifies that the semantic-release dependency set in package.json and
// package-lock.json can still produce a release: it drives the plugins that
// turn commits into a release - commit-analyzer and release-notes-generator
// (both on their default preset, conventional-changelog-angular, because
// .releaserc.json names none) and @semantic-release/changelog - through the
// exact plugin configuration in .releaserc.json, against a synthetic commit set.
//
// Why this exists: the release job is the only place these npm packages are
// exercised, and it runs on pushes to main only - after a Renovate bump has
// merged. Before package-lock.json and .nvmrc existed it ran `npm install` on
// Node lts/*, so every release re-resolved the tree against whatever was
// current. In the sibling jinja-template-operator that broke releases for two
// months without a single commit: a project-level plugin copy shadowed the one
// semantic-release loads, and a preset met a conventional-changelog-writer
// major it does not fit, so notes failed with handlebars "Missing helper" or
// rendered empty while every PR check was green. This script reproduces those
// steps with the installed tree, so an incompatible bump goes red in PR CI
// instead of on main.
//
// Run via: make test-release-tooling (CI: the release-tooling job).

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const RELEASERC_URL = new URL("../.releaserc.json", import.meta.url);
const NVMRC_URL = new URL("../.nvmrc", import.meta.url);

function fail(message, cause) {
  console.error(`FAIL: ${message}`);
  if (cause) console.error(cause);
  process.exit(1);
}

// Both workflow jobs that run Node install the version pinned in .nvmrc, so a
// run on another major tests a runtime the release job never uses: the plugins'
// engine ranges and the shared libraries a Node binary links change by major
// (Node 26 needs libatomic.so.1, which Node 24 did not). Same major passes; the
// exact versions are printed so a CI log names the one it ran.
const pinnedNode = (await readFile(NVMRC_URL, "utf8")).trim();
console.log(`    node ${process.version} (.nvmrc pins ${pinnedNode})`);
if (process.versions.node.split(".")[0] !== pinnedNode.split(".")[0]) {
  fail(
    `node ${process.version} runs this check, but .nvmrc pins ${pinnedNode} - use the pinned major (nvm use, fnm use) or update .nvmrc`,
  );
}

// semantic-release 26 loads a plugin through @semantic-release/core, from the
// core's own install first and from the project only when that finds nothing
// (@semantic-release/core lib/plugins/utils.js:
// resolveFrom.silent(__dirname, name) || resolveFrom(cwd, name)). A copy nested
// under the core wins over the project's; a copy nested under
// node_modules/semantic-release is never seen, so there a project pin wins over
// the version semantic-release depends on. This check resolves the plugins the
// same way, or it renders with a copy the release job never loads.
// package.json pins neither the analyzer nor the notes generator, so both paths
// reach the versions semantic-release brings; @semantic-release/changelog is
// not a semantic-release dependency and always comes from the project.
const projectRequire = createRequire(import.meta.url);
const semanticReleaseRequire = createRequire(
  projectRequire.resolve("semantic-release/package.json"),
);
const pluginLoaderRequire = createRequire(
  join(
    dirname(semanticReleaseRequire.resolve("@semantic-release/core")),
    "lib",
    "plugins",
    "utils.js",
  ),
);

async function loadPlugin(name) {
  let path;
  try {
    path = pluginLoaderRequire.resolve(name);
  } catch {
    path = projectRequire.resolve(name);
  }
  const { version } = JSON.parse(
    await readFile(join(dirname(path), "package.json"), "utf8"),
  );
  console.log(`    ${name} ${version} from ${path.replace(process.cwd() + "/", "")}`);
  return import(pathToFileURL(path).href);
}

// One commit per release type the analyzer must distinguish, subjects chosen
// so the rendered notes can be asserted on. The breaking change uses the
// footer form: the angular preset does not read the "type!:" marker.
const COMMITS = [
  {
    hash: "1111111111111111111111111111111111111111",
    message: "fix(proxy): close the upstream connection on timeout",
  },
  {
    hash: "2222222222222222222222222222222222222222",
    message: "feat(interceptor): mask bearer tokens in request bodies",
  },
  {
    hash: "3333333333333333333333333333333333333333",
    message:
      "feat(config): rename the storage block\n\nBREAKING CHANGE: storage moved to secretStore",
  },
  {
    hash: "4444444444444444444444444444444444444444",
    message: "chore(deps): update dependency example to v2",
  },
];

const logger = {
  log: () => {},
  error: () => {},
  success: () => {},
  warn: () => {},
};

// Take the plugin configs from .releaserc.json itself so this check cannot
// drift from what the release job actually loads.
function pluginConfigFrom(releaserc, pluginName) {
  for (const entry of releaserc.plugins) {
    if (entry === pluginName) return {};
    if (Array.isArray(entry) && entry[0] === pluginName) return entry[1] ?? {};
  }
  return fail(`${pluginName} is not configured in .releaserc.json`);
}

const releaserc = JSON.parse(await readFile(RELEASERC_URL, "utf8"));

const context = {
  commits: COMMITS,
  logger,
  cwd: process.cwd(),
  env: process.env,
  options: {
    repositoryUrl: "https://github.com/guided-traffic/llm-secret-interceptor.git",
  },
  lastRelease: { gitTag: "v1.0.0", gitHead: COMMITS[0].hash, version: "1.0.0" },
  nextRelease: { gitTag: "v2.0.0", gitHead: COMMITS[3].hash, version: "2.0.0" },
};

// Step 1: the analyzer must load the preset and classify the commit set.
const { analyzeCommits } = await loadPlugin("@semantic-release/commit-analyzer");
const analyzerConfig = pluginConfigFrom(
  releaserc,
  "@semantic-release/commit-analyzer",
);

let releaseType;
try {
  releaseType = await analyzeCommits(analyzerConfig, context);
} catch (error) {
  fail("analyzeCommits threw - the commit-analyzer/preset pair is broken", error);
}
if (releaseType !== "major") {
  fail(
    `analyzeCommits returned "${releaseType}" for a commit set containing a BREAKING CHANGE - expected "major"`,
  );
}

// Step 2: the notes generator must render the notes with the writer it ships.
// A preset whose handlebars template calls a helper the installed
// conventional-changelog-writer does not register throws "Missing helper" here.
const { generateNotes } = await loadPlugin(
  "@semantic-release/release-notes-generator",
);
const notesConfig = pluginConfigFrom(
  releaserc,
  "@semantic-release/release-notes-generator",
);

let notes;
try {
  notes = await generateNotes(notesConfig, context);
} catch (error) {
  fail(
    "generateNotes threw - the release-notes-generator/preset/writer set is broken",
    error,
  );
}

// A render that silently drops sections is as broken as one that throws:
// assert the angular preset's sections and the commit subjects actually appear.
const mustContain = [
  "Features",
  "Bug Fixes",
  "BREAKING CHANGES",
  "close the upstream connection on timeout",
  "mask bearer tokens in request bodies",
  "rename the storage block",
  "storage moved to secretStore",
];
for (const needle of mustContain) {
  if (!notes.includes(needle)) {
    fail(
      `rendered release notes are missing "${needle}" - the writer/preset pair renders incomplete notes\n--- rendered notes ---\n${notes}`,
    );
  }
}

// Step 3: @semantic-release/changelog must accept its .releaserc.json config
// and write the rendered notes into the changelog file. It runs in a scratch
// directory so the repository's CHANGELOG.md is never touched.
const changelog = await loadPlugin("@semantic-release/changelog");
const changelogConfig = pluginConfigFrom(
  releaserc,
  "@semantic-release/changelog",
);
const changelogFile = changelogConfig.changelogFile ?? "CHANGELOG.md";
const scratch = await mkdtemp(join(tmpdir(), "verify-release-tooling-"));
try {
  const changelogContext = {
    ...context,
    cwd: scratch,
    nextRelease: { ...context.nextRelease, notes },
  };
  await changelog.verifyConditions(changelogConfig, changelogContext);
  await changelog.prepare(changelogConfig, changelogContext);
  const written = await readFile(join(scratch, changelogFile), "utf8");
  if (!written.includes("mask bearer tokens in request bodies")) {
    fail(
      `@semantic-release/changelog wrote ${changelogFile} without the release notes\n--- ${changelogFile} ---\n${written}`,
    );
  }
} catch (error) {
  fail("@semantic-release/changelog failed to write the changelog", error);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

console.log("OK: release tooling renders release notes and the changelog");
console.log(`    analyzeCommits -> ${releaseType}`);
console.log(`    generateNotes  -> ${notes.length} chars, all sections present`);
console.log(`    changelog      -> ${changelogFile} written with the notes`);
