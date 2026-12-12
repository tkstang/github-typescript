import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./release.ts', import.meta.url));
const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
function fixture(version = '1.0.5', { annotated = false, currentVersion = '1.0.4' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'github-typescript-release-'));
  const repo = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '--bare', '--template=', remote], { env, stdio: 'ignore' });
  execFileSync('git', ['init', '--initial-branch=main', '--template=', repo], { env, stdio: 'ignore' });
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'tag.gpgsign', 'false');
  git('remote', 'add', 'origin', remote);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: currentVersion }) + '\n');
  git('add', 'package.json');
  git('commit', '-qm', 'initial');
  const previous = git('rev-parse', 'HEAD');
  git('tag', 'v1');
  git('tag', `v${currentVersion}`);
  git('push', 'origin', 'refs/tags/v1', `refs/tags/v${currentVersion}`);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ version }) + '\n');
  git('commit', '-qam', 'candidate');
  const commit = git('rev-parse', 'HEAD');
  const tag = `v${version}`;
  git('tag', ...(annotated ? ['-a', tag, '-m', 'candidate'] : [tag]));
  git('push', 'origin', `refs/tags/${tag}`);
  const invoke = (command: string, releaseTag = tag, sha = commit) => spawnSync(process.execPath, [script, command], {
    cwd: repo, env: { ...env, RELEASE_TAG: releaseTag, RELEASE_SHA: sha, GITHUB_OUTPUT: join(root, 'outputs') }, encoding: 'utf8',
  });
  const major = () => git('ls-remote', 'origin', 'refs/tags/v1').split('\t')[0];
  return { root, repo, remote, git, previous, commit, tag, invoke, major };
}

test('stable annotated tag validates the exact commit and updates the major ref', (t) => {
  const f = fixture('1.0.5', { annotated: true }); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const validated = f.invoke('validate', f.tag, f.git('rev-parse', f.tag));
  assert.equal(validated.status, 0, validated.stderr);
  assert.deepEqual(JSON.parse(validated.stdout), { tag: 'v1.0.5', major: 'v1', prerelease: false, commit: f.commit });
  const outputs = Object.fromEntries(readFileSync(join(f.root, 'outputs'), 'utf8')
    .trim().split('\n').map((line) => line.split('=')));
  assert.deepEqual(outputs, { tag: 'v1.0.5', major: 'v1', prerelease: 'false', commit: f.commit });
  const updated = f.invoke('update-major');
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(f.major(), f.commit);
});

test('prereleases validate without moving the stable major', (t) => {
  const f = fixture('1.0.5-rc.1'); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const validated = f.invoke('validate');
  assert.equal(validated.status, 0, validated.stderr);
  assert.deepEqual(JSON.parse(validated.stdout), { tag: 'v1.0.5-rc.1', major: 'v1', prerelease: true, commit: f.commit });
  const updated = f.invoke('update-major');
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(f.major(), f.previous);
});

test('floating, malformed and mismatched-version tags cannot reach a write', (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  for (const tag of ['v1', 'v1.0', '1.0.5', 'v01.0.5', 'v1.0.5-01', 'v1.0.5-rc..1', 'v1.0.5+build']) {
    const result = f.invoke('update-major', tag);
    assert.notEqual(result.status, 0, tag);
    assert.match(result.stderr, /Release tag must be vX.Y.Z/);
  }
  const mismatch = f.invoke('update-major', 'v1.0.6');
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /must match package.json version/);
  writeFileSync(join(f.repo, 'package.json'), '{"version":"1.0.6"}\n');
  f.git('tag', 'v1.0.6');
  f.git('push', 'origin', 'refs/tags/v1.0.6');
  const uncommittedVersion = f.invoke('update-major', 'v1.0.6');
  assert.notEqual(uncommittedVersion.status, 0);
  assert.match(uncommittedVersion.stderr, /must match package.json version/);
  assert.equal(f.major(), f.previous);
});

test('checkout, local tag and remote tag must all match the checked revision', (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const abbreviated = f.invoke('update-major', f.tag, f.commit.slice(0, 8));
  assert.notEqual(abbreviated.status, 0); assert.match(abbreviated.stderr, /Expected revision must be a full Git SHA/);
  let result = f.invoke('update-major', f.tag, f.previous);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Checkout does not match/);
  f.git('tag', '-f', f.tag, f.previous);
  result = f.invoke('update-major');
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Local release tag does not match/);
  f.git('push', '--force', 'origin', `refs/tags/${f.tag}`);
  f.git('tag', '-f', f.tag, f.commit);
  result = f.invoke('update-major');
  assert.notEqual(result.status, 0); assert.match(result.stderr, /Remote release tag does not match/);
  assert.equal(f.major(), f.previous);
});

test('a rejected major-ref update preserves the existing remote ref', (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const hook = join(f.remote, 'hooks/update');
  mkdirSync(join(f.remote, 'hooks'));
  writeFileSync(hook, '#!/bin/sh\nif [ "$1" = refs/tags/v1 ] && [ "$3" != 0000000000000000000000000000000000000000 ]; then exit 1; fi\n');
  chmodSync(hook, 0o755);
  const result = f.invoke('update-major');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /hook declined|remote rejected/);
  assert.equal(f.major(), f.previous);
});

test('first publication creates the major and an exact retry needs no push', (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.git('push', 'origin', ':refs/tags/v1');
  const first = f.invoke('update-major');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(f.major(), f.commit);
  f.git('config', 'remote.origin.receivepack', 'false');
  const retry = f.invoke('update-major');
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(f.major(), f.commit);
});

test('stable updates compare numeric versions and lease the raw annotated major', (t) => {
  const f = fixture('1.10.0', { currentVersion: '1.9.999' });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.git('tag', '-fa', 'v1', '-m', 'current major', f.previous);
  f.git('push', '--force', 'origin', 'refs/tags/v1');
  const result = f.invoke('update-major');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.major(), f.commit);
});

for (const [version, currentVersion] of [['1.0.9', '1.0.10'], ['1.1.9', '1.2.0']]) {
  test(`a stale ${version} release leaves ${currentVersion} in place`, (t) => {
    const f = fixture(version, { currentVersion });
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const result = f.invoke('update-major');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.major(), f.previous);
  });
}

test('a newer target missing from the checkout requires a fresh retry', (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const other = join(f.root, 'other');
  f.git('clone', '--quiet', '--no-checkout', f.remote, other);
  f.git('-C', other, 'checkout', '--detach', f.commit);
  writeFileSync(join(other, 'package.json'), '{"version":"1.0.6"}\n');
  f.git('-C', other, '-c', 'user.name=Other', '-c', 'user.email=other@example.invalid', 'commit', '-qam', 'newer');
  const winner = f.git('-C', other, 'rev-parse', 'HEAD');
  f.git('-C', other, 'push', '--force', 'origin', 'HEAD:refs/tags/v1', 'HEAD:refs/tags/v1.0.6');
  const result = f.invoke('update-major');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fresh full checkout/);
  assert.equal(f.major(), winner);
});

test('an invalid, prerelease or wrong-major current version blocks promotion', (t) => {
  for (const currentVersion of ['1.0.03', '1.0.4-rc.1', '2.0.0']) {
    const f = fixture('1.0.5', { currentVersion });
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const result = f.invoke('update-major');
    assert.notEqual(result.status, 0, currentVersion);
    assert.match(result.stderr, /current v1/i);
    assert.equal(f.major(), f.previous);
  }
});

test('the current manifest alone cannot prove the remote stable release', (t) => {
  const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
  f.git('push', '--force', 'origin', `${f.commit}:refs/tags/v1.0.4`);
  const result = f.invoke('update-major');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /current v1/i);
  assert.equal(f.major(), f.previous);
});

for (const first of [false, true]) {
  test(`a concurrent ${first ? 'creation' : 'update'} wins between validation and push`, (t) => {
    const f = fixture(); t.after(() => rmSync(f.root, { recursive: true, force: true }));
    if (first) f.git('push', 'origin', ':refs/tags/v1');
    writeFileSync(join(f.repo, 'package.json'), '{"version":"1.0.6"}\n');
    f.git('commit', '-qam', 'concurrent release');
    const winner = f.git('rev-parse', 'HEAD');
    f.git('push', 'origin', `${winner}:refs/tags/v1.0.6`);
    f.git('checkout', '--detach', f.commit);

    // Advance the tag after ls-remote, before receive-pack advertises its refs.
    const receive = join(f.root, 'receive');
    writeFileSync(receive, `#!/bin/sh
set -e
git --git-dir="$1" update-ref refs/tags/v1 ${winner}
exec git receive-pack "$@"
`, { mode: 0o755 });
    f.git('config', 'remote.origin.receivepack', `"${receive}"`);
    const result = f.invoke('update-major');
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, /stale info/);
    assert.equal(f.major(), winner);
  });
}
