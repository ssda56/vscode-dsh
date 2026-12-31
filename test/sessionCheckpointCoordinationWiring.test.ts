import { describe, expect, it, vi } from 'vitest';
import { SessionController } from '../src/extension/session/sessionController.js';
import { RecoveryCoordinator } from '../src/extension/checkpoint/coordinator/recoveryCoordinator.js';
import { ReviewCoordinator } from '../src/extension/checkpoint/coordinator/reviewCoordinator.js';
import { ROOT, mockDriver } from './sessionCheckpointFixtures.js';

describe('P3.5.4 wiring: controller delegates cleanup and startup discovery to the coordinators', () => {
  it('routes the public clearCheckpoint API through ReviewCoordinator.prototype.clearCheckpoint', async () => {
    const mc = mockDriver();
    const controller = new SessionController('en', () => {}, { checkpoint: mc.driver });
    const clearSpy = vi.spyOn(ReviewCoordinator.prototype, 'clearCheckpoint');
    const intent = { type: 'checkpoint/clear', operationId: 'clear-wired', revision: 0 };
    try {
      await controller.clearCheckpoint(intent);
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy.mock.instances[0]).toBeInstanceOf(ReviewCoordinator);
      expect(clearSpy).toHaveBeenCalledWith(intent);
      expect(mc.deleteTurn).not.toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
    }
  });

  it('routes the public discoverCheckpointReviews API through RecoveryCoordinator.prototype.discoverCheckpointReviews', async () => {
    const mc = mockDriver();
    mc.driver.listRecoveryCandidates = vi.fn(async () => []);
    const controller = new SessionController('en', () => {}, { checkpoint: mc.driver });
    const discoverSpy = vi.spyOn(RecoveryCoordinator.prototype, 'discoverCheckpointReviews');
    try {
      await expect(controller.discoverCheckpointReviews(ROOT)).resolves.toEqual({ applied: true, superseded: false });
      expect(discoverSpy).toHaveBeenCalledTimes(1);
      expect(discoverSpy.mock.instances[0]).toBeInstanceOf(RecoveryCoordinator);
      expect(discoverSpy).toHaveBeenCalledWith(ROOT);
      expect(controller.snapshot().state.turnState).toBe('idle');
    } finally {
      discoverSpy.mockRestore();
    }
  });
});
