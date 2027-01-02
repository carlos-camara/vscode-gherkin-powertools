const { defineConfig } = require('@vscode/test-cli');
const path = require('path');

module.exports = defineConfig([
  {
    label: 'unitTests',
    files: 'out/test/suite/**/*.test.js',
    version: '1.93.0',
    workspaceFolder: './',
    mocha: {
      ui: 'tdd',
      timeout: 20000,
      reporter: 'mocha-multi-reporters',
      reporterOptions: {
        reporterEnabled: 'spec, mocha-junit-reporter',
        mochaJunitReporterReporterOptions: {
          mochaFile: path.join(__dirname, 'test-results', 'unit-test-results.xml')
        }
      }
    },
    coverage: {
      exclude: ['dist/**', 'scripts/**', 'out/**', 'src/test/**', '**/*.js'],
      include: ['src/**/*.ts']
    }
  },
  {
    label: 'e2eTests',
    files: 'out/test/e2e/**/*.test.js',
    version: '1.93.0',
    workspaceFolder: './',
    mocha: {
      ui: 'tdd',
      timeout: 20000,
      reporter: 'mocha-multi-reporters',
      reporterOptions: {
        reporterEnabled: 'spec, mocha-junit-reporter',
        mochaJunitReporterReporterOptions: {
          mochaFile: path.join(__dirname, 'test-results', 'e2e-test-results.xml')
        }
      }
    }
  },
  {
    label: 'stableCompatTests',
    files: [
      'out/test/suite/stableVscodeCompatibility.test.js',
      'out/test/suite/minVscodeCompatibility.test.js',
      'out/test/suite/themeValidationAudit.test.js',
      'out/test/suite/executionInspectorWebviewIntegration.test.js',
      'out/test/suite/executionStateMachineRegression.test.js',
      'out/test/suite/scenarioOutlineResultsRegression.test.js',
      'out/test/suite/crossPlatformRegression.test.js',
      'out/test/suite/workspaceTrustEnforcement.test.js',
      'out/test/suite/testController.test.js',
      'out/test/suite/pytestBddExecutionAdapter.test.js',
      'out/test/suite/mixedWorkspacePlatformMatrix.test.js',
      'out/test/suite/behaveSharedRegressionGuard.test.js',
      'out/test/suite/multiFrameworkUxAccessibility.test.js'
    ],
    version: 'stable',
    workspaceFolder: './',
    mocha: {
      ui: 'tdd',
      timeout: 20000,
      reporter: 'mocha-multi-reporters',
      reporterOptions: {
        reporterEnabled: 'spec, mocha-junit-reporter',
        mochaJunitReporterReporterOptions: {
          mochaFile: path.join(__dirname, 'test-results', 'stable-compat-test-results.xml')
        }
      }
    }
  },
  {
    label: 'pythonBddMatrixTests',
    files: [
      'out/test/suite/mixedWorkspacePlatformMatrix.test.js',
      'out/test/suite/pythonBddFixtureContracts.test.js',
      'out/test/suite/generatedStepDefinitionsValidation.test.js',
      'out/test/suite/toolchainMatrix.test.js',
      'out/test/suite/pytestBddReadiness.test.js',
      'out/test/suite/pytestBddStepMatcher.test.js',
      'out/test/suite/pytestWorkspaceAnalytics.test.js',
      'out/test/suite/backgroundRuleInheritance.test.js',
      'out/test/suite/pytestBddCollection.test.js',
      'out/test/suite/pytestBddExecutionAdapter.test.js',
      'out/test/suite/pytestBddExecutionRetention.test.js',
      'out/test/suite/pytestBddReporter.test.js',
      'out/test/suite/pytestBddSelectionAndRerun.test.js',
      'out/test/suite/pythonRuntimeOrchestration.test.js',
      'out/test/suite/pytestBddTestExplorer.test.js',
      'out/test/suite/crossPlatformRegression.test.js',
      'out/test/suite/multiRootConcurrentExecution.test.js',
      'out/test/suite/remoteWorkspaceCompatibility.test.js'
    ],
    version: '1.93.0',
    workspaceFolder: './',
    mocha: {
      ui: 'tdd',
      timeout: 30000,
      reporter: 'mocha-multi-reporters',
      reporterOptions: {
        reporterEnabled: 'spec, mocha-junit-reporter',
        mochaJunitReporterReporterOptions: {
          mochaFile: path.join(__dirname, 'test-results', 'python-bdd-matrix-test-results.xml')
        }
      }
    }
  }
]);
