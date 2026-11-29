import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const [
  packageSource,
  rootModuleSource,
  takoformModuleSource,
  releaseLockSource,
  mcpSource,
  sheetMcpSource,
] = await Promise.all([
  readFile(new URL("../../package.json", import.meta.url), "utf8"),
  readFile(new URL("../../main.tf", import.meta.url), "utf8"),
  readFile(new URL("../../deploy/takoform/main.tf", import.meta.url), "utf8"),
  readFile(new URL("../../release.lock.json", import.meta.url), "utf8"),
  readFile(new URL("../mcp.ts", import.meta.url), "utf8"),
  readFile(new URL("../sheet/src/mcp.ts", import.meta.url), "utf8"),
]);

const packageVersion = (JSON.parse(packageSource) as { version: string })
  .version;
const expectedReleaseTag = `v${packageVersion}`;
const releaseLock = JSON.parse(releaseLockSource) as ReleaseLock;

function moduleStringDefault(source: string, name: string): string {
  const block = source.match(
    new RegExp(`^variable\\s+"${name}"\\s*\\{([\\s\\S]*?)^\\}`, "mu"),
  )?.[1];
  const value = block?.match(/^[ \t]*default[ \t]*=[ \t]*"([^"\r\n]*)"[ \t]*$/mu)?.[1];
  if (value === undefined) throw new Error(`${name} must declare a literal string default`);
  return value;
}

describe("release version", () => {
  test("keeps both MCP servers aligned with the package version", () => {
    expect(mcpSource).toContain(`version: "${packageVersion}"`);
    expect(sheetMcpSource).toContain(`version: "${packageVersion}"`);
  });

  // A new source version can build before its published artifact is adopted.
  // Validate the existing pins selected by the modules independently.
  test.each([
    { module: "Root OpenTofu", source: rootModuleSource, explicitArtifact: false },
    { module: "Legacy Takoform", source: takoformModuleSource, explicitArtifact: true },
  ])("$module defaults select a complete release pin", ({ source, explicitArtifact }) => {
    expect(releaseLock.kind).toBe("takos.release-artifact-lock@v1");
    expect(releaseLock.app).toBe("takos-office");
    const releaseTag = moduleStringDefault(source, "worker_release_tag");
    expect(releaseTag).toMatch(/^v[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/u);
    const releaseUrl = `https://github.com/tako0614/takos-office/releases/download/${releaseTag}`;
    const release = releaseLock.releases[releaseTag];
    expect(release, `missing release pin for ${releaseTag}`).toBeDefined();
    expect(release.commit).toMatch(/^[a-f0-9]{40}$/u);
    expect(release.artifact.filename).toBe("worker.js");
    expect(release.artifact.url).toBe(`${releaseUrl}/worker.js`);
    expect(release.artifact.sha256).toMatch(/^sha256:[a-f0-9]{64}$/u);
    expect(release.manifest.url).toBe(`${releaseUrl}/takosumi-artifact.json`);
    expect(release.manifest.sha256).toMatch(/^sha256:[a-f0-9]{64}$/u);
    const artifactUrl = moduleStringDefault(source, "worker_bundle_url");
    const artifactSha256 = moduleStringDefault(source, "worker_bundle_sha256");
    if (explicitArtifact) {
      expect(artifactUrl).toBe(release.artifact.url);
      expect(artifactSha256).toBe(release.artifact.sha256);
    } else {
      expect(artifactUrl).toBe("");
      if (artifactSha256 !== "") {
        expect(artifactSha256.replace(/^sha256:/u, "")).toBe(
          release.artifact.sha256.slice("sha256:".length),
        );
      }
    }
  });

  test("matches the Git tag when the release workflow runs", () => {
    const gitRef = process.env.GITHUB_REF_NAME;
    if (!gitRef?.startsWith("v")) return;

    expect(gitRef).toBe(expectedReleaseTag);
  });
});

interface ReleaseLock {
  kind: string;
  app: string;
  releases: Record<string, ReleasePin>;
}

interface ReleasePin {
  commit: string;
  artifact: {
    filename: string;
    url: string;
    sha256: string;
  };
  manifest: {
    url: string;
    sha256: string;
  };
}
