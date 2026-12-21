param([Parameter(Mandatory=$true)][string]$Snapshot)
# Windows PowerShell 5.1 only. Trusted frozen Lingxi source. Synthetic pixels and stub OCR, no window or service.
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$s=Get-Content (Join-Path $Snapshot 'electron/main/desktop/document-highlight.ts') -Encoding utf8 -Raw
. ([scriptblock]::Create($s.Substring($s.IndexOf('function Initialize-DocumentReader'),$s.IndexOf("function Read-MarkedWord")-$s.IndexOf('function Initialize-DocumentReader'))))
Initialize-DocumentReader
. ([scriptblock]::Create($s.Substring($s.IndexOf('function Read-DragBand'),$s.IndexOf('function Get-SelectedDocument')-$s.IndexOf('function Read-DragBand'))))
function Read-EnlargedBand($b){$script:reads++;if($script:reads -eq 1){return $script:mock};return $script:second}

$failed=0
foreach($mode in 1,2){
    $f=[Drawing.Bitmap]::new(130,90)
    $g=[Drawing.Graphics]::FromImage($f)
    $g.Clear([Drawing.Color]::White)
    foreach($y in 1..$mode){
        $top=12+$y*22
        $g.FillRectangle([Drawing.Brushes]::Blue,30,$top,30,19)
        foreach($dx in 33,48){$g.FillRectangle([Drawing.Brushes]::White,$dx,($top+3),8,13)}
    }
    $g.Dispose()
    $b=[LxHighlight]::Drag($f,30,43,60,43)
    $f.Dispose()
    if(!$b){
        if($mode -eq 1){throw 'Single row control missing'}
        Write-Output 'two rows rejected (safe abstention)'
        continue
    }
    Write-Output "rows=$mode band=$($b.Tag)"
    if($b.Tag.Bottom -gt 56 -or $b.Tag.Y -lt 34){$failed++;Write-Output 'FAIL adjacent row included'}
    if($mode -eq 1){
        foreach($test in @(@('白鹭','白鹭'),@('臼鹭','白鹭'),@('白鹭旁','白鹭'),@('白鹭旁',''))){
            $mock,$second=$test
            $reads=0
            $r=Read-DragBand $b
            $ok=$r -ceq '白鹭' -or (!$r -and $mock -cne '白鹭')
            if(!$ok){$failed++}
            Write-Output "first=$mock retry=$second reads=$reads result=[$r] safe=$ok"
        }
    }
    $b.Dispose()
}
if($failed){Write-Output "Failures=$failed";exit 1}
