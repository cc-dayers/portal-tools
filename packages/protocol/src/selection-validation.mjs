import { stackModeSupportsVisualStudio } from './protocol-client.mjs';

const BUILD_MODES = new Set(['dev', 'preview']);
const DEFAULT_RUN_MODES = new Set(['background', 'vs', 'mixed']);

export class SelectionValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SelectionValidationError';
        this.code = 'INVALID_SELECTION';
        this.retryable = false;
    }
}

export function validateLaunchSelection(selection, choices) {
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
        throw new SelectionValidationError('A launch selection object is required.');
    }
    if (Object.keys(selection).some((key) => ![
        'portals', 'stackMode', 'backendRunMode', 'backendModules', 'visualStudioModules',
        'backendWatchModules', 'buildMode', 'existingServerMode', 'verbose', 'autoOpen',
    ].includes(key))) {
        throw new SelectionValidationError('The launch selection contains unsupported fields.');
    }

    const portals = uniqueValues(selection.portals, 'portals');
    const availablePortals = choiceValues(choices, 'portals');
    requireValues(portals, availablePortals, 'portal');
    if (portals.length === 0) throw new SelectionValidationError('Select at least one portal.');

    const stackMode = selection.stackMode;
    requireValue(stackMode, choiceValues(choices, 'stackModes'), 'stack mode');
    const fullStack = stackMode.startsWith('fullstack-');
    const visualStudioSupported = stackModeSupportsVisualStudio(choices?.stackModes, stackMode);

    const backendModules = fullStack ? uniqueValues(selection.backendModules ?? [], 'backendModules') : [];
    if (fullStack) requireValues(backendModules, choiceValues(choices, 'backendModules'), 'backend module');

    const requestedRunMode = selection.backendRunMode ?? 'background';
    if (fullStack && !visualStudioSupported && requestedRunMode !== 'background') {
        throw new SelectionValidationError(`Visual Studio is not supported for stack mode "${stackMode}".`);
    }
    if (fullStack && choices?.visualStudioAvailable === false && ['vs', 'mixed'].includes(requestedRunMode)) {
        throw new SelectionValidationError('Visual Studio is not available on this machine.');
    }
    let backendRunMode = requestedRunMode;
    const runModeChoices = choices?.backendRunModes;
    const allowedRunModes = Array.isArray(runModeChoices)
        ? new Set(runModeChoices.filter((choice) => !choice.disabled).map((choice) => choice.value))
        : DEFAULT_RUN_MODES;
    if (!fullStack) backendRunMode = 'background';
    if (fullStack && (!allowedRunModes.has(backendRunMode) || !DEFAULT_RUN_MODES.has(backendRunMode))) {
        throw new SelectionValidationError(`Unsupported backend run mode: ${String(backendRunMode)}.`);
    }
    const visualStudioModules = backendRunMode === 'vs'
        ? [...backendModules]
        : backendRunMode === 'mixed'
            ? uniqueValues(selection.visualStudioModules ?? [], 'visualStudioModules')
            : [];
    requireSubset(visualStudioModules, backendModules, 'Visual Studio module');

    const backendWatchModules = backendRunMode === 'vs'
        ? []
        : uniqueValues(selection.backendWatchModules ?? [], 'backendWatchModules')
            .filter((module) => !visualStudioModules.includes(module));
    requireSubset(backendWatchModules, backendModules, 'hot-reload module');

    const buildMode = selection.buildMode ?? 'dev';
    if (!BUILD_MODES.has(buildMode)) {
        throw new SelectionValidationError(`Unsupported build mode: ${String(buildMode)}.`);
    }

    const existingServerModes = choiceValues(choices, 'existingServerModes');
    const existingServerMode = selection.existingServerMode ??
        (existingServerModes.includes('auto-restart') ? 'auto-restart' : existingServerModes[0]);
    requireValue(existingServerMode, existingServerModes, 'existing-server mode');

    const autoOpen = selection.autoOpen ?? true;
    const verbose = selection.verbose ?? false;
    if (typeof autoOpen !== 'boolean') throw new SelectionValidationError('autoOpen must be a boolean.');
    if (typeof verbose !== 'boolean') throw new SelectionValidationError('verbose must be a boolean.');

    return {
        portals,
        stackMode,
        backendRunMode,
        backendModules,
        visualStudioModules,
        backendWatchModules,
        buildMode,
        existingServerMode,
        verbose,
        autoOpen,
    };
}

function choiceValues(choices, key) {
    const values = choices?.[key];
    return Array.isArray(values) ? values.map((choice) => choice?.value).filter((value) => typeof value === 'string') : [];
}

function uniqueValues(value, field) {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        throw new SelectionValidationError(`${field} must be an array of string values.`);
    }
    return [...new Set(value)];
}

function requireValues(selected, available, label) {
    for (const value of selected) requireValue(value, available, label);
}

function requireValue(value, available, label) {
    if (typeof value !== 'string' || !available.includes(value)) {
        throw new SelectionValidationError(`Unsupported ${label}: ${String(value)}.`);
    }
}

function requireSubset(selected, parent, label) {
    for (const value of selected) {
        if (!parent.includes(value)) {
            throw new SelectionValidationError(`${label} "${value}" is not part of the selected backend modules.`);
        }
    }
}
