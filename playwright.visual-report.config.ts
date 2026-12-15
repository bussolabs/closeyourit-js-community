import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './test/browser',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  use: {
    browserName: 'chromium',
    viewport: { width: 900, height: 700 },
    launchOptions: process.env.VISUAL_REPORT_CHROMIUM
      ? { executablePath: process.env.VISUAL_REPORT_CHROMIUM }
      : {},
  },
})
