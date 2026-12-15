// @ts-check

export const AGENT_API_VERSION = 1;

/**
 * @typedef {{
 *   getRevision: () => number,
 *   getState: () => unknown,
 *   getChoices: () => unknown,
 *   getPresets: () => unknown,
 *   getLogs: (options: unknown) => unknown,
 *   launch: (options: unknown) => unknown,
 *   target: (options: unknown) => unknown,
 *   restartAll: () => unknown,
 *   stop: () => unknown,
 *   addBackend: (options: unknown) => unknown,
 *   savePreset: (options: unknown) => unknown,
 *   renamePreset: (options: unknown) => unknown,
 *   deletePreset: (options: unknown) => unknown,
 *   waitFor: (options: unknown) => unknown,
 *   getControlPolicy: () => string,
 *   approve: (operation: string, args: unknown) => boolean | Promise<boolean>
 * }} AgentApiDependencies
 */

export class AgentApiError extends Error {
    /** @param {string} code @param {string} message @param {{ retryable?: boolean }} [options] */
    constructor(code, message, { retryable = false } = {}) {
        super(message);
        this.name = 'AgentApiError';
        this.code = code;
        this.retryable = retryable;
    }
}

/**
 * @typedef {{
 *   cursor: number,
 *   targetId: string,
 *   targetLabel: string,
 *   source: string,
 *   line: string,
 *   timestamp: number,
 *   untrusted: true
 * }} AgentLogEntry
 */

/** @param {number} [capacity] */
export function createLogBuffer(capacity = 500) {
    /** @type {AgentLogEntry[]} */
    const entries = [];
    let cursor = 0;

    return {
        /** @param {Record<string, unknown>} entry */
        push(entry) {
            const line = cleanText(entry?.line, 4096);
            entries.push({
                cursor: ++cursor,
                targetId: cleanText(entry?.targetId || 'launcher', 120),
                targetLabel: cleanText(entry?.targetLabel || entry?.targetId || 'Launcher', 120),
                source: cleanText(entry?.source || 'stdout', 40),
                line,
                timestamp: typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)
                    ? entry.timestamp
                    : Date.now(),
                untrusted: true,
            });
            if (entries.length > capacity) entries.shift();
        },
        /** @param {{ since?: number, limit?: number, targetId?: string }} [options] */
        read({ since = 0, limit = 100, targetId } = {}) {
            if (!Number.isSafeInteger(since) || since < 0) {
                throw new AgentApiError('INVALID_ARGUMENT', 'since must be a non-negative integer.');
            }
            if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
                throw new AgentApiError('INVALID_ARGUMENT', 'limit must be an integer from 1 to 200.');
            }
            if (targetId !== undefined && typeof targetId !== 'string') {
                throw new AgentApiError('INVALID_ARGUMENT', 'targetId must be a string.');
            }
            const firstCursor = entries[0]?.cursor ?? cursor + 1;
            const available = entries.filter((entry) => entry.cursor > since && (!targetId || entry.targetId === targetId));
            return {
                entries: available.slice(0, limit).map((entry) => ({ ...entry })),
                cursor,
                dropped: Math.max(0, firstCursor - since - 1),
            };
        },
    };
}

/** @param {AgentApiDependencies} dependencies */
export function createAgentApi({
    getRevision,
    getState,
    getChoices,
    getPresets,
    getLogs,
    launch,
    target,
    restartAll,
    stop,
    addBackend,
    savePreset,
    renamePreset,
    deletePreset,
    waitFor,
    getControlPolicy,
    approve,
}) {
    let mutationQueue = Promise.resolve();

    /**
     * @param {string} operation
     * @param {unknown} args
     * @param {(args: unknown) => unknown} handler
     * @param {boolean} [mutating]
     */
    function invoke(operation, args, handler, mutating = false) {
        const execute = async () => {
            try {
                if (mutating) {
                    const policy = getControlPolicy();
                    if (policy === 'off') {
                        throw new AgentApiError('AGENT_CONTROL_DISABLED', 'Agent control is disabled in Portal Launcher settings.');
                    }
                    if (policy !== 'allow' && !(await approve(operation, args))) {
                        throw new AgentApiError('NEEDS_APPROVAL', 'This operation needs user approval.');
                    }
                }
                return { ok: true, data: await handler(args), revision: getRevision() };
            } catch (error) {
                const details = errorDetails(error);
                return {
                    ok: false,
                    error: {
                        code: details.code,
                        message: details.message,
                        retryable: details.retryable,
                    },
                    revision: getRevision(),
                };
            }
        };
        if (!mutating) return execute();
        const result = mutationQueue.then(execute, execute);
        mutationQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    /** @param {unknown} options */
    const getLogsResult = (options) => invoke('getLogs', options, getLogs);
    /** @param {unknown} options */
    const launchResult = (options) => invoke('launch', options, launch, true);
    /** @param {unknown} options */
    const targetResult = (options) => invoke('target', options, target, true);
    /** @param {unknown} options */
    const addBackendResult = (options) => invoke('addBackend', options, addBackend, true);
    /** @param {unknown} options */
    const savePresetResult = (options) => invoke('savePreset', options, savePreset, true);
    /** @param {unknown} options */
    const renamePresetResult = (options) => invoke('renamePreset', options, renamePreset, true);
    /** @param {unknown} options */
    const deletePresetResult = (options) => invoke('deletePreset', options, deletePreset, true);
    /** @param {unknown} options */
    const waitForResult = (options) => invoke('waitFor', options, waitFor);

    return Object.freeze({
        version: AGENT_API_VERSION,
        getState: () => invoke('getState', undefined, getState),
        getChoices: () => invoke('getChoices', undefined, getChoices),
        getPresets: () => invoke('getPresets', undefined, getPresets),
        getLogs: getLogsResult,
        launch: launchResult,
        target: targetResult,
        restartAll: () => invoke('restartAll', undefined, restartAll, true),
        stop: () => invoke('stop', undefined, stop, true),
        addBackend: addBackendResult,
        savePreset: savePresetResult,
        renamePreset: renamePresetResult,
        deletePreset: deletePresetResult,
        waitFor: waitForResult,
    });
}

/** @param {unknown} error */
function errorDetails(error) {
    const record = /** @type {Record<string, unknown>} */ (
        typeof error === 'object' && error !== null ? error : {}
    );
    return {
        code: typeof record.code === 'string' ? record.code : 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
        retryable: record.retryable === true,
    };
}

/** @param {unknown} value @param {number} maxLength */
function cleanText(value, maxLength) {
    if (typeof value !== 'string') return '';
    return value
        .replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g, '')
        .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
        .slice(0, maxLength);
}
