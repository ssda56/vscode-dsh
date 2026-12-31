import * as vscode from 'vscode';
import {
  TerminalContextCollector, type TerminalContextCollectorOptions,
} from './terminalContext.js';

export type VscodeTerminalContextCollectorOptions = Omit<TerminalContextCollectorOptions, 'events'>;

/**
 * Wires the pure collector to the VS Code 1.93 stable Shell Integration events
 * (`window.onDidStartTerminalShellExecution` / `onDidEndTerminalShellExecution`
 * and `window.onDidCloseTerminal`). It starts disabled: the composition root
 * must call setEnabled(true) only after an explicit user opt-in.
 */
export function createVscodeTerminalContextCollector(
  options: VscodeTerminalContextCollectorOptions = {},
): TerminalContextCollector {
  return new TerminalContextCollector({
    ...options,
    events: {
      onDidStartTerminalShellExecution: vscode.window.onDidStartTerminalShellExecution,
      onDidEndTerminalShellExecution: vscode.window.onDidEndTerminalShellExecution,
      onDidCloseTerminal: vscode.window.onDidCloseTerminal,
    },
  });
}
