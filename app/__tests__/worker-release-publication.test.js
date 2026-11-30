import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runOfficeWorkerRelease } from "../../scripts/deploy.mjs";

const repo = "takos-inc/takos-office";
const baseUrl = `https://github.com/${repo}`;
const tag = "v0.3.2";
const commit = "a".repeat(40);
const tagObject = "b".repeat(40);
const run = "123456";
const tagRef = `refs/tags/${tag}`;
const artifactName = "takos-office-takosumi-worker-artifact";
const releaseEndpoint = `/releases/tags/${tag}`;
const args = [
  "takos-office-worker-release", "apply", "--environment", "production", "--tag", tag, "--run", run,
];

function digest(content) {
  return createHash("sha256").update(content).digest("hex");
}

function fixture(mode) {
  const events = [];
  const output = [];
  const assets = {};
  const assetUrl = name => `${baseUrl}/releases/download/${tag}/${name}`;
  const worker = "export default { fetch() { return new Response('fixture'); } };\n";
  const workerDigest = digest(worker);
  assets["worker.js"] = worker;
  assets["worker.js.sha256"] = `${mode === "bad-checksum" ? "0".repeat(64) : workerDigest}  worker.js\n`;
  assets["takosumi-artifact.json"] = JSON.stringify({
    kind: "takosumi.worker-artifact@v1",
    app: "takos-office",
    commit: mode === "wrong-manifest" ? "c".repeat(40) : commit,
    ref: tag,
    workflowRun: `${baseUrl}/actions/runs/${run}`,
    releaseTag: tag,
    artifact: {
      filename: "worker.js",
      url: assetUrl("worker.js"),
      sha256: workerDigest,
      sha256Prefixed: `sha256:${workerDigest}`,
      contentType: "application/javascript",
    },
    manifestUrl: assetUrl("takosumi-artifact.json"),
  });
  let tagReads = 0;
  let tagChangedDuringAssets = false;
  let releaseLists = 0;
  let directory;
  const successful = stdout => ({ code: 0, stdout });
  const http = (status, value) => ({
    code: status === 200 ? 0 : 1,
    stdout: `HTTP/2.0 ${status} fixture\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(value)}`,
  });
  const runtime = {
    stdout: line => output.push(JSON.parse(line)),
    async run(program, argv) {
      if (program === "git") {
        events.push(`git:${argv[0]}`);
        if (argv[0] === "remote") {
          if (mode === "foreign-origin") return successful("https://example.test/other.git");
          if (mode === "old-origin") return successful("https://github.com/tako0614/takos-office.git");
          return successful(`${baseUrl}.git\n`);
        }
        if (argv[0] === "status") return successful(mode === "dirty" ? "?? local-only\n" : "");
        if (argv[0] === "show") return successful(JSON.stringify({ name: "takos-office", version: mode === "wrong-version" ? "0.3.1" : "0.3.2" }));
        if (argv[0] === "rev-parse") return successful(`${argv[2] === tagRef ? tagObject : commit}\n`);
        if (argv[0] === "cat-file") {
          const internalTag = mode === "wrong-tag-name" ? "v0.3.3" : tag;
          return successful(`object ${commit}\ntype commit\ntag ${internalTag}\ntagger Synthetic Fixture\n\nmessage\n`);
        }
      }
      expect(program).toBe("gh");
      if (argv[0] === "api") {
        expect(argv).toContain("github.com");
        expect(argv).toContain("GET");
        const path = argv.find(value => value.startsWith(`repos/${repo}`))?.slice(`repos/${repo}`.length);
        events.push(`api:${path}`);
        if (path === "") {
          return http(200, {
            id: 11, private: false, full_name: repo, default_branch: "main",
            permissions: { push: mode !== "cannot-read-drafts" },
          });
        }
        if (path === `/compare/${commit}...main?per_page=1`) {
          return http(200, {
            status: mode === "off-main" ? "diverged" : "ahead",
            base_commit: { sha: commit },
            merge_base_commit: { sha: mode === "off-main" ? "c".repeat(40) : commit },
          });
        }
        if (path === `/git/ref/tags/${tag}`) {
          tagReads++;
          const changed = mode === "tag-changed-before" && tagReads === 2 ||
            mode === "tag-changed-after" && tagReads === 3 || tagChangedDuringAssets;
          return http(200, { ref: tagRef, object: {
            type: mode === "lightweight-tag" ? "commit" : "tag",
            sha: changed ? "c".repeat(40) : tagObject,
          } });
        }
        if (path === releaseEndpoint) {
          if (mode === "existing-release") return http(200, { tag_name: tag, draft: false });
          if (mode === "inaccessible-release") return http(403, { message: "Forbidden" });
          return http(404, { message: "Not Found" });
        }
        if (path === "/releases?per_page=100") {
          expect(argv).toContain("--paginate");
          expect(argv).toContain("--slurp");
          releaseLists++;
          const existingDraft = mode === "existing-draft" || mode === "draft-appeared" && releaseLists === 2;
          return successful(JSON.stringify([
            [{ tag_name: "v0.3.1", draft: false }],
            ...(existingDraft ? [[{ tag_name: tag, draft: true }]] : []),
          ]));
        }
        if (path === `/actions/runs/${run}`) {
          return http(200, {
            id: Number(run), head_sha: commit, head_branch: tag,
            event: mode === "wrong-workflow" ? "workflow_dispatch" : "push",
            path: ".github/workflows/worker-release-artifact.yml",
            status: "completed", conclusion: "success",
            repository: { id: 11, full_name: repo }, head_repository: { id: 11, full_name: repo },
          });
        }
        if (path === `/actions/runs/${run}/artifacts?name=${artifactName}`) {
          const artifact = {
            id: 28, expired: false, name: artifactName, digest: `sha256:${"a".repeat(64)}`,
            workflow_run: { id: Number(run), head_sha: commit, head_branch: tag, repository_id: 11, head_repository_id: 11 },
          };
          if (mode === "duplicate-artifact") return http(200, { total_count: 2, artifacts: [artifact, { ...artifact, id: 29 }] });
          return http(200, { total_count: 1, artifacts: [artifact] });
        }
      }
      if (argv[0] === "run" && argv[1] === "download") {
        events.push("download");
        expect(argv.slice(2, -1)).toEqual([run, "--repo", `github.com/${repo}`, "--name", artifactName, "--dir"]);
        directory = argv.at(-1);
        expect((await stat(directory)).mode & 0o077).toBe(0);
        await Promise.all(Object.entries(assets).map(([name, content]) => writeFile(join(directory, name), content)));
        return successful("");
      }
      if (argv[0] === "release" && argv[1] === "create") {
        events.push("create");
        expect(argv.slice(2, 12)).toEqual([
          tag, "--repo", `github.com/${repo}`, "--verify-tag", "--target", commit,
          "--title", `Takos Office ${tag}`, "--notes", `Takosumi/OpenTofu Worker artifact for ${commit}.`,
        ]);
        const files = argv.slice(12);
        expect(files.map(file => basename(file))).toEqual(Object.keys(assets));
        for (const file of files) {
          expect(dirname(file)).toBe(directory);
          expect(await readFile(file, "utf8")).toBe(assets[basename(file)]);
        }
        return mode === "create-failed" ? { code: 1, stdout: "synthetic-unprinted-diagnostic" } : successful("ignored provider URL");
      }
      throw new Error(`Unexpected fake ${program} ${argv[0]}`);
    },
    async fetch(url, init) {
      expect(init.credentials).toBe("omit");
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      events.push(`public:${url}`);
      if (mode === "public-transport-failed") throw new Error("synthetic-unprinted-diagnostic");
      if (url === `https://api.github.com/repos/${repo}${releaseEndpoint}`) {
        expect(init.redirect).toBe("error");
        return Response.json({
          id: 31, tag_name: tag, name: `Takos Office ${tag}`, draft: false, prerelease: false,
          target_commitish: "main",
          html_url: `${baseUrl}/releases/tag/${tag}`,
          assets: Object.entries(assets).map(([name, content]) => ({
            name, size: Buffer.byteLength(content), state: "uploaded", digest: `sha256:${digest(content)}`,
            browser_download_url: assetUrl(name),
          })),
        });
      }
      const name = Object.keys(assets).find(key => url === assetUrl(key));
      expect(name).toBeDefined();
      expect(init.redirect).toBe("follow");
      const content = assets[name];
      if (mode === "tag-changed-during-assets" && name === "takosumi-artifact.json") {
        return new Response(new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode(content)); },
          pull(controller) {
            tagChangedDuringAssets = true;
            controller.close();
          },
        }));
      }
      return new Response(mode === "bad-public-bytes" && name === "worker.js" ? `!${content.slice(1)}` : content);
    },
  };
  return { runtime, events, output, get directory() { return directory; } };
}

test("the Office release contract performs no git, filesystem staging or GitHub operations", async () => {
  const f = fixture();
  expect(await runOfficeWorkerRelease(["--contract"], f.runtime)).toBe(0);
  expect(f.events).toEqual([]);
  expect(f.directory).toBeUndefined();
  expect(f.output[0]).toMatchObject({
    kind: "takos.deploy-contract@v2",
    surfaces: [{ surface: args[0], target: `github-release:${repo}`, triggers: ["published-identity"] }],
  });
});

test("publishes the exact tag and official Worker once, then checks the three anonymous assets", async () => {
  const f = fixture();
  expect(await runOfficeWorkerRelease(args, f.runtime)).toBe(0);
  expect(f.events.filter(value => value === "create")).toHaveLength(1);
  expect(f.events.filter(value => value === "download")).toHaveLength(1);
  expect(f.events.filter(value => value === `api:/compare/${commit}...main?per_page=1`)).toHaveLength(1);
  expect(f.events.filter(value => value.startsWith("public:"))).toHaveLength(4);
  const create = f.events.indexOf("create");
  expect(f.events[create - 1]).toBe(`api:/git/ref/tags/${tag}`);
  expect(f.events[create + 2]).toBe(`api:/git/ref/tags/${tag}`);
  expect(f.events.at(-1)).toBe(`api:/git/ref/tags/${tag}`);
  expect(f.output[0]).toMatchObject({ status: "published", tag, commit, tagObject, run, releaseId: 31 });
  expect(f.output[0].assets.map(file => file.name)).toEqual(["worker.js", "worker.js.sha256", "takosumi-artifact.json"]);
  expect(existsSync(f.directory)).toBe(false);
});

test("refuses the previous GitHub origin before any GitHub operation", async () => {
  const f = fixture("old-origin");
  expect(await runOfficeWorkerRelease(args, f.runtime)).toBe(1);
  expect(f.events).toEqual(["git:remote"]);
});

test.each([
  "dirty", "foreign-origin", "wrong-version", "wrong-tag-name", "lightweight-tag",
  "wrong-workflow", "duplicate-artifact", "wrong-manifest", "bad-checksum", "cannot-read-drafts", "off-main",
  "existing-release", "existing-draft", "inaccessible-release", "draft-appeared", "tag-changed-before",
])("refuses %s before publication", async (mode) => {
  const f = fixture(mode);
  expect(await runOfficeWorkerRelease(args, f.runtime)).toBe(1);
  expect(f.output[0].status).toBe("refused");
  expect(f.events).not.toContain("create");
  expect(f.events.some(value => value.startsWith("public:"))).toBe(false);
});

test.each(["create-failed", "tag-changed-after", "tag-changed-during-assets", "bad-public-bytes", "public-transport-failed"])(
  "%s after creation starts is indeterminate and never retries",
  async mode => {
    const f = fixture(mode);
    expect(await runOfficeWorkerRelease(args, f.runtime)).toBe(1);
    expect(f.events.filter(value => value === "create")).toHaveLength(1);
    expect(f.output[0]).toMatchObject({
      status: "indeterminate",
      stage: mode === "create-failed" ? "release-create" : "release-readback",
    });
    expect(f.output[0].next).toContain("Read back the exact");
    expect(JSON.stringify(f.output)).not.toContain("synthetic-unprinted-diagnostic");
    if (mode === "tag-changed-during-assets") {
      expect(f.events.filter(value => value.startsWith("public:"))).toHaveLength(4);
      expect(f.events.at(-1)).toBe(`api:/git/ref/tags/${tag}`);
      expect(f.output[0].error).toContain("annotated tag changed");
    }
    expect(existsSync(f.directory)).toBe(false);
  },
);
