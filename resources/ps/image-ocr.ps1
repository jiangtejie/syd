# OCR a local image file with the Windows.Media.Ocr engine.
#
# Why: the AI helper needs the text inside a chat image (order sheets, notices,
# screenshots). The injector already ships a zh-Hans OCR pipeline in wechat-ocr.ps1;
# this entry point reuses it for an arbitrary image file instead of a window shot.
#
# ASCII-only on purpose (PS 5.1 reads no-BOM files as ANSI).
param([Parameter(Mandatory = $true)][string]$Path)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

. (Join-Path $PSScriptRoot 'wechat-ocr.ps1')

if (-not (Test-Path -LiteralPath $Path)) {
  '{"ok":false,"error":"file-not-found"}'
  exit 2
}
if (-not (Initialize-WxOcr)) {
  '{"ok":false,"error":"ocr-unavailable"}'
  exit 2
}

try {
  $lines = Get-WxOcrLines -Path $Path -Scale 1
} catch {
  $payload = @{ ok = $false; error = ('ocr-failed: ' + $_.Exception.Message) } | ConvertTo-Json -Compress
  $payload
  exit 3
}
if ($null -eq $lines) {
  '{"ok":false,"error":"ocr-null"}'
  exit 3
}

$items = @()
foreach ($l in $lines) {
  $items += @{ text = $l.text; x = $l.x; y = $l.y; w = $l.w; h = $l.h }
}
$text = ($items | ForEach-Object { $_.text }) -join [Environment]::NewLine
@{ ok = $true; text = $text; lines = $items } | ConvertTo-Json -Depth 5 -Compress
