import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repository = "takos-inc/takos-office";
const ghRepo = `github.com/${repository}`;
const repositoryUrl = `https://${ghRepo}`;
const apiPath = `repos/${repository}`;
const apiUrl = `https://api.github.com/${apiPath}`;
const workflow = ".github/workflows/worker-release-artifact.yml";
const artifactName = "takos-office-takosumi-worker-artifact";
const surface = "takos-office-worker-release";
const root = fileURLToPath(new URL("../", import.meta.url));
const prefixedDigest = /^sha256:[0-9a-f]{64}$/u;
const gitOid = /^[0-9a-f]{40}$/u;
const releaseTag = /^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/u;
const assetNames = ["worker.js", "worker.js.sha256", "takosumi-artifact.json"];
const limits = [20 * 1024 * 1024, 256, 64 * 1024];
const resultKind = "takos-office.worker-release-publication@v1";

class PublicationError extends Error {}

const contract = {
  kind: "takos.deploy-contract@v2",
  surfaces: [{
    surface,
    target: `github-release:${repository}`,
    triggers: ["published-identity"],
    obligations: {
      provenance: "Clean exact tagged checkout and one successful official tag push workflow with the exact Worker artifact.",
      "post-conditions": "Re-read the same annotated tag and anonymous GitHub release and check the three public asset byte digests.",
      reversal: "Retain the published identity. Publish corrections under a new tag and adopt a new consumer pin.",
      "failure-handling": "Refuse before create on failed preflight. After create begins, require authoritative readback on error before any further action.",
      "no-overwrite": "Refuse existing public or draft releases. Create once with --verify-tag and no asset overwrite.",
    },
    requiresTools: ["git", "gh"],
  }],
};

function select(args) {
  if (args[0] !== surface || args[1] !== "apply" || args.length !== 8) {
    throw new PublicationError(`Expected ${surface} apply --environment production --tag <tag> --run <run-id>`);
  }
  const options = new Map();
  for (let i = 2; i < args.length; i += 2) {
    const key = args[i];
    if (!["--environment", "--tag", "--run"].includes(key) || options.has(key)) {
      throw new PublicationError("Unexpected or duplicate release option");
    }
    options.set(key, args[i + 1]);
  }
  const tag = options.get("--tag");
  const run = options.get("--run");
  if (options.get("--environment") !== "production") throw new PublicationError("Explicit production environment is required");
  if (!releaseTag.test(tag ?? "") || !/^[1-9][0-9]*$/u.test(run ?? "") || !positiveId(Number(run))) {
    throw new PublicationError("An exact SemVer-like tag and official workflow run ID are required");
  }
  return { tag, run, prerelease: tag.split("+", 1)[0].includes("-") };
}

function commandEnvironment() {
  const env = {};
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "TMPDIR"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" };
}

const exec = promisify(execFile);
async function runCommand(program, args) {
  try {
    const { stdout } = await exec(program, args, {
      cwd: root, env: commandEnvironment(), encoding: "utf8", timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout };
  } catch (error) {
    return { code: typeof error.code === "number" ? error.code : 1, stdout: error.stdout ?? "" };
  }
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseJson(text, context) {
  try { return JSON.parse(text); }
  catch { throw new PublicationError(`Invalid JSON from ${context}`); }
}

async function readArtifact(directory, tag, commit, run) {
  const names = await readdir(directory);
  if (names.length !== assetNames.length || assetNames.some(name => !names.includes(name))) {
    throw new PublicationError("The official artifact must contain exactly the three release files");
  }
  const files = [];
  for (const [index, name] of assetNames.entries()) {
    const path = join(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size < 1 || stat.size > limits[index]) {
      throw new PublicationError(`Invalid artifact file ${name}`);
    }
    const content = await readFile(path);
    if (content.byteLength !== stat.size) throw new PublicationError(`Artifact file changed while reading ${name}`);
    files.push({
      name, path, bytes: content.byteLength, sha256: digest(content),
      url: `${repositoryUrl}/releases/download/${tag}/${name}`,
      ...(index === 0 ? {} : { text: content.toString("utf8") }),
    });
  }
  const [worker, checksum, manifestFile] = files;
  if (checksum.text !== `${worker.sha256}  worker.js\n`) throw new PublicationError("Worker checksum differs from the downloaded bytes");
  const manifest = parseJson(manifestFile.text, "the Worker artifact manifest");
  if (!record(manifest) || Object.keys(manifest).length !== 8 ||
      manifest.kind !== "takosumi.worker-artifact@v1" || manifest.app !== "takos-office" ||
      manifest.commit !== commit || manifest.ref !== tag || manifest.releaseTag !== tag ||
      manifest.workflowRun !== `${repositoryUrl}/actions/runs/${run}` || manifest.manifestUrl !== manifestFile.url ||
      !record(manifest.artifact) || Object.keys(manifest.artifact).length !== 5 ||
      manifest.artifact.filename !== worker.name || manifest.artifact.url !== worker.url ||
      manifest.artifact.sha256 !== worker.sha256 || manifest.artifact.sha256Prefixed !== `sha256:${worker.sha256}` ||
      manifest.artifact.contentType !== "application/javascript") {
    throw new PublicationError("Worker artifact manifest does not identify the exact tag, source, workflow and files");
  }
  return files;
}

function publicGet(fetcher, url, redirect) {
  return fetcher(url, {
    cache: "no-store", credentials: "omit", redirect,
    headers: { "user-agent": "Takos-Office-Worker-Release" },
    signal: AbortSignal.timeout(120_000),
  });
}

async function assertPublicAsset(fetcher, expected) {
  const response = await publicGet(fetcher, expected.url, "follow");
  if (!response.ok || !response.body) throw new PublicationError(`Public asset unavailable ${expected.name} (HTTP ${response.status})`);
  let bytes = 0;
  const hash = createHash("sha256");
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > expected.bytes) throw new PublicationError(`Public asset size mismatch ${expected.name}`);
    hash.update(chunk);
  }
  if (bytes !== expected.bytes || hash.digest("hex") !== expected.sha256) {
    throw new PublicationError(`Public asset digest mismatch ${expected.name}`);
  }
}

export async function runOfficeWorkerRelease(args, runtime = {}) {
  const command = runtime.run ?? runCommand;
  const fetcher = runtime.fetch ?? fetch;
  const output = runtime.stdout ?? (line => console.log(line));
  if (args.length === 1 && args[0] === "--contract") {
    output(JSON.stringify(contract));
    return 0;
  }
  let stage = "preflight";
  let started = false;
  let selected;
  let commit;
  let selectedTagObject;
  let directory;
  try {
    selected = select(args);
    const { tag, run, prerelease } = selected;
    const ref = `refs/tags/${tag}`;
    const endpoint = `/releases/tags/${encodeURIComponent(tag)}`;
    const checked = async (program, argv) => {
      const result = await command(program, argv);
      if (result.code !== 0) throw new PublicationError(`${program} ${argv[0]} failed (exit ${result.code})`);
      return result.stdout;
    };
    const git = (...argv) => checked("git", argv);
    const ghApiArgs = path => [
      "api", "--hostname", "github.com", "--method", "GET",
      "-H", "Accept: application/vnd.github+json", "-H", "X-GitHub-Api-Version: 2026-03-10", `${apiPath}${path}`,
    ];
    const api = async (path, allowMissing = false) => {
      const result = await command("gh", [...ghApiArgs(path), "--include"]);
      const boundary = /\r?\n\r?\n/u.exec(result.stdout);
      const status = /^HTTP\/[^\s]+\s+(\d{3})(?:\s|$)/u.exec(result.stdout)?.[1];
      const body = boundary && parseJson(result.stdout.slice(boundary.index + boundary[0].length), path);
      if (allowMissing && status === "404" && record(body) && body.message === "Not Found") return undefined;
      if (result.code !== 0 || status !== "200" || !record(body)) {
        throw new PublicationError(`GitHub read failed for ${path} (HTTP ${status ?? "unknown"})`);
      }
      return body;
    };
    const origin = (await git("remote", "get-url", "--all", "origin")).trim().replace(/\.git$/u, "");
    if (![repositoryUrl, `git@github.com:${repository}`, `ssh://git@${ghRepo}`].includes(origin)) {
      throw new PublicationError("Git origin must be the owning GitHub repository");
    }
    const assertClean = async () => {
      if ((await git("status", "--porcelain=v1", "--untracked-files=all")).trim() !== "") {
        throw new PublicationError("The release checkout must be clean");
      }
      const current = (await git("rev-parse", "--verify", "HEAD")).trim();
      if (!gitOid.test(current) || (commit !== undefined && current !== commit)) throw new PublicationError("Selected source HEAD changed or is invalid");
      return current;
    };
    commit = await assertClean();
    const packageJson = parseJson(await git("show", `${commit}:package.json`), "selected package.json");
    if (packageJson?.name !== "takos-office" || packageJson.version !== tag.slice(1)) {
      throw new PublicationError("The selected tag must match the Office package version at HEAD");
    }
    const tagObject = (await git("rev-parse", "--verify", ref)).trim();
    if (!gitOid.test(tagObject) || (await git("rev-parse", "--verify", `${ref}^{commit}`)).trim() !== commit) {
      throw new PublicationError("The local release tag must peel to the selected commit");
    }
    const tagHeader = (await git("cat-file", "tag", tagObject)).split("\n\n", 1)[0].split("\n");
    if (tagHeader.length !== 4 || tagHeader[0] !== `object ${commit}` || tagHeader[1] !== "type commit" ||
        tagHeader[2] !== `tag ${tag}` || !tagHeader[3].startsWith("tagger ")) {
      throw new PublicationError("An annotated tag with the exact internal name and commit is required");
    }
    selectedTagObject = tagObject;
    const repo = await api("");
    if (repo.full_name !== repository || repo.private !== false || repo.default_branch !== "main" ||
        !positiveId(repo.id) || repo.permissions?.push !== true) {
      throw new PublicationError("GitHub push access to the owning public repository with default branch main is required");
    }
    const lineage = await api(`/compare/${commit}...main?per_page=1`);
    if (!["identical", "ahead"].includes(lineage.status) || lineage.base_commit?.sha !== commit ||
        lineage.merge_base_commit?.sha !== commit) {
      throw new PublicationError("The selected commit is not on the owning repository's main history");
    }
    const assertTag = async () => {
      const localTag = (await git("rev-parse", "--verify", ref)).trim();
      const remoteTag = await api(`/git/ref/tags/${encodeURIComponent(tag)}`);
      if (localTag !== tagObject || remoteTag.ref !== ref || remoteTag.object?.type !== "tag" ||
          remoteTag.object.sha !== tagObject) throw new PublicationError("The selected local or remote annotated tag changed");
    };
    const assertAbsent = async () => {
      if (await api(endpoint, true)) throw new PublicationError("Release already exists for the selected tag");
      const pages = parseJson(await checked("gh", [
        ...ghApiArgs("/releases?per_page=100"), "--paginate", "--slurp",
      ]), "the release list");
      if (!Array.isArray(pages) || pages.length === 0 || pages.some(page => !Array.isArray(page) ||
          page.some(release => !record(release) || typeof release.tag_name !== "string" || typeof release.draft !== "boolean"))) {
        throw new PublicationError("GitHub release and draft list is incomplete");
      }
      if (pages.some(page => page.some(release => release.tag_name === tag))) {
        throw new PublicationError("A release or draft already exists for the selected tag");
      }
    };
    const selectOfficialArtifact = async () => {
      const build = await api(`/actions/runs/${run}`);
      if (build.id !== Number(run) || build.event !== "push" || build.path !== workflow ||
          build.head_branch !== tag || build.head_sha !== commit ||
          build.status !== "completed" || build.conclusion !== "success" ||
          build.repository?.full_name !== repository || build.repository.id !== repo.id ||
          build.head_repository?.full_name !== repository || build.head_repository.id !== repo.id) {
        throw new PublicationError("The selected run is not a successful official tag build");
      }
      const artifacts = await api(`/actions/runs/${run}/artifacts?name=${artifactName}`);
      const file = Array.isArray(artifacts.artifacts) && artifacts.artifacts[0];
      const owner = file?.workflow_run;
      if (artifacts.total_count !== 1 || artifacts.artifacts?.length !== 1 ||
          !record(file) || file.name !== artifactName || file.expired !== false || !positiveId(file.id) ||
          !record(owner) || owner.id !== Number(run) || owner.head_branch !== tag || owner.head_sha !== commit ||
          owner.repository_id !== repo.id || owner.head_repository_id !== repo.id ||
          (file.digest !== undefined && (typeof file.digest !== "string" || !prefixedDigest.test(file.digest)))) {
        throw new PublicationError("A unique, unexpired artifact belonging to the selected official tag run is required");
      }
      return { id: file.id, digest: file.digest };
    };

    await assertTag();
    await assertAbsent();
    stage = "artifact-read";
    const artifact = await selectOfficialArtifact();
    directory = await mkdtemp(join(tmpdir(), "takos-office-worker-release-"));
    await checked("gh", ["run", "download", run, "--repo", ghRepo, "--name", artifactName, "--dir", directory]);
    const files = await readArtifact(directory, tag, commit, run);
    const currentArtifact = await selectOfficialArtifact();
    if (currentArtifact.id !== artifact.id || currentArtifact.digest !== artifact.digest) {
      throw new PublicationError("The official artifact changed during preflight");
    }
    stage = "pre-create";
    await assertAbsent();
    await assertClean();
    await assertTag();
    stage = "release-create";
    started = true;
    const title = `Takos Office ${tag}`;
    await checked("gh", [
      "release", "create", tag, "--repo", ghRepo, "--verify-tag", "--target", commit,
      "--title", title, "--notes", `Takosumi/OpenTofu Worker artifact for ${commit}.`,
      ...(prerelease ? ["--prerelease"] : []), ...files.map(file => file.path),
    ]);

    stage = "release-readback";
    await assertTag();
    const response = await publicGet(fetcher, `${apiUrl}${endpoint}`, "error");
    if (!response.ok) throw new PublicationError(`Public release metadata unavailable (HTTP ${response.status})`);
    const published = await response.json();
    const releaseUrl = `${repositoryUrl}/releases/tag/${tag}`;
    if (!record(published) || !positiveId(published.id) || published.tag_name !== tag || published.name !== title ||
        published.html_url !== releaseUrl || published.draft !== false || published.prerelease !== prerelease ||
        !Array.isArray(published.assets) || published.assets.length !== assetNames.length) {
      throw new PublicationError("Public release metadata differs from the selected tag and release");
    }
    for (const file of files) {
      const asset = published.assets.find(value => value?.name === file.name);
      if (!asset || asset.state !== "uploaded" || asset.size !== file.bytes || asset.browser_download_url !== file.url ||
          (asset.digest != null && asset.digest !== `sha256:${file.sha256}`)) {
        throw new PublicationError(`Public release asset metadata mismatch ${file.name}`);
      }
      await assertPublicAsset(fetcher, file);
    }
    // The selected tag must still identify the source after the public downloads.
    await assertTag();
    output(JSON.stringify({
      kind: resultKind, status: "published", environment: "production", repository, tag, tagObject, commit, run,
      releaseId: published.id, releaseUrl,
      assets: files.map(({ name, url, bytes, sha256 }) => ({ name, url, bytes, sha256 })),
    }));
    return 0;
  } catch (error) {
    output(JSON.stringify({
      kind: resultKind, status: started ? "indeterminate" : "refused", stage, repository,
      ...(selected ? { environment: "production", tag: selected.tag, run: selected.run } : {}),
      ...(commit ? { commit } : {}),
      ...(selectedTagObject ? { tagObject: selectedTagObject } : {}),
      error: error instanceof PublicationError ? error.message : "Unexpected local or GitHub release operation failure",
      ...(started ? { next: "Read back the exact tag and any public or draft release and assets before taking further publication action." } : {}),
    }));
    return 1;
  } finally {
    if (directory !== undefined) {
      // The private staging directory belongs to this invocation.
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }
}

if (import.meta.main) process.exitCode = await runOfficeWorkerRelease(process.argv.slice(2));
