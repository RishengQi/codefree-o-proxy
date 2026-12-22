#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
CodeFree-O 账号池 refresh token 到期巡检（每日定时；剩余 < 2 天或已过期时企微提醒）

用法:
  python3 check-token-expiry.py                # 正常巡检（可发告警）
  python3 check-token-expiry.py --dry-run      # 只打印，不发企微
  python3 check-token-expiry.py --days 2       # 阈值天数（默认 2）

数据来源（按优先级）:
  1. <脚本目录>/state/accounts/*.json            账号池轮换结果（isolated / mirror 均有）
  2. ~/.codefree-o/.local/share/codefree.json    单账号 / 遗留登录态，仅回退
以所有账号中最早的到期时间作为告警依据；同一到期时间 20 小时内只提醒一次。
"""
import argparse
import glob
import http.client
import json
import os
import sys
import urllib.parse
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ACCOUNT_DIR = os.path.join(BASE_DIR, "state", "accounts")
LEGACY_AUTH_FILE = os.path.expanduser("~/.codefree-o/.local/share/codefree.json")
# 固定为脚本同目录下的常量文件名；with_name 不接受路径分隔符，避免路径穿越
ALERT_STATE = Path(__file__).resolve().with_name(".expiry-alert.json")
DEFAULT_WEBHOOK = os.environ.get("CODEFREE_ALERT_WEBHOOK", "")
BJ = timezone(timedelta(hours=8))
SUPPRESS_HOURS = 20


def log(msg):
    print(f"{datetime.now(BJ).strftime('%Y-%m-%d %H:%M:%S')} [CodeFreeToken巡检] {msg}", flush=True)


def _read_exp(path):
    """读取单个凭据文件的到期时间；失败返回 None。"""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        exp = data.get("refreshCfTokenExpiresAt")
        if not exp:
            return None
        user_id = str(data.get("userId") or "")
        return {
            "file": path,
            "expiresAt": int(exp),
            "userId": user_id,
            "label": os.path.basename(path) + (f"(user {user_id})" if user_id else ""),
        }
    except FileNotFoundError:
        return None
    except Exception as exc:
        log(f"读取 {path} 失败: {exc}")
        return None


def load_expiry():
    """返回 (最早到期 ms, 来源文件, 全部账号明细)"""
    items = []
    for p in sorted(glob.glob(os.path.join(ACCOUNT_DIR, "*.json"))):
        it = _read_exp(p)
        if it:
            items.append(it)
    if not items:
        it = _read_exp(LEGACY_AUTH_FILE)
        if it:
            items.append(it)
    if not items:
        return None, None, []
    items.sort(key=lambda x: x["expiresAt"])
    return items[0]["expiresAt"], items[0]["file"], items


def send_wecom(key, text):
    # 固定企微主机，避免 SSRF；用 http.client 直连，webhook key 不进入进程命令行
    path = f"/cgi-bin/webhook/send?key={urllib.parse.quote(key, safe='')}"
    payload = json.dumps({"msgtype": "text", "text": {"content": text}}, ensure_ascii=False).encode("utf-8")
    conn = http.client.HTTPSConnection("qyapi.weixin.qq.com", timeout=15)
    try:
        conn.request("POST", path, body=payload, headers={"Content-Type": "application/json"})
        resp = conn.getresponse()
        return resp.read().decode("utf-8", "replace").strip()
    except Exception as exc:
        return json.dumps({"errcode": -1, "errmsg": str(exc)}, ensure_ascii=False)
    finally:
        conn.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=float, default=2.0, help="剩余天数阈值（默认 2 天）")
    ap.add_argument("--webhook", default=None)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    if args.webhook is not None:
        log("提示：建议使用环境变量 CODEFREE_ALERT_WEBHOOK，避免 --webhook 出现在命令历史/进程列表")
    webhook = args.webhook if args.webhook is not None else DEFAULT_WEBHOOK

    expires_at, source, items = load_expiry()
    if not expires_at:
        log(f"未找到 refreshCfTokenExpiresAt（{ACCOUNT_DIR}/*.json 与 {LEGACY_AUTH_FILE} 均不可读），跳过")
        return 1

    exp_dt = datetime.fromtimestamp(expires_at / 1000, BJ)
    remain = exp_dt - datetime.now(BJ)
    remain_h = remain.total_seconds() / 3600
    state = "已过期" if remain_h <= 0 else f"剩余 {remain_h:.1f} 小时"
    detail = "；".join(
        f"{i['label']} -> {datetime.fromtimestamp(i['expiresAt'] / 1000, BJ).strftime('%m-%d %H:%M')}"
        for i in items
    )
    log(f"账号 {len(items)} 个；最早到期 {exp_dt.strftime('%Y-%m-%d %H:%M:%S')}（北京），{state}；来源 {source}")
    log(f"明细: {detail}")

    if remain_h > args.days * 24:
        log(f"剩余超过 {args.days:g} 天，无需提醒")
        return 0

    # 重复告警抑制：同一到期时间 20 小时内只提醒一次
    try:
        with open(ALERT_STATE, "r", encoding="utf-8") as fh:
            prev = json.load(fh)
    except Exception:
        prev = {}
    last_at = prev.get("lastAlertAt", 0)
    last_exp = prev.get("lastAlertExpiresAt", 0)
    if int(last_exp) == expires_at and (datetime.now().timestamp() * 1000 - int(last_at)) < SUPPRESS_HOURS * 3600 * 1000:
        log("同一到期时间已在 20 小时内提醒过，跳过")
        return 0

    title = "【CodeFree 通道告警】账号池登录凭据已过期" if remain_h <= 0 else "【CodeFree 通道预警】账号池登录凭据即将过期"
    text = (
        f"{title}\n"
        f"最早到期：{exp_dt.strftime('%Y-%m-%d %H:%M')}（北京）\n"
        f"当前状态：{state}\n"
        f"账号明细：{detail}\n"
        f"影响：走 codefree provider 的会话（pi-web / 企微机器人）将返回 401 auth_expired\n"
        f"处理：在该账号的 CodeFree-O 桌面端重新登录 → 导出 codefree.json 覆盖 "
        f"{BASE_DIR}/secrets/ 对应文件 → 删除 state/accounts/<id>.json → "
        f"systemctl restart codefree-o-proxy"
    )
    if args.dry_run:
        log("[dry-run] 将推送:\n" + text)
        return 0

    if not webhook:
        log("未配置企微 webhook（CODEFREE_ALERT_WEBHOOK 或 --webhook），跳过推送")
        return 0

    resp = send_wecom(webhook, text)
    log(f"企微推送返回: {resp}")
    if '"errcode":0' in resp.replace(" ", ""):
        with open(ALERT_STATE, "w", encoding="utf-8") as fh:
            json.dump({"lastAlertAt": int(datetime.now().timestamp() * 1000),
                       "lastAlertExpiresAt": expires_at}, fh)
    else:
        log("企微推送未成功，状态不更新（下次会重试）")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
