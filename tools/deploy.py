# -*- coding: utf-8 -*-
"""把 AirLens 部署到 Cloudflare Pages。

**部署方式：staging 一份 dist/，然后用 wrangler 推。**

为什么不直接调 Pages 直传 API（最初的实现）：实测直传 API 会**把 `_headers` 当普通静态文件上传** ——
访问 `/_headers` 返回 200、内容也正确，但响应头里没有任何自定义规则生效
（`curl -sI` 只能看到 Cloudflare 的默认头）。wrangler 走的是另一条路径，会识别
`_headers` 并生成对应的响应头规则。安全头（CSP 等）是本站的一部分承诺，不能省。

流程：
  1. 把 index.html / css / js / assets 拷进 dist/（每次重建，避免残留旧文件上线）
  2. 生成 dist/_headers
  3. npx wrangler pages deploy dist --project-name=airlens --branch=main

注意：`npx wrangler` 需要能解析到包。本机没有全局 wrangler，npx 用缓存里的版本；
若离线且无缓存会失败 —— 那时可退到 `--direct`（直传 API），但必须知道 `_headers` 不生效。

凭据：wrangler 自己读 %APPDATA%\\xdg.config\\.wrangler\\config\\default.toml 里的 OAuth token。

用法：
    python -I tools/deploy.py               # staging + wrangler（推荐）
    python -I tools/deploy.py --dry-run     # 只 staging 并列出文件
    python -I tools/deploy.py --direct      # 退回直传 API（无 _headers 效果）
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DIST = ROOT / "dist"
API = "https://api.cloudflare.com/client/v4"
DEFAULT_ACCOUNT = "673f8b7e3a1b188c305b93e4c01eb42f"
PROJECT = "airlens"

# 站点的全部文件。显式列出而不是 rglob —— 防止 docs/、tools/ 或临时文件被意外推上线。
SITE_DIRS = ["css", "js", "assets"]
SITE_FILES = ["index.html"]

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

# Pages 的 _headers 语法。
# CSP 的 connect-src 只放实际用到的数据源域 —— 多了是安全漏洞，少了页面取不到数。
# 六个域：三个 Open-Meteo（空气/气象/地名检索）+ WAQI（地面站）+
#         ipwho.is（IP 定位）+ nominatim（精确定位后反查地名）。
# 不要放 api.bigdatacloud.net：它实测 302 到 api-bdc.io，加了这个域也会被拦。
# style-src 需要 'unsafe-inline'：渲染层用 style="--c:#xxx" 传等级色，
# 改成 6 个 class 需要 CSS 与 JS 各维护一份色表，收益不抵复杂度。
HEADERS_FILE = """\
/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  Permissions-Policy: geolocation=(), microphone=(), camera=(), interest-cohort=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://air-quality-api.open-meteo.com https://api.open-meteo.com https://geocoding-api.open-meteo.com https://api.waqi.info https://ipwho.is https://nominatim.openstreetmap.org; font-src 'self'; form-action 'none'; base-uri 'self'; frame-ancestors 'none'

/index.html
  Cache-Control: public, max-age=300, must-revalidate

/css/*
  Cache-Control: public, max-age=3600, must-revalidate

/js/*
  Cache-Control: public, max-age=3600, must-revalidate

/assets/*
  Cache-Control: public, max-age=86400
"""


def stage() -> list[Path]:
    """把要上线的文件拷进干净的 dist/。"""
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir()

    out: list[Path] = []
    for name in SITE_FILES:
        src = ROOT / name
        if not src.is_file():
            sys.exit(f"缺少站点文件：{name}")
        shutil.copy2(src, DIST / name)
        out.append(Path(name))
    for d in SITE_DIRS:
        src = ROOT / d
        if not src.is_dir():
            continue
        for f in sorted(src.rglob("*")):
            if f.is_file():
                rel = f.relative_to(ROOT)
                target = DIST / rel
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(f, target)
                out.append(rel)

    (DIST / "_headers").write_text(HEADERS_FILE, encoding="utf-8", newline="\n")
    out.append(Path("_headers"))
    return out


def deploy_wrangler(project: str, branch: str) -> int:
    cmd = ["npx", "wrangler", "pages", "deploy", "dist",
           "--project-name", project, "--branch", branch, "--commit-dirty=true"]
    print("执行：" + " ".join(cmd))
    proc = subprocess.run(cmd, cwd=str(ROOT), shell=(os.name == "nt"))
    return proc.returncode


# --------------------------------------------------------------- 直传 API 退路
def find_token() -> str:
    tok = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if tok:
        return tok
    appdata = Path(os.environ.get("APPDATA", Path.home() / ".config"))
    cfg = appdata / "xdg.config" / ".wrangler" / "config" / "default.toml"
    if cfg.is_file():
        m = re.search(r'oauth_token\s*=\s*"([^"]+)"', cfg.read_text(encoding="utf-8"))
        if m:
            return m.group(1)
    sys.exit("找不到 Cloudflare 凭据：设 CLOUDFLARE_API_TOKEN，或先跑 `npx wrangler login`")


def api(url: str, token: str, method: str = "GET", payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            body = json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        sys.exit(f"{method} {url}\nHTTP {e.code}: {text[:800]}")
    if isinstance(body, dict) and body.get("success") is False:
        sys.exit(f"{method} {url}\nAPI 返回失败：{json.dumps(body.get('errors'), ensure_ascii=False)[:800]}")
    return body


def deploy_direct(project: str, account: str, branch: str, token: str) -> int:
    """直传 API。**已知局限：_headers 不生效**，仅作 wrangler 不可用时的退路。"""
    base = f"{API}/accounts/{account}/pages/projects/{project}"
    upjwt = api(f"{base}/upload-token", token)["result"]["jwt"]

    manifest: dict[str, str] = {}
    blobs: dict[str, tuple[str, bytes]] = {}
    for f in sorted(DIST.rglob("*")):
        if not f.is_file():
            continue
        rel = f.relative_to(DIST).as_posix()
        content = f.read_bytes()
        key = hashlib.sha256(content).hexdigest()[:32]
        manifest["/" + rel] = key
        blobs[key] = (rel, content)

    missing = set(api(f"{API}/pages/assets/check-missing", upjwt, "POST",
                      {"hashes": list(blobs)})["result"])
    print(f"远端已有 {len(blobs) - len(missing)} 个，需上传 {len(missing)} 个")

    to_upload = [k for k in blobs if k in missing]
    for i in range(0, len(to_upload), 20):
        chunk = to_upload[i:i + 20]
        payload = []
        for key in chunk:
            rel, content = blobs[key]
            ctype = CONTENT_TYPES.get(Path(rel).suffix.lower(), "application/octet-stream")
            payload.append({
                "key": key,
                "value": base64.b64encode(content).decode(),
                "metadata": {"contentType": ctype},
                "base64": True,
            })
        api(f"{API}/pages/assets/upload", upjwt, "POST", payload)
    if to_upload:
        api(f"{API}/pages/assets/upsert-hashes", upjwt, "POST", {"hashes": to_upload})

    boundary = "----airlens" + uuid.uuid4().hex
    body = "".join([
        f'--{boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n'
        f"{json.dumps(manifest)}\r\n",
        f'--{boundary}\r\nContent-Disposition: form-data; name="branch"\r\n\r\n{branch}\r\n',
        f"--{boundary}--\r\n",
    ]).encode()
    req = urllib.request.Request(
        f"{base}/deployments", data=body, method="POST",
        headers={"Authorization": f"Bearer {token}",
                 "Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req, timeout=180) as r:
        result = json.loads(r.read())["result"]
    print(f"\n部署成功（直传，_headers 不生效）：{result.get('url')}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="部署 AirLens 到 Cloudflare Pages")
    ap.add_argument("--project", default=PROJECT)
    ap.add_argument("--branch", default="main")
    ap.add_argument("--account", default=os.environ.get("CLOUDFLARE_ACCOUNT_ID", DEFAULT_ACCOUNT))
    ap.add_argument("--token", default="")
    ap.add_argument("--dry-run", action="store_true", help="只 staging 并列出文件")
    ap.add_argument("--direct", action="store_true", help="退回直传 API（_headers 不生效）")
    args = ap.parse_args()

    files = stage()
    print(f"staging 完成，{len(files)} 个文件：")
    for f in files:
        print(f"  /{f.as_posix()}")

    if args.dry_run:
        print(f"\n（dry-run）dist/ 已生成：{DIST}")
        return 0

    if args.direct:
        token = args.token or find_token()
        return deploy_direct(args.project, args.account, args.branch, token)

    rc = deploy_wrangler(args.project, args.branch)
    if rc != 0:
        print("\nwrangler 失败。若因离线拿不到包，可退到 --direct，但 _headers 不会生效。",
              file=sys.stderr)
    return rc


if __name__ == "__main__":
    sys.exit(main())
