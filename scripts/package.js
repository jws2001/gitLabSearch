#!/usr/bin/env node

/**
 * 生成 uTools 插件发行包（.upx）。
 *
 * 采用白名单方式收集运行所需文件，确保 README、产品说明、图标生成脚本、
 * .DS_Store 等开发文件不会进入发行包。
 *
 * 用法：node scripts/package.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const codeDir = path.join(root, 'code');
const distDir = path.join(root, 'dist');

// 发行包只允许包含这些运行文件（顺序即打包顺序）
const RUNTIME_FILES = ['plugin.json', 'logo.png', 'preload.js', 'index.html', 'css', 'js', 'lib'];

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function main() {
  const pluginJsonPath = path.join(codeDir, 'plugin.json');
  const plugin = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
  if (!plugin.version) throw new Error('plugin.json 缺少 version 字段');
  if (!plugin.logo) throw new Error('plugin.json 缺少 logo 字段');

  for (const name of RUNTIME_FILES) {
    if (!fs.existsSync(path.join(codeDir, name))) {
      throw new Error(`缺少运行文件：code/${name}`);
    }
  }

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlab-search-upx-'));
  try {
    for (const name of RUNTIME_FILES) {
      fs.cpSync(path.join(codeDir, name), path.join(stage, name), { recursive: true });
    }
    for (const file of walk(stage)) {
      if (path.basename(file) === '.DS_Store') fs.rmSync(file, { force: true });
    }

    fs.mkdirSync(distDir, { recursive: true });
    const out = path.join(distDir, `gitlab-search-${plugin.version}.upx`);
    fs.rmSync(out, { force: true });

    execFileSync('zip', ['-qrX', out, ...RUNTIME_FILES, '-x', '*.DS_Store'], {
      cwd: stage,
      stdio: 'inherit',
    });

    const sizeKb = (fs.statSync(out).size / 1024).toFixed(0);
    console.log(`\n已生成：${path.relative(root, out)} (${sizeKb} KB)\n`);
    console.log(execFileSync('unzip', ['-l', out], { encoding: 'utf8' }));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error('打包失败：', err.message);
  if (err.code === 'ENOENT') console.error('请确认系统已安装 zip / unzip 命令');
  process.exit(1);
}
