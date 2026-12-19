const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { parseSemver, nextVersion, bumpProjectVersion } = require('./bump-version.cjs');

const RELEASE_COMMIT_PREFIX = 'chore(release): bump version to v';
const SKIP_PATTERNS = [
  /\[skip release\]/i,
  /\[no release\]/i,
  /\[skip ci\]/i,
  /\[ci skip\]/i,
];
const BUMP_DIRECTIVE_RE = /\[bump:(patch|minor|major)\]/i;
const VERSION_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const VERSION_FILES = ['package.json', 'package-lock.json', 'scripts/install-linux.sh'];

function comparePrerelease(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const partsA = a.split('.');
  const partsB = b.split('.');
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const left = partsA[i];
    const right = partsB[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) {
      if (leftNum !== rightNum) return leftNum > rightNum ? 1 : -1;
    } else if (leftNum !== null) {
      return -1;
    } else if (rightNum !== null) {
      return 1;
    } else if (left !== right) {
      return left > right ? 1 : -1;
    }
  }
  return 0;
}

function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (left.major !== right.major) return left.major > right.major ? 1 : -1;
  if (left.minor !== right.minor) return left.minor > right.minor ? 1 : -1;
  if (left.patch !== right.patch) return left.patch > right.patch ? 1 : -1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

function normalizeTagVersion(tag) {
  const match = VERSION_TAG_RE.exec(String(tag || '').trim());
  return match ? match[1] : null;
}

function findHighestVersionTag(tags = []) {
  let highest = null;
  for (const tag of tags) {
    const ver = normalizeTagVersion(tag);
    if (!ver) continue;
    if (!highest || compareSemver(ver, highest) > 0) {
      highest = ver;
    }
  }
  return highest;
}

function shouldSkipCommit(commitMessage = '', headTags = []) {
  const msg = String(commitMessage || '').trim();
  const firstLine = msg.split(/\r?\n/)[0] || '';

  if (firstLine.startsWith(RELEASE_COMMIT_PREFIX)) {
    return { skip: true, reason: 'commit-already-release-bump' };
  }

  for (const pattern of SKIP_PATTERNS) {
    if (pattern.test(msg)) {
      return { skip: true, reason: 'commit-has-skip-marker' };
    }
  }

  const existingHeadVersionTag = headTags.find(tag => normalizeTagVersion(tag) !== null);
  if (existingHeadVersionTag) {
    return { skip: true, reason: `head-already-tagged:${existingHeadVersionTag}` };
  }

  return { skip: false, reason: null };
}

function resolveBumpKind(commitMessage = '', explicitKind = null) {
  if (explicitKind && explicitKind !== 'auto') {
    if (!['patch', 'minor', 'major'].includes(explicitKind)) {
      throw new Error(`Tipo de incremento inválido: "${explicitKind}". Use auto, patch, minor ou major.`);
    }
    return explicitKind;
  }
  const match = BUMP_DIRECTIVE_RE.exec(String(commitMessage || ''));
  if (match) {
    return match[1].toLowerCase();
  }
  return 'patch';
}

function planAutoBump({
  pkgVersion,
  allTags = [],
  headTags = [],
  commitMessage = '',
  explicitKind = null,
}) {
  const safePkgVersion = String(pkgVersion || '').replace(/[\r\n]+/g, '').trim();
  const tagSet = new Set(allTags.map(t => String(t || '').trim()));
  const skipCheck = shouldSkipCommit(commitMessage, headTags);
  if (skipCheck.skip) {
    if (skipCheck.reason === 'commit-already-release-bump') {
      const normalizedPkg = nextVersion(safePkgVersion, 'patch', safePkgVersion);
      if (!tagSet.has(`v${normalizedPkg}`)) {
        const highestTag = findHighestVersionTag(allTags);
        return {
          action: 'tag-existing',
          kind: 'recover',
          previous: highestTag || normalizedPkg,
          version: normalizedPkg,
          tag: `v${normalizedPkg}`,
        };
      }
    }
    return {
      action: 'skip',
      reason: skipCheck.reason,
      previous: safePkgVersion,
      version: safePkgVersion,
      tag: `v${safePkgVersion}`,
    };
  }

  const normalizedPkg = nextVersion(pkgVersion, 'patch', pkgVersion);
  const highestTag = findHighestVersionTag(allTags);
  const explicitOverride = explicitKind && explicitKind !== 'auto';

  if (!explicitOverride && highestTag && compareSemver(normalizedPkg, highestTag) > 0 && !tagSet.has(`v${normalizedPkg}`)) {
    return {
      action: 'tag-existing',
      kind: 'manual',
      previous: highestTag,
      version: normalizedPkg,
      tag: `v${normalizedPkg}`,
    };
  }

  const kind = resolveBumpKind(commitMessage, explicitKind);
  const baseVersion = highestTag && compareSemver(highestTag, normalizedPkg) > 0
    ? highestTag
    : normalizedPkg;

  let targetVersion = nextVersion(baseVersion, kind);
  while (tagSet.has(`v${targetVersion}`)) {
    targetVersion = nextVersion(targetVersion, 'patch');
  }

  return {
    action: 'bump',
    kind,
    previous: baseVersion,
    version: targetVersion,
    tag: `v${targetVersion}`,
  };
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function sleepSync(ms) {
  if (!ms || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pushRefsWithRetry({
  refs,
  remote = 'origin',
  rootDir,
  atomic = false,
  maxAttempts = 3,
  retryDelayMs = 3000,
  execGit = runGit,
  sleepFn = sleepSync,
}) {
  const args = ['push', ...(atomic ? ['--atomic'] : []), remote, ...refs];
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      execGit(args, rootDir);
      return { attemptsUsed: attempt, args };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        sleepFn(retryDelayMs * attempt);
      }
    }
  }
  throw lastError;
}

function writeGithubOutputs(outputFile, outputs) {
  if (!outputFile) return;
  const lines = Object.entries(outputs).map(([key, value]) => {
    const safeVal = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
    return `${key}=${safeVal}`;
  });
  fs.appendFileSync(outputFile, `${lines.join('\n')}\n`, 'utf8');
}

function runAutoBump(options = {}) {
  const rootDir = options.rootDir ?? path.join(__dirname, '..');
  const explicitKind = options.kind ?? 'auto';
  const dryRun = Boolean(options.dryRun);
  const push = Boolean(options.push);
  const remote = options.remote ?? 'origin';
  const branch = options.branch ?? 'main';
  const gitUserName = options.gitUserName || process.env.GIT_USER_NAME || 'agent-arsenal-bot[bot]';
  const gitUserEmail = options.gitUserEmail || process.env.GIT_USER_EMAIL || 'agent-arsenal-bot[bot]@users.noreply.github.com';
  const githubOutputFile = options.githubOutputFile ?? process.env.GITHUB_OUTPUT ?? '';

  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const commitMessage = options.commitMessage ?? runGit(['log', '-1', '--pretty=%B'], rootDir);
  const headTagsRaw = runGit(['tag', '--points-at', 'HEAD'], rootDir);
  const allTagsRaw = runGit(['tag', '--list'], rootDir);

  const headTags = headTagsRaw ? headTagsRaw.split(/\r?\n/).map(t => t.trim()).filter(Boolean) : [];
  const allTags = allTagsRaw ? allTagsRaw.split(/\r?\n/).map(t => t.trim()).filter(Boolean) : [];

  const plan = planAutoBump({
    pkgVersion: pkg.version,
    allTags,
    headTags,
    commitMessage,
    explicitKind,
  });

  if (plan.action === 'skip') {
    const result = {
      skipped: true,
      bumped: false,
      committed: false,
      pushed: false,
      reason: plan.reason,
      previous: plan.previous,
      version: plan.version,
      tag: plan.tag,
    };
    writeGithubOutputs(githubOutputFile, {
      bumped: 'false',
      skipped: 'true',
      reason: plan.reason,
      version: plan.version,
      tag: plan.tag,
    });
    return result;
  }

  bumpProjectVersion({
    rootDir,
    explicit: plan.version,
    dryRun,
  });

  if (dryRun) {
    const result = {
      skipped: false,
      bumped: true,
      committed: false,
      pushed: false,
      dryRun: true,
      action: plan.action,
      kind: plan.kind,
      previous: plan.previous,
      version: plan.version,
      tag: plan.tag,
    };
    writeGithubOutputs(githubOutputFile, {
      bumped: 'true',
      skipped: 'false',
      reason: '',
      version: plan.version,
      tag: plan.tag,
    });
    return result;
  }

  const existingFiles = VERSION_FILES.filter(rel => fs.existsSync(path.join(rootDir, rel)));
  const statusOutput = existingFiles.length
    ? runGit(['status', '--porcelain', '--', ...existingFiles], rootDir)
    : '';

  let committed = false;
  if (statusOutput) {
    runGit(['add', '--', ...existingFiles], rootDir);
    runGit(
      [
        '-c', `user.name=${gitUserName}`,
        '-c', `user.email=${gitUserEmail}`,
        'commit',
        '-m', `${RELEASE_COMMIT_PREFIX}${plan.version} [skip release]`,
      ],
      rootDir,
    );
    committed = true;
  }

  runGit(
    [
      '-c', `user.name=${gitUserName}`,
      '-c', `user.email=${gitUserEmail}`,
      'tag',
      '-a', plan.tag,
      '-m', `Release ${plan.tag}`,
    ],
    rootDir,
  );

  let pushed = false;
  if (push) {
    const refs = committed
      ? [`HEAD:${branch}`, `refs/tags/${plan.tag}`]
      : [`refs/tags/${plan.tag}`];
    pushRefsWithRetry({
      refs,
      remote,
      rootDir,
      atomic: committed,
      maxAttempts: options.pushRetries ?? 3,
      retryDelayMs: options.pushRetryDelayMs ?? 3000,
    });
    pushed = true;
  }

  const result = {
    skipped: false,
    bumped: true,
    committed,
    pushed,
    dryRun: false,
    action: plan.action,
    kind: plan.kind,
    previous: plan.previous,
    version: plan.version,
    tag: plan.tag,
  };
  writeGithubOutputs(githubOutputFile, {
    bumped: 'true',
    skipped: 'false',
    reason: '',
    version: plan.version,
    tag: plan.tag,
  });
  return result;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--kind' && args[i + 1]) {
      options.kind = args[++i];
    } else if (arg.startsWith('--kind=')) {
      options.kind = arg.slice('--kind='.length);
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--push') {
      options.push = true;
    } else if (arg === '--remote' && args[i + 1]) {
      options.remote = args[++i];
    } else if (arg === '--branch' && args[i + 1]) {
      options.branch = args[++i];
    } else if (arg === '--git-user-name' && args[i + 1]) {
      options.gitUserName = args[++i];
    } else if (arg === '--git-user-email' && args[i + 1]) {
      options.gitUserEmail = args[++i];
    } else if (arg === '-h' || arg === '--help') {
      console.log('Uso: node scripts/ci-auto-bump.cjs [--kind auto|patch|minor|major] [--push] [--branch main] [--remote origin] [--git-user-name NAME] [--git-user-email EMAIL] [--dry-run]');
      process.exit(0);
    } else {
      console.error(`Argumento desconhecido: ${arg}`);
      process.exit(1);
    }
  }

  try {
    const result = runAutoBump(options);
    if (result.skipped) {
      console.log(`Auto-bump ignorado (${result.reason}). Versão atual: ${result.version}`);
    } else {
      const mode = result.dryRun ? '[dry-run] ' : '';
      console.log(`${mode}Versão: ${result.previous} -> ${result.version} (tag ${result.tag}, ação: ${result.action})`);
    }
  } catch (error) {
    console.error(`Falha no auto-bump: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  RELEASE_COMMIT_PREFIX,
  compareSemver,
  findHighestVersionTag,
  shouldSkipCommit,
  resolveBumpKind,
  planAutoBump,
  pushRefsWithRetry,
  runAutoBump,
};
