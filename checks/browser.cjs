'use strict';

// macOS registers even headless WebKit with Launch Services before the first page loads.
if (process.platform === 'darwin' && process.env.CODEX_SANDBOX === 'seatbelt') {
  console.error('Playwright не запущен. В macOS Seatbelt браузер аварийно завершается при старте. Запустите проверку с разрешением на запуск вне песочницы.');
  process.exit(1);
}
if (require.main !== module) module.exports = require(process.env.ATLAS_PLAYWRIGHT || 'playwright');
