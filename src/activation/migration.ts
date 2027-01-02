import * as vscode from 'vscode';
import { logger } from '../logger';
import { formatRedactedCommandForLog, parseArgsStringToVector } from '../execution';
import { isWorkspaceTrusted } from '../utils/workspaceTrust';

/**
 * Executes all state cleanup and configuration migrations required 
 * for maintaining backwards compatibility with legacy configurations.
 * 
 * @param context The extension context
 */
export async function executeMigrations(context: vscode.ExtensionContext): Promise<void> {
    try {
        // Clear out any legacy state from the old recommendation prompt
        const stateKey = 'gherkinPowerTools.promptedPeekView';
        await context.globalState.update(stateKey, undefined);
    } catch (err) {
        logger.error(`Error clearing legacy global state during migration: ${err}`);
    }

    try {
        // Migrate legacy command configurations automatically on start
        await migrateLegacyExecutionSettings();
    } catch (err) {
        logger.error(`Error during legacy execution settings migration: ${err}`);
    }
}

/**
 * Automates the migration from the deprecated string-based `behave.command`
 * to the new structured `behave.execution` object setting without overwriting
 * any existing `behave.execution` value at the same configuration scope.
 */
export async function migrateLegacyExecutionSettings(): Promise<void> {
    const migrateScope = async (
        config: vscode.WorkspaceConfiguration,
        legacyValue: string | undefined,
        existingExecution: unknown,
        target: vscode.ConfigurationTarget
    ) => {
        if (legacyValue === undefined) {
            return;
        }
        const trimmed = typeof legacyValue === 'string' ? legacyValue.trim() : '';
        const hasExistingExecution = Boolean(
            existingExecution &&
            typeof existingExecution === 'object' &&
            !Array.isArray(existingExecution) &&
            typeof (existingExecution as { executable?: unknown }).executable === 'string' &&
            (existingExecution as { executable: string }).executable.trim().length > 0
        );
        if (trimmed && trimmed !== 'behave' && !hasExistingExecution) {
            const parts = parseArgsStringToVector(trimmed);
            if (parts.length > 0) {
                const executable = parts[0];
                const args = parts.slice(1);
                // Save to the new execution object before removing the legacy key so write failures never lose settings
                await config.update('execution', { executable, arguments: args }, target);
                logger.info(
                    `Migrated legacy behave.command "${formatRedactedCommandForLog(executable, args)}" to behave.execution at target ${target}.`
                );
            }
        }
        // Clean up the deprecated command key once migration succeeds (or when execution is already configured)
        await config.update('command', undefined, target);
    };

    const rootConfig = vscode.workspace.getConfiguration('gherkinPowerTools.behave');
    const commandInspection = rootConfig.inspect<string>('command');
    const executionInspection = rootConfig.inspect<{ executable?: string; arguments?: string[] }>('execution');

    if (commandInspection) {
        // Migrate global settings unconditionally; only migrate workspace settings when trusted.
        await migrateScope(
            rootConfig,
            commandInspection.globalValue,
            executionInspection?.globalValue,
            vscode.ConfigurationTarget.Global
        );
        if (isWorkspaceTrusted()) {
            await migrateScope(
                rootConfig,
                commandInspection.workspaceValue,
                executionInspection?.workspaceValue,
                vscode.ConfigurationTarget.Workspace
            );
        } else if (commandInspection.workspaceValue !== undefined) {
            logger.info('Deferred workspace behave.command migration until Workspace Trust is granted.');
        }
    }

    // Also migrate folder-scoped legacy `behave.command` in multi-root workspaces when trusted.
    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) {
        for (const folder of folders) {
            const folderConfig = vscode.workspace.getConfiguration('gherkinPowerTools.behave', folder.uri);
            if (!folderConfig || typeof folderConfig.inspect !== 'function') {
                continue;
            }
            const folderCommand = folderConfig.inspect<string>('command');
            if (folderCommand?.workspaceFolderValue === undefined) {
                continue;
            }
            if (!isWorkspaceTrusted()) {
                logger.info(`Deferred folder behave.command migration for "${folder.name}" until Workspace Trust is granted.`);
                continue;
            }
            const folderExecution = folderConfig.inspect<{ executable?: string; arguments?: string[] }>('execution');
            await migrateScope(
                folderConfig,
                folderCommand.workspaceFolderValue,
                folderExecution?.workspaceFolderValue,
                vscode.ConfigurationTarget.WorkspaceFolder
            );
        }
    }
}
