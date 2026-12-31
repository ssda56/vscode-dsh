/**
 * Gate for the Extension Host integration test API. This module has no runtime
 * `vscode` dependency so its production/runner decision stays unit-testable.
 */
export interface DshTestApiGate {
  /** True when VS Code reports `ExtensionMode.Production` for this activation. */
  readonly productionMode: boolean;
  /** The Extension Host's `NODE_ENV`, if present. */
  readonly nodeEnv?: string;
  /** The module path exported to the integration runner via `DSH_INTEGRATION_TEST_MODULE`. */
  readonly integrationTestModule?: string;
}

/**
 * The read-only test handle may only be exposed by a non-production Extension
 * Host started by the integration runner. A blank module path is not a runner.
 */
export function shouldExposeDshTestApi(gate: DshTestApiGate): boolean {
  if (gate.productionMode || gate.nodeEnv === 'production') return false;
  return typeof gate.integrationTestModule === 'string' &&
    gate.integrationTestModule.trim().length > 0;
}
