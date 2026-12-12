# 本地预览：起一个静态服务器，禁用缓存，方便改完立刻看。
#
# 为什么不用双击 index.html：file:// 下 fetch 会被 CORS 拦，
# 页面会一直停在「数据加载失败」。这是原项目文档里也踩过的坑。

param([int]$Port = 8099)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot

Write-Host "AirLens 预览：http://127.0.0.1:$Port/" -ForegroundColor Cyan
Write-Host 'Ctrl+C 停止。' -ForegroundColor DarkGray

Push-Location $projectRoot
try {
    & python -I -m http.server $Port --bind 127.0.0.1
}
finally {
    Pop-Location
}
