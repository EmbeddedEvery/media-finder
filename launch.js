'use strict';

// 用独立的 Node 进程启动 Electron，避免父进程中的 ELECTRON_RUN_AS_NODE 环境变量
// 让 Electron 退化成普通 Node 进程（某些终端/工具链会预设该变量）。
const { spawn } = require('node:child_process');
const electron = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, [__dirname, ...process.argv.slice(2)], {
  env,
  stdio: 'inherit'
});

child.on('error', (error) => {
  console.error('启动失败：', error.message);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code === null ? 0 : code);
});
