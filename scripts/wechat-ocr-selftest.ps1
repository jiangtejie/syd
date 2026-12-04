# Self-test for the WeChat search-row / conversation-header matching used by the
# injector (pure functions on OCR output captured from the real client, so no WeChat,
# no screen and no OCR engine are needed to run it).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/wechat-ocr-selftest.ps1
#   npm run test:win
#
# Why it must exist: WeChat 4.x keeps a "search the web" block (plus query
# suggestions) on top of the search dropdown, so "type the name, press Enter" opens
# something that is not the chat. The injector now clicks the row OCR says is the
# target and re-reads the conversation header before typing. Those two decisions are
# what keeps a message out of the wrong group - they are pinned down here.
#
# NOTE: keep this file ASCII-only (PS 5.1 parses no-BOM scripts as ANSI); the Chinese
# fixtures live in scripts/fixtures/wechat-ocr-lines.json and are read as UTF-8.

. (Join-Path $PSScriptRoot '..\resources\ps\wechat-ocr.ps1')

$script:failed = 0

function Check {
  param([bool]$Ok, [string]$Name, [string]$Detail = '')
  if (-not $Ok) { $script:failed++ }
  $tag = '  ok  '
  if (-not $Ok) { $tag = ' FAIL ' }
  $line = $tag + ' ' + $Name
  if ($Detail -ne '') { $line = $line + ' - ' + $Detail }
  Write-Host $line
}

function To-Lines($Rows) {
  $out = New-Object System.Collections.ArrayList
  foreach ($r in $Rows) {
    [void]$out.Add([pscustomobject]@{ text = $r.text; x = $r.x; y = $r.y; w = $r.w; h = $r.h })
  }
  return ,$out
}

$fx = Get-Content (Join-Path $PSScriptRoot 'fixtures\wechat-ocr-lines.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$fieldBottom = 70   # fixture geometry: the search field row sits at y=48..64
$target = $fx.targetGroup
$names = @($fx.names)
$search = To-Lines $fx.searchLines
$miss = To-Lines $fx.searchLinesMiss
$headerOk = To-Lines $fx.headerLinesOk
$headerWrong = To-Lines $fx.headerLinesWrong

Write-Host ''
Write-Host '[1] folding + scoring'
Check ((ConvertTo-WxName $fx.searchLines[6].text) -eq (ConvertTo-WxName $target)) 'spaced OCR glyphs fold to the real name' (ConvertTo-WxName $fx.searchLines[6].text)
Check ((Get-WxNameScore $target $target) -eq 1.0) 'identical names score 1.0'
$sSug = Get-WxNameScore $fx.searchLines[2].text $target
Check ($sSug -ge 0.7) 'a query-suggestion row scores close to the row threshold' ('score=' + [Math]::Round($sSug, 2))
$trap = @($search) + [pscustomobject]@{ text = '0 ' + $fx.searchLines[6].text; x = 94; y = 113; w = 92; h = 13 }
$sTrap = Get-WxNameScore $trap[$trap.Count - 1].text $target
Check ($sTrap -ge 0.8) 'a suggestion row carrying the EXACT name still clears the row threshold' ('score=' + [Math]::Round($sTrap, 2))
$rowTrap = Select-WxSearchRow -Lines @($trap) -Target $target -IsGroup $true -BelowY $fieldBottom
Check ($null -ne $rowTrap -and $rowTrap.y -eq 230) 'and is still not clicked: only rows under the group header count' ('y=' + $rowTrap.y)
$sOther = Get-WxNameScore $fx.names[2] $target
Check ($sOther -lt 0.8) 'two store groups sharing prefix/suffix stay below the row threshold' ('score=' + [Math]::Round($sOther, 2))
$headerLine = $fx.headerLinesOk[1].text
Check ((ConvertTo-WxNameWithoutTrailingDigits $headerLine).Length -eq (ConvertTo-WxName $target).Length) 'unread counter appended to the header is dropped for matching' (ConvertTo-WxNameWithoutTrailingDigits $headerLine)

Write-Host ''
Write-Host '[2] row selection on the real dropdown (search the web on top, group row under the group header)'
$row = Select-WxSearchRow -Lines @($search) -Target $target -IsGroup $true -BelowY $fieldBottom
Check ($null -ne $row) 'a row was found'
if ($null -ne $row) {
  Check ($row.y -eq 230) 'picked the group row (y=230), not the web block or the suggestion rows' ('y=' + $row.y)
  Check ((ConvertTo-WxName $row.text) -ne $script:WxLblSearchWeb) 'never picks the "search the web" row'
} 
Check (($null -eq (Select-WxSearchRow -Lines @($search) -Target $target -IsGroup $true -BelowY $fieldBottom -MinScore 1.01))) 'nothing matches => refuse (caller aborts instead of pressing Enter)'
Check (($null -eq (Select-WxSearchRow -Lines @($miss) -Target $target -IsGroup $true -BelowY $fieldBottom))) 'target missing from the dropdown => refuse'
Check (($null -eq (Select-WxSearchRow -Lines @($search) -Target $target -IsGroup $false -BelowY $fieldBottom))) 'contact target is not satisfied by a group-section row'
$common = To-Lines $fx.searchLinesCommon
$rowCommon = Select-WxSearchRow -Lines @($common) -Target $target -IsGroup $true -BelowY $fieldBottom
Check ($null -ne $rowCommon -and $rowCommon.y -eq 130) 'a hit listed under the "frequently used" block is still clickable' ('y=' + $rowCommon.y)
Check ($null -ne $rowCommon -and $rowCommon.section -eq 'common') 'and is reported as a frequently-used row' ($rowCommon.section)
foreach ($variant in $script:WxLblCommonForms) {
  $lines2 = @($common | ForEach-Object { if ($_.y -eq 82) { [pscustomobject]@{ text = $variant; x = $_.x; y = $_.y; w = $_.w; h = $_.h } } else { $_ } })
  $rv = Select-WxSearchRow -Lines $lines2 -Target $target -IsGroup $true -BelowY $fieldBottom
  Check ($null -ne $rv -and $rv.y -eq 130) "the block header also matches the OCR reading [$variant]" ('y=' + $rv.y)
}
$webOnly = @($search | Where-Object { $_.y -lt 182 })
Check (($null -eq (Select-WxSearchRow -Lines $webOnly -Target $target -IsGroup $true -BelowY $fieldBottom))) 'no dropdown header on screen => refuse (never blind-click)'

Write-Host ''
Write-Host '[3] conversation header check: the chat that actually got opened'
$mOk = Get-WxHeaderMatch -Lines @($headerOk) -Target $target -Names $names
Check ($mOk.direct -ge 0.6) 'header of the right chat passes the score floor' ('direct=' + [Math]::Round($mOk.direct, 2))
Check ($mOk.direct -ge ($mOk.bestScore - 0.02)) 'and is not beaten by another known session' ('best=' + $mOk.bestName + ' ' + [Math]::Round($mOk.bestScore, 2))
Check ($mOk.direct -ge 0.8) 'readable header (one OCR typo) still scores clearly' ('direct=' + [Math]::Round($mOk.direct, 2))

$mWrong = Get-WxHeaderMatch -Lines @($headerWrong) -Target $target -Names $names
Check ($mWrong.bestName -ne $target) 'similar-but-different group is identified as another session' ('best=' + $mWrong.bestName)
Check (-not ($mWrong.direct -ge 0.6 -and $mWrong.direct -ge ($mWrong.bestScore - 0.02))) 'wrong chat is REFUSED (no keystroke reaches the chat)' ('direct=' + [Math]::Round($mWrong.direct, 2) + ' best=' + [Math]::Round($mWrong.bestScore, 2))

Write-Host ''
Write-Host '[4] header check without a session list (names file missing)'
$mNoNames = Get-WxHeaderMatch -Lines @($headerOk) -Target $target -Names @()
Check ($mNoNames.direct -ge 0.6) 'still accepts a header that plainly matches the target' ('direct=' + [Math]::Round($mNoNames.direct, 2))
$mNoNamesWrong = Get-WxHeaderMatch -Lines @($headerWrong) -Target $target -Names @()
Check ($mNoNamesWrong.direct -lt 0.8) 'and still scores a different group far lower' ('direct=' + [Math]::Round($mNoNamesWrong.direct, 2))

Write-Host ''
Write-Host '[5] header strip is bounded: message text further down can not fake a match'
$deep = To-Lines @(
  @{ text = '0'; x = 398; y = 700; w = 12; h = 12 },
  @{ text = $target; x = 550; y = 320; w = 100; h = 12 }
)
$mDeep = Get-WxHeaderMatch -Lines $deep -Target $target -Names $names
Check ($mDeep.direct -lt 0.6) 'a chat name in the message area is outside the header strip' ('direct=' + [Math]::Round($mDeep.direct, 2))

Write-Host ''
Write-Host '[6] guards added for the "click blind" and "press Enter blind" failure modes'
# click points are clamped into the window; OwnerPid 0 skips the on-screen verification
$rc = @(1000, 500, 800, 700)
$inside = Resolve-WxClickPoint -Rect $rc -X 1130 -Y 552 -OwnerPid 0
Check ($inside[0] -eq 1130 -and $inside[1] -eq 552) 'a point inside the window is used as-is' ($inside -join ',')
$outside = Resolve-WxClickPoint -Rect $rc -X 5000 -Y 9000 -OwnerPid 0
Check ($outside[0] -le 1792 -and $outside[1] -le 1192 -and $outside[0] -ge 1008 -and $outside[1] -ge 508) 'a point outside the window is clamped inside it' ($outside -join ',')
Check ($null -eq (Resolve-WxClickPoint -Rect @(0, 0, 10, 10) -X 5 -Y 5 -OwnerPid 0)) 'a window too small to click safely returns nothing (caller aborts)'
# A point we do not own is refused outright. It used to be redirected to the middle of the
# title bar "so the click still lands on WeChat", which turned a covered search box into a
# title-bar click and reported "the search box did not open" much later.
Check (Test-WxPointOwned -At 'pid=42 cls=Qt51514QWindowIcon title=[]' -OwnerPid 42) 'a point owned by WeChat is accepted'
Check (-not (Test-WxPointOwned -At 'pid=7 cls=Chrome_WidgetWin_1 title=[app]' -OwnerPid 42)) 'a point sitting on another application is refused'
Check (-not (Test-WxPointOwned -At 'none' -OwnerPid 42)) 'no window under the point (bare desktop) is refused'
Check (Test-WxPointOwned -At 'none' -OwnerPid 0) 'OwnerPid 0 still means "on-screen verification skipped"'

# the chat input read back before Enter
$body = $fx.headerLinesOk[1].text
Check (Test-WxTextLanded -Text ('Q ' + $body) -Target $body) 'an OCR line with an icon prefix still counts as landed'
$composerHit = @([pscustomobject]@{ text = $body; x = 520; y = 640; w = 400; h = 12 })
Check (Test-WxComposerHasBody -Lines $composerHit -Text $body -WinW 802 -WinH 771) 'body found in the composer band => Enter may be pressed'
$composerEmpty = @([pscustomobject]@{ text = 'send'; x = 700; y = 720; w = 30; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $composerEmpty -Text $body -WinW 802 -WinH 771)) 'empty composer => refuse to press Enter'
$composerAbove = @([pscustomobject]@{ text = $body; x = 520; y = 560; w = 400; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $composerAbove -Text $body -WinW 802 -WinH 771)) 'an old message bubble above the band can not stand in for the composer'
# a long body only shows a fragment in the input box (head when short, tail once it scrolls)
$long = 'HEAD-MARKER ' + $body + ' TAIL-MARKER'
$composerHead = @([pscustomobject]@{ text = ($body.Substring(0, 9)); x = 520; y = 640; w = 200; h = 12 })
Check (Test-WxComposerHasBody -Lines $composerHead -Text ('prefix ' + $body) -WinW 802 -WinH 771) 'a long body shown as a visible HEAD still counts'
$composerTail = @([pscustomobject]@{ text = 'TAIL-MARKER'; x = 520; y = 640; w = 200; h = 12 })
Check (Test-WxComposerHasBody -Lines $composerTail -Text $long -WinW 802 -WinH 771) 'a scrolled-to-tail body still counts (fragment containment)'
$composerOther = @([pscustomobject]@{ text = 'DIFFERENT-DRAFT-TEXT 9999'; x = 520; y = 640; w = 200; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $composerOther -Text $long -WinW 802 -WinH 771)) 'unrelated text in the box does NOT count'

# Short bodies: the highest-frequency customer-service reply is two characters, and every
# fuzzy rule is anchored on three - so these used to be refused before Enter ("body text is
# not in the chat input") no matter how cleanly they landed. Kept ASCII: the bodies are
# built from code points because PS 5.1 reads this file as ANSI.
$hao = [string][char]0x597D + [char]0x7684        # acknowledgement, two characters
$dao = [string][char]0x6536 + [char]0x5230        # a DIFFERENT acknowledgement
Check (Test-WxTextLanded -Text $hao -Target $hao) 'a two-character body that landed exactly is accepted'
Check (-not (Test-WxTextLanded -Text $dao -Target $hao)) 'a different two-character body is not'
$shortHit = @([pscustomobject]@{ text = $hao; x = 340; y = 640; w = 30; h = 12 })
Check (Test-WxComposerHasBody -Lines $shortHit -Text $hao -WinW 802 -WinH 771 -PaneLeft 320) 'short body at the composer edge passes the Enter gate'
$shortIcon = @([pscustomobject]@{ text = ('Q ' + $hao); x = 340; y = 640; w = 40; h = 12 })
Check (Test-WxComposerHasBody -Lines $shortIcon -Text $hao -WinW 802 -WinH 771 -PaneLeft 320) 'an icon glyph read as a letter does not break the short body'
$shortRight = @([pscustomobject]@{ text = $hao; x = 700; y = 640; w = 30; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $shortRight -Text $hao -WinW 802 -WinH 771 -PaneLeft 320)) 'my own right-aligned bubble can not stand in for an empty composer'
$shortEcho = @([pscustomobject]@{ text = ($hao + $hao); x = 340; y = 640; w = 60; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $shortEcho -Text $hao -WinW 802 -WinH 771 -PaneLeft 320)) 'a longer line that merely contains the short body does not count'
$shortAbove = @([pscustomobject]@{ text = $hao; x = 340; y = 560; w = 30; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $shortAbove -Text $hao -WinW 802 -WinH 771 -PaneLeft 320)) 'a short body above the composer band is still refused'


# Single-glyph bodies: "1" as a confirmation is one of the most common chat replies, and it used
# to be refused before Enter ("body text is not in the chat input") because one glyph was treated
# as no evidence at all. The rule now accepts an exact match, but only inside the input box: to the
# right of the pane edge and above the toolbar strip that sits against the window bottom.
$one = '1'
Check (Test-WxSingleGlyphLanded -Text $one -Target $one -X 340 -MaxX 380 -Y 640 -MaxY 701) 'a one-glyph body that landed exactly is accepted'
Check (-not (Test-WxSingleGlyphLanded -Text '2' -Target $one -X 340 -MaxX 380 -Y 640 -MaxY 701)) 'a different single glyph is not'
Check (-not (Test-WxSingleGlyphLanded -Text $one -Target $one -X 340 -MaxX 380 -Y 740 -MaxY 701)) 'a glyph down in the toolbar strip does not count'
Check (-not (Test-WxSingleGlyphLanded -Text $one -Target $one -X 700 -MaxX 380 -Y 640 -MaxY 701)) 'a glyph at the far right does not count'
Check (-not (Test-WxSingleGlyphLanded -Text $one -Target $hao -X 340 -MaxX 380 -Y 640 -MaxY 701)) 'the single-glyph rule does not apply to longer targets'
$glyphHit = @([pscustomobject]@{ text = $one; x = 340; y = 640; w = 5; h = 12 })
Check (Test-WxComposerHasBody -Lines $glyphHit -Text $one -WinW 802 -WinH 771 -PaneLeft 320) 'one-glyph body in the input passes the Enter gate'
$glyphToolbar = @([pscustomobject]@{ text = $one; x = 340; y = 740; w = 5; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $glyphToolbar -Text $one -WinW 802 -WinH 771 -PaneLeft 320)) 'a toolbar icon read as a glyph does not stand in for the body'
$glyphRight = @([pscustomobject]@{ text = $one; x = 700; y = 640; w = 5; h = 12 })
Check (-not (Test-WxComposerHasBody -Lines $glyphRight -Text $one -WinW 802 -WinH 771 -PaneLeft 320)) 'a right-aligned glyph can not stand in for an empty input'
$glyphCjk = [string][char]0x597D
$glyphCjkHit = @([pscustomobject]@{ text = $glyphCjk; x = 340; y = 640; w = 12; h = 12 })
Check (Test-WxComposerHasBody -Lines $glyphCjkHit -Text $glyphCjk -WinW 802 -WinH 771 -PaneLeft 320) 'a single CJK glyph (ack) passes too'

# Pane edge, with the exact geometry from a real 12/4 failure (window 988x999): the title sits
# at x=482, the first session row's right-aligned timestamp at (682,96). Taking the rightmost
# long line returned 682, which then rejected every left-aligned line in the composer and made
# good sends fail with "body text is not in the chat input".
$titleBand = @(
  [pscustomobject]@{ text = 'A B C 1 7 7 8 2 0 5 0 9 9 1'; x = 482; y = 48; w = 192; h = 12 },
  [pscustomobject]@{ text = '9 1 3 1 4 : 1 0'; x = 682; y = 96; w = 24; h = 8 },
  [pscustomobject]@{ text = 'A B C 1 7 7 8 2 0 5 0 9 9 1'; x = 126; y = 96; w = 192; h = 12 }
)
Check ((Find-WxPaneLeft -Lines $titleBand -WinW 988 -WinH 999) -eq 482) 'pane edge comes from the title, not from the session-row timestamp'
$glyphReal = @([pscustomobject]@{ text = '1'; x = 490; y = 862; w = 5; h = 12 })
Check (Test-WxComposerHasBody -Lines $glyphReal -Text '1' -WinW 988 -WinH 999 -PaneLeft 482) 'the real 12/4 one-glyph send now passes the Enter gate'

# Composer click point: the reference implementation clicks the input box before pasting
# (opening a chat does not always leave it focused). The click must land in the text area -
# a toolbar icon or the send button there would pop a panel instead of focusing the input.
$bandReal = @(1133, 966, 534, 210)   # real 988x999 window at (689,187)
$ptReal = Get-WxComposerClickPoint -Band $bandReal
Check ($ptReal[0] -eq 1293 -and $ptReal[1] -eq 1060) 'composer click point for the real window' ($ptReal -join ',')
Check ($ptReal[0] -gt $bandReal[0] -and $ptReal[0] -lt ($bandReal[0] + $bandReal[2])) 'click point stays inside the band horizontally'
Check ($ptReal[1] -gt $bandReal[1] -and $ptReal[1] -lt ($bandReal[1] + [int]($bandReal[3] * 0.55))) 'click point sits in the text area, above the toolbar strip'
Check ($null -eq (Get-WxComposerClickPoint -Band @(0, 0, 20, 20))) 'a tiny band yields no click point'
Write-Host ''
Write-Host '[7b] 1:1 contact hits sit ABOVE every section header (and OCR misses that header)'
$contact = To-Lines $fx.contactLines
$ctarget = $fx.targetContact
$cRow = Select-WxSearchRow -Lines @($contact) -Target $ctarget -IsGroup $false -BelowY 66
Check ($null -ne $cRow -and $cRow.y -eq 130) 'contact row above all headers is still clickable' ('y=' + $cRow.y)
Check ($null -ne $cRow -and $cRow.section -eq 'none') 'and reports no section (that is what the header check is for)' ($cRow.section)
$gRow = Select-WxSearchRow -Lines @($contact) -Target $ctarget -IsGroup $true -BelowY 66
Check ($null -ne $gRow -and $gRow.section -eq 'group') 'the SAME frame for a group target stays inside the group block' ('section=' + $gRow.section + ' y=' + $gRow.y)
# canary: with no boundary the FIELD row is the best match and would be clicked - that is
# exactly why BelowY is a mandatory parameter instead of defaulting to 0
$fieldRow = Select-WxSearchRow -Lines @($contact) -Target $ctarget -IsGroup $false -BelowY 0
Check ($null -ne $fieldRow -and $fieldRow.y -eq 48) 'no boundary => the field row itself wins (parameter is mandatory for this reason)' ('y=' + $fieldRow.y)
$rowNoField = Select-WxSearchRow -Lines @($contact) -Target $ctarget -IsGroup $false -BelowY 80
Check ($null -ne $rowNoField -and $rowNoField.y -eq 130) 'with the production default boundary the field line is excluded' ('y=' + $rowNoField.y)
# the same row as the client elides it (fixture text cut short, no literals needed)
$truncFrame = @(
  [pscustomobject]@{ text = ($fx.contactLines[3].text.Substring(0, 24)); x = 136; y = 130; w = 120; h = 14 },
  [pscustomobject]@{ text = $fx.searchLines[4].text; x = 92; y = 244; w = 24; h = 11 }
)
$trunc = Select-WxSearchRow -Lines $truncFrame -Target $ctarget -IsGroup $false -BelowY 80
Check ($null -ne $trunc -and $trunc.y -eq 130 -and $trunc.truncated) 'an elided result row (long name) is still accepted, flagged truncated' ('y=' + $trunc.y + ' truncated=' + $trunc.truncated)

Write-Host ''
Write-Host '[7c] built-in targets sit under a features block, below the web-suggestion block'
$feature = To-Lines $fx.featureLines
$fTarget = $fx.targetFeature
$fRow = Select-WxSearchRow -Lines @($feature) -Target $fTarget -IsGroup $false -BelowY 66
Check ($null -ne $fRow -and $fRow.y -eq 332) 'row under the features block is clickable' ('y=' + $fRow.y)
Check ($null -ne $fRow -and $fRow.section -eq 'other') 'and is not mistaken for a web suggestion' ($fRow.section)
$sug = @($fx.featureLines | Where-Object { $_.y -lt 284 })
$fSug = Select-WxSearchRow -Lines (To-Lines $sug) -Target $fTarget -IsGroup $false -BelowY 66
Check ($null -eq $fSug) 'without that header the same rows would be refused (why the label list matters)'

Write-Host ''
Write-Host '[8] dynamic layout anchors (search box found by looking, not by a fixed offset)'
$top = To-Lines $fx.topBandLines
$boxLine = Find-WxSearchBoxLine -Lines @($top) -WinW 802 -WinH 771
Check ($null -ne $boxLine) 'search box found in the top band'
Check ($null -ne $boxLine -and $boxLine.x -eq 88) 'the leftmost short run wins, not the icons or the chat title' ('x=' + $boxLine.x + ' text=[' + $boxLine.text + ']')
Check ((Find-WxPaneLeft -Lines @($top) -WinW 802 -WinH 771) -eq 446) 'conversation pane edge comes from the chat title'
$noHeader = @($fx.topBandLines | Where-Object { $_.x -lt 400 })
Check ((Find-WxPaneLeft -Lines (To-Lines $noHeader) -WinW 802 -WinH 771) -eq 0) 'no title on screen => 0 so callers fall back to the width share'
$paneLeft = Find-WxPaneLeft -Lines @($top) -WinW 802 -WinH 771
$composerDyn = @([pscustomobject]@{ text = $target; x = 452; y = 630; w = 84; h = 12 })
Check (Test-WxComposerHasBody -Lines $composerDyn -Text $target -WinW 802 -WinH 771 -PaneLeft $paneLeft) 'composer check works with the dynamically found pane edge'
Check (-not (Test-WxComposerHasBody -Lines $composerDyn -Text $target -WinW 802 -WinH 771 -PaneLeft 600)) 'text left of the pane edge is not counted as the composer'
Check ($null -eq (Find-WxSearchBoxLine -Lines @() -WinW 802 -WinH 771)) 'empty screen => no anchor, caller falls back'
Check ($null -eq (Find-WxSearchBoxLine -Lines @($top) -WinW 0 -WinH 0)) 'unknown window size => refuse to guess'

Write-Host ''
Write-Host '[10] coverage probe: every band the send flow touches'
$covRect = @(100, 50, 800, 700)
# NOTE: these helpers return ,$list (an ArrayList), so do NOT wrap the call in @() --
# that would count the list itself as one element instead of its points.
$covPts = Get-WxCoverProbePoints -Rect $covRect
Check ($covPts.Count -ge 6) 'samples at least six points across the window' ('n=' + $covPts.Count)
$allInside = $true
foreach ($p in $covPts) {
  if ($p[0] -lt 100 -or $p[0] -gt 900 -or $p[1] -lt 50 -or $p[1] -gt 750) { $allInside = $false }
}
Check $allInside 'every probe point stays inside the window rect'
$covYs = @($covPts | ForEach-Object { [int]$_[1] })
$covMinY = ($covYs | Measure-Object -Minimum).Minimum
$covMaxY = ($covYs | Measure-Object -Maximum).Maximum
Check ($covMinY -lt 80) 'covers the title / search strip' ('minY=' + $covMinY)
Check ($covMaxY -gt 600) 'covers the composer at the bottom' ('maxY=' + $covMaxY)
$tinyPts = Get-WxCoverProbePoints -Rect @(0, 0, 10, 10)
Check ($tinyPts.Count -eq 0) 'a window too small to probe returns nothing'
$nullPts = Get-WxCoverProbePoints -Rect $null
Check ($nullPts.Count -eq 0) 'no rect => nothing to probe'

Write-Host ''
Write-Host '[11] which overlays count as "in the way"'
Check (Test-WxBenignOverlay 'IME') 'the IME window is not a blocker'
Check (Test-WxBenignOverlay 'MSCTFIME UI') 'the IME composition window is not a blocker'
Check (Test-WxBenignOverlay 'Shell_TrayWnd') 'the taskbar is not a blocker'
Check (Test-WxBenignOverlay 'Progman') 'the desktop is not a blocker'
Check (-not (Test-WxBenignOverlay 'Chrome_WidgetWin_1')) 'a real application window IS a blocker'
Check (-not (Test-WxBenignOverlay 'Qt51514QWindowIcon')) 'another Qt window IS a blocker'
Check (-not (Test-WxBenignOverlay '')) 'an empty class is never treated as benign'

Write-Host ''
Write-Host '[12] reusing the chat that is already open'
Check (Test-WxChatReuseMatch -Direct 0.95 -BestScore 0.40 -NameCount 20) 'header clearly matches the target => reuse, skip the search'
Check (-not (Test-WxChatReuseMatch -Direct 0.62 -BestScore 0.40 -NameCount 20)) 'a weak match is not enough => search again'
Check (-not (Test-WxChatReuseMatch -Direct 0.95 -BestScore 0.99 -NameCount 20)) 'another known session is closer => do not reuse'
Check (-not (Test-WxChatReuseMatch -Direct 0.99 -BestScore 0.00 -NameCount 0)) 'no session list => no nearest-neighbour guard => no reuse'

Write-Host ''
Write-Host '[13] failure codes: one stable code per failure, derived from the message the script already prints'
# The app decides retry/stop from these codes. The strings below are the REAL ones (including
# the dynamically built ones), so renaming a message without updating the classifier fails here.
$codeCases = @(
  @{ m = 'OCR unavailable (Windows Chinese OCR language feature is missing)'; c = 'OCR_MISSING' },
  @{ m = 'Workstation is locked'; c = 'WORKSTATION_LOCKED' },
  @{ m = 'User is actively typing, send postponed'; c = 'USER_ACTIVE' },
  @{ m = 'WeChat window not found (please login first)'; c = 'WINDOW_NOT_FOUND' },
  @{ m = 'Multiple WeChat windows found: 2 instances (pid 1 a; pid 2 b)'; c = 'MULTI_INSTANCE' },
  @{ m = 'WeChat window did not take focus at the WeChat window (nothing is covering it: a modal or full-screen window, a UAC prompt, or a locked desktop)'; c = 'FOCUS_FAILED' },
  @{ m = 'WeChat window is covered by another window at the search box: electron ("app")'; c = 'WINDOW_COVERED' },
  @{ m = 'WeChat search box is not clickable (window too small or covered)'; c = 'SEARCH_BOX_UNAVAILABLE' },
  @{ m = 'Search box did not open in WeChat (clicked at 1,2 [ocr])'; c = 'SEARCH_BOX_UNAVAILABLE' },
  @{ m = 'Search result row is not clickable (covered by another window, or the window moved)'; c = 'SEARCH_ROW_UNAVAILABLE' },
  @{ m = 'Target row not found in search results (box=[] lines=3)'; c = 'SEARCH_ROW_MISSING' },
  @{ m = 'Wrong chat opened: header reads "A" but the target is "B"'; c = 'WRONG_CHAT' },
  @{ m = 'Focus stolen, send cancelled'; c = 'FOCUS_STOLEN' },
  @{ m = 'User took the mouse during send, cancelled'; c = 'MOUSE_STOLEN' },
  @{ m = 'Clipboard busy (text)'; c = 'CLIPBOARD_BUSY' },
  @{ m = 'Screenshot failed'; c = 'SCREENSHOT_FAILED' },
  @{ m = 'OCR failed on the search screenshot'; c = 'OCR_FAILED' },
  @{ m = 'Body text is not in the chat input, Enter not pressed'; c = 'BODY_NOT_IN_INPUT' },
  @{ m = 'File not found: C:\tmp\a.png'; c = 'FILE_MISSING' },
  @{ m = 'Attachment draft not detected, Enter not pressed'; c = 'ATTACHMENT_MISSING' }
)
foreach ($cc in $codeCases) {
  $got = Get-WxErrorCode $cc.m
  Check ($got -eq $cc.c) ('code for [' + $cc.m.Substring(0, [Math]::Min(46, $cc.m.Length)) + ']') ($got)
}
Check ((Get-WxErrorCode '') -eq 'UNKNOWN') 'an empty message still gets a code'
Check ((Get-WxErrorCode 'something nobody has seen before') -eq 'UNKNOWN') 'an unrecognised message is UNKNOWN, never a wrong code'

Write-Host ''
Write-Host '[14] attachment gate: "did something appear in the composer"'
# A pasted image has no text and a pasted file only shows a filename card, so this is answered
# with pixels: capture the composer band before Ctrl+V and look for a change afterwards.
$band = Get-WxComposerBandRect -Rect @(100, 50, 800, 700)
Check ($null -ne $band -and $band.Count -eq 4) 'composer band computed for a normal window' (($band) -join ',')
Check ($null -ne $band -and $band[0] -ge 100 -and $band[1] -ge 50) 'band starts inside the window'
Check ($null -ne $band -and ($band[0] + $band[2]) -le 900 -and ($band[1] + $band[3]) -le 750) 'band stays inside the window'
Check ($null -ne $band -and $band[2] -ge 100 -and $band[3] -ge 40) 'band is large enough to see a card or thumbnail'
Check ($null -eq (Get-WxComposerBandRect -Rect @(0, 0, 150, 150))) 'a window too small to probe returns nothing'
Check ($null -eq (Get-WxComposerBandRect -Rect $null)) 'no rect => no band'

$sigA = [int[]]@(0x101010, 0x202020, 0x303030, 0x404040)
$sigSame = [int[]]@(0x101010, 0x202020, 0x303030, 0x404040)
Check ((Get-WxSignatureDiff -Before $sigA -After $sigSame) -eq 0) 'an unchanged band scores 0'
$sigOne = [int[]]@(0xF01010, 0x202020, 0x303030, 0x404040)
Check ((Get-WxSignatureDiff -Before $sigA -After $sigOne) -eq 0.25) 'one changed sample out of four scores 0.25' ('got ' + (Get-WxSignatureDiff -Before $sigA -After $sigOne))
$sigAll = [int[]]@(0x505050, 0x606060, 0x707070, 0x808080)
Check ((Get-WxSignatureDiff -Before $sigA -After $sigAll) -eq 1) 'all samples changed scores 1'
$sigTiny = [int[]]@(0x101014, 0x202020, 0x303030, 0x404040)
Check ((Get-WxSignatureDiff -Before $sigA -After $sigTiny) -eq 0) 'a 4-level flicker is below tolerance (caret blink is not an attachment)'
Check ((Get-WxSignatureDiff -Before $sigA -After ([int[]]@(0x101010, 0x202020))) -eq -1) 'incomparable captures report -1 (no evidence)'
Check ((Get-WxSignatureDiff -Before $null -After $sigA) -eq -1) 'a missing baseline reports -1'
Check ((Wait-WxDraftChange -Rect $null -Before $sigA -TimeoutMs 50) -eq $null) 'a probe that cannot see reports null, never false'

Write-Host ''
Write-Host '[7] human pacing: no fixed metronome, but never absurd either'
$lo = 999; $hi = -999; $zero = $true; $above = $true
for ($i = 0; $i -lt 300; $i++) {
  $v = Get-WxJitter -Base 100 -Spread 40
  if ($v -lt $lo) { $lo = $v }
  if ($v -gt $hi) { $hi = $v }
  if ($v -ne 100) { $zero = $false }
}
Check ($lo -ge 60 -and $hi -le 140) 'jitter stays inside base +/- spread' ("range $lo..$hi")
Check (-not $zero) 'jitter is actually random (not the fixed base)'
Check ((Get-WxJitter -Base 500 -Spread 0) -eq 500) 'zero spread means no jitter'
$sw = [System.Diagnostics.Stopwatch]::StartNew()
Start-WxPause -Base 120 -Spread 20 -Hesitate $false
$sw.Stop()
Check ($sw.ElapsedMilliseconds -ge 90) 'a pause really waits (no busy loop)' ("$($sw.ElapsedMilliseconds)ms")

Write-Host ''
if ($script:failed -eq 0) {
  Write-Host 'all checks passed'
  exit 0
}

Write-Host ''
Write-Host '[99] PS scripts stay pure ASCII (PS 5.1 reads a no-BOM file as ANSI)'
# A comment that decodes into a trailing backslash swallows the NEXT line - which is how a
# Chinese comment once ate the predicate call right below it and every one-glyph send started
# failing. Comments are not supposed to be load-bearing; keep the scripts ASCII.
foreach ($p in (Get-ChildItem (Join-Path $PSScriptRoot '..\resources\ps') -Filter *.ps1)) {
  $bytes = [System.IO.File]::ReadAllBytes($p.FullName)
  $bad = 0
  foreach ($b in $bytes) { if ($b -gt 127) { $bad++ } }
  Check ($bad -eq 0) ($p.Name + ' is pure ASCII') ('non-ASCII bytes: ' + $bad)
}
Write-Host ($script:failed.ToString() + ' checks FAILED')
exit 1