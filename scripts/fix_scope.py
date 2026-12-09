#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
fix_scope.py —— 更新 LSPosed DB：修 com.air.skipmodule 的 apk_path + 加 android scope
用法: python fix_scope.py <db路径> <新apk_path>
改完用 putdb.sh 推回设备。
"""
import sqlite3
import sys

db_path = sys.argv[1]
apk_path = sys.argv[2]

c = sqlite3.connect(db_path)

# 1. 更新 apk_path
c.execute("UPDATE modules SET apk_path=? WHERE module_pkg_name='com.air.skipmodule'", (apk_path,))

# 2. 加 system 到 scope（幂等）
c.execute(
    "INSERT OR IGNORE INTO scope(module_pkg_name, app_pkg_name, user_id) VALUES (?,?,0)",
    ("com.air.skipmodule", "system"),
)

# 2b. 加 com.air.mpprobe 到 scope（幂等）
#
# 2026-12-09 air 发现「截图还是能捕获到悬浮窗」—— 根因就是漏了这一行。
#
# SkipModule.java 第 48 行写着 TARGET = "com.air.mpprobe"，只在这个包名
# 的进程里干活（给它的悬浮窗打 SKIP_SCREENSHOT）。但 scope 里只有
# system，所以 SkipModule 在 mpprobe 进程里从来没被加载过，SKIP 一次
# 都没打上。
#
# 后果：你手动 root screencap 会拍到悬浮窗（上面显示着上一题的答案）。
# app 自己的截图链路（hide → 截图 → show）实测是干净的，但手动截图、
# 以及任何其它走 screencap 的工具都会中招。
#
# 验证判据（三条全中才算修好）：
#   grep "[SkipModule] loaded" /data/adb/lspd/log/modules_*.log   有
#   grep "SKIP applied"       /data/adb/lspd/log/modules_*.log   有
#   su -c 'screencap -p /data/local/tmp/t.png' → 图里没有悬浮窗
c.execute(
    "INSERT OR IGNORE INTO scope(module_pkg_name, app_pkg_name, user_id) VALUES (?,?,0)",
    ("com.air.skipmodule", "com.air.mpprobe"),
)

# 清掉之前误加的 android（system_server 在 LSPosed 里报 "system"）
c.execute("DELETE FROM scope WHERE module_pkg_name='com.air.skipmodule' AND app_pkg_name='android'")
c.commit()

print("modules:")
for r in c.execute("select * from modules where module_pkg_name='com.air.skipmodule'"):
    print("  ", r)
print("scope:")
for r in c.execute("select * from scope where module_pkg_name='com.air.skipmodule'"):
    print("  ", r)
c.close()
