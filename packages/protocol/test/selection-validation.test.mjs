import { expect, test } from 'vitest';

import { SelectionValidationError, validateLaunchSelection } from '../src/selection-validation.mjs';

const choices = {
    portals: [{ value: 'sso' }, { value: 'admin' }],
    stackModes: [{ value: 'frontend-dev-api' }, { value: 'fullstack-local-db' }, { value: 'fullstack-shadow-db', supportsVisualStudio: false }],
    backendRunModes: [{ value: 'background' }, { value: 'vs' }, { value: 'mixed' }],
    backendModules: [{ value: 'api' }, { value: 'patients' }],
    existingServerModes: [{ value: 'auto-restart' }, { value: 'none' }],
};

test('normalizes and validates a full-stack launch against host choices', () => {
    expect(validateLaunchSelection({
        portals: ['sso', 'sso'],
        stackMode: 'fullstack-local-db',
        backendRunMode: 'mixed',
        backendModules: ['api', 'patients'],
        visualStudioModules: ['api'],
        backendWatchModules: ['patients', 'api'],
        buildMode: 'preview',
        existingServerMode: 'none',
        autoOpen: false,
    }, choices)).toEqual({
        portals: ['sso'],
        stackMode: 'fullstack-local-db',
        backendRunMode: 'mixed',
        backendModules: ['api', 'patients'],
        visualStudioModules: ['api'],
        backendWatchModules: ['patients'],
        buildMode: 'preview',
        existingServerMode: 'none',
        verbose: false,
        autoOpen: false,
    });
});

test('rejects unknown choices and inconsistent module subsets', () => {
    expect(() => validateLaunchSelection({
        portals: ['unknown'],
        stackMode: 'frontend-dev-api',
    }, choices)).toThrow(SelectionValidationError);
    expect(() => validateLaunchSelection({
        portals: ['sso'],
        stackMode: 'fullstack-local-db',
        backendRunMode: 'mixed',
        backendModules: ['api'],
        visualStudioModules: ['patients'],
    }, choices)).toThrow('not part of the selected backend modules');
});

test('rejects unsupported Visual Studio and invalid scalar fields', () => {
    expect(() => validateLaunchSelection({
        portals: ['sso'],
        stackMode: 'fullstack-shadow-db',
        backendRunMode: 'vs',
    }, choices)).toThrow('Visual Studio is not supported');
    expect(() => validateLaunchSelection({
        portals: ['sso'],
        stackMode: 'fullstack-local-db',
        backendRunMode: 'vs',
    }, { ...choices, visualStudioAvailable: false })).toThrow('Visual Studio is not available');
    expect(() => validateLaunchSelection({
        portals: ['sso'],
        stackMode: 'frontend-dev-api',
        autoOpen: 'yes',
    }, choices)).toThrow('autoOpen must be a boolean');
    expect(() => validateLaunchSelection({
        portals: ['sso'],
        stackMode: 'frontend-dev-api',
        command: 'arbitrary',
    }, choices)).toThrow('unsupported fields');
});
