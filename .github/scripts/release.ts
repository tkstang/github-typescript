import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function git(args: string[]): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function releasePlan(tag: string, packageVersion: string) {
  const match = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(tag);
  if (!match || match[4]?.split('.').some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) {
    throw new Error('Release tag must be vX.Y.Z or vX.Y.Z-prerelease with valid SemVer identifiers');
  }
  if (tag.slice(1) !== packageVersion) {
    throw new Error('Release tag must match package.json version');
  }
  return { tag, major: `v${match[1]}`, prerelease: match[4] !== undefined };
}

function validate(tag: string, expectedSha: string) {
  if (!/^[0-9a-f]{40}$/i.test(expectedSha)) throw new Error('Expected revision must be a full Git SHA');
  const commit = git(['rev-parse', '--verify', `${expectedSha}^{commit}`]);
  if (git(['rev-parse', '--verify', 'HEAD^{commit}']) !== commit) {
    throw new Error('Checkout does not match the checked release revision');
  }
  const manifest: { version: string } = JSON.parse(git(['show', `${commit}:package.json`]));
  const plan = releasePlan(tag, manifest.version);
  if (git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]) !== commit) {
    throw new Error('Local release tag does not match the checked release revision');
  }
  // Read the candidate, floating major and matching release tags in one advertisement.
  const majorRef = `refs/tags/${plan.major}`;
  const remoteTags = git([
    'ls-remote', '--exit-code', '--tags', 'origin', majorRef, `${majorRef}^{}`, `${majorRef}.*`,
  ]);
  const refs = new Map(remoteTags.split('\n').map((line) => {
    const [sha, ref] = line.split('\t');
    return [ref, sha] as const;
  }));
  if (tagTarget(refs, tag) !== commit) {
    throw new Error('Remote release tag does not match the checked release revision');
  }
  return { plan: { ...plan, commit }, refs };
}

function tagTarget(refs: Map<string, string>, tag: string) {
  return refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`);
}

function currentRelease(major: string, commit: string, refs: Map<string, string>) {
  let manifest: string;
  try {
    manifest = git(['show', `${commit}^{commit}:package.json`]);
  } catch {
    throw new Error(`Cannot read package.json for current ${major} at ${commit}. Retry from a fresh full checkout.`);
  }
  let current: ReturnType<typeof releasePlan>;
  try {
    const { version } = JSON.parse(manifest);
    current = releasePlan(`v${version}`, version);
  } catch {
    throw new Error(`Invalid package version for current ${major} at ${commit}`);
  }
  if (current.prerelease || current.major !== major || tagTarget(refs, current.tag) !== commit) {
    throw new Error(`Cannot verify current ${major} at ${commit} against a matching stable release tag`);
  }
  return current.tag;
}

function updateMajor(plan: ReturnType<typeof validate>['plan'], refs: Map<string, string>) {
  const ref = `refs/tags/${plan.major}`;
  const target = tagTarget(refs, plan.major);
  if (target === plan.commit) return;
  if (target) {
    const current = currentRelease(plan.major, target, refs);
    // Both tags are stable and share a major. Compare without rounding large identifiers.
    const [, minor, patch] = current.split('.');
    const [, nextMinor, nextPatch] = plan.tag.split('.');
    if (BigInt(minor) > BigInt(nextMinor) || (minor === nextMinor && BigInt(patch) >= BigInt(nextPatch))) {
      console.error(`Leaving ${plan.major} at ${current}, which already covers ${plan.tag}`);
      return;
    }
  }
  // Lease the raw tag object, not its peeled commit. An empty lease requires absence.
  git(['push', `--force-with-lease=${ref}:${refs.get(ref) ?? ''}`, 'origin', `${plan.commit}:${ref}`]);
}

function main() {
  const command = process.argv[2];
  if (command !== 'validate' && command !== 'update-major') throw new Error('Usage: release.ts validate|update-major');
  const { plan, refs } = validate(process.env.RELEASE_TAG ?? '', process.env.RELEASE_SHA ?? '');
  if (command === 'update-major' && !plan.prerelease) updateMajor(plan, refs);
  if (command === 'validate' && process.env.GITHUB_OUTPUT) {
    const outputs = Object.entries(plan)
      .map(([key, value]) => `${key}=${value}\n`).join('');
    appendFileSync(process.env.GITHUB_OUTPUT, outputs);
  }
  console.log(JSON.stringify(plan));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
