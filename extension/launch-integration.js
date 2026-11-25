/**
 * 集成测试启动器。
 * 刻意使用**本机已安装的** VS Code（vscodeExecutablePath），
 * 而不是让 @vscode/test-electron 去下载一份 —— 下载 120MB 且版本号未必和本机一致，
 * 而"在本机真实版本上能激活"才是我们真正要证明的东西。
 */
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

const LOCAL_VSCODE = 'C:\\Program Files\\Microsoft VS Code\\Code.exe';

async function main() {
  const extensionDevelopmentPath = path.resolve(__dirname, '..');
  const extensionTestsPath = path.resolve(__dirname, 'test', 'integration', 'run.js');
  const fs = require('node:fs');
  const useLocal = fs.existsSync(LOCAL_VSCODE);

  await runTests({
    ...(useLocal ? { vscodeExecutablePath: LOCAL_VSCODE } : { version: '1.113.0' }),
    extensionDevelopmentPath,
    extensionTestsPath,
    launchArgs: [
      '--disable-extensions', // 只跑我们这一个，排除其他扩展干扰
      '--skip-welcome',
      '--skip-release-notes',
      '--no-sandbox',
      '--disable-gpu',
    ],
  });
  console.log('[launcher] 集成测试通过');
}

main().catch((err) => {
  console.error('[launcher] 集成测试失败:', err);
  process.exit(1);
});
