import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export interface Artifact {
  name: string;
  sha256: string;
  mime?: string;
}
const previewTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.html': 'text/html',
  '.htm': 'text/html',
};
function inspect(workspace: string, name: string) {
  if (
    !name ||
    path.isAbsolute(name) ||
    /[:\x00-\x1f]|(?:^|[\\/])\.(?![\\/])|(?:^|[\\/])(?:node_modules|credentials)(?:[\\/]|$)|\.(?:pem|key|pfx|kdbx)$/i.test(
      name,
    )
  ) {
    throw Error('无法接受此产物路径，请使用项目内普通文件');
  }
  const root = fs.realpathSync(workspace);
  const file = fs.realpathSync(path.resolve(root, name));
  const rel = path.relative(root, file);
  if (path.isAbsolute(rel) || rel.startsWith('..') || rel !== path.normalize(name))
    throw Error('产物路径存在链接或越界');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 24 * 1024 * 1024) throw Error('产物无法安全核验');
  const data = fs.readFileSync(file);
  const sha256 = createHash('sha256').update(data).digest('hex');
  return {
    data,
    sha256,
    mime: previewTypes[path.extname(file).toLowerCase()],
  };
}
export function verifyArtifacts(workspace: string, files: string[]): Artifact[] {
  const manifest = [...new Set(files)];
  const entry = manifest.find((f) => /(?:^|[\\/])index\.html?$/i.test(f)) ?? manifest.find((f) => /\.html?$/i.test(f));
  if (entry) collectAssets(workspace, entry, manifest);
  let size = 0;
  return [...new Set(manifest)].map((name) => {
    const { sha256, mime, data } = inspect(workspace, name);
    size += data.length;
    if (size > 48 * 1024 * 1024) throw Error('预览文件总量过大，请单独交付前端文件。');
    return { name, sha256, mime };
  });
}
export function previewURL(workspace: string, artifact: Artifact) {
  const { data, sha256, mime } = inspect(workspace, artifact.name);
  if (sha256 !== artifact.sha256 || !mime || mime !== artifact.mime) throw Error('文件与验收时不同，请先核对最新版本');
  const html =
    mime === 'text/html'
      ? data.toString('utf8')
      : '<style>body{background:#10151f;display:grid;place-items:center;margin:0}img{max-width:100%;max-height:100vh}</style><img src="data:' +
        mime +
        ';base64,' +
        data.toString('base64') +
        '">';
  const policy =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'";
  return (
    'data:text/html;charset=utf-8;base64,' +
    Buffer.from(
      '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + policy + '">' + html,
    ).toString('base64')
  );
}

const webTypes: Record<string, string> = {
  ...previewTypes,
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
};
export interface PreviewBundle {
  entry: string;
  files: Map<string, { data: Buffer; mime: string }>;
}
const relativeName = (s: string) => path.normalize(s).replaceAll('\\', '/');
export function primaryFile(files: Artifact[]) {
  return (
    files.find((f) => f.mime === 'text/html' && /(?:^|[\\/])index\.html?$/i.test(f.name)) ??
    files.find((f) => f.mime === 'text/html') ??
    files.find((f) => f.mime?.startsWith('video/')) ??
    files.find((f) => f.mime)
  );
}

// Resolve static siblings of a dedicated subdirectory, never enumerate a whole project to serve a root index.
function collectAssets(workspace: string, entry: string, manifest: string[]) {
  const { data } = inspect(workspace, entry);
  const folder = path.dirname(entry);
  const known = new Set(manifest.map(relativeName));
  const add = (name: string) => {
    const key = relativeName(name);
    if (known.has(key)) return;
    known.add(key);
    if (known.size > 180) throw Error('静态资源数量过多，请交付独立预览目录。');
    manifest.push(key);
  };
  const html = data.toString('utf8');
  for (const m of html.matchAll(
    /<(?:script|img|link|source|video|audio)\b[^>]*?\s(?:src|href)=["']([^"'#?]+)[^"']*["']/gi,
  )) {
    if (/^(?:[a-z]+:|\/\/)|(?:^|[\\/])\.\.[\\/]/i.test(m[1])) continue;
    const f = path.join(folder, m[1]);
    if (webTypes[path.extname(f).toLowerCase()] && fs.existsSync(path.join(workspace, f))) add(f);
  }
  if (folder === '.') return;
  function walk(relative: string, depth: number) {
    for (const f of fs.readdirSync(path.join(workspace, relative), { withFileTypes: true })) {
      if (f.isSymbolicLink() || /^(?:\.|node_modules$|credentials$|src$|vendor$)/i.test(f.name)) continue;
      const child = path.join(relative, f.name);
      if (
        f.isDirectory() &&
        depth < 4 &&
        /^(?:assets?|static|images?|img|css|js|media|fonts?|icons?|scripts?|styles?)$/i.test(f.name)
      )
        walk(child, depth + 1);
      if (f.isFile() && webTypes[path.extname(child).toLowerCase()] && !/\.html?$/i.test(child)) add(child);
    }
  }
  walk(folder, 0);
}

// A historical report may contain an explicit local page link even if the review was inconclusive.
export function recoverArtifacts(workspace: string, report: string): Artifact[] {
  const hits = [...report.matchAll(/\]\((?:\.\/)?([^()?#\n]+?\.html?)\)/gi)].map((m) => m[1]);
  if (new Set(hits).size !== 1) return [];
  try {
    return verifyArtifacts(workspace, [hits[0]]);
  } catch {
    return [];
  }
}

export function previewBundle(workspace: string, artifacts: Artifact[]): PreviewBundle {
  const primary = primaryFile(artifacts);
  if (!primary) throw Error('没有可预览的交付物。');
  const root = path.dirname(primary.name);
  const files: PreviewBundle['files'] = new Map();
  let size = 0;
  for (const a of artifacts) {
    if (primary.mime !== 'text/html' && a !== primary) continue;
    const rel = path.relative(root, a.name).replaceAll('\\', '/');
    const mime = webTypes[path.extname(rel).toLowerCase()];
    if (!mime || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const value = inspect(workspace, a.name);
    if (a.sha256 !== value.sha256) throw Error('文件已变化，请核对后再预览。');
    size += value.data.length;
    if (size > 48 * 1024 * 1024) throw Error('预览资源过大。');
    files.set('/' + rel, { data: value.data, mime });
  }
  if (primary.mime === 'text/html') return { entry: '/' + path.basename(primary.name), files };
  const src = encodeURIComponent(path.basename(primary.name));
  const tag = primary.mime?.startsWith('video/') ? 'video' : primary.mime?.startsWith('audio/') ? 'audio' : 'img';
  const markup =
    '<meta charset="utf-8"><style>body{margin:0;display:grid;place-items:center;background:#13221f;height:100vh}img,video{max-width:100vw;max-height:100vh}</style><' +
    tag +
    ' controls src="/' +
    src +
    '"></' +
    tag +
    '>';
  files.set('/', { data: Buffer.from(markup), mime: 'text/html' });
  return { entry: '/', files };
}
