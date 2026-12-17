const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, rmSync, chmodSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const checkout = { uses: 'actions/checkout@<sha>' };
const load = name => yaml.load(readFileSync(`.github/workflows/reusable-${name}.yml`, 'utf8'));
const normalizePinnedWorkflowValues = (value, key = '') => {
  if (Array.isArray(value)) return value.map(item => normalizePinnedWorkflowValues(item, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
      childKey,
      normalizePinnedWorkflowValues(childValue, childKey),
    ]));
  }
  if (key === 'uses' && typeof value === 'string') return value.replace(/@[0-9a-f]{40}$/, '@<sha>');
  if (key === 'version' && typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)) return '<semver>';
  return value;
};
const assertPinnedAction = (uses, repository) => {
  const [actualRepository, sha, ...extra] = uses.split('@');
  assert.equal(actualRepository, repository);
  assert.equal(extra.length, 0);
  assert.match(sha ?? '', /^[0-9a-f]{40}$/);
};

test('validate preserves inputs, cache, Task version, trust and command', () => {
  const workflow = load('validate');
  assert.equal(workflow.name, 'reusable-validate');
  assert.deepEqual(workflow.on, {
    workflow_call: {
      inputs: {
        'task-name': { description: 'Task to run for the "validate" contract.', type: 'string', default: 'validate' },
      }
    }
  });
  assert.deepEqual(normalizePinnedWorkflowValues(workflow.jobs), {
    validate: {
      'runs-on': 'ubuntu-latest', 'timeout-minutes': 10,
      steps: [checkout, {
        name: 'Cache Task directories',
        uses: 'actions/cache@<sha>',
        with: {
          path: '~/.cache/task\n~/.task\n',
          key: "${{ runner.os }}-task-${{ hashFiles('Taskfile.yml') }}",
          'restore-keys': '${{ runner.os }}-task-\n',
        },
      }, {
          uses: 'go-task/setup-task@<sha>',
          with: { version: '<semver>' },
        }, {
          name: 'Run consumer validate contract',
          env: { TASK_REMOTE_TRUSTED_HOSTS: 'github.com' },
          run: 'task ${{ inputs.task-name }}',
        }],
    }
  });
  assert.equal(workflow.permissions, undefined);
});

test('devcontainer preserves checkout, config, command and no push', () => {
  const workflow = load('devcontainer-test');
  assert.deepEqual(workflow.on, { workflow_call: null });
  assert.deepEqual(normalizePinnedWorkflowValues(workflow.jobs), {
    test: {
      'runs-on': 'ubuntu-latest', 'timeout-minutes': 20,
      steps: [checkout, {
        name: 'Run task test in the consumer devcontainer',
        uses: 'devcontainers/ci@<sha>',
        with: { configFile: '.devcontainer/devcontainer.json', push: 'never', runCmd: 'task test' },
      }],
    }
  });
  assert.equal(workflow.permissions, undefined);
});

test('maintenance preserves defaults and failing lychee invocation', () => {
  const workflow = load('maintenance');
  assert.deepEqual(workflow.on, {
    workflow_call: {
      inputs: {
        'link-check-paths': {
          description: 'Glob patterns (space-separated) of files to check for broken links.',
          type: 'string', default: 'docs/**/*.md README.md AGENTS.md',
        },
        'link-check-excludes': {
          description: 'Extra lychee --exclude patterns (space-separated).', type: 'string', default: '',
        },
      }
    }
  });
  assert.deepEqual(normalizePinnedWorkflowValues(workflow.jobs), {
    'check-links': {
      name: 'Check docs links', 'runs-on': 'ubuntu-latest', 'timeout-minutes': 10,
      steps: [{ ...checkout, with: { submodules: 'recursive' } }, {
        name: 'Add link exclusions',
        if: "inputs.link-check-excludes != ''",
        env: { LINK_CHECK_EXCLUDES: '${{ inputs.link-check-excludes }}' },
        run: 'read -r -a patterns <<< "$LINK_CHECK_EXCLUDES"\nprintf \'\\n\' >> .lycheeignore\nprintf \'%s\\n\' "${patterns[@]}" >> .lycheeignore\n',
      }, {
        name: 'Prepare link inputs',
        id: 'link-inputs',
        env: { LINK_CHECK_PATHS: '${{ inputs.link-check-paths }}' },
        run: 'read -r -a patterns <<< "$LINK_CHECK_PATHS"\ninput_file="$(mktemp "$RUNNER_TEMP/lychee-inputs.XXXXXX")"\nprintf \'%s\\n\' "${patterns[@]}" > "$input_file"\nprintf \'file=%s\\n\' "$input_file" >> "$GITHUB_OUTPUT"\n',
      }, {
        name: 'Check links', uses: 'lycheeverse/lychee-action@<sha>',
        with: {
          args: "--no-progress --exclude-loopback --files-from '${{ steps.link-inputs.outputs.file }}'\n",
          fail: true,
        },
      }],
    }
  });
  assert.equal(workflow.permissions, undefined);
});

test('maintenance passes literal globs through a file without evaluating checkout filenames', () => {
  const workflow = load('maintenance');
  const steps = workflow.jobs['check-links'].steps;
  const prepare = steps.find(step => step.id === 'link-inputs');
  const check = steps.find(step => step.name === 'Check links');
  const directory = mkdtempSync(join(tmpdir(), 'ci-workflows-paths with spaces-'));
  try {
    mkdirSync(join(directory, 'docs', 'nested', 'deeper'), { recursive: true });
    for (const file of ['docs/root.md', 'docs/nested/one.md', 'docs/nested/deeper/two.md', 'docs/nested/$(touch SENTINEL).md']) {
      writeFileSync(join(directory, file), '');
    }
    const output = join(directory, 'outputs');
    const patterns = workflow.on.workflow_call.inputs['link-check-paths'].default;
    const prepared = spawnSync('bash', ['-eu', '-c', prepare.run], {
      cwd: directory,
      env: { ...process.env, RUNNER_TEMP: directory, GITHUB_OUTPUT: output, LINK_CHECK_PATHS: patterns },
      encoding: 'utf8',
    });
    assert.ifError(prepared.error);
    assert.equal(prepared.status, 0, prepared.stderr);
    const inputFile = readFileSync(output, 'utf8').trim().slice('file='.length);
    assert.equal(readFileSync(inputFile, 'utf8'), 'docs/**/*.md\nREADME.md\nAGENTS.md\n');
    const args = check.with.args.replace('${{ steps.link-inputs.outputs.file }}', inputFile);
    const invocation = spawnSync('bash', ['-eu', '-c', 'lychee() { printf "%s\\0" "$@"; }; eval lychee ${INPUT_ARGS}'], {
      cwd: directory,
      env: { ...process.env, INPUT_ARGS: args },
      encoding: 'utf8',
    });
    assert.ifError(invocation.error);
    assert.equal(invocation.status, 0, invocation.stderr);
    assert.deepEqual(invocation.stdout.split('\0').slice(0, -1),
      ['--no-progress', '--exclude-loopback', '--files-from', inputFile]);
    assert.equal(existsSync(join(directory, 'SENTINEL')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('maintenance appends literal exclusion patterns and preserves consumer exclusions', () => {
  const step = load('maintenance').jobs['check-links'].steps.find(step => step.name === 'Add link exclusions');
  const directory = mkdtempSync(join(tmpdir(), 'ci-workflows-excludes-'));
  try {
    writeFileSync(join(directory, '.lycheeignore'), '^https://existing[.]invalid');
    const patterns = ['^https://example[.]invalid/.*', '^https://other[.]invalid/$(false)'];
    const result = spawnSync('bash', ['-eu', '-c', step.run], {
      cwd: directory,
      env: { ...process.env, LINK_CHECK_EXCLUDES: patterns.join(' ') },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(directory, '.lycheeignore'), 'utf8'),
      `^https://existing[.]invalid\n${patterns.join('\n')}\n`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('producer CI validates the library on main and pull requests', () => {
  const workflow = yaml.load(readFileSync('.github/workflows/validate.yml', 'utf8'));
  assert.deepEqual(workflow.on.push.branches, ['main']);
  assert.ok(Object.hasOwn(workflow.on, 'pull_request'));
  assert.equal(workflow.on.pull_request, null);
  assert.equal(workflow.on.workflow_dispatch, undefined);
  assert.deepEqual(Object.keys(workflow.jobs), ['validate']);
  assert.equal(workflow.jobs.validate.if, undefined);
  const actionlint = workflow.jobs.validate.steps.find(step => step.name === 'Lint GitHub Actions workflows');
  assert.ok(actionlint, 'producer CI must run actionlint');
  assert.match(actionlint.uses, /^raven-actions\/actionlint@[0-9a-f]{40}$/);
  assert.match(actionlint.with.version, /^\d+\.\d+\.\d+$/);
  assert.equal(actionlint.with['fail-on-error'], 'true');
  assert.equal(actionlint.with.shellcheck, 'false');
  assert.equal(actionlint.with.pyflakes, 'false');
  const renovate = JSON.parse(readFileSync('renovate.json', 'utf8'));
  assert.equal(renovate.extends.length, 1);
  assert.match(renovate.extends[0], /^github>Gildraen\/renovate-config#\d+\.\d+\.\d+$/);
  assert.equal(renovate.customManagers, undefined);
  for (const command of ['npm ci', 'task validate && task test']) {
    const step = workflow.jobs.validate.steps.find(step => step.run === command);
    assert.ok(step, `Producer CI must run ${command}`);
    assert.equal(step.if, undefined);
    assert.equal(step['continue-on-error'], undefined);
  }
  const releaseWorkflow = yaml.load(readFileSync('.github/workflows/release-please.yml', 'utf8'));
  assert.deepEqual(releaseWorkflow.on.workflow_run, {
    workflows: ['validate'],
    types: ['completed'],
    branches: ['main'],
  });
  const release = releaseWorkflow.jobs.release;
  assert.equal(release.if, "github.event.workflow_run.conclusion == 'success'");
  assert.deepEqual(release.permissions, {
    contents: 'read',
  });
  assert.equal(release.uses, './.github/workflows/reusable-release-please.yml');
  assert.deepEqual(release.with, {
    'config-file': 'release-please-config.json',
    'manifest-file': '.release-please-manifest.json',
    'target-branch': 'main',
    'expected-sha': '${{ github.event.workflow_run.head_sha }}',
    'app-client-id': '${{ vars.RELEASE_PLEASE_APP_CLIENT_ID }}',
  });
  assert.equal(release.secrets['app-private-key'], '${{ secrets.RELEASE_PLEASE_APP_PRIVATE_KEY }}');
});

test('release workflow exposes configuration and required App credentials to callers', () => {
  const workflow = yaml.load(readFileSync('.github/workflows/reusable-release-please.yml', 'utf8'));
  assert.equal(workflow.name, 'reusable-release-please');
  assert.deepEqual(workflow.on.workflow_call.inputs, {
    'config-file': {
      description: 'Path to the Release Please configuration file.',
      type: 'string',
      default: 'release-please-config.json',
    },
    'manifest-file': {
      description: 'Path to the Release Please manifest file.',
      type: 'string',
      default: '.release-please-manifest.json',
    },
    'target-branch': {
      description: 'Branch that receives the release pull request.',
      type: 'string',
      default: 'main',
    },
    'expected-sha': {
      description: 'Commit SHA whose successful validation triggered this call.',
      type: 'string',
      required: true,
    },
    'app-client-id': {
      description: 'Client ID of the GitHub App installed on the caller repository.',
      type: 'string',
      required: true,
    },
  });
  assert.equal(workflow.on.workflow_call.secrets['app-private-key'].required, true);
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.deepEqual(workflow.concurrency, {
    group: 'release-please-${{ github.repository }}-${{ github.ref }}',
    'cancel-in-progress': false,
  });
  const release = workflow.jobs.release;
  assert.equal(release.steps[0].name, 'Check validated commit is still the target branch tip');
  assert.equal(release.steps[0].id, 'validated-sha');
  assert.equal(release.steps[0].env.GH_TOKEN, '${{ github.token }}');
  assert.match(release.steps[0].run, /git\/ref\/heads\/\$\{TARGET_BRANCH\}/);
  assert.match(release.steps[0].run, /\$EXPECTED_SHA/);
  assert.equal(release.steps[1].id, 'app-token');
  assert.equal(release.steps[1].if, "steps.validated-sha.outputs.matches == 'true'");
  assertPinnedAction(release.steps[1].uses, 'actions/create-github-app-token');
  assert.deepEqual(release.steps[1].with, {
    'client-id': '${{ inputs.app-client-id }}',
    'private-key': '${{ secrets.app-private-key }}',
    'permission-contents': 'write',
    'permission-issues': 'write',
    'permission-pull-requests': 'write',
  });
  assert.equal(release.steps[2].if, "steps.validated-sha.outputs.matches == 'true'");
  assertPinnedAction(release.steps[2].uses, 'googleapis/release-please-action');
  assert.deepEqual(release.steps[2].with, {
    token: '${{ steps.app-token.outputs.token }}',
    'target-branch': '${{ inputs.target-branch }}',
    'config-file': '${{ inputs.config-file }}',
    'manifest-file': '${{ inputs.manifest-file }}',
  });
});

test('release workflow only runs when the target branch matches the validated SHA', () => {
  const workflow = yaml.load(readFileSync('.github/workflows/reusable-release-please.yml', 'utf8'));
  const guard = workflow.jobs.release.steps[0];
  const directory = mkdtempSync(join(tmpdir(), 'ci-release-sha-'));
  const fakeBin = join(directory, 'bin');
  const fakeGh = join(fakeBin, 'gh');
  try {
    mkdirSync(fakeBin);
    writeFileSync(fakeGh, '#!/usr/bin/env bash\nprintf "%s\\n" "$CURRENT_SHA"\n');
    chmodSync(fakeGh, 0o755);
    const runGuard = currentSha => {
      const output = join(directory, `output-${currentSha}`);
      const result = spawnSync('bash', ['-eu', '-c', guard.run], {
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH}`,
          REPOSITORY: 'owner/repo',
          TARGET_BRANCH: 'main',
          EXPECTED_SHA: 'validated-sha',
          CURRENT_SHA: currentSha,
          GH_TOKEN: 'test-token',
          GITHUB_OUTPUT: output,
        },
        encoding: 'utf8',
      });
      return { ...result, output: readFileSync(output, 'utf8') };
    };
    const current = runGuard('validated-sha');
    assert.ifError(current.error);
    assert.equal(current.status, 0, current.stderr);
    assert.match(current.output, /matches=true/);
    const stale = runGuard('newer-sha');
    assert.ifError(stale.error);
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.output, /matches=false/);
    assert.match(stale.stdout, /advanced after validation/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('release config keeps stable no-v versioning', () => {
  const config = JSON.parse(readFileSync('release-please-config.json', 'utf8'));
  const manifest = JSON.parse(readFileSync('.release-please-manifest.json', 'utf8'));
  assert.equal(config['include-v-in-tag'], false);
  assert.match(config['bootstrap-sha'], /^[0-9a-f]{40}$/);
  assert.equal(config.packages['.']['version-file'], 'version.txt');
  assert.match(manifest['.'], /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  assert.equal(readFileSync('version.txt', 'utf8').trim(), manifest['.']);
});

test('Copilot enables the pinned DX skills plugin', () => {
  const settings = JSON.parse(readFileSync('.github/copilot/settings.json', 'utf8'));
  const marketplace = settings.extraKnownMarketplaces['dx-agents'];
  assert.equal(marketplace.source.source, 'github');
  assert.equal(marketplace.source.repo, 'Gildraen/dx-agents');
  assert.match(marketplace.source.ref, /^[0-9a-f]{40}$/);
  assert.deepEqual(settings.enabledPlugins, { 'dx-agents@dx-agents': true });
});
