const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const yaml = require('js-yaml');

const {
  RELEASE_COMMIT_PREFIX,
  compareSemver,
  findHighestVersionTag,
  shouldSkipCommit,
  resolveBumpKind,
  planAutoBump,
  pushRefsWithRetry,
  runAutoBump,
} = require('../../scripts/ci-auto-bump.cjs');

function tmpDir(prefix = 'arsenal-auto-bump-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createFixtureRepo(t, initialVersion = '0.5.17') {
  const baseDir = tmpDir();
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const remoteDir = path.join(baseDir, 'origin.git');
  const workDir = path.join(baseDir, 'repo');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  git(['init', '--bare', remoteDir], baseDir);
  git(['init', '-b', 'main'], workDir);
  git(['config', 'user.name', 'Test User'], workDir);
  git(['config', 'user.email', 'test@example.com'], workDir);
  git(['remote', 'add', 'origin', remoteDir], workDir);

  fs.writeFileSync(
    path.join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'agent-arsenal', version: initialVersion }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(workDir, 'package-lock.json'),
    `${JSON.stringify({
      name: 'agent-arsenal',
      version: initialVersion,
      packages: { '': { name: 'agent-arsenal', version: initialVersion } },
    }, null, 2)}\n`,
    'utf8',
  );
  fs.mkdirSync(path.join(workDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, 'scripts', 'install-linux.sh'),
    `#!/usr/bin/env bash\nINSTALLER_VERSION="${initialVersion}"\n`,
    'utf8',
  );

  git(['add', '.'], workDir);
  git(['commit', '-m', `chore: initial v${initialVersion}`], workDir);
  git(['tag', '-a', `v${initialVersion}`, '-m', `Release v${initialVersion}`], workDir);
  git(['push', '-u', 'origin', 'main'], workDir);
  git(['push', 'origin', `v${initialVersion}`], workDir);

  return { baseDir, remoteDir, workDir };
}

test('compareSemver e findHighestVersionTag ordenam semver corretamente', () => {
  assert.equal(compareSemver('0.5.18', '0.5.17'), 1);
  assert.equal(compareSemver('0.5.17', '0.5.17'), 0);
  assert.equal(compareSemver('0.5.16', '0.5.17'), -1);
  assert.equal(compareSemver('0.6.0', '0.5.99'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.1'), 1);

  assert.equal(
    findHighestVersionTag(['notes', 'v0.5.2', 'v0.5.17', 'v0.5.9', 'release-1']),
    '0.5.17',
  );
  assert.equal(findHighestVersionTag(['foo', 'bar']), null);
});

test('shouldSkipCommit evita loop de bump, respeita marcadores de skip e HEAD já tagueado', () => {
  assert.equal(shouldSkipCommit(`${RELEASE_COMMIT_PREFIX}0.5.18 [skip release]`).skip, true);
  assert.equal(shouldSkipCommit(`${RELEASE_COMMIT_PREFIX}0.5.18 [skip ci]`).skip, true);
  assert.equal(shouldSkipCommit('docs: update readme [skip release]').skip, true);
  assert.equal(shouldSkipCommit('chore: tweak [no release]').skip, true);
  assert.equal(shouldSkipCommit('fix: bug', ['v0.5.17']).skip, true);

  assert.equal(shouldSkipCommit('Merge pull request #12 from feat/foo', []).skip, false);
  assert.equal(shouldSkipCommit('feat: nova tela', ['non-semver-tag']).skip, false);
});

test('resolveBumpKind usa patch por padrão e respeita diretivas ou override', () => {
  assert.equal(resolveBumpKind('feat: adiciona recurso'), 'patch');
  assert.equal(resolveBumpKind('feat: recurso [bump:minor]'), 'minor');
  assert.equal(resolveBumpKind('feat!: quebra [bump:major]'), 'major');
  assert.equal(resolveBumpKind('fix: ajuste [bump:minor]', 'patch'), 'patch');
  assert.equal(resolveBumpKind('fix: ajuste', 'minor'), 'minor');
  assert.throws(() => resolveBumpKind('fix: ajuste', 'invalid'), /inválido/i);
});

test('planAutoBump planeja patch, diretivas, bump manual prévio e evita colisões de tag', () => {
  const normal = planAutoBump({
    pkgVersion: '0.5.17',
    allTags: ['v0.5.16', 'v0.5.17'],
    headTags: [],
    commitMessage: 'Merge pull request #42 from user/fix-ui',
  });
  assert.deepEqual(normal, {
    action: 'bump',
    kind: 'patch',
    previous: '0.5.17',
    version: '0.5.18',
    tag: 'v0.5.18',
  });

  const minorDirective = planAutoBump({
    pkgVersion: '0.5.17',
    allTags: ['v0.5.17'],
    headTags: [],
    commitMessage: 'feat: nova feature [bump:minor]',
  });
  assert.equal(minorDirective.version, '0.6.0');
  assert.equal(minorDirective.tag, 'v0.6.0');

  const manualBumpInPr = planAutoBump({
    pkgVersion: '0.6.0',
    allTags: ['v0.5.17'],
    headTags: [],
    commitMessage: 'Merge pull request #43 from user/manual-bump',
  });
  assert.deepEqual(manualBumpInPr, {
    action: 'tag-existing',
    kind: 'manual',
    previous: '0.5.17',
    version: '0.6.0',
    tag: 'v0.6.0',
  });

  const tagAheadOfPkg = planAutoBump({
    pkgVersion: '0.5.15',
    allTags: ['v0.5.15', 'v0.5.17'],
    headTags: [],
    commitMessage: 'fix: hotfix',
  });
  assert.equal(tagAheadOfPkg.previous, '0.5.17');
  assert.equal(tagAheadOfPkg.version, '0.5.18');
  assert.equal(tagAheadOfPkg.tag, 'v0.5.18');

  const skipped = planAutoBump({
    pkgVersion: '0.5.18',
    allTags: ['v0.5.18'],
    headTags: ['v0.5.18'],
    commitMessage: 'fix: anything',
  });
  assert.equal(skipped.action, 'skip');

  const recoverMissingTag = planAutoBump({
    pkgVersion: '0.5.18',
    allTags: ['v0.5.17'],
    headTags: [],
    commitMessage: `${RELEASE_COMMIT_PREFIX}0.5.18 [skip ci]`,
  });
  assert.deepEqual(recoverMissingTag, {
    action: 'tag-existing',
    kind: 'recover',
    previous: '0.5.17',
    version: '0.5.18',
    tag: 'v0.5.18',
  });

  const skipExistingBumpTag = planAutoBump({
    pkgVersion: '0.5.18',
    allTags: ['v0.5.17', 'v0.5.18'],
    headTags: [],
    commitMessage: `${RELEASE_COMMIT_PREFIX}0.5.18 [skip ci]`,
  });
  assert.equal(skipExistingBumpTag.action, 'skip');
  assert.equal(skipExistingBumpTag.reason, 'commit-already-release-bump');
});

test('pushRefsWithRetry usa --atomic e faz retry em falha transitória', () => {
  const calls = [];
  const sleeps = [];

  const ok = pushRefsWithRetry({
    refs: ['HEAD:main', 'refs/tags/v0.5.18'],
    remote: 'origin',
    rootDir: '.',
    atomic: true,
    maxAttempts: 3,
    retryDelayMs: 1000,
    execGit: args => {
      calls.push(args);
      if (calls.length === 1) throw new Error('remote rejected (failed)');
      return '';
    },
    sleepFn: ms => sleeps.push(ms),
  });

  assert.equal(ok.attemptsUsed, 2);
  assert.deepEqual(calls[0], ['push', '--atomic', 'origin', 'HEAD:main', 'refs/tags/v0.5.18']);
  assert.deepEqual(sleeps, [1000]);

  assert.throws(
    () => pushRefsWithRetry({
      refs: ['refs/tags/v0.5.18'],
      remote: 'origin',
      rootDir: '.',
      atomic: false,
      maxAttempts: 2,
      retryDelayMs: 500,
      execGit: () => { throw new Error('persistent error'); },
      sleepFn: () => {},
    }),
    /persistent error/,
  );
});

test('runAutoBump faz bump, commit, tag e push no remote e ignora re-execução (anti-loop)', t => {
  const { baseDir, remoteDir, workDir } = createFixtureRepo(t, '0.5.17');
  const outputFile = path.join(baseDir, 'github-output.txt');

  // Simula merge de PR na main
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Agent Arsenal\n', 'utf8');
  git(['add', 'README.md'], workDir);
  git(['commit', '-m', 'Merge pull request #10 from matheussveigaa/feat-auto-bump'], workDir);
  git(['push', 'origin', 'main'], workDir);

  const result = runAutoBump({
    rootDir: workDir,
    push: true,
    branch: 'main',
    githubOutputFile: outputFile,
  });

  assert.equal(result.skipped, false);
  assert.equal(result.bumped, true);
  assert.equal(result.committed, true);
  assert.equal(result.pushed, true);
  assert.equal(result.previous, '0.5.17');
  assert.equal(result.version, '0.5.18');
  assert.equal(result.tag, 'v0.5.18');

  // Verifica arquivos atualizados
  const pkg = JSON.parse(fs.readFileSync(path.join(workDir, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(workDir, 'package-lock.json'), 'utf8'));
  const installSh = fs.readFileSync(path.join(workDir, 'scripts', 'install-linux.sh'), 'utf8');
  assert.equal(pkg.version, '0.5.18');
  assert.equal(lock.version, '0.5.18');
  assert.equal(lock.packages[''].version, '0.5.18');
  assert.match(installSh, /INSTALLER_VERSION="0\.5\.18"/);

  // Verifica commit, committer e tag no remote bare
  const remoteHeadMsg = git(['log', '-1', '--pretty=%s', 'refs/heads/main'], remoteDir);
  assert.equal(remoteHeadMsg, `${RELEASE_COMMIT_PREFIX}0.5.18 [skip release]`);
  assert.doesNotMatch(remoteHeadMsg, /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i);
  const remoteCommitter = git(['log', '-1', '--pretty=%cn <%ce>', 'refs/heads/main'], remoteDir);
  assert.equal(remoteCommitter, 'agent-arsenal-bot[bot] <agent-arsenal-bot[bot]@users.noreply.github.com>');
  const remoteTags = git(['tag', '--list'], remoteDir).split(/\r?\n/);
  assert.ok(remoteTags.includes('v0.5.18'));

  // Verifica GITHUB_OUTPUT
  const outputsText = fs.readFileSync(outputFile, 'utf8');
  assert.match(outputsText, /^bumped=true$/m);
  assert.match(outputsText, /^tag=v0\.5\.18$/m);
  assert.match(outputsText, /^version=0\.5\.18$/m);

  // Re-execução imediata sobre o commit de bump deve fazer skip (anti-loop)
  const secondRun = runAutoBump({ rootDir: workDir, push: true, branch: 'main' });
  assert.equal(secondRun.skipped, true);
  assert.equal(secondRun.bumped, false);
  assert.equal(secondRun.reason, 'commit-already-release-bump');
});

test('runAutoBump respeita bump manual no PR e sincroniza arquivos faltantes sem incrementar novamente', t => {
  const { remoteDir, workDir } = createFixtureRepo(t, '0.5.17');

  // PR alterou apenas package.json para 0.6.0 manualmente
  fs.writeFileSync(
    path.join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'agent-arsenal', version: '0.6.0' }, null, 2)}\n`,
    'utf8',
  );
  git(['add', 'package.json'], workDir);
  git(['commit', '-m', 'feat: preparar versão 0.6.0'], workDir);
  git(['push', 'origin', 'main'], workDir);

  const result = runAutoBump({ rootDir: workDir, push: true, branch: 'main' });
  assert.equal(result.skipped, false);
  assert.equal(result.action, 'tag-existing');
  assert.equal(result.version, '0.6.0');
  assert.equal(result.tag, 'v0.6.0');
  assert.equal(result.committed, true);
  assert.equal(result.pushed, true);

  const installSh = fs.readFileSync(path.join(workDir, 'scripts', 'install-linux.sh'), 'utf8');
  assert.match(installSh, /INSTALLER_VERSION="0\.6\.0"/);
  const remoteTags = git(['tag', '--list'], remoteDir).split(/\r?\n/);
  assert.ok(remoteTags.includes('v0.6.0'));
});

test('runAutoBump recupera tag pendente quando HEAD já é commit de bump sem tag no remote', t => {
  const { remoteDir, workDir } = createFixtureRepo(t, '0.5.17');

  // Simula estado onde o commit de bump v0.5.18 entrou na main mas o push da tag falhou
  fs.writeFileSync(
    path.join(workDir, 'package.json'),
    `${JSON.stringify({ name: 'agent-arsenal', version: '0.5.18' }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(workDir, 'package-lock.json'),
    `${JSON.stringify({
      name: 'agent-arsenal',
      version: '0.5.18',
      packages: { '': { name: 'agent-arsenal', version: '0.5.18' } },
    }, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(workDir, 'scripts', 'install-linux.sh'),
    '#!/usr/bin/env bash\nINSTALLER_VERSION="0.5.18"\n',
    'utf8',
  );
  git(['add', '.'], workDir);
  git(['commit', '-m', `${RELEASE_COMMIT_PREFIX}0.5.18 [skip ci]`], workDir);
  git(['push', 'origin', 'main'], workDir);

  const headBefore = git(['rev-parse', 'HEAD'], workDir);
  const result = runAutoBump({ rootDir: workDir, push: true, branch: 'main' });

  assert.equal(result.skipped, false);
  assert.equal(result.action, 'tag-existing');
  assert.equal(result.kind, 'recover');
  assert.equal(result.version, '0.5.18');
  assert.equal(result.tag, 'v0.5.18');
  assert.equal(result.committed, false);
  assert.equal(result.pushed, true);
  assert.equal(git(['rev-parse', 'HEAD'], workDir), headBefore);

  const remoteTags = git(['tag', '--list'], remoteDir).split(/\r?\n/);
  assert.ok(remoteTags.includes('v0.5.18'));

  // Re-execução após a tag existir volta a fazer skip
  const afterRecovery = runAutoBump({ rootDir: workDir, push: true, branch: 'main' });
  assert.equal(afterRecovery.skipped, true);
  assert.equal(afterRecovery.bumped, false);
});

test('workflows GitHub Actions (auto-version-bump.yml e release.yml) têm sintaxe e contrato válidos', () => {
  const rootDir = path.join(__dirname, '..', '..');
  const autoBumpPath = path.join(rootDir, '.github', 'workflows', 'auto-version-bump.yml');
  const releasePath = path.join(rootDir, '.github', 'workflows', 'release.yml');

  const autoBump = yaml.load(fs.readFileSync(autoBumpPath, 'utf8'));
  const release = yaml.load(fs.readFileSync(releasePath, 'utf8'));

  // auto-version-bump.yml
  assert.ok(autoBump.on.push.branches.includes('main'));
  assert.equal(autoBump.concurrency['cancel-in-progress'], false);
  assert.equal(autoBump.permissions.contents, 'write');

  const bumpJob = autoBump.jobs['bump-version'];
  assert.equal(bumpJob.if, "github.actor != 'agent-arsenal-bot[bot]'");
  assert.equal(autoBump.jobs.release, undefined);

  const tokenStep = bumpJob.steps.find(step => step.uses === 'actions/create-github-app-token@v2');
  assert.ok(tokenStep, 'Step create-github-app-token@v2 ausente');
  assert.equal(tokenStep.id, 'generate-token');
  assert.equal(tokenStep.with['app-id'], '${{ vars.APP_ID }}');
  assert.equal(tokenStep.with['private-key'], '${{ secrets.APP_PRIVATE_KEY }}');

  const autoBumpCheckout = bumpJob.steps.find(step => step.uses === 'actions/checkout@v4');
  assert.ok(autoBumpCheckout, 'Checkout step ausente em bump-version');
  assert.equal(autoBumpCheckout.with.token, '${{ steps.generate-token.outputs.token }}');

  const bumpStep = bumpJob.steps.find(step => step.id === 'bump');
  assert.ok(bumpStep, 'Step bump ausente');
  assert.equal(bumpStep.env.BUMP_KIND, "${{ inputs.bump || 'auto' }}");
  assert.match(bumpStep.env.GIT_USER_NAME, /agent-arsenal-bot/);
  assert.match(bumpStep.env.GIT_USER_EMAIL, /vars\.APP_ID/);

  // release.yml
  assert.deepEqual(release.on.push.tags, ['v*.*.*']);
  assert.ok(release.on.workflow_dispatch);
  assert.ok(release.on.workflow_call);
  assert.equal(release.on.workflow_call.inputs.ref.type, 'string');
  assert.equal(release.concurrency['cancel-in-progress'], false);

  for (const jobName of ['build-windows', 'build-linux', 'publish-release']) {
    const checkoutStep = release.jobs[jobName].steps.find(step => step.uses === 'actions/checkout@v4');
    assert.ok(checkoutStep, `Checkout step ausente em ${jobName}`);
    assert.equal(checkoutStep.with.ref, '${{ inputs.ref || github.ref }}');
  }
});
