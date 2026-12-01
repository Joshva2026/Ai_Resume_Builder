const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: './tests/e2e',
  reporter: 'line',
  workers: 2,
  use: {
    baseURL: 'http://127.0.0.1:5000',
    launchOptions: { executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' }
  },
  webServer: {
    command: 'node -e "require(\'./backend/server\').listen(5000, \'127.0.0.1\')"',
    env: { NODE_ENV: 'test', PORT: '5000' },
    url: 'http://127.0.0.1:5000/api/health',
    reuseExistingServer: false
  }
});
