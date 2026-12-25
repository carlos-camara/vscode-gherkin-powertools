const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');

function fail(msg) {
  console.error(`❌ CONFIG SYNC ERROR: ${msg}`);
  process.exit(1);
}

console.log('🔍 Checking configuration synchronization across codebase...');

// 1. Load package.json contributes.configuration
const packageJsonPath = path.join(rootDir, 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
const pkgProps = packageJson.contributes?.configuration?.properties;

if (!pkgProps) {
  fail('package.json does not contain contributes.configuration.properties');
}

// 2. Load JSON Schema
const schemaPath = path.join(rootDir, 'gherkin-powertools.schema.json');
const jsonSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

// 3. Expected setting definitions from CONFIG_SCHEMA_CONTRACT
const expectedSettings = [
  {
    key: 'gherkinPowerTools.framework',
    section: 'framework',
    prop: null,
    type: 'string',
    schemaType: 'string',
    scope: 'resource',
    default: 'auto',
    enum: ['auto', 'behave', 'pytest-bdd']
  },
  {
    key: 'gherkinPowerTools.featureRoots',
    section: 'featureRoots',
    prop: null,
    type: 'array',
    schemaType: 'array',
    scope: 'resource',
    default: []
  },
  {
    key: 'gherkinPowerTools.indentation.steps',
    section: 'indentation',
    prop: 'steps',
    type: 'number',
    schemaType: 'integer',
    default: 4
  },
  {
    key: 'gherkinPowerTools.tables.alignToKeyword',
    section: 'tables',
    prop: 'alignToKeyword',
    type: 'boolean',
    schemaType: 'boolean',
    default: true
  },
  {
    key: 'gherkinPowerTools.docStrings.alignToKeyword',
    section: 'docStrings',
    prop: 'alignToKeyword',
    type: 'boolean',
    schemaType: 'boolean',
    default: true
  },
  {
    key: 'gherkinPowerTools.docStrings.formatJson',
    section: 'docStrings',
    prop: 'formatJson',
    type: 'string',
    schemaType: 'string',
    default: 'auto',
    enum: ['tagged', 'auto', 'off']
  },
  {
    key: 'gherkinPowerTools.formatter.enabled',
    section: 'formatter',
    prop: 'enabled',
    type: 'boolean',
    schemaType: 'boolean',
    default: true
  },
  {
    key: 'gherkinPowerTools.linter.enabled',
    section: 'linter',
    prop: 'enabled',
    type: 'boolean',
    schemaType: 'boolean',
    default: true
  },
  {
    key: 'gherkinPowerTools.execution.showStepDurations',
    section: 'execution',
    prop: 'showStepDurations',
    type: 'boolean',
    schemaType: null,
    default: true
  },
  {
    key: 'gherkinPowerTools.execution.slowStepThresholdMs',
    section: 'execution',
    prop: 'slowStepThresholdMs',
    type: 'number',
    schemaType: null,
    default: 1000
  },
  {
    key: 'gherkinPowerTools.execution.autoOpenInspector',
    section: 'execution',
    prop: 'autoOpenInspector',
    type: 'boolean',
    schemaType: null,
    default: false
  },
  {
    key: 'gherkinPowerTools.inlayHints.enabled',
    section: 'inlayHints',
    prop: 'enabled',
    type: 'boolean',
    schemaType: null,
    default: true
  },
  {
    key: 'gherkinPowerTools.tags.format',
    section: 'tags',
    prop: 'format',
    type: 'string',
    schemaType: 'string',
    default: 'wrap',
    enum: ['wrap', 'singleLine']
  },
  {
    key: 'gherkinPowerTools.tags.sort',
    section: 'tags',
    prop: 'sort',
    type: 'string',
    schemaType: 'string',
    default: 'preserve',
    enum: ['preserve', 'alphabetical']
  },
  {
    key: 'gherkinPowerTools.emptyLines.betweenScenarios',
    section: 'emptyLines',
    prop: 'betweenScenarios',
    type: 'number',
    schemaType: 'integer',
    default: 1
  },
  {
    key: 'gherkinPowerTools.behave.stepGlobs',
    section: 'behave',
    prop: 'stepGlobs',
    type: 'array',
    schemaType: 'array',
    default: ["**/steps/**/*.py", "**/features/steps/**/*.py"]
  },
  {
    key: 'gherkinPowerTools.behave.ignoreGlobs',
    section: 'behave',
    prop: 'ignoreGlobs',
    type: 'array',
    schemaType: 'array',
    default: ["**/node_modules/**", "**/.venv/**", "**/venv/**", "**/env/**", "**/.git/**"]
  },
  {
    key: 'gherkinPowerTools.behave.additionalArguments',
    section: 'behave',
    prop: 'additionalArguments',
    type: 'array',
    schemaType: 'array',
    default: []
  },

  {
    key: 'gherkinPowerTools.behave.execution',
    section: 'behave',
    prop: 'execution',
    type: 'object',
    schemaType: 'object',
    default: { executable: 'behave', arguments: [] }
  },
  {
    key: 'gherkinPowerTools.behave.localExecutable',
    section: 'behave',
    prop: 'localExecutable', // Not in schema, handled specially
    type: 'string',
    schemaType: null,
    default: undefined
  },
  {
    key: 'gherkinPowerTools.pytest.rootDir',
    section: 'pytest',
    prop: 'rootDir',
    type: 'string',
    schemaType: 'string',
    scope: 'resource',
    default: ''
  },
  {
    key: 'gherkinPowerTools.pytest.configFile',
    section: 'pytest',
    prop: 'configFile',
    type: 'string',
    schemaType: 'string',
    scope: 'resource',
    default: ''
  },
  {
    key: 'gherkinPowerTools.pytest.pythonInterpreter',
    section: 'pytest',
    prop: 'pythonInterpreter',
    type: 'string',
    schemaType: 'string',
    scope: 'resource',
    default: ''
  },
  {
    key: 'gherkinPowerTools.pytest.additionalArguments',
    section: 'pytest',
    prop: 'additionalArguments',
    type: 'array',
    schemaType: 'array',
    scope: 'resource',
    default: []
  }
];

// Check package.json configuration
for (const s of expectedSettings) {
  const p = pkgProps[s.key];
  if (!p) {
    fail(`Setting "${s.key}" missing in package.json contributes.configuration`);
  }
  if (p.type !== s.type) {
    fail(`Type mismatch in package.json for "${s.key}": expected ${s.type}, got ${p.type}`);
  }
  if (s.scope && p.scope !== s.scope) {
    fail(`Scope mismatch in package.json for "${s.key}": expected ${s.scope}, got ${p.scope}`);
  }
  if (s.enum && JSON.stringify(p.enum) !== JSON.stringify(s.enum)) {
    fail(`Enum mismatch in package.json for "${s.key}": expected ${JSON.stringify(s.enum)}, got ${JSON.stringify(p.enum)}`);
  }
  if (s.default !== undefined && JSON.stringify(p.default) !== JSON.stringify(s.default)) {
    fail(`Default mismatch in package.json for "${s.key}": expected ${JSON.stringify(s.default)}, got ${JSON.stringify(p.default)}`);
  }
}

// Check JSON schema (gherkin-powertools.schema.json)
for (const s of expectedSettings) {
  if (s.schemaType === null) continue; // Skip settings not intended for project schema

  const sectionObj = jsonSchema.properties?.[s.section];
  if (!sectionObj) {
    fail(`Section "${s.section}" missing in gherkin-powertools.schema.json`);
  }
  const p = s.prop === null ? sectionObj : sectionObj.properties?.[s.prop];
  const label = s.prop === null ? s.section : `${s.section}.${s.prop}`;
  if (!p) {
    fail(`Property "${label}" missing in gherkin-powertools.schema.json`);
  }
  if (p.type !== s.schemaType) {
    fail(`Type mismatch in JSON schema for "${label}": expected ${s.schemaType}, got ${p.type}`);
  }
  if (s.enum && JSON.stringify(p.enum) !== JSON.stringify(s.enum)) {
    fail(`Enum mismatch in JSON schema for "${label}": expected ${JSON.stringify(s.enum)}, got ${JSON.stringify(p.enum)}`);
  }
  if (JSON.stringify(p.default) !== JSON.stringify(s.default)) {
    fail(`Default mismatch in JSON schema for "${label}": expected ${JSON.stringify(s.default)}, got ${JSON.stringify(p.default)}`);
  }
}

// Check restrictedConfigurations in package.json for execution-sensitive settings
const restrictedConfigs = packageJson.capabilities?.untrustedWorkspaces?.restrictedConfigurations;
if (!Array.isArray(restrictedConfigs)) {
  fail('package.json capabilities.untrustedWorkspaces.restrictedConfigurations must be an array');
}
for (const restrictedKey of [
  'gherkinPowerTools.behave.execution',
  'gherkinPowerTools.behave.localExecutable',
  'gherkinPowerTools.behave.additionalArguments',
  'gherkinPowerTools.pytest.rootDir',
  'gherkinPowerTools.pytest.configFile',
  'gherkinPowerTools.pytest.pythonInterpreter',
  'gherkinPowerTools.pytest.additionalArguments'
]) {
  if (!restrictedConfigs.includes(restrictedKey)) {
    fail(`Execution-sensitive setting "${restrictedKey}" missing in package.json capabilities.untrustedWorkspaces.restrictedConfigurations`);
  }
}

// Check docs/configuration.md
const docsConfigPath = path.join(rootDir, 'docs', 'configuration.md');
const docsConfigContent = fs.readFileSync(docsConfigPath, 'utf8');

for (const s of expectedSettings) {
  if (!docsConfigContent.includes(s.key)) {
    fail(`Setting "${s.key}" not documented in docs/configuration.md`);
  }
}

// Check unified rules object threshold schema parity across package.json and JSON schema
const pkgRulesObjSchema = pkgProps['gherkinPowerTools.rules']?.additionalProperties?.anyOf?.find(s => s.type === 'object');
const jsonRulesObjSchema = jsonSchema.properties?.rules?.definitions?.ruleConfig?.anyOf?.find(s => s.type === 'object');
if (!pkgRulesObjSchema || !jsonRulesObjSchema) {
  fail('Unified object rule schema missing in package.json or gherkin-powertools.schema.json');
}
for (const thresholdKey of ['severity', 'maxSteps', 'maxTags', 'maxFeatureTags', 'maxScenarioTags', 'params']) {
  if (!pkgRulesObjSchema.properties?.[thresholdKey]) {
    fail(`Rule threshold property "${thresholdKey}" missing in package.json gherkinPowerTools.rules`);
  }
  if (!jsonRulesObjSchema.properties?.[thresholdKey]) {
    fail(`Rule threshold property "${thresholdKey}" missing in gherkin-powertools.schema.json rules.definitions.ruleConfig`);
  }
}

// Check project configuration filename parity between package.json jsonValidation and src/projectConfigResolution.ts
const resolutionSourcePath = path.join(rootDir, 'src', 'projectConfigResolution.ts');
const resolutionSource = fs.readFileSync(resolutionSourcePath, 'utf8');
const namesBlockMatch = resolutionSource.match(/export const PROJECT_CONFIG_FILENAMES\s*=\s*\[([\s\S]*?)\]\s*as const/);
if (!namesBlockMatch) {
  fail('Could not locate PROJECT_CONFIG_FILENAMES in src/projectConfigResolution.ts');
}
const canonicalConfigNames = Array.from(namesBlockMatch[1].matchAll(/['"]([^'"]+)['"]/g)).map(m => m[1]);
const expectedFileMatch = canonicalConfigNames.map(name => `/${name}`);
const projectSchemaValidation = (packageJson.contributes?.jsonValidation || []).find(
  entry => entry && entry.url === './gherkin-powertools.schema.json'
);
if (!projectSchemaValidation || !Array.isArray(projectSchemaValidation.fileMatch)) {
  fail('Missing contributes.jsonValidation entry for ./gherkin-powertools.schema.json in package.json');
}
if (JSON.stringify(projectSchemaValidation.fileMatch) !== JSON.stringify(expectedFileMatch)) {
  fail(
    `package.json jsonValidation fileMatch mismatch: expected ${JSON.stringify(expectedFileMatch)}, got ${JSON.stringify(projectSchemaValidation.fileMatch)}`
  );
}

console.log('✅ Configuration synchronization check PASSED!');
