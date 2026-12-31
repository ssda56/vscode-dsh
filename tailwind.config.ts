import type { Config } from 'tailwindcss';

export default {
  content: ['./src/webview/index.html', './src/webview/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        vscode: {
          bg: 'var(--vscode-sideBar-background, var(--vscode-editor-background))',
          editorBg: 'var(--vscode-editor-background)',
          fg: 'var(--vscode-foreground)',
          muted: 'var(--vscode-descriptionForeground)',
          border: 'var(--vscode-panel-border, var(--vscode-widget-border))',
          inputBg: 'var(--vscode-input-background)',
          inputFg: 'var(--vscode-input-foreground)',
          inputBorder: 'var(--vscode-input-border)',
          btnBg: 'var(--vscode-button-background)',
          btnFg: 'var(--vscode-button-foreground)',
          btnHover: 'var(--vscode-button-hoverBackground)',
          btnSecBg: 'var(--vscode-button-secondaryBackground)',
          btnSecFg: 'var(--vscode-button-secondaryForeground)',
          warning: 'var(--vscode-editorWarning-foreground)',
          error: 'var(--vscode-errorForeground)',
          success: 'var(--vscode-testing-iconPassed)',
        },
      },
    },
  },
  plugins: [],
} satisfies Config;
