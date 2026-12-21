const assert = require('node:assert/strict');
const test = require('node:test');
const { spawnSync } = require('node:child_process');
const { buildSync } = require('esbuild');

const js = buildSync({
  stdin: {
    contents: [
      'desktop/window-ocr',
      'desktop/window-ocr-types',
      'desktop/selection-grabber',
      'desktop/read-intent-verifier',
    ].map((m) => `export * from "./electron/main/${m}";`).join('\n'),
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  packages: 'external',
  write: false,
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'require', js)(mod, require);
const api = mod.exports;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CJK_POOL = '青松散步于晨光之中白鹭起飞掠过湖面红船停泊在河岸旁边雨滴落在绿色荷叶春风吹过院前花草轻轻摇曳'.split('');
const NEG_NUM_CHARS = '不未否无非莫禁没勿一二三四五六七八九十百千万亿'.split('');

function randCjk(rng, len) {
  let s = '';
  for (let i = 0; i < len; i++) s += CJK_POOL[Math.floor(rng() * CJK_POOL.length)];
  return s;
}

test('PBT 1: buildLocalWindowSpeech obeys <= MAX_OCR_SPEECH_CHARS and redacts secrets (100 trials)', () => {
  const rng = mulberry32(0x13572468);
  for (let i = 0; i < 100; i++) {
    const body = randCjk(rng, 20 + Math.floor(rng() * 450));
    const secret = 'sk-' + 'AbCdEf1234567890'.repeat(2);
    const content = i % 3 === 0 ? `${body} ${secret} ${randCjk(rng, 20)}` : body;
    const out = api.buildLocalWindowSpeech(
      {
        type: 'window_text',
        source: 'ocr',
        content,
        reason: 'ok',
        truncated: content.length > 800,
        hwnd: 100,
        pid: 20,
        windowTitle: 'Test',
        processName: 'WorkBuddy-app.exe',
        latencyMs: 10,
      },
      i % 2 === 0 ? 'window' : 'chat',
    );
    assert.ok(Array.from(out).length <= api.MAX_OCR_SPEECH_CHARS, `Exceeded max chars: ${out.length}`);
    assert.ok(!out.includes(secret), 'Secret leaked in buildLocalWindowSpeech');
  }
});

test('PBT 2: selection-grabber container routing vs edit/password/foreign guards (60 trials)', async () => {
  const containers = ['ControlType.Document', 'ControlType.Window', 'ControlType.Pane', 'ControlType.Custom', 'ControlType.Group', 'ControlType.Text'];
  const blocked = [
    { controlType: 'ControlType.Edit', editable: true },
    { isPassword: true, controlType: 'ControlType.Document' },
    { processName: 'notepad.exe', controlType: 'ControlType.Document' },
  ];
  for (let i = 0; i < 30; i++) {
    const ct = containers[i % containers.length];
    let calls = 0;
    const res = await api.createSelectionGrabber({
      query: async () => ({
        hwnd: 100,
        pid: 20,
        windowTitle: 'WorkBuddy',
        processName: 'WorkBuddy-app.exe',
        kind: 'none',
        reason: i % 2 === 0 ? 'uia_unsupported' : 'no_selection',
        uiaVerifiedUnsupported: true,
        controlType: ct,
        editable: false,
      }),
    })({
      allowClipboardFallback: false,
      allowDocumentHighlight: true,
      documentBackend: {
        query: async () => {
          calls++;
          return {
            hwnd: 100,
            pid: 20,
            windowTitle: 'WorkBuddy',
            processName: 'WorkBuddy-app.exe',
            kind: 'window_text',
            content: '第一句：青松散步于晨光之中。',
            reason: 'ok',
          };
        },
      },
    });
    assert.equal(calls, 1, `Container ${ct} must reach documentBackend`);
    assert.equal(res.type, 'text');
    assert.equal(res.source, 'highlight');
  }
  for (let i = 0; i < 30; i++) {
    const bad = blocked[i % blocked.length];
    let calls = 0;
    const res = await api.createSelectionGrabber({
      query: async () => ({
        hwnd: 100,
        pid: 20,
        windowTitle: 'WorkBuddy',
        processName: 'WorkBuddy-app.exe',
        kind: 'none',
        reason: 'uia_unsupported',
        uiaVerifiedUnsupported: true,
        editable: false,
        ...bad,
      }),
    })({
      allowClipboardFallback: false,
      allowDocumentHighlight: true,
      documentBackend: { query: async () => { calls++; return { kind: 'none', reason: 'empty' }; } },
    });
    assert.equal(calls, 0);
    assert.equal(res.type, 'none');
  }
});

test('PBT 3: read-intent-verifier fixed triggers ("选择的", "这是什么意思", "弹错")', async () => {
  const selPhrases = ['读一下选择的文字', '把选择的这句话念出来', '解释一下我选择的这段'];
  for (const utterance of selPhrases) {
    const v = await api.verifyReadIntent({ utterance, hasActiveSelection: true });
    assert.equal(v.decision, 'selection', `Expected selection for: ${utterance}`);
  }
  for (const utterance of ['这是什么意思', '那这是什么意思', '弹错是什么意思']) {
    const v = await api.verifyReadIntent({ utterance, hasActiveSelection: true, hasErrorDialog: true });
    assert.notEqual(v.decision, 'none', `Expected non-none for: ${utterance}`);
  }
  // Cycle 1 regressions (09:40-09:43 live user test): regional OCR beats ASR "安全选区" noise; deny still blocks.
  for (const utterance of ['只读当前右边窗', '只读安全选区，右半边窗', '看看左半边窗', '读一下左边窗']) {
    const v = await api.verifyReadIntent({ utterance, requestedScope: 'window' });
    assert.equal(v.decision, 'window', `Expected window for: ${utterance}`);
    assert.equal(v.matched, true, `Expected matched window for: ${utterance}`);
  }
  for (const utterance of ['不要读右边窗', '别看左半边', '不要读一下']) {
    const v = await api.verifyReadIntent({ utterance, requestedScope: 'window' });
    assert.equal(v.decision, 'deny', `Expected deny for: ${utterance}`);
    assert.equal(v.matched, false);
  }
  const clarifyShort = await api.verifyReadIntent({ utterance: '读一下', requestedScope: 'selection' });
  assert.equal(clarifyShort.decision, 'clarify');
});

if (process.platform === 'win32') {
  test('PBT 4: C# MatchText negation/numeric gate + SmallLine duplicate-zero-guess + InvertBlue toolbar isolation (50+ trials)', () => {
    const rng = mulberry32(0x9e3779b9);
    const negCases = [];
    for (let i = 0; i < 40; i++) {
      const prefix = randCjk(rng, 4);
      const suffix = randCjk(rng, 4);
      const negA = NEG_NUM_CHARS[Math.floor(rng() * NEG_NUM_CHARS.length)];
      let negB = NEG_NUM_CHARS[Math.floor(rng() * NEG_NUM_CHARS.length)];
      if (negB === negA) negB = negA === '不' ? '有' : '不';
      negCases.push({ p: `${prefix}${negA}${suffix}`, obs: `${prefix}${negB}${suffix}` });
    }
    const ps = api.WINDOW_OCR_PROBE_SCRIPT.split('function Handle-OcrQuery')[0] + `
Add-Type -AssemblyName System.Drawing
Initialize-DocumentReader

# A) Negation/numeric substitution must ALWAYS return empty
$negJson = @'
${JSON.stringify(negCases)}
'@ | ConvertFrom-Json
$negLeaks = 0
foreach ($c in $negJson) {
  $r = [SelectionLines]::MatchText([string[]]@($c.obs), [string[]]@($c.p), $c.p.Length)
  if ($r) { $negLeaks++ }
}

# B) Duplicate paragraphs must ALWAYS return empty in SmallLine
$blank = [Drawing.Bitmap]::new(140, 20)
$dupFails = 0
for ($k = 0; $k -lt 20; $k++) {
  $s = '第一句：青松散步于晨光之中。'
  $r = [SelectionLines]::SmallLine($blank, [Drawing.Rectangle]::new(0,0,124,15), [string[]]@($s, $s), $s.Length)
  if ($r) { $dupFails++ }
}
$blank.Dispose()

# C) InvertBlue must isolate non-blue toolbar pixels (>3px from blue) to pure white (255)
$isoFails = 0
for ($k = 0; $k -lt 15; $k++) {
  $img = [Drawing.Bitmap]::new(120, 60, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [Drawing.Graphics]::FromImage($img); $g.Clear([Drawing.Color]::White); $g.Dispose()
  # Dark toolbar noise at top row y=2..6
  for ($x = 10; $x -lt 90; $x++) { $img.SetPixel($x, 3, [Drawing.Color]::Black) }
  # Blue selection block at y=25..45, x=20..90 (>= 150 blue pixels)
  for ($y = 25; $y -lt 45; $y++) {
    for ($x = 20; $x -lt 90; $x++) {
      $img.SetPixel($x, $y, [Drawing.Color]::FromArgb(40, 120, 220))
    }
  }
  $inv = [SelectionLines]::InvertBlue($img)
  $img.Dispose()
  if (-not $inv) { $isoFails++; continue }
  # Check top toolbar area in 3x scaled output (y=9..12) is pure white (R=255,G=255,B=255)
  for ($x = 40; $x -lt 240; $x += 10) {
    $px = $inv.GetPixel($x, 9)
    if ($px.R -lt 250 -or $px.G -lt 250 -or $px.B -lt 250) { $isoFails++; break }
  }
  $inv.Dispose()
}

# D) Crop single-line invariant against leftAt inward shift (25 randomized trials)
$cropFails = 0
for ($k = 0; $k -lt 25; $k++) {
  $w = 75 + ($k * 2); $h = 14 + ($k % 2)
  $bmp = [Drawing.Bitmap]::new(300, 180)
  $g = [Drawing.Graphics]::FromImage($bmp); $g.Clear([Drawing.Color]::White); $g.Dispose()
  $blue = [Drawing.Color]::FromArgb(187, 212, 255); $ink = [Drawing.Color]::FromArgb(101, 111, 127)
  $inkEnd = 65 + ($k % 15)
  for ($y = 110; $y -lt 110 + $h; $y++) {
    for ($x = 50; $x -lt 50 + $w; $x++) {
      $isInk = ($y -eq 114 -and $x -lt $inkEnd)
      $bmp.SetPixel($x, $y, $(if ($isInk) { $ink } else { $blue }))
    }
  }
  $crop = [LxHighlight]::Crop($bmp, 7, 20, 90, 260, 170, $true)
  if (-not $crop) { $cropFails++ } else { $crop.Dispose() }
  $bmp.Dispose()
}

# E) Crop bounded to WordView.Bounds ignores same-row left-pane blue UI noise (GAPBAD326 regression)
$gapFails = 0
$gbmp = [Drawing.Bitmap]::new(1442, 420)
$gg = [Drawing.Graphics]::FromImage($gbmp); $gg.Clear([Drawing.Color]::White); $gg.Dispose()
$gBlue = [Drawing.Color]::FromArgb(187, 212, 255)
# Left-pane stray blue block at x=564..600, y=300..325
for ($y = 300; $y -le 325; $y++) { for ($x = 564; $x -le 600; $x++) { $gbmp.SetPixel($x, $y, $gBlue) } }
# Right-pane DOCX highlight at x=958..1100, y=305..320
for ($y = 305; $y -le 320; $y++) { for ($x = 958; $x -le 1100; $x++) { $gbmp.SetPixel($x, $y, $gBlue) } }
$gCrop = [LxHighlight]::Crop($gbmp, 12, 862, 150, 1442, 410, $true)
if (-not $gCrop) { $gapFails++ } else { $gCrop.Dispose() }
$gbmp.Dispose()

# F) WordView.InspectSafe handles invalid/zero handles safely without touching .NET UIA v2
$safeRes = [LxOcr.WordView]::InspectSafe([IntPtr]::Zero, 0, 0, 0)
$safeFails = if ($safeRes[0] -eq 'error' -and $safeRes[1] -eq 'controls_no_root' -and $safeRes[3].Length -eq 0) { 0 } else { 1 }

Write-Output ("NEG_LEAKS=" + $negLeaks)
Write-Output ("DUP_FAILS=" + $dupFails)
Write-Output ("ISO_FAILS=" + $isoFails)
Write-Output ("CROP_FAILS=" + $cropFails)
Write-Output ("GAP_FAILS=" + $gapFails)
Write-Output ("SAFE_FAILS=" + $safeFails)
`;
    const run = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', '& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],
      { encoding: 'utf8', input: Buffer.from(ps).toString('base64') + '\n', timeout: 20000, windowsHide: true },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /NEG_LEAKS=0/);
    assert.match(run.stdout, /DUP_FAILS=0/);
    assert.match(run.stdout, /ISO_FAILS=0/);
    assert.match(run.stdout, /CROP_FAILS=0/);
    assert.match(run.stdout, /GAP_FAILS=0/);
    assert.match(run.stdout, /SAFE_FAILS=0/);
  });

  test('PBT 5: COM UIA v3 TextPattern boundary guards never crash on invalid handles', () => {
    const src = require('fs').readFileSync('electron/main/desktop/selection-grabber.ts', 'utf8');
    const m = src.match(/const READONLY_PROBE_SCRIPT = String\.raw`([\s\S]*?)`;/);
    assert.ok(m, 'READONLY_PROBE_SCRIPT not found');
    const psHead = m[1].split('$shell = New-Object')[0];
    const ps = psHead + `
$u3Fails = 0
if ($null -ne [LxSel.Uia3Text]::Read([IntPtr]::Zero, 100, 500)) { $u3Fails++ }
if ($null -ne [LxSel.Uia3Text]::Read([IntPtr]12345, 0, 500)) { $u3Fails++ }
if ($null -ne [LxSel.Uia3Text]::Read([IntPtr]12345, 100, 0)) { $u3Fails++ }
Write-Output ("U3_FAILS=" + $u3Fails)
`;
    const run = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', '& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],
      { encoding: 'utf8', input: Buffer.from(ps).toString('base64') + '\n', timeout: 20000, windowsHide: true },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /U3_FAILS=0/);
  });
}
