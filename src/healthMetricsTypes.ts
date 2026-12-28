import { StepNode } from './graph';
import { StepAnalysisResult } from './stepAnalyzer';

export interface WorkspaceFrameworkUncertainty {
    readonly kind: string;
    readonly uri: string;
    readonly line?: number;
    readonly message: string;
}

export interface WorkspaceFrameworkHealthSummary {
    readonly frameworksDetected: readonly ('behave' | 'pytest-bdd')[];
    readonly featureCountsByFramework: {
        readonly behave: number;
        readonly pytestBdd: number;
        readonly ambiguous: number;
    };
    readonly staticCompleteness: 'complete' | 'partial';
    readonly uncertainStepCount: number;
    readonly unboundFeatureCount: number;
    readonly dynamicBindingCount: number;
    readonly uncertainties: readonly WorkspaceFrameworkUncertainty[];
}

/**
 * Aggregated workspace health metrics shared across `statistics.ts`,
 * `antiPatternEngine.ts`, `history.ts`, and CLI reporters (`sarif.ts`).
 *
 * Extracted into a dedicated leaf types module to break the circular dependency
 * cycle between `statistics.ts`, `antiPatternEngine.ts`, and `history.ts`.
 */
export interface ProjectHealthMetrics {
    totalFiles: number;
    totalFeatures: number;
    totalScenarios: number;
    totalBackgrounds: number;
    totalSteps: number;
    totalTags: number;

    averageScenarioLength: number;
    averageBackgroundLength: number;

    largestFeatures: { uri: string; name: string; size: number; line?: number }[];
    largestScenarios: { uri: string; line: number; name: string; size: number }[];

    undefinedSteps: StepNode[];
    tagFrequencies: { name: string; count: number; files: string[] }[];

    stepAnalysis: StepAnalysisResult;
    parseErrors: { uri: string; errors: any[] }[];
    /** Optional multi-framework ownership and static completeness summary (populated when framework-aware routing is active). */
    frameworkSummary?: WorkspaceFrameworkHealthSummary;

    scores: {
        complexity: number;
        maintainability: number;
        health: number;
        maintainabilityPenalties: { unused: number; duplicate: number; undefined: number };
        complexityPenalties: {
            scenarioLength: number;
            largestScenario: number;
            backgroundLength: number;
            largestFeature: number;
        };
    };
}
