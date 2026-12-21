import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
const ffmpeg = path.resolve('node_modules/.cache/lx-tools/node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe');
const output = path.resolve('docs/reports/v041');
const studio = process.argv.includes('--studio');
const file = path.join(output, studio ? 'studio-frames.tmp' : 'frames.tmp');
const recording = fs.readFileSync(file, 'utf8');
const frames = studio ? JSON.parse(recording).folder : recording;
const canvas = '0x101620';
const clips = studio
  ? JSON.parse(recording).clips
  : [
      [0, 18, '01   这次谁带队？你可以先听建议，再亲自选。'],
      [18, 18, '02   你说「我在等」，验收通过后就出现成果卡。'],
      [36, 24, '03   看成品，点一次「加入购物袋」，数量从 0 变为 1。'],
      [60, 36, '04   看板直达这份报告，每一项检查都能展开核对。'],
      [96, 12, '05   稍后看，报告仍在原来的任务卡上。'],
    ];
const cmd = (args) => execFileSync(ffmpeg, ['-loglevel', 'error', '-y', ...args], { windowsHide: true, cwd: frames });
const text = (t, size, x, y, color = 'white') =>
  "drawtext=fontfile='C\\:/Windows/Fonts/msyh.ttc':text='" +
  t +
  "':fontsize=" +
  size +
  ':x=' +
  x +
  ':y=' +
  y +
  ':fontcolor=' +
  color;
for (const [start, n, caption] of clips) {
  const filter = [
    'format=rgb24',
    studio && start === 24
      ? 'crop=628:440:6:0,scale=980:686:flags=lanczos'
      : 'scale=1140:700:force_original_aspect_ratio=decrease:flags=lanczos',
    'pad=1280:840:(ow-iw)/2:40:color=' + canvas,
    text(
      studio
        ? '灵犀  0.4.1     /     微光咖啡窗口实录     ·     模拟口令和鼠标，使用本地副本'
        : '灵犀   /   桌面实录      ·      隔离样例，主脑回执回放',
      17,
      52,
      14,
      '0x9eb3ca',
    ),
    text(caption, 27, 54, 777),
    'fps=24,format=yuv420p',
  ].join(',');
  cmd([
    '-framerate',
    studio ? '8' : '6',
    '-start_number',
    String(start),
    '-i',
    '%04d.png',
    '-vf',
    filter,
    '-frames:v',
    String(n * (studio ? 3 : 4)),
    '-c:v',
    'libx264',
    '-crf',
    '17',
    '-preset',
    'fast',
    'p' + start + '.mp4',
  ]);
}
fs.writeFileSync(path.join(frames, 'list.txt'), clips.map(([s]) => 'file p' + s + '.mp4').join('\n'));
const result = path.join(output, studio ? '试用灵犀.mp4' : '灵犀演示.mp4');
cmd(['-f', 'concat', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', result]);
cmd(['-i', result, '-f', 'null', '-']);
cmd(['-ss', '1', '-i', result, '-frames:v', '1', 'verify.png']);
console.log(result, fs.statSync(result).size, frames);
if (studio) cmd(['-ss', '4', '-i', result, '-frames:v', '1', path.join(output, 'hover-guide.png')]);
fs.unlinkSync(file);
