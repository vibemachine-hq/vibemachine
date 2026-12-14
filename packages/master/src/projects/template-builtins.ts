/**
 * Built-in project templates (SPEC §17.14, task VM-777). Every template starts from the generic workspace files of
 * `template.ts` (rules, Dockerfile, README, .gitignore); a template's own files replace those with the same path.
 * Dockerfiles extend `vibemachine-run` (Node 22 with pnpm/yarn, Python 3 with uv, build tools and git are already
 * there); `setup.sh` runs once per node and version on host runs (SPEC §3.1, task VM-35).
 */
import type { ProjectTemplateBundleInput, TemplateSampleTask } from '@vibem/shared';

export interface BuiltinTemplate {
  name: string;
  title: string;
  description: string;
  bundle: ProjectTemplateBundleInput;
  /** A small first task a new project may start with (VM-1657). */
  sample_task?: TemplateSampleTask;
}

/** The sample task of templates with tests (VM-1657). */
const testsSample: TemplateSampleTask = {
  title: 'Run the tests and fix one failure',
  description:
    'A first task to see a run end to end: run the test suite, pick one failing test (or, if all pass, one ' +
    'missing test for an untested function), fix it, and describe what you did in the handoff.',
  acceptance: ['the test suite runs', 'one failing test is fixed or one missing test is added, and it passes'],
};

const dockerfile = (comment: string, body = '') =>
  `# Project run image (SPEC §3.1): ${comment}\nFROM vibemachine-run:latest\n${body}`;

export const BUILTIN_TEMPLATE_LIST: readonly BuiltinTemplate[] = [
  {
    name: 'generic',
    title: 'Generic',
    description: 'A workspace repo with agent rules and the run image; nothing language-specific.',
    sample_task: {
      title: 'Add a README section',
      description:
        'A first task to see a run end to end: add a "Getting started" section to README.md that says what this ' +
        'project is for and how to run or read it, from what the repository holds today.',
      acceptance: ['README.md has a "Getting started" section', 'it matches what the repository holds'],
    },
    bundle: {},
  },
  {
    name: 'node-ts',
    title: 'Node.js + TypeScript',
    description: 'Node 22 with pnpm, TypeScript, Vitest; targeted tests before each commit.',
    sample_task: testsSample,
    bundle: {
      files: [
        {
          path: '.vibemachine/Dockerfile',
          content: dockerfile('Node 22, pnpm and yarn come with vibemachine-run.'),
        },
        { path: '.vibemachine/setup.sh', content: 'set -e\ncorepack enable >/dev/null 2>&1 || true\npnpm install\n' },
        {
          path: '.gitignore',
          content:
            'node_modules/\ndist/\ncoverage/\n.env\n.env.*\n# generated from .vibemachine/rules.md at run start\n/CLAUDE.md\n/AGENTS.md\n',
        },
      ],
      config: {
        // The project's verification level (VM-1756): a project choice that wins over verification keys the
        // global layer sets.
        verification: { level: 'standard' },
      },
      // The template's run instructions are the new project's dev rules (VM-1735).
      prompts: [
        {
          name: 'rules.dev',
          body:
            'Node.js + TypeScript project: pnpm for packages (commit pnpm-lock.yaml), strict TypeScript, Vitest ' +
            'tests next to the code. Run `pnpm test` for the files you changed and `pnpm typecheck` before committing.',
        },
      ],
      milestones: [
        {
          title: 'Skeleton',
          acceptance: [
            'pnpm install, pnpm build, pnpm test and pnpm lint pass on a fresh checkout',
            'README explains how to run it',
          ],
        },
        { title: 'First feature', acceptance: ['The first user-visible feature works and is covered by tests'] },
      ],
    },
  },
  {
    name: 'python-uv',
    title: 'Python (uv)',
    description: 'Python with uv for environments and dependencies, pytest and ruff.',
    sample_task: testsSample,
    bundle: {
      files: [
        {
          path: '.vibemachine/Dockerfile',
          content: dockerfile('Python 3 and uv come with vibemachine-run.', 'ENV UV_PYTHON_PREFERENCE=only-system\n'),
        },
        { path: '.vibemachine/setup.sh', content: 'set -e\nuv sync\n' },
        {
          path: '.gitignore',
          content:
            '.venv/\n__pycache__/\n*.pyc\n.pytest_cache/\n.ruff_cache/\ndist/\n.env\n.env.*\n# generated from .vibemachine/rules.md at run start\n/CLAUDE.md\n/AGENTS.md\n',
        },
      ],
      config: {
        // The project's verification level (VM-1756): a project choice that wins over verification keys the
        // global layer sets.
        verification: { level: 'standard' },
      },
      // The template's run instructions are the new project's dev rules (VM-1735).
      prompts: [
        {
          name: 'rules.dev',
          body:
            'Python project managed with uv: `uv add <pkg>` for dependencies (commit uv.lock), `uv run pytest` for ' +
            'tests, `uv run ruff check` and `uv run ruff format` before committing. Never pip install into the system.',
        },
      ],
      milestones: [
        {
          title: 'Skeleton',
          acceptance: [
            'uv sync, uv run pytest and uv run ruff check pass on a fresh checkout',
            'README explains how to run it',
          ],
        },
        { title: 'First feature', acceptance: ['The first user-visible feature works and is covered by pytest tests'] },
      ],
    },
  },
  {
    name: 'rust',
    title: 'Rust',
    description: 'Rust stable via rustup with clippy and rustfmt; cargo test before each commit.',
    sample_task: testsSample,
    bundle: {
      files: [
        {
          path: '.vibemachine/Dockerfile',
          content: dockerfile(
            'Rust stable (rustup, minimal profile + clippy, rustfmt).',
            'USER root\n' +
              'ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH\n' +
              'RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal ' +
              '--component clippy,rustfmt \\\n && chmod -R a+rwX /usr/local/rustup /usr/local/cargo\n',
          ),
        },
        { path: '.vibemachine/setup.sh', content: 'set -e\ncargo fetch\n' },
        {
          path: '.gitignore',
          content:
            'target/\n.env\n.env.*\n# generated from .vibemachine/rules.md at run start\n/CLAUDE.md\n/AGENTS.md\n',
        },
      ],
      config: {
        // The project's verification level (VM-1756): a project choice that wins over verification keys the
        // global layer sets.
        verification: { level: 'standard' },
      },
      // The template's run instructions are the new project's dev rules (VM-1735).
      prompts: [
        {
          name: 'rules.dev',
          body:
            'Rust project: `cargo test` for the crates you changed, `cargo clippy -- -D warnings` and `cargo fmt` ' +
            'before committing; commit Cargo.lock for binaries. Use the project cache for CARGO_HOME downloads.',
        },
      ],
      milestones: [
        { title: 'Skeleton', acceptance: ['cargo build, cargo test and cargo clippy pass on a fresh checkout'] },
        { title: 'First feature', acceptance: ['The first user-visible feature works and is covered by tests'] },
      ],
    },
  },
  {
    name: 'android',
    title: 'Android (Gradle)',
    description: 'Android app with the Gradle wrapper, JDK 17 and the Android SDK command-line tools.',
    sample_task: testsSample,
    bundle: {
      files: [
        {
          path: '.vibemachine/Dockerfile',
          content: dockerfile(
            'JDK 17 and the Android SDK command-line tools (platform 35, build-tools 35.0.0).',
            'USER root\n' +
              'ENV ANDROID_HOME=/opt/android-sdk ANDROID_SDK_ROOT=/opt/android-sdk\n' +
              'ENV PATH=$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH\n' +
              'RUN apt-get update && apt-get install -y --no-install-recommends openjdk-17-jdk-headless \\\n' +
              ' && rm -rf /var/lib/apt/lists/* \\\n' +
              ' && mkdir -p $ANDROID_HOME/cmdline-tools \\\n' +
              ' && curl -fsSL -o /tmp/tools.zip https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip \\\n' +
              ' && unzip -q /tmp/tools.zip -d $ANDROID_HOME/cmdline-tools && mv $ANDROID_HOME/cmdline-tools/cmdline-tools $ANDROID_HOME/cmdline-tools/latest \\\n' +
              ' && rm /tmp/tools.zip \\\n' +
              ' && yes | sdkmanager --licenses >/dev/null && sdkmanager "platforms;android-35" "build-tools;35.0.0" "platform-tools" \\\n' +
              ' && chmod -R a+rwX $ANDROID_HOME\n',
          ),
        },
        { path: '.vibemachine/setup.sh', content: 'set -e\n[ -x ./gradlew ] && ./gradlew --version || true\n' },
        {
          path: '.gitignore',
          content:
            '.gradle/\nbuild/\nlocal.properties\n*.keystore\n.idea/\n.env\n.env.*\n# generated from .vibemachine/rules.md at run start\n/CLAUDE.md\n/AGENTS.md\n',
        },
      ],
      config: {
        // The project's verification level (VM-1756), with no browser checks in dev runs as its exception.
        verification: { level: 'standard' },
        prompt_builder: {
          dev: {
            ui_checks: 'off',
          },
        },
      },
      // The template's run instructions are the new project's dev rules (VM-1735).
      prompts: [
        {
          name: 'rules.dev',
          body:
            'Android app built with the Gradle wrapper: `./gradlew testDebugUnitTest` and `./gradlew lint` for your ' +
            'changes, `./gradlew assembleDebug` before finishing. Never commit keystores or local.properties.',
        },
      ],
      milestones: [
        {
          title: 'Skeleton',
          acceptance: ['./gradlew assembleDebug and ./gradlew testDebugUnitTest pass on a fresh checkout'],
        },
        { title: 'First screen', acceptance: ['The first screen works on an emulator or device and has unit tests'] },
      ],
    },
  },
  {
    name: 'docs-only',
    title: 'Documents only',
    description: 'Writing and research in Markdown: no build, no browser checks, no full test gate.',
    sample_task: {
      title: 'Add a README section',
      description:
        'A first task to see a run end to end: add a "Getting started" section to README.md that says what this ' +
        'project is for and how to run or read it, from what the repository holds today.',
      acceptance: ['README.md has a "Getting started" section', 'it matches what the repository holds'],
    },
    bundle: {
      files: [
        {
          path: 'docs/README.md',
          content: '# Documents\n\nThe documents of this project live here, one Markdown file per topic.\n',
        },
      ],
      config: {
        prompt_builder: {
          dev: {
            verification: 'minimal',
            ui_checks: 'off',
          },
        },
      },
      // The template's run instructions are the new project's dev rules (VM-1735).
      prompts: [
        {
          name: 'rules.dev',
          body:
            'Documents project: write Markdown under docs/, keep one topic per file, link related files and cite ' +
            'sources. There is no code to test; proofread before committing.',
        },
      ],
      milestones: [
        { title: 'Outline', acceptance: ['docs/README.md lists every planned document with a one-line summary'] },
        { title: 'First draft', acceptance: ['Every planned document has a complete first draft'] },
      ],
    },
  },
];
