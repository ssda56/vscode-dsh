import { describe, expect, it } from 'vitest';
import {
  CheckpointService,
  type CheckpointTurnDriver,
} from '../src/extension/checkpoint/service.js';
import type {
  CheckpointCapturePort,
  CheckpointDiffPort,
  CheckpointMaintenancePort,
  CheckpointRecoveryPort,
  CheckpointRestorePort,
  CheckpointReviewPort,
} from '../src/extension/checkpoint/ports.js';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

type _CapturePortMethods = Expect<Equal<keyof CheckpointCapturePort,
  'createBaseline' | 'markPromptSent' | 'reconcile'>>;
type _RecoveryPortMethods = Expect<Equal<keyof CheckpointRecoveryPort,
  'listRecoveryCandidates' | 'getRecoveryCandidate'>>;
type _ReviewPortMethods = Expect<Equal<keyof CheckpointReviewPort,
  'markAccepted' | 'deleteTurn'>>;
type _RestorePortMethods = Expect<Equal<keyof CheckpointRestorePort,
  'restoreFile' | 'restoreTurn'>>;
type _DiffPortMethods = Expect<Equal<keyof CheckpointDiffPort,
  'loadDiffPair' | 'readDiffContent'>>;
type _MaintenancePortMethods = Expect<Equal<keyof CheckpointMaintenancePort,
  'clearAcceptedTurns' | 'pruneUnreferencedBlobs'>>;

const productionService = new CheckpointService();

function unusedLegacyMethod(): never {
  throw new Error('Legacy driver fixture methods must not be invoked');
}

// Required-only driver shape, as permitted by the pre-port CheckpointTurnDriver contract.
const legacyMinimalDriverFixture: CheckpointTurnDriver = {
  createBaseline: unusedLegacyMethod,
  reconcile: unusedLegacyMethod,
};

// Same seven methods that the existing sessionCheckpoint mock driver explicitly supplies.
const legacyMockDriverFixture: CheckpointTurnDriver = {
  createBaseline: unusedLegacyMethod,
  reconcile: unusedLegacyMethod,
  restoreFile: unusedLegacyMethod,
  restoreTurn: unusedLegacyMethod,
  markAccepted: unusedLegacyMethod,
  deleteTurn: unusedLegacyMethod,
  loadTurn: unusedLegacyMethod,
};

// @ts-expect-error Legacy drivers lack markPromptSent; callers must guard before narrowing.
const unsupportedCapturePort: CheckpointCapturePort = legacyMinimalDriverFixture;
void unsupportedCapturePort;

describe('checkpoint caller ports', () => {
  it('exposes the capture port on the production service', () => {
    const port: CheckpointCapturePort = productionService;
    expect(typeof port.createBaseline).toBe('function');
    expect(typeof port.markPromptSent).toBe('function');
    expect(typeof port.reconcile).toBe('function');
  });

  it('exposes the recovery port on the production service', () => {
    const port: CheckpointRecoveryPort = productionService;
    expect(typeof port.listRecoveryCandidates).toBe('function');
    expect(typeof port.getRecoveryCandidate).toBe('function');
  });

  it('exposes the review port on the production service', () => {
    const port: CheckpointReviewPort = productionService;
    expect(typeof port.markAccepted).toBe('function');
    expect(typeof port.deleteTurn).toBe('function');
  });

  it('exposes the restore port on the production service', () => {
    const port: CheckpointRestorePort = productionService;
    expect(typeof port.restoreFile).toBe('function');
    expect(typeof port.restoreTurn).toBe('function');
  });

  it('exposes the diff port on the production service', () => {
    const port: CheckpointDiffPort = productionService;
    expect(typeof port.loadDiffPair).toBe('function');
    expect(typeof port.readDiffContent).toBe('function');
  });

  it('exposes the maintenance port on the production service', () => {
    const port: CheckpointMaintenancePort = productionService;
    expect(typeof port.clearAcceptedTurns).toBe('function');
    expect(typeof port.pruneUnreferencedBlobs).toBe('function');
  });
});

describe('legacy checkpoint driver compatibility', () => {
  it('keeps legacy minimal and mock fixture shapes type-compatible', () => {
    expect(Object.keys(legacyMinimalDriverFixture)).toEqual(['createBaseline', 'reconcile']);
    expect(typeof legacyMockDriverFixture.createBaseline).toBe('function');
    expect(typeof legacyMockDriverFixture.reconcile).toBe('function');
    expect(typeof legacyMockDriverFixture.restoreFile).toBe('function');
    expect(typeof legacyMockDriverFixture.restoreTurn).toBe('function');
    expect(typeof legacyMockDriverFixture.markAccepted).toBe('function');
    expect(typeof legacyMockDriverFixture.deleteTurn).toBe('function');
    expect(typeof legacyMockDriverFixture.loadTurn).toBe('function');
  });
});
