# -*- coding: utf-8 -*-
"""把 AirLens 静态站点直传到 Cloudflare Pages。

为什么不用 `wrangler pages deploy`：本机 wrangler 是 npx 临时装的，
每次调用都要联网解析版本；而 Pages 的直传流程本身很简单（4 个 API），
用标准库实现可以完全离线、可审计、无额外依赖。

流程与 wrangler 内部一致：
  1. 取项目级 upload-token（短时 JWT，只能写 assets）
  2. check-missing  → 找出远端还没有的 blob
  3. upload        → 上传缺失文件（base64）
  4. upsert-hashes → 登记用到的 hash
  5. 创建 deployment，manifest 为 {"/路径": "<hash>"}

凭据来源（按顺序）：
  1. --token / CLOUDFLARE_API_TOKEN 环境变量
  2. wrangler 的 OAuth 配置（%APPDATA%\\xdg.config\\.wrangler\\config\\default.toml）

注意：cf CLI 自己存的 token（xdg.config/cloudflare/config/default.json）不用于这里 ——
实测它对 Pages API 返回 401，而 wrangler 的 OAuth token 可用。

用法：
    python -I tools/deploy.py --project airlens --account <account_id>
    python -I tools/deploy.py --dry-run
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
API = "https://api.cloudflare.com/client/v4"
DEFAULT_ACCOUNT = "673f8b7e3a1b188c305b93e4c01eb42f"

# 只部署站点本身。文档、测试、工具脚本、版本控制都不该出现在线上产物里。
EXCLUDE_DIRS = {".git", "tools", "docs", "node_modules", ".wrangler"}
EXCLUDE_FILES = {".gitignore", ".gitattributes", "README.md", "AGENTS.md", "HANDOFF.md"}
EXCLUDE_SUFFIX = {".py", ".ps1", ".pyc", ".mjs"}

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
    ".woff2": "font/woff2",
}

# Pages 的 _headers 语法：给静态资源加安全头。
# CSP 里 connect-src 只放四个数据源域；style-src 需要 'unsafe-inline'，
# 因为渲染层用 style="--c:#xxx" 传颜色变量（比把 6 个色值写成 6 个 class 更直接）。
HEADERS_FILE = """\
/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  Permissions-Policy: geolocation=(), microphone=(), camera=(), interest-cohort=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://air-quality-api.open-meteo.com https://api.open-meteo.com https://geocoding-api.open-meteo.com https://api.waqi.info; font-src 'self'; form-action 'none'; base-uri 'self'; frame-ancestors 'none'

/index.html
  Cache-Control: public, max-age=300, must-revalidate

/css/*
  Cache-Control: public, max-age=3600, must-revalidate

/js/*
  Cache-Control: public, max-age=3600, must-revalidate

/assets/*
  Cache-Control: public, max-age=86400
"""


def find_token() -> str:
    tok = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    if tok:
        return tok

    appdata = Path(os.environ.get("APPDATA", Path.home() / ".config"))
    cfg = appdata / "xdg.config" / ".wrangler" / "config" / "default.toml"
    if not cfg.is_file():
        cfg = Path.home() / ".config" / ".wrangler" / "config" / "default.toml"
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
        body_text = e.read().decode("utf-8", "replace")
        sys.exit(f"{method} {url}\nHTTP {e.code}: {body_text[:800]}")
    if isinstance(body, dict) and body.get("success") is False:
        sys.exit(f"{method} {url}\nAPI 返回失败：{json.dumps(body.get('errors'), ensure_ascii=False)[:800]}")
    return body


def ensure_project(base: str, token: str, project: str) -> None:
    """项目不存在就建一个；已存在则不动它。"""
    req = urllib.request.Request(base, headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = json.loads(r.read() or b"{}")
        if body.get("success"):
            print(f"Pages 项目已存在：{project}")
            return
    except urllib.error.HTTPError as e:
        if e.code == 404:
            pass
        else:
            text = e.read().decode("utf-8", "replace")
            sys.exit(f"查询 Pages 项目失败 HTTP {e.code}: {text[:600]}")

    account = base.split("/accounts/")[1].split("/")[0]
    print(f"Pages 项目不存在，创建：{project}")
    api(f"{API}/accounts/{account}/pages/projects", token, "POST",
        {"name": project, "production_branch": "main"})


def create_deployment(base: str, token: str, manifest: dict, branch: str) -> dict:
    """创建部署。

    注意：deployments 端点只接受 multipart/form-data 里的 manifest 字段，
    发 JSON body 会一直报 "A manifest field was expected"。
    """
    boundary = "----airlens" + uuid.uuid4().hex
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="manifest"\r\n\r\n'
        f"{json.dumps(manifest)}\r\n",
        f'--{boundary}\r\nContent-Disposition: form-data; name="branch"\r\n\r\n{branch}\r\n',
        f"--{boundary}--\r\n",
    ]
    body = "".join(parts).encode()
    req = urllib.request.Request(
        f"{base}/deployments", data=body, method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            return json.loads(r.read())["result"]
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        sys.exit(f"创建部署失败 HTTP {e.code}: {text[:800]}")


def collect_files() -> list[Path]:
    out = []
    for path in sorted(ROOT.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(ROOT)
        if set(rel.parts) & EXCLUDE_DIRS:
            continue
        if rel.name in EXCLUDE_FILES or path.suffix.lower() in EXCLUDE_SUFFIX:
            continue
        out.append(rel)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="部署 AirLens 到 Cloudflare Pages")
    ap.add_argument("--project", default="airlens", help="Pages 项目名")
    ap.add_argument("--branch", default="main", help="部署分支")
    ap.add_argument("--account", default=os.environ.get("CLOUDFLARE_ACCOUNT_ID", DEFAULT_ACCOUNT))
    ap.add_argument("--token", default="", help="API token（优先于环境变量与 wrangler 配置）")
    ap.add_argument("--dry-run", action="store_true", help="只列出将要上传的文件")
    args = ap.parse_args()

    if not (ROOT / "index.html").is_file():
        sys.exit("根目录没有 index.html，拒绝部署")

    files = collect_files()
    if not files:
        sys.exit("没有可部署的文件")

    print(f"待部署 {len(files)} 个文件：")
    for rel in files:
        print(f"  /{rel.as_posix()}")
    if args.dry_run:
        return 0

    token = args.token or find_token()
    base = f"{API}/accounts/{args.account}/pages/projects/{args.project}"

    ensure_project(base, token, args.project)

    # 1. 项目级 upload token
    upjwt = api(f"{base}/upload-token", token)["result"]["jwt"]

    # 2. 内容 hash（Pages 以 sha256 前 32 位为 blob key）
    manifest: dict[str, str] = {}
    blobs: dict[str, tuple[Path, bytes]] = {}
    for rel in files:
        content = (ROOT / rel).read_bytes()
        key = hashlib.sha256(content).hexdigest()[:32]
        manifest["/" + rel.as_posix()] = key
        blobs[key] = (rel, content)

    # _headers 是站点级配置，不作为静态文件上传，而是单独登记
    hkey = hashlib.sha256(HEADERS_FILE.encode()).hexdigest()[:32]
    manifest["/_headers"] = hkey
    blobs[hkey] = (Path("_headers"), HEADERS_FILE.encode())

    # 3. 远端缺哪些
    missing = set(api(f"{API}/pages/assets/check-missing", upjwt, "POST",
                      {"hashes": list(blobs)})["result"])
    print(f"远端已有 {len(blobs) - len(missing)} 个，需上传 {len(missing)} 个")

    # 4. 上传（分批）
    to_upload = [k for k in blobs if k in missing]
    BATCH = 20
    for i in range(0, len(to_upload), BATCH):
        chunk = to_upload[i:i + BATCH]
        payload = []
        for key in chunk:
            rel, content = blobs[key]
            ctype = "text/plain; charset=utf-8" if rel.name == "_headers" \
                else CONTENT_TYPES.get(rel.suffix.lower(), "application/octet-stream")
            payload.append({
                "key": key,
                "value": base64.b64encode(content).decode(),
                "metadata": {"contentType": ctype},
                "base64": True,
            })
        api(f"{API}/pages/assets/upload", upjwt, "POST", payload)
        print(f"  已上传 {min(i + BATCH, len(to_upload))}/{len(to_upload)}")

    if to_upload:
        api(f"{API}/pages/assets/upsert-hashes", upjwt, "POST", {"hashes": to_upload})

    # 5. 创建部署
    result = create_deployment(base, token, manifest, args.branch)
    url = result.get("url") or (result.get("aliases") or [None])[0]
    print("\n部署成功")
    print(f"  部署 URL : {url}")
    print(f"  生产域名 : https://{args.project}.pages.dev")
    print(f"  部署 ID  : {result.get('id')}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
