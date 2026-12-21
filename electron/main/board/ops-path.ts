import path from 'node:path';

// 仅在主进程启动时确定，界面不可传入任意读取路径。
export function opsRunDir(base: string, override = process.env.LINGXI_OPS_RUN_DIR): string {
  if (override && path.isAbsolute(override)) return path.normalize(override);
  let root = path.resolve(base, '../..');
  if (path.basename(root) === 'app.asar' && path.basename(path.resolve(root, '../../../..')) === 'release') {
    root = path.resolve(root, '../../../../..');
  }
  return path.resolve(root, '..', 'DSHagte优化', 'run');
}

export const opsRun = opsRunDir(typeof __dirname === 'string' ? __dirname : path.resolve('dist/main'));

