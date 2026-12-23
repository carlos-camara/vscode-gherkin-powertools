import { StepNode } from './graph';
import { StepAnalysisResult } from './stepAnalyzer';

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
