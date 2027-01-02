import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildFinishCheckMessage,
  buildWorkContext,
  createWorkState,
  extractVerifyCommand,
  observeSessionEvent,
  observeToolResult,
} from '../lib/work-state.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhao-recog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSession(header = {}) {
  return {
    id: 'session-1',
    header: { agentPreset: 'zhao-yuanshen', origin: 'startup', ...header },
  };
}

function makeExec(session, tool, args, extra = {}) {
  return { name: tool, arguments: args, agent: { id: session.id, session }, ...extra };
}

function success(value = { ok: true }) {
  return { isError: false, content: [], value };
}

function output(text) {
  return { text, truncated: false };
}

function shellResult(exitCode, extra = {}) {
  return success({ kind: 'foreground', exitCode, timedOut: false, aborted: false, cwd: '/tmp', ...extra });
}

function setup(t, options = {}) {
  const dir = tempDir(t);
  const session = makeSession({ cwd: dir });
  let now = 1000;
  const state = createWorkState({ verify: true, lint: true, finishCheck: true }, {
    now: () => (now += 1),
    syntaxCheck: () => ({ ok: true }),
    ...options,
  });
  const work = () => state.sessions.get('session-1');
  const text = () => buildWorkContext(work(), state.config);
  const finish = () => buildFinishCheckMessage(work(), state.config);
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return observeToolResult(state, makeExec(session, 'write', { file_path: rel, content }), success());
  };
  const invoke = (tool, args, exitCode, extra = {}) => observeToolResult(
    state, makeExec(session, tool, args), shellResult(exitCode, extra),
  );
  const run = (command, exitCode, extra = {}) => invoke('pwsh', { command }, exitCode, extra);
  return { dir, session, state, work, text, finish, write, invoke, run };
}

function label(command, tool = 'pwsh') {
  return extractVerifyCommand({ name: tool, arguments: { command } });
}

// Commands that a recognised rule verified end-to-end: [command, label, runner].
const RECOGNISED = [
  // package scripts
  ['npm test', 'test', 'npm'],
  ['npm --dry-run test', 'test', 'npm'],
  ['npm --ignore-scripts test', 'test', 'npm'],
  ['npm test -- --watch=false', 'test', 'npm'],
  ['jest --watchAll=false', 'test', 'jest'],
  ['pnpm -r test', 'test', 'pnpm'],
  ['yarn run lint', 'lint', 'yarn'],
  ['bun run build', 'build', 'bun'],
  // JS/TS runners through explicit wrappers and local bin paths
  ['bunx vitest run', 'test', 'vitest'],
  ['npx -y jest --ci', 'test', 'jest'],
  ['npx --yes vitest run --coverage', 'test', 'vitest'],
  ['npx --package typescript tsc --noEmit', 'typecheck', 'tsc'],
  ['pnpm tsc --noEmit', 'typecheck', 'tsc'],
  ['yarn eslint .', 'lint', 'eslint'],
  ['npm exec -- tsc --noEmit', 'typecheck', 'tsc'],
  ['./node_modules/.bin/eslint src', 'lint', 'eslint'],
  ['node --test test/a.mjs', 'test', 'node'],
  ['node --check lib/a.js', 'check', 'node'],
  ['npx playwright test', 'test', 'playwright'],
  ['playwright test', 'test', 'playwright'],
  ['cypress run', 'test', 'cypress'],
  // Python
  ['deno test', 'test', 'deno'],
  ['deno lint', 'lint', 'deno'],
  ['tox -e py312', 'test', 'tox'],
  ['nox -s tests', 'test', 'nox'],
  ['hatch test', 'test', 'hatch'],
  ['python3.12 -m pytest -q', 'test', 'pytest'],
  ['python -m unittest discover', 'test', 'unittest'],
  ['.venv/bin/pytest -q', 'test', 'pytest'],
  ['.venv\\Scripts\\python.exe -m pytest', 'test', 'pytest'],
  ['uv run --frozen python -m unittest discover', 'test', 'unittest'],
  ['poetry run pytest', 'test', 'pytest'],
  ['pytest -n auto', 'test', 'pytest'],
  ['pytest --setup-show', 'test', 'pytest'],
  ['pytest -k "handles --list option"', 'test', 'pytest'],
  ['pytest -k "regression --version now" -q', 'test', 'pytest'],
  ['mypy src', 'typecheck', 'mypy'],
  ['python -m mypy src', 'typecheck', 'mypy'],
  ['.venv/bin/mypy src', 'typecheck', 'mypy'],
  ['python -m pyright', 'typecheck', 'pyright'],
  ['ruff check .', 'lint', 'ruff'],
  ['ruff format --check .', 'lint', 'ruff'],
  ['black --check .', 'lint', 'black'],
  ['python -m black --check src', 'lint', 'black'],
  ['isort --check-only .', 'lint', 'isort'],
  ['flake8 src', 'lint', 'flake8'],
  ['pylint src', 'lint', 'pylint'],
  // JS formatters / linters in check mode only
  ['prettier --check "src/**/*.ts"', 'lint', 'prettier'],
  ['npx prettier --check .', 'lint', 'prettier'],
  ['npx oxlint', 'lint', 'oxlint'],
  ['biome ci .', 'lint', 'biome'],
  // Go / Rust
  ['go test ./...', 'test', 'go'],
  ['go build ./...', 'build', 'go'],
  ['go vet ./...', 'check', 'go'],
  ['go test -run TestAuth ./...', 'test', 'go'],
  ['go test -skip TestSlow ./...', 'test', 'go'],
  ['cargo test --quiet', 'test', 'cargo'],
  ['cargo build', 'build', 'cargo'],
  ['cargo clippy -- -D warnings', 'lint', 'cargo'],
  ['cargo fmt --check', 'lint', 'cargo'],
  ['cargo fmt --all -- --check', 'lint', 'cargo'],
  // JVM / generic task runners
  ['.\\gradlew.bat test', 'test', 'gradle'],
  ['./gradlew build', 'build', 'gradle'],
  ['gradle --no-daemon test', 'test', 'gradle'],
  ['gradle check', 'check', 'gradle'],
  ['gradle test -x lint', 'test', 'gradle'],
  ['gradle build -x test', 'build', 'gradle'],
  ['gradle assemble -x build', 'build', 'gradle'],
  ['gradle test --no-daemon', 'test', 'gradle'],
  ['mvn -q clean test', 'test', 'mvn'],
  ['.\\mvnw.cmd test', 'test', 'mvn'],
  ['mvn package -DskipTests', 'build', 'mvn'],
  ['mvn test -DskipTests=false', 'test', 'mvn'],
  ['mvn -N test', 'test', 'mvn'],
  ['just test', 'test', 'just'],
  ['just lint', 'lint', 'just'],
  ['just check', 'check', 'just'],
  ['just build', 'build', 'just'],
  ['make test', 'test', 'make'],
  ['make check', 'check', 'make'],
  ['make lint', 'lint', 'make'],
  ['make build', 'build', 'make'],
  // Other ecosystems
  ['dotnet test', 'test', 'dotnet'],
  ['dotnet build', 'build', 'dotnet'],
  ['swift test', 'test', 'swift'],
  ['swift build', 'build', 'swift'],
  ['flutter test', 'test', 'flutter'],
  ['zig build test', 'test', 'zig'],
  ['bazel test //...', 'test', 'bazel'],
  ['meson test -C build', 'test', 'meson'],
  ['ctest --test-dir build', 'test', 'ctest'],
  ['ctest --output-on-failure', 'test', 'ctest'],
  ['rspec spec', 'test', 'rspec'],
  ['bundle exec rspec', 'test', 'rspec'],
  ['bin/rspec', 'test', 'rspec'],
  ['rake test', 'test', 'rake'],
  ['phpunit', 'test', 'phpunit'],
  ['vendor/bin/phpunit', 'test', 'phpunit'],
  ['php artisan test', 'test', 'artisan'],
  ['mix test', 'test', 'mix'],
  // Other linters
  ['golangci-lint run ./...', 'lint', 'golangci-lint'],
  ['shellcheck scripts/*.sh', 'lint', 'shellcheck'],
  ['hadolint Dockerfile', 'lint', 'hadolint'],
  ['rubocop', 'lint', 'rubocop'],
  ['stylelint "**/*.css"', 'lint', 'stylelint'],
  ['swiftlint', 'lint', 'swiftlint'],
  ['yamllint .', 'lint', 'yamllint'],
  ['markdownlint .', 'lint', 'markdownlint'],
  ['ktlint', 'lint', 'ktlint'],
  ['git diff --check', 'check', 'git'],
  // Adversarial round 1 regressions that must stay real evidence.
  ['go test -count=1 ./...', 'test', 'go'],
  ['go test -run TestReal -count=1 ./...', 'test', 'go'],
  ["go test -skip 'a+' ./...", 'test', 'go'],
  ['npm test --if-present=false', 'test', 'npm'],
  ['npm test --if-present="false"', 'test', 'npm'],
  ['mvn test -DskipTests=no', 'test', 'mvn'],
  ['mvn test -DskipTests=0', 'test', 'mvn'],
  ['mvn test -DskipTests="false"', 'test', 'mvn'],
  ['mvn test -Dmaven.test.failure.ignore=false', 'test', 'mvn'],
  ['ctest -NV', 'test', 'ctest'],
  ['gradle test --exclude-task="lint"', 'test', 'gradle'],
  ['tox run -e py', 'test', 'tox'],
  ['node --test --test-reporter=spec', 'test', 'node'],
  ['node --test --test-skip-pattern="^real$"', 'test', 'node'],
  ['node --test --test-only=false', 'test', 'node'],
  ['make run test', 'test', 'make'],
  ['make test -j4', 'test', 'make'],
  ['pytest -k "handles --dry-run option"', 'test', 'pytest'],
  ['mocha --grep "runs with -w flag"', 'test', 'mocha'],
  ['go test -run "Test -n flow" ./...', 'test', 'go'],
  ["go test -run '^$' -run TestReal ./...", 'test', 'go'],
  ['tsc --watch false', 'typecheck', 'tsc'],
  ['mocha --watch false', 'test', 'mocha'],
  ['bun jest', 'test', 'jest'],
  ['bun vitest run', 'test', 'vitest'],
  ['bun mocha', 'test', 'mocha'],
  ['jest --listTests=false', 'test', 'jest'],
  // Adversarial S5 regressions that must stay real evidence.
  ["go test -skip '^$' ./...", 'test', 'go'],
  ["go test -skip '\\A\\z' ./...", 'test', 'go'],
  ["go test -skip '^a*$' ./...", 'test', 'go'],
  ["go test -skip '\\s+' ./...", 'test', 'go'],
  ["go test -skip 'a+' ./...", 'test', 'go'],
  ["go test -run='TestReal' ./...", 'test', 'go'],
  ["go test -run='^$' -run=TestReal ./...", 'test', 'go'],
  ['go test -count="0" -count=1 ./...', 'test', 'go'],
  ['go test -run=TestReal -count=1 ./...', 'test', 'go'],
  ['npm --if-present=false test', 'test', 'npm'],
  ['npm --dry-run --if-present=false test', 'test', 'npm'],
];

// Invocations that judge nothing, or write instead of judging: never evidence.
const NOT_EVIDENCE = [
  // write-mode formatters
  'prettier --write .', 'prettier .', 'prettier --check . --write', 'npx prettier --write src',
  'black .', 'python -m black src', 'isort .', 'ruff format .', 'cargo fmt', 'cargo fmt --all', 'deno fmt', 'go fmt ./...',
  // scripts whose names merely contain a class word
  'npm run format', 'npm run test:unit', 'npm run test:ci -- --watch=false', 'mvn test-compile', 'make tester', 'gradle testing',
  // words in data, not commands
  'echo pytest', 'cat package.json', 'grep "go test" log.txt', 'toxicity', 'pytest-xdist', 'noxious',
  // not a verification verdict
  'docker build .', 'cargo publish', 'npm publish',
];

// Invocations that can exit 0 without running a test or rule.
const NO_OPS = [
  "go test -run '^$' ./...", 'go test -run=^$ ./...', 'go test -run "^$" ./...', 'go test -test.run=^$ ./...',
  "go test --run '^$' ./...", 'go test "-run" "^$" ./...', "go test -run '^\\z' ./...", "go test -run '\\A\\z' ./...",
  "go test -skip '.*' ./...", 'go test -skip=^.*$ ./...', "go test -skip '^' ./...",
  "go test -skip '.*?' ./...", "go test -skip '.?' ./...", "go test -skip '\\A' ./...", 'go test --skip=.* ./...',
  'go test -run \'^$\' -v ./...', 'go test -run \'^$\' -bench .',
  'go test -n ./...', 'go test -n -v ./...',
  'mvn test -DskipTests', 'mvn -q test -DskipTests=true', 'mvn test -Dmaven.test.skip=true', 'mvn test -Dmaven.test.skip',
  'mvn test -Dmaven.test.skip.exec=true',
  './gradlew test -x test', 'gradle test --exclude-task test', 'gradle test --exclude-task=test', 'gradlew check -x check',
  'gradle test -m', 'gradle -m test', 'gradle --dry-run test',
  'tox -l', 'tox -a', 'tox -av', 'tox --listenvs', 'tox --listenvs-all', 'tox --notest -e py', 'tox --devenv venv',
  'nox -l', 'nox --list', 'nox --list-sessions',
  'ctest -N', 'ctest --show-only', 'ctest --show-only=json-v1',
  'vitest list', 'npx vitest list', 'pnpm exec vitest list', './node_modules/.bin/vitest list', 'npx vitest.cmd list',
  'tsc --watch', 'tsc --watch --noEmit', 'tsc -w', 'mocha --watch', 'jest --watchAll', 'vitest --watch',
  'pytest --collect-only', 'pytest --co', 'pytest --setup-plan', 'pytest --fixtures', 'pytest --markers',
  'jest --listTests', 'jest --dry-run', 'mocha --dry-run', 'rspec --dry-run',
  'npm test -- --dry-run', 'npm test -- --passWithNoTests', 'npm test -- --passWithNoTests=true', 'vitest run --passWithNoTests', 'npm test -- --help',
  'pnpm test -- --dry-run', 'yarn test -- --dry-run', 'npm test -- --watch', 'npm test -- --watchAll',
  'npm test -- "--dry-run"', 'npm test -- "--passWithNoTests"', 'npm test -- "--watch"',
  'eslint --fix-dry-run .', 'npx eslint . --fix-dry-run',
  'cargo test --no-run', 'cargo test -- --list', 'go test -c', 'go test -list .',
  'dotnet test --list-tests', 'swift test --list-tests', 'bazel test --nobuild //...',
  'tsc --noEmit --version', 'tsc -v', './node_modules/.bin/tsc -v', './node_modules/.bin/jest -v', './node_modules/.bin/eslint -v',
  'eslint --print-config x', 'eslint -v', 'vitest --version', 'npm run lint -- --help',
  'npx jest --clearCache', 'pytest --cache-show', 'python -m pytest --version',
  // Adversarial round 1: High/Medium findings must be ignored, not evidence.
  "go test -skip '.*$' ./...", "go test -skip '$' ./...", "go test -skip '.+$' ./...", "go test -skip '\\z' ./...",
  "go test -skip 'a*' ./...", "go test -skip '(?i).*' ./...", "go test -skip '\\s*' ./...", "go test -skip '(?s).' ./...",
  "go test -skip '[^]*' ./...", 'go test -count=0 ./...', 'go test -count 0 ./...', 'go test --count=0 ./...',
  'go test -run TestReal -count=0 ./...',
  'npm run test --if-present', 'npm test --if-present', 'npm --if-present test', 'npm test --if-present=true',
  'pnpm test --if-present', 'yarn test --if-present', 'bun test --if-present',
  'mvn test -fn', 'mvn test --fail-never', 'mvn test -Dmaven.test.failure.ignore=true',
  'mvn test -Dmaven.test.failure.ignore', 'mvn test -DtestFailureIgnore=true', 'mvn test -DskipTests=1',
  'mvn test "-DskipTests"', "mvn test '-DskipTests'", 'mvn test "-DskipTests=true"', 'mvn test "-Dmaven.test.skip"',
  'ctest "-N"', "ctest '-N'", 'ctest --print-labels', 'ctest --list-presets',
  'gradle test -x "test"', 'gradle test --exclude-task "test"', 'gradle test "-x" test', 'gradle test -x :test', 'gradle test -xtest',
  'gradle test --exclude-task="test"', 'mvn test -DskipTests="true"', 'mvn test -Dmaven.test.failure.ignore="true"',
  'node --test --test-only=true', 'npm test --if-present="true"',
  'tox list', 'tox l', 'tox config', 'tox c', './tox list -e py',
  'node --test --test-only', "node --test --test-skip-pattern='.*'", 'node --test --test-skip-pattern=".+$"',
  'node --test --test-skip-pattern=^.*$', "node --test --test-skip-pattern 'a*'", "node --test --test-name-pattern='^$'",
  'pylint --exit-zero src', 'flake8 --exit-zero src', 'hadolint --no-fail Dockerfile',
  'golangci-lint run --issues-exit-code=0', 'golangci-lint run --issues-exit-code 0', 'eslint --no-error-on-unmatched-pattern "nope/**"',
  'ruff check --fix-only .', 'ruff check --add-noqa .', 'ruff check --fix .', 'eslint --fix src',
  'biome check --write .', 'oxlint --fix', 'stylelint --fix .', 'deno lint --fix', 'rubocop -a', 'rubocop -A',
  'markdownlint --fix .', 'swiftlint --fix', 'golangci-lint run --fix', 'cargo clippy --fix --allow-dirty', 'ktlint -F',
  'make test -n', 'make test -q', 'make test -t', 'just test -n',
  'vitest bench', 'npx vitest bench', 'vitest typecheck', 'jest --init', 'jest --listTests=true',
  'phpunit --list-groups', 'gradle test --continuous', 'gradle test -t', 'cargo run test',
  // Adversarial S5: H4/H5/H6/M7/M8 and small residuals must be ignored.
  "go test -run='^$' ./...", 'go test -run="^$" ./...', "go test --run='^$' ./...", "go test -skip='.*' ./...",
  'go test -skip=".*" ./...', "go test -skip='.*$' ./...", 'go test -count="0" ./...', "go test -count='0' ./...",
  "go test -run=TestReal -run='^$' ./...", 'go test -count=1 -count="0" ./...',
  'npm --dry-run --if-present test', 'npm --dry-run --if-present run test', 'npm --dry-run test --if-present',
  'npm --if-present --dry-run test', 'npm --dry-run --if-present --ignore-scripts test', 'npm --ignore-scripts --dry-run --if-present test',
  "go test -skip '(?s:.+)' ./...", "go test -skip '(?s:.+?)' ./...", "go test -skip '(?i:.+)' ./...", "go test -skip '(?m:.+)' ./...",
  "go test -skip '(?i:.)' ./...", "go test -skip '..*' ./...", "go test -skip '.{1,}' ./...", "go test -skip '\\w+' ./...",
  "go test -skip '\\S+' ./...", "go test -skip '(?:.|\\n)+' ./...", "go test -skip '(.+)' ./...", "go test -skip '(?:a|.+)' ./...",
  "go test -skip '[\\s\\S]{1,}' ./...",
  'ctest --show-only="json-v1"', "ctest --show-only='json-v1'", 'golangci-lint run --issues-exit-code="0"', "golangci-lint run --issues-exit-code='0'",
  'golangci-lint run --issues-exit-code=00', 'jest --passWithNoTests="true"', 'vitest run --passWithNoTests="true"',
  'npm test -- --passWithNoTests="true"', 'jest --listTests="true"', 'npm test -- --dry-run="true"', 'mocha --dry-run="true"',
  'mvn test -Dskip"Tests"=true', 'make test -nk', 'make test -sn', 'make test -qn', 'just test -vn',
  'node --test --test-skip-pattern="(?s:.+)"', 'node --test --test-skip-pattern=".+?"', 'node --test --test-skip-pattern="(?i:.+)"',
  'node --test --test-skip-pattern="(?m:.+)"', 'node --test --test-skip-pattern="(?i:.)"', 'node --test --test-skip-pattern="..*"',
  'node --test --test-skip-pattern=".{1,}"', 'node --test --test-skip-pattern="\\w+"', 'node --test --test-skip-pattern="\\S+"',
  'node --test --test-skip-pattern="(?:.|\\n)+"', 'eslint --fix=true src', 'ruff check --fix=true .', 'ktlint --format=true',
];

test('recognition covers additional real-world runners with a fixed label and runner token', (t) => {
  const { work, run } = setup(t);
  for (const [command, expectedLabel, expectedRunner] of RECOGNISED) {
    const result = run(command, 1, { stderr: output('boom') });
    assert.equal(result.kind, 'verify', `${command} should be observed as verification`);
    assert.equal(work().verify.label, expectedLabel, `${command} label`);
    assert.equal(work().verify.runner, expectedRunner, `${command} runner`);
  }
  // Label-only API stays compatible.
  for (const [command, expectedLabel] of RECOGNISED) assert.equal(label(command), expectedLabel, command);
  // Shell selection: the same text through a non-shell tool is never evidence.
  assert.equal(extractVerifyCommand({ name: 'read', arguments: { command: 'pytest' } }), undefined);
  assert.equal(extractVerifyCommand({ name: 'pwsh', arguments: { command: 'pytest', run_in_background: true } }), undefined);
});

test('writing formatters and look-alike script names are never verification evidence', (t) => {
  for (const command of NOT_EVIDENCE) assert.equal(label(command), undefined, command);
  const { work, text, run } = setup(t);
  for (const command of ['prettier --write .', 'ruff format .', 'black .', 'cargo fmt', 'python -m isort .']) {
    const result = run(command, 0);
    assert.equal(result.kind, 'ignored', command);
    assert.equal(work().verify, null, `${command} must not record a verdict`);
    assert.doesNotMatch(text(), /verify=(?:pass|fail|lint)/, command);
  }
});

test('no-op selectors and dry runs cannot produce passing evidence', (t) => {
  for (const command of NO_OPS) assert.equal(label(command), undefined, command);
  const { work, text, run } = setup(t);
  // Every listed no-op, observed with exit code 0, must stay invisible.
  for (const command of NO_OPS) {
    const result = run(command, 0);
    assert.equal(result.kind, 'ignored', `${command} -> ${JSON.stringify(result)}`);
    assert.equal(work().verify, null, `${command} must not record verification`);
    assert.equal(work().verifyPass, null, `${command} must not become a pass`);
    assert.doesNotMatch(text(), /verify=pass/, command);
  }
});

test('a no-op rerun neither clears an unresolved failure nor replaces its evidence', (t) => {
  const { work, text, finish, run } = setup(t);
  const unresolved = () => work().verifyFails.size === 1;

  assert.equal(run('go test ./...', 1, { stderr: output('go failed') }).status, 'fail');
  assert.equal(run("go test -run '^$' ./...", 0).kind, 'ignored');
  assert.ok(unresolved());
  assert.equal(work().verify.result, 'fail', 'the failed record is still the newest observation');
  assert.equal(work().verifyPass, null);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(go\) exit=1: go failed/);
  assert.match(finish(), /verify=fail/);
  assert.equal(run('go test ./...', 0).status, 'pass', 'the real command still clears it');
  assert.equal(work().verifyFails.size, 0);

  assert.equal(run('mvn test', 1, { stderr: output('mvn failed') }).status, 'fail');
  const seq = work().verifySeq;
  assert.equal(run('mvn test -DskipTests', 0).kind, 'ignored');
  assert.ok(unresolved());
  assert.equal(work().verifySeq, seq, 'ignored invocations do not create newer evidence');
  assert.match(text(), /\[ERR\] test\(mvn\) exit=1: mvn failed/);
  assert.equal(run('mvn test', 0).status, 'pass');

  assert.equal(run('.\u005cgradlew.bat test', 1, { stderr: output('gradle failed') }).status, 'fail');
  assert.equal(run('gradle test -x test', 0).kind, 'ignored');
  assert.ok(unresolved());
  assert.match(text(), /\[ERR\] test\(gradle\) exit=1: gradle failed/);
  assert.equal(run('gradle test', 0).status, 'pass');

  assert.equal(run('tox -e py312', 1, { stderr: output('tox failed') }).status, 'fail');
  assert.equal(run('tox -l', 0).kind, 'ignored');
  assert.ok(unresolved());
  assert.match(text(), /\[ERR\] test\(tox\) exit=1: tox failed/);
  assert.equal(run('tox -e py312', 0).status, 'pass');

  assert.equal(run('npm test', 1, { stderr: output('npm failed') }).status, 'fail');
  const passBeforeNoop = work().verifyPass;
  assert.equal(run('npm test -- --passWithNoTests', 0).kind, 'ignored');
  assert.ok(unresolved());
  assert.equal(work().verifyPass, passBeforeNoop, 'the earlier tox pass is untouched, no newer pass was recorded');
  assert.equal(work().verify.runner, 'npm', 'the failed npm record stays the newest observation');
  assert.equal(finish().includes('verify=fail'), true);
  assert.equal(run('npm test', 0).status, 'pass');
  assert.equal(work().verifyFails.size, 0);
  assert.equal(finish(), '');
});

test('real selectors and explicit enable flags stay evidence', (t) => {
  const { work, text, run } = setup(t);
  for (const [command, runner] of [
    ['go test -run TestAuth ./...', 'go'],
    ['go test -skip TestSlow ./...', 'go'],
    ['mvn test -DskipTests=false', 'mvn'],
    ['mvn -N test', 'mvn'],
    ['gradle test -x lint', 'gradle'],
    ['tox -e py312', 'tox'],
    ['ctest --output-on-failure', 'ctest'],
    ['pytest -n auto', 'pytest'],
    ['pytest --setup-show', 'pytest'],
  ]) {
    const result = run(command, 0);
    assert.equal(result.status, 'pass', command);
    assert.equal(work().verifyPass.label, 'test', command);
    assert.equal(work().verifyPass.runner, runner, command);
    assert.match(text(), /verify=pass/, command);
    assert.equal(work().verifyFails.size, 0, command);
  }
});

test('failure evidence names the runner family without leaking the invocation', (t) => {
  const { state, session, work, text, finish, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');

  run('npx jest --grep token=alpha', 1, { stderr: output('alpha failed') });
  assert.equal(work().verify.runner, 'jest');
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(jest\) exit=1: alpha failed/);
  assert.match(finish(), /\[ERR\] test\(jest\) exit=1: alpha failed/);
  const serialized = JSON.stringify(work().verify);
  assert.equal(serialized.includes('token=alpha'), false, 'no raw selector on the record');
  assert.equal(serialized.includes('--grep'), false, 'no raw flags on the record');
  assert.equal(text().includes('--grep'), false);
  assert.equal(text().includes('token=alpha'), false);

  // A failure in another class shows its own runner; clearing it restores the
  // still-unresolved test failure with its own runner.
  run('npx eslint src', 1, { stderr: output('eslint boom') });
  assert.match(text(), /verify=fail\(lint,test\)/);
  assert.match(text(), /\[ERR\] lint\(eslint\) exit=1: eslint boom/);
  run('npx eslint src', 0);
  assert.match(text(), /verify=fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(jest\) exit=1: alpha failed/);

  // Same class, another runner: the newest unresolved failure is the one kept
  // (bounded per class), and its runner is the one shown.
  run('pytest -q', 1, { stderr: output('pytest boom') });
  assert.equal(work().verifyFails.size, 1);
  assert.equal(work().verifyFails.get('test').runner, 'pytest');
  assert.match(text(), /\[ERR\] test\(pytest\) exit=1: pytest boom/);

  // Across a turn boundary the runner attribution stays with the prior failure.
  observeSessionEvent(state, session, { type: 'turn/start', data: { turn: 2 } });
  assert.match(text(), /verify=prior:fail\(test\)/);
  assert.match(text(), /\[ERR\] test\(pytest\) exit=1: pytest boom/);

  // A pass shows no runner chatter: the token stays verify=pass(test).
  run('pytest -q', 0);
  assert.match(text(), /verify=pass\(test\)/);
  assert.doesNotMatch(text(), /\[ERR\]/);
  assert.equal(text().includes('(pytest)'), false);
  assert.equal(finish(), '');
});

test('legacy records without a runner keep the old shape; malformed runner values are ignored', (t) => {
  const { work, text, write } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  const legacy = work();
  legacy.verify = { result: 'fail', label: 'test', at: 1, atCodeWrites: 1, turnEpoch: 0, exitCode: 1, tail: 'old boom' };
  legacy.verifyPass = null;
  legacy.verifySeq = 1;
  delete legacy.verifyFails;
  assert.match(text(), /\[ERR\] test exit=1: old boom/, 'no runner token when none was recorded');
  assert.doesNotMatch(text(), /\[ERR\] test\(/);

  // A tampered or legacy-shape record can never inject text through `runner`:
  // only the closed lowercase vocabulary is accepted.
  for (const bad of ['npm --token=secret', 'NPM', 'a b', 'x'.repeat(40), '../jest', '', null, 42]) {
    work().verifyFails = new Map([['test', { ...legacy.verify, runner: bad }]]);
    const rendered = text();
    assert.match(rendered, /\[ERR\] test exit=1: old boom/, JSON.stringify(bad));
    assert.equal(rendered.includes('secret'), false);
    assert.equal(rendered.includes('(NPM)'), false);
    assert.equal(rendered.includes('..'), false);
  }
  work().verifyFails = new Map([['test', { ...legacy.verify, runner: 'jest' }]]);
  assert.match(text(), /\[ERR\] test\(jest\) exit=1: old boom/);
});

test('tight budgets keep the runner attribution visible on the failure line', (t) => {
  const { state, work, write, run } = setup(t);
  write('src/app.js', 'export const value = 1;\n');
  run('npm test', 1, { stderr: output('1 test failed') });
  const tight = buildWorkContext(work(), { ...state.config, maxChars: 160 });
  assert.ok(tight.length <= 160);
  assert.match(tight.split('\n')[0], /^\[WORK\] wrote=1 verify=fail\(test\) lint=ok files=1 /);
  assert.match(tight, /\[ERR\] test\(npm\) exit=1: 1 test failed/);
});

test('directory spelling of the same workdir shares one scope; other directories stay distinct', {
  skip: process.platform !== 'win32',
}, (t) => {
  const { dir, work, text, invoke } = setup(t);
  const absA = path.join(dir, 'packages', 'a');
  const failA = () => invoke('pwsh', { command: 'npm test', workdir: 'packages/a' }, 1, { stderr: output('a failed') });
  failA();
  assert.match(work().verify.scope, /^[0-9a-f]{64}$/);

  const equivalent = [
    'packages/a',
    'packages/a/',
    'packages/a/.',
    '.\\packages\\a',
    absA,
    `${absA}\\`,
    `${absA}/`,
    `${absA.toUpperCase()}\\`,
    `${absA}\\sub\\..`,
  ];
  for (const workdir of equivalent) {
    failA();
    const result = invoke('pwsh', { command: 'npm test', workdir }, 0);
    assert.equal(result.status, 'pass', workdir);
    assert.equal(work().verifyFails.size, 0, `${workdir} should clear the packages/a failure`);
    assert.match(text(), /verify=pass\(test\)/, workdir);
  }

  const distinct = [
    ['pwsh', { command: 'npm test', workdir: 'packages/b' }],
    ['pwsh', { command: 'npm test', workdir: 'packages/ab' }],
    ['pwsh', { command: 'npm test', workdir: 'packages' }],
    ['pwsh', { command: 'npm test' }],
    ['pwsh', { command: 'npm test', workdir: '' }],
    ['pwsh', { command: 'npm test', workdir: 'packages/a ' }],
    ['pwsh', { command: 'npm test --silent', workdir: 'packages/a' }],
    ['bash', { command: 'npm test', workdir: 'packages/a' }],
  ];
  for (const [tool, args] of distinct) {
    failA();
    invoke(tool, args, 0);
    assert.equal(work().verifyFails.size, 1, `${JSON.stringify(args)} must not clear packages/a`);
    assert.match(text(), /verify=fail\(test\)/);
    assert.match(text(), /\[ERR\] test\(npm\) exit=1: a failed/);
  }
  assert.equal(text().includes(work().verify.scope), false, 'scope hash is never displayed');
});

test('trailing separators and roots normalise without merging different directories', {
  skip: process.platform !== 'win32',
}, (t) => {
  // Synthetic cwds: scope computation is pure string handling (no disk IO).
  const session = { id: 's-root', header: { agentPreset: 'zhao-yuanshen', origin: 'startup' } };
  const harness = (cwd, id) => {
    let n = 0;
    const state = createWorkState({}, { now: () => (n += 1), syntaxCheck: () => ({ ok: true }), cwdOf: () => cwd });
    const s = { ...session, id };
    const invoke = (args, exit) => observeToolResult(
      state, { name: 'pwsh', arguments: args, agent: { id: s.id, session: s } },
      success({ kind: 'foreground', exitCode: exit, timedOut: false, aborted: false }),
    );
    return { state, s, work: () => state.sessions.get(id), invoke };
  };

  // Drive root: `C:\`, `C:/` and the implicit cwd are one directory; a subdir
  // keeps its identity and its trailing separator is dropped.
  const a = harness('C:\\', 'root-a');
  a.invoke({ command: 'npm test', workdir: 'C:\\sub' }, 1);
  a.invoke({ command: 'npm test', workdir: 'C:/sub/' }, 0);
  assert.equal(a.work().verifyFails.size, 0, 'C:/sub/ is the same directory as C:\\sub');
  a.invoke({ command: 'npm test', workdir: 'C:\\sub' }, 1);
  a.invoke({ command: 'npm test' }, 0);
  assert.equal(a.work().verifyFails.size, 1, 'root is not the same directory as its subdir');
  const b = harness('C:\\', 'root-b');
  b.invoke({ command: 'npm test' }, 1);
  b.invoke({ command: 'npm test', workdir: 'C:/' }, 0);
  assert.equal(b.work().verifyFails.size, 0, 'C:/ equals the cwd root C:\\');
  const c = harness('D:\\repo', 'drive-c');
  c.invoke({ command: 'npm test' }, 1);
  c.invoke({ command: 'npm test', workdir: 'D:\\repo\\' }, 0);
  assert.equal(c.work().verifyFails.size, 0, 'cwd with a trailing separator is the same directory');

  // UNC share: the share root keeps its separator; a subdirectory drops its
  // trailing one, relative and absolute spellings agree.
  const u = harness('\\\\server\\share\\proj', 'unc-u');
  u.invoke({ command: 'npm test', workdir: 'sub' }, 1);
  u.invoke({ command: 'npm test', workdir: '\\\\server\\share\\proj\\sub\\' }, 0);
  assert.equal(u.work().verifyFails.size, 0, 'UNC subdir trailing separator normalises');
  u.invoke({ command: 'npm test' }, 1);
  u.invoke({ command: 'npm test', workdir: '\\\\server\\share\\proj' }, 0);
  assert.equal(u.work().verifyFails.size, 0, 'UNC cwd equals its spelled-out path');
  u.invoke({ command: 'npm test', workdir: '\\\\server\\share\\proj' }, 1);
  u.invoke({ command: 'npm test', workdir: '\\\\server\\share\\' }, 0);
  assert.equal(u.work().verifyFails.size, 1, 'share root is not the project directory');

  const r = harness('\\\\server\\share\\', 'unc-root');
  r.invoke({ command: 'npm test' }, 1);
  r.invoke({ command: 'npm test', workdir: '\\\\server\\share\\' }, 0);
  assert.equal(r.work().verifyFails.size, 0, 'UNC root keeps its trailing separator consistently');
});
