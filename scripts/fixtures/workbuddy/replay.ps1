Initialize-DocumentReader
$path=(Resolve-Path 'co053-sample.docx').Path
$out=@{};$cuts=@()
foreach($t in @(@('a',14),@('b',13),@('c',10),@('clear',0))){
 $key=$t[0]
 $bmp=[Drawing.Bitmap]::new((Resolve-Path "baseline-$key.png").Path)
 $mark=@{rect=[Drawing.Rectangle]::new(0,0,$bmp.Width,$bmp.Height);count=$t[1];file=$path;stamp=(Get-Item $path).LastWriteTimeUtc.Ticks}
 $scaled=Get-Highlight $bmp @{left=0;top=0} $mark
 $out[$key]=''
 if($scaled){
  $out[$key]=[string](Read-MarkedWord $bmp $scaled.Tag $mark)
  $cuts+=$scaled
 }
 $bmp.Dispose()
}
$out.swapped=[LxHighlight]::Same($cuts[0],$cuts[1])
foreach($item in $cuts){$item.Dispose()}
$out.ambiguous=[SelectionLines]::MatchText(@('黄鹂飞过清澈湖面'),@('黄鹂飞过清澈湖面。','黄鹂飞过清澈湖面！'),9)
$out.changed=[SelectionLines]::MatchText(@('黄鹂飞过清澈湖面'),@('黄鹂飞过清澈海面'),8)
$out.numeric=[SelectionLines]::MatchText(@('会议改到明早12点'),@('会议改到明早21点'),8)
$scaleTests = [ordered]@{}
$srcA = [Drawing.Bitmap]::new((Resolve-Path "$(Get-Location)\baseline-a.png").Path)
foreach ($pair in @(@('scale_075', 0.75), @('scale_150', 1.50))) {
  $name = $pair[0]
  $factor = [double]$pair[1]
  $nw = [int][Math]::Round($srcA.Width * $factor)
  $nh = [int][Math]::Round($srcA.Height * $factor)
  $scaledBmp = [Drawing.Bitmap]::new($nw, $nh, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [Drawing.Graphics]::FromImage($scaledBmp)
  $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($srcA, 0, 0, $nw, $nh)
  $g.Dispose()
  $mark = @{ rect = [Drawing.Rectangle]::new(0, 0, $nw, $nh); count = 14; file = $path; stamp = (Get-Item $path).LastWriteTimeUtc.Ticks }
  $cut = Get-Highlight $scaledBmp @{ left = 0; top = 0 } $mark
  $txt = ''
  if ($cut) {
    $txt = [string](Read-MarkedWord $scaledBmp $cut.Tag $mark)
    $cut.Dispose()
  }
  $scaleTests[$name] = [ordered]@{
    factor = $factor
    width = $nw
    height = $nh
    highlightDetected = [bool]$cut
    rawText = $txt
  }
  $scaledBmp.Dispose()
}
$srcA.Dispose()

# 4. 新增反例 B：重复段落匹配（[SelectionLines]::MatchText 与自建重复段对照）
$dupTests = [ordered]@{
  # 完全重复的两段相同正文 -> 必须拒绝歧义返回空串，不能随便挑一段
  dup_exact = [SelectionLines]::MatchText(
    @('第一句：青松散步于晨光之中。'),
    @('第一句：青松散步于晨光之中。', '第二句：白鹭起飞掠过湖面。', '第一句：青松散步于晨光之中。'),
    14
  )
  # 前缀相同的两段正文，局部识别只覆盖前半段 -> 必须拒绝歧义返回空串
  dup_prefix_partial = [SelectionLines]::MatchText(
    @('第一句：青松散步于晨光之中'),
    @('第一句：青松散步于晨光之中，微风轻拂。', '第一句：青松散步于晨光之中，细雨蒙蒙。'),
    13
  )
  # 唯一匹配正常对照（唯一段落应准确命中）
  unique_control = [SelectionLines]::MatchText(
    @('第一句：青松散步于晨光之中。'),
    @('CO053-TEST-TAG 无隐私测试文档', '第一句：青松散步于晨光之中。', '第二句：白鹭起飞掠过湖面。'),
    14
  )
}


foreach($k in $dupTests.Keys){$out[$k]=$dupTests[$k]}
foreach($k in $scaleTests.Keys){$out[$k]=$scaleTests[$k].rawText}
$line='春风吹过，院前花草轻轻摇曳。'
$left='春凤吹过院前花草轻轻摇曳。'
$right='春风吹过，前花草轻轻摇曳。'
$out.cross=[SelectionLines]::Agree($left,$right,@($line),$line.Length)
$out.repeated=[SelectionLines]::Agree($left,$right,@($line,$line),$line.Length)
$out.wrong=[SelectionLines]::Agree($left,$right,@('春风吹过，院前花草慢慢摇曳。'),$line.Length)
$out.unbound=[SelectionLines]::Agree($left,$left,@($line),$line.Length)
$out.missing=[SelectionLines]::Agree($left,$right,@($line),$line.Length-1)
# Crops from the self-authored document, never the active window.
foreach($factor in 75,150){
  $last=$null
  foreach($label in 'a','b','clear'){
    $name="z$($factor)_$label"
    $bmp=[Drawing.Bitmap]::new((Resolve-Path "$name.png").Path)
    $mark=@{file=$path;stamp=(Get-Item $path).LastWriteTimeUtc.Ticks;rect=[Drawing.Rectangle]::new(0,0,$bmp.Width,$bmp.Height);count=@{a=14;b=13;clear=0}[$label]}
    $fg=@{left=0;top=0}
    $cut=Get-Highlight $bmp $fg $mark
    $out[$name]=''
    if($cut){
      $out[$name]=[string](Read-MarkedWord $bmp $cut.Tag $mark)
      $again=Get-Highlight $bmp $fg $mark
      try{if(!$again -or ![LxHighlight]::Same($cut,$again) -or ($last -and [LxHighlight]::Same($last,$cut))){throw 'unstable or stale highlight'}}finally{if($again){$again.Dispose()}}
      if($factor -eq 75 -and $label -eq 'a'){
        $valid='第一句：青松散步于晨光之中。'
        $out.invalid=-1
        if([SelectionLines].GetMethod('SmallLine')){
          $out.invalid=0
          foreach($wrong in @(@($valid,$valid),@($valid,('前'+$valid)),@('第一旬：青松散步于晨光之中。'),@('第一句：青松散步于辰光之中。'),@('第一句：青松散步于晨光之中！'),@('第二句：青松散步于晨光之中。'),@('第一句：青松不步于晨光之中。'),@('第一句：青松散步于晨光之中1'))){
            if([SelectionLines]::SmallLine($bmp,$cut.Tag,[string[]]$wrong,14)){$out.invalid++}
          }
          for($k=0;$k -lt $valid.Length;$k++){
            $different=$valid.Remove($k,1).Insert($k,'风')
            if([SelectionLines]::SmallLine($bmp,$cut.Tag,@($different),14)){$out.invalid++}
          }
          if([SelectionLines]::SmallLine($bmp,$cut.Tag,@($valid),13)){$out.invalid++}
        }
      }
    }elseif($label -ne 'clear'){throw 'missing selection'}
    if($label -eq 'clear' -and $cut){throw 'cursor matched'}
    if($last){$last.Dispose()};$last=$cut;$bmp.Dispose()
  }
}
# Include a new line drawn only in memory. No live desktop capture.
$out.fresh=$false
if([SelectionLines].GetMethod('SmallLine')){
  $fresh='傍晚放学，记得带上蓝色雨伞。'
  $w=$fresh.Length*11+2
  $strip=[Drawing.Bitmap]::new($w,16)
  $font=[Drawing.Font]::new('Microsoft YaHei',11,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
  $g=[Drawing.Graphics]::FromImage($strip)
  try{
    $g.Clear([Drawing.Color]::FromArgb(186,211,255))
    $g.TextRenderingHint=[Drawing.Text.TextRenderingHint]::ClearTypeGridFit
    for($i=0;$i -lt $fresh.Length;$i++){
      $g.DrawString($fresh.Substring($i,1),$font,[Drawing.Brushes]::Black,[single](11*$i),[single]-1,[Drawing.StringFormat]::GenericTypographic)
    }
    $bounds=[Drawing.Rectangle]::new(0,0,$w,16)
    $out.fresh=[SelectionLines]::SmallLine($strip,$bounds,@($fresh),$fresh.Length) -eq $fresh
    foreach($alternative in @('傍晚放学，记得带上红色雨伞。','傍晚放学，记得带上蓝色雨伞！','傍晚放学，记得带上蓝色雨伞，')){
      if([SelectionLines]::SmallLine($strip,$bounds,@($alternative),$fresh.Length)){$out.invalid++}
    }
    $g.Clear([Drawing.Color]::FromArgb(186,211,255))
    if([SelectionLines]::SmallLine($strip,$bounds,@($fresh),$fresh.Length)){$out.invalid++}
  }finally{$g.Dispose();$font.Dispose();$strip.Dispose()}
}

$out.area=$false
if(Get-Command Get-ScreenArea -ErrorAction SilentlyContinue){
 $out.area=(@('left','right','upper','lower','center','upper-left','upper-right','lower-left','lower-right')|ForEach-Object{
   $r=Get-ScreenArea $_ 400 200
   "$($r.X),$($r.Y),$($r.Width),$($r.Height)"
 }) -join '|'
 if(Get-ScreenArea 'bad' 400 200){$out.area='unsafe'}
}

foreach($name in 'a','b','clear','miss','short'){
 $file=if($name -in 'short','miss'){'a'}else{$name}
 $frame=[Drawing.Bitmap]::new((Resolve-Path "chat_$file.png").Path)
 $x=if($name -eq 'short'){115}elseif($name -eq 'b'){221}else{236}
 $y=if($name -eq 'miss'){78}else{33}
 $out["drag_$name"]=''
 if(Get-Command Get-DragBand -ErrorAction SilentlyContinue){
   $band=Get-DragBand $frame @{left=0;top=0} @{x=27;y=$y;endX=$x;endY=$y}
   if($band){try{$out["drag_$name"]=Read-DragBand $band}finally{$band.Dispose()}}
 }
 $frame.Dispose()
}
foreach($k in 'a','b'){
 $orig=[Drawing.Bitmap]::new((Resolve-Path "chat_$k.png").Path)
 $wid=if($k -eq 'a'){210}else{195}
 foreach($span in @(@(4,2),@(4,4),@(4,6),@(0,3),@(0,4),@(4,8))){
  $x=26+15*$span[0]; $n=15*$span[1]
  $img=$orig.Clone([Drawing.Rectangle]::new(0,0,460,95),$orig.PixelFormat)
  $g=[Drawing.Graphics]::FromImage($img)
  $g.FillRectangle([Drawing.Brushes]::White,0,20,$x,28)
  $g.FillRectangle([Drawing.Brushes]::White,($x+$n),20,460,28)
  $g.Dispose()
  $band=Get-DragBand $img @{left=0;top=0} @{x=$x;y=33;endX=$x+$n;endY=33}
  $r=if($band){Read-DragBand $band}
  $out["partial_$k$($span[0])_$($span[1])"]=[string]$r
  if($band){$band.Dispose()}
  $img.Dispose()
 }
 $orig.Dispose()
}


# Unselected text remains visible at both sides. Equal-sized rows above and
# below use the opposite sample, so an oversized crop is never a pass.
$base=[Drawing.Bitmap]::new((Resolve-Path 'chat_clear.png').Path)
$images=@()
foreach($key in 'a','b'){
  $src=[Drawing.Bitmap]::new((Resolve-Path "chat_$key.png").Path)
  $images+=$src.Clone([Drawing.Rectangle]::new(86,20,60,28),$src.PixelFormat)
  $src.Dispose()
}
$previous=$null
foreach($i in 0,1,2){
  $canvas=[Drawing.Bitmap]::new(460,120)
  $g=[Drawing.Graphics]::FromImage($canvas)
  $g.Clear([Drawing.Color]::White)
  $g.DrawImageUnscaled($base,0,24)
  $g.DrawImageUnscaled($images[1-($i%2)],86,13)
  $g.DrawImageUnscaled($images[1-($i%2)],86,75)
  if($i -lt 2){$g.DrawImageUnscaled($images[$i],86,44)}
  $g.Dispose()
  $band=Get-DragBand $canvas @{left=0;top=0} @{x=86;y=57;endX=146;endY=57}
  $out["near$i"]=''
  if($band){
    $out["near$i"]=Read-DragBand $band
    if($previous){$out.sameNear=[LxHighlight]::Same($previous,$band)}
  }
  if($previous){$previous.Dispose()}
  $previous=$band
  $canvas.Dispose()
}
if($previous){$previous.Dispose()}
$base.Dispose()
foreach($entry in $images){$entry.Dispose()}

function Test-RealCut($file,$x,$y,$endX){
  $frame=[Drawing.Bitmap]::new((Resolve-Path $file).Path)
  $band=Get-DragBand $frame @{left=0;top=0} @{x=$x;y=$y;endX=$endX;endY=$y}
  try {if($band){return [string](Read-DragBand $band)};return ''}
  finally {if($band){$band.Dispose()};$frame.Dispose()}
}
$out.native=Test-RealCut 'phrase-native.png' 93 18 155

$out.msgBai=Test-RealCut 'msg_bai.png' 46 40 104
$out.msgHong=Test-RealCut 'msg_hong.png' 46 65 104
$out.msgClear=Test-RealCut 'msg_clear.png' 46 65 104
$out|ConvertTo-Json -Compress

