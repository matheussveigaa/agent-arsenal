const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { importGithubSkills } = require('../../electron/services/github-skills.cjs');
const { SkillRegistry } = require('../../electron/services/registry.cjs');
const { buildSkillRequest } = require('../../electron/services/session-skills.cjs');

test('imports nested skills and their files, updates in place and preserves the last successful import', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'arsenal-github-test-'));
  const registry = new SkillRegistry(() => {}, root);
  const clone = text => async (repo, checkout) => {
    assert.equal(repo, 'company/private-skills');
    const skill = path.join(checkout, '.agents', 'skills', 'review');
    await fs.mkdir(path.join(skill, 'references'), { recursive: true });
    await fs.writeFile(path.join(skill, 'SKILL.md'), '---\nname: Company Review\n---\n' + text);
    await fs.writeFile(path.join(skill, 'references', 'guide.md'), 'Company rules');
  };
  const imported = async () => (await registry.load(null)).filter(skill => skill.repository === 'company/private-skills');
  try {
    await assert.rejects(importGithubSkills('https://example.com/company/private-skills', root, clone('first')), /github\.com/);
    assert.deepEqual(await importGithubSkills('https://github.com/Company/Private-Skills.git', root, clone('first')), {
      repository: 'company/private-skills', count: 1,
    });
    const [first] = await imported();
    assert.equal(await fs.readFile(path.join(first.skillDirectory, 'references', 'guide.md'), 'utf8'), 'Company rules');
    assert(buildSkillRequest('Review', [first]).includes(first.skillDirectory));
    await importGithubSkills('company/private-skills', root, clone('second'));
    await assert.rejects(importGithubSkills('company/private-skills', root, clone('')), /não contém skills/);
    const [second, duplicate] = await imported();
    assert.equal(duplicate, undefined);
    assert.equal(second.id, first.id);
    assert.equal(second.instructions, 'second');
    assert.equal((await fs.readdir(root)).length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
