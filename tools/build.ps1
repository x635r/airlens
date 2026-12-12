# AirLens 验证入口（零构建：没有 npm install、没有打包步骤）
#
# 本机约束（见 D:/dev/docs/06-本机环境约束与绕行.md）：
#   - 执行策略 Restricted → 调用时要带 -ExecutionPolicy Bypass
#   - 脚本含中文 → 必须 UTF-8 BOM（本文件已是）
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1 -Browser
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/build.ps1 -Deploy
#
# 注意 -Deploy 只是转发到 tools/deploy.py（staging + wrangler）。
# 部署后务必再跑 node tools/verify-live.mjs —— CSP 只在线上生效。

param(
    [switch]$Browser,   # 额外跑真实浏览器验证（需要 Edge，约 40 秒 + 若干上游请求）
    [switch]$Shots,     # 配合 -Browser：同时刷新 docs/ 下的截图
    [switch]$Deploy,    # 部署到 Cloudflare Pages
    [switch]$DryRun     # 配合 -Deploy：只列出将上传的文件
)

$ErrorActionPreference = 'Stop'

# node/python 把 UTF-8 写到 stdout，而本机控制台默认代码页是 936（GBK），
# 不设这一行，所有中文输出都会是「澶辫触」这样的乱码。
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location $projectRoot
try {
    Write-Host '== 静态检查 ==' -ForegroundColor Cyan
    & node tools/check.mjs
    if ($LASTEXITCODE -ne 0) { throw '静态检查未通过' }

    Write-Host "`n== 计算引擎单元测试 ==" -ForegroundColor Cyan
    & node tools/test-engine.mjs
    if ($LASTEXITCODE -ne 0) { throw '单元测试未通过' }

    if ($Browser) {
        Write-Host "`n== 浏览器端验证（真实取数）==" -ForegroundColor Cyan
        $verifyArgs = @('tools/verify-browser.mjs')
        if ($Shots) { $verifyArgs += '--shots' }
        & node @verifyArgs
        if ($LASTEXITCODE -ne 0) { throw '浏览器验证未通过' }
    }

    if ($Deploy) {
        Write-Host "`n== 部署到 Cloudflare Pages ==" -ForegroundColor Cyan
        $deployArgs = @('-I', 'tools/deploy.py', '--project', 'airlens')
        if ($DryRun) { $deployArgs += '--dry-run' }
        # python -I：隔离模式，不加载当前目录的 sitecustomize / user site
        & python @deployArgs
        if ($LASTEXITCODE -ne 0) { throw '部署失败' }
    }

    Write-Host "`n全部通过" -ForegroundColor Green
}
finally {
    Pop-Location
}
