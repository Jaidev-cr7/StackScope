// The Java/Maven adapter.
//
// A Maven project frequently has no test suite at all: the CI step is the
// build itself (`mvn clean compile`). A compile error is therefore a real,
// reproducible failure, and "the build now succeeds" is the honest evidence a
// patch fixed it. This adapter names that build as the verification command.
//
// Safety rules, in the same spirit as the Node adapters:
//
//   - The command is a fixed argv array. Nothing from the workflow YAML, the
//     log, or the caller reaches it; the supported-command policy is the one
//     list below.
//   - The repository's own `mvnw` is deliberately NOT used. It is a
//     repository-controlled shell script that downloads a Maven distribution at
//     run time. The sandbox image ships a pinned Maven instead, so the command
//     that runs is the command this module named.
//   - `.mvn/extensions.xml` loads third-party code into Maven itself before any
//     build step runs. The provisioner refuses a project that declares one
//     rather than provisioning it.
//   - The test phase runs `-o` (offline). Dependencies are provisioned once,
//     inside the egress sandbox, into a repository directory under the
//     workspace; after that the container has no network at all.
import {
  ECOSYSTEMS,
  INSTALL_TIMEOUT_MS,
  fileSetOf,
  makePlan,
  unsupportedPlan,
} from './types.js';

export const MAVEN_ECOSYSTEM = ECOSYSTEMS.JAVA;
export const MAVEN_ADAPTER_ID = 'java-maven-build';

/** The Maven repository inside the workspace, shared by setup and build. */
export const MAVEN_LOCAL_REPOSITORY = '/workspace/.stackscope-deps/m2';

/** The Maven Central hosts the provisioning proxy may reach for Java. */
export const MAVEN_REGISTRY_HOSTS = Object.freeze(['repo.maven.apache.org', 'repo1.maven.org']);

const COMMON_FLAGS = Object.freeze(['-B', '--no-transfer-progress', `-Dmaven.repo.local=${MAVEN_LOCAL_REPOSITORY}`]);

/** The CI command the verification mirrors, for the record. */
export const MAVEN_CI_COMMAND = 'mvn -B --no-transfer-progress clean compile';

export const MAVEN_INSTALL_POLICY = Object.freeze({
  allowLifecycleScripts: false,
  networkRequired: true,
  timeoutMs: INSTALL_TIMEOUT_MS,
});

export const adapter = {
  id: MAVEN_ADAPTER_ID,
  ecosystem: MAVEN_ECOSYSTEM,
  name: 'Java (Apache Maven build)',
  priority: 50,

  detect(ctx) {
    return fileSetOf(ctx).has('pom.xml');
  },

  async resolvePlan(ctx) {
    const pom = ctx.readFile ? await ctx.readFile('pom.xml') : null;
    if (typeof pom !== 'string' || !pom.trim()) {
      return unsupportedPlan({
        ecosystem: MAVEN_ECOSYSTEM,
        adapterId: MAVEN_ADAPTER_ID,
        reason: 'pom.xml could not be read, so no Maven build command was named.',
      });
    }

    // `.mvn/extensions.xml` is refused by the provisioner, which inspects the
    // checkout directly (the checkout reader hides dotfiles from adapters).

    return makePlan({
      supported: true,
      adapterId: MAVEN_ADAPTER_ID,
      ecosystem: MAVEN_ECOSYSTEM,
      command: ['mvn'],
      args: [...COMMON_FLAGS, '-o', 'clean', 'compile'],
      requiresInstall: true,
      install: { command: ['mvn'], args: [...COMMON_FLAGS, 'dependency:go-offline'] },
      installPolicy: MAVEN_INSTALL_POLICY,
      targets: null,
    });
  },
};

export default adapter;
