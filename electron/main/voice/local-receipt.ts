import { execFile, spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export const MAX_LOCAL_SPEECH_CHARS = 360;
export const MAX_LOCAL_SEGMENT_CHARS = 96;
/** 24kHz 16-bit mono = 48,000 bytes/sec; 40s hard cap per playback segment. */
export const MAX_LOCAL_SEGMENT_PCM_BYTES = 48000 * 40;
const OMITTED_SUFFIX = '，其余内容已省略。';
const SENTENCE_BREAK_RE = /[。！？；?!;\n]/;
const CLAUSE_BREAK_RE = /[，、：,: ]/;
const ATOMIC_CHAR_RE = /[A-Za-z0-9._:\\/-]/;

function isAtomicChar(ch: string | undefined): boolean {
  return !!ch && ATOMIC_CHAR_RE.test(ch);
}

/** Trim code-point array without breaking surrogate pairs or mid-token paths/numbers/filenames. */
function findSafeCutIndex(chars: string[], maxLen: number): number {
  if (chars.length <= maxLen) return chars.length;
  const minSoft = Math.max(1, Math.floor(maxLen * 0.55));
  for (let i = maxLen; i >= minSoft; i--) {
    if (SENTENCE_BREAK_RE.test(chars[i - 1] || '')) return i;
  }
  for (let i = maxLen; i >= minSoft; i--) {
    if (CLAUSE_BREAK_RE.test(chars[i - 1] || '')) return i;
  }
  // Never split in the middle of a path/number/filename token into a corrupted value.
  if (isAtomicChar(chars[maxLen - 1]) && isAtomicChar(chars[maxLen])) {
    let start = maxLen - 1;
    while (start > 0 && isAtomicChar(chars[start - 1])) start--;
    if (start >= Math.max(1, Math.floor(maxLen * 0.35))) return start;
  }
  return maxLen;
}

export function prepareLocalSpeechSegments(
  message: string,
  options?: { maxTotalChars?: number; maxSegmentChars?: number },
): string[] {
  const normalized = (message || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n+/g, '。')
    .replace(/。{2,}/g, '。')
    .trim();
  if (!normalized) return [];

  const maxTotal = Math.max(24, options?.maxTotalChars ?? MAX_LOCAL_SPEECH_CHARS);
  const maxSegment = Math.max(16, Math.min(maxTotal, options?.maxSegmentChars ?? MAX_LOCAL_SEGMENT_CHARS));

  const allChars = Array.from(normalized);
  let text = normalized;
  if (allChars.length > maxTotal) {
    const suffixChars = Array.from(OMITTED_SUFFIX);
    const bodyBudget = Math.max(12, maxTotal - suffixChars.length);
    const cut = findSafeCutIndex(allChars, bodyBudget);
    const prefix = allChars.slice(0, cut).join('').replace(/[，、：,:；;\s]+$/u, '');
    text = `${prefix}${OMITTED_SUFFIX}`;
  }

  const chars = Array.from(text);
  if (chars.length <= maxSegment) return [text];

  const segments: string[] = [];
  let offset = 0;
  while (offset < chars.length) {
    const remaining = chars.slice(offset);
    if (remaining.length <= maxSegment) {
      const tail = remaining.join('').trim();
      if (tail) segments.push(tail);
      break;
    }
    const cut = findSafeCutIndex(remaining, maxSegment);
    const part = remaining.slice(0, Math.max(1, cut)).join('').trim();
    if (part) segments.push(part);
    offset += Math.max(1, cut);
    while (offset < chars.length && chars[offset] === ' ') offset++;
  }
  return segments;
}

export function splitSegmentInHalf(segment: string): [string, string] | null {
  const chars = Array.from((segment || '').trim());
  if (chars.length < 6) return null;
  const target = Math.floor(chars.length / 2);
  let cut = findSafeCutIndex(chars, target);
  if (cut <= 0 || cut >= chars.length) cut = target;
  if (isAtomicChar(chars[cut - 1]) && isAtomicChar(chars[cut])) {
    let leftStart = cut - 1;
    while (leftStart > 0 && isAtomicChar(chars[leftStart - 1])) leftStart--;
    let rightEnd = cut;
    while (rightEnd < chars.length && isAtomicChar(chars[rightEnd])) rightEnd++;
    if (leftStart >= 2) cut = leftStart;
    else if (rightEnd <= chars.length - 2) cut = rightEnd;
  }
  const left = chars.slice(0, cut).join('').trim();
  const right = chars.slice(cut).join('').trim();
  if (!left || !right) return null;
  return [left, right];
}

export function getSynthTimeoutMs(text: string): number {
  const len = Array.from((text || '').trim()).length;
  if (len <= 40) return 8000;
  if (len <= 80) return 12000;
  return 15000;
}

function killSynthChild(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    execFile(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 3000 },
      () => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        } catch {
          // ignore
        }
      },
    );
  } else {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

// Input goes over stdin only. The synthesizer writes raw PCM to memory, never to the audio device.
const synth = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$m = New-Object IO.MemoryStream
try {
  $voice = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -eq 'zh-CN' } | Select-Object -First 1
  if (!$voice) { throw 'Missing zh-CN voice' }
  $s.SelectVoice($voice.VoiceInfo.Name)
  $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(24000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
  $s.SetOutputToAudioStream($m, $fmt)
  $s.Rate = 1
  $s.Speak($text)
  [Console]::Out.Write([Convert]::ToBase64String($m.ToArray()))
} finally { $s.Dispose(); $m.Dispose() }
`;

export function readReceipt(
  message: string,
  signalOrOptions?: AbortSignal | { signal?: AbortSignal; timeoutMs?: number },
): Promise<Buffer> {
  const signal =
    signalOrOptions && 'aborted' in signalOrOptions
      ? signalOrOptions
      : signalOrOptions?.signal;
  const explicitTimeout =
    signalOrOptions && !('aborted' in signalOrOptions) ? signalOrOptions.timeoutMs : undefined;

  if (signal?.aborted) {
    return Promise.reject(Error('本机语音已取消'));
  }

  const prepared = prepareLocalSpeechSegments(message, {
    maxTotalChars: MAX_LOCAL_SPEECH_CHARS,
    maxSegmentChars: MAX_LOCAL_SPEECH_CHARS,
  })[0];
  if (!prepared) {
    return Promise.reject(Error('中文语音不可用'));
  }

  const timeoutMs = Math.max(1000, Math.min(15000, explicitTimeout ?? getSynthTimeoutMs(prepared)));
  return new Promise((resolve, reject) => {
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', synth], {
      windowsHide: true,
      timeout: timeoutMs,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    let settled = false;
    const finish = (err: Error | null, pcm?: Buffer) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(pcm!);
    };
    const onAbort = () => {
      killSynthChild(child);
      finish(Error('本机语音已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('ascii');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', (err) => finish(err instanceof Error ? err : Error(String(err))));
    child.stdin.on('error', (err) => finish(err instanceof Error ? err : Error(String(err))));
    child.on('close', (code) => {
      if (signal?.aborted) {
        finish(Error('本机语音已取消'));
        return;
      }
      const pcm = Buffer.from(output.trim(), 'base64');
      if (code || pcm.length < 480 || pcm.length % 2) finish(Error('中文语音不可用'));
      else finish(null, pcm);
    });
    child.stdin.end(Buffer.from(prepared, 'utf8').toString('base64') + '\n');
  });
}
