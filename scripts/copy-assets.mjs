import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const srcDir = path.join(root, 'src', 'renderer');
const distDir = path.join(root, 'dist', 'src', 'renderer');

function copyStatic(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const srcPath = path.join(from, entry.name);
    const dstPath = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyStatic(srcPath, dstPath);
    } else if (/\.(html|css|svg|png|ico)$/i.test(entry.name)) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

if (fs.existsSync(srcDir)) {
  copyStatic(srcDir, distDir);
}
console.log('Static renderer assets copied.');
