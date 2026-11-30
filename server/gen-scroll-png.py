"""生成模拟滚动式考试页截图（1080x2400），用于测多题识别。"""
from PIL import Image, ImageDraw, ImageFont

W, H = 1080, 2400
img = Image.new("RGB", (W, H), "#FFFFFF")
d = ImageDraw.Draw(img)

F_TAG = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 30)
F_STEM = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 36)
F_OPT = ImageFont.truetype(r"C:\Windows\Fonts\msyh.ttc", 34)
F_BAR = ImageFont.truetype(r"C:\Windows\Fonts\msyhbd.ttc", 44)

# 顶部黄色状态栏
d.rectangle([0, 0, W, 110], fill="#FFC107")
d.text((30, 32), "00:18:04", font=F_BAR, fill="#CC0000")
d.text((760, 38), "答题卡 | 交卷", font=F_TAG, fill="#333333")

y = 150

QUESTIONS = [
    ("单选题(2分)", "学校各单位（  ）为本单位消防安全责任人，对本单位的消防安全工作全面负责。",
     ["负责消防安全工作的教师", "领导班子", "党政负责人", "办公室主任"]),
    ("单选题(2分)", "校园内发生火灾事故，直接责任人为学生的，由（  ）按照学生管理相关规定处理执行。",
     ["保卫处", "学生管理部门", "纪委", "工会"]),
    ("多选题(3分)", "下列关于消防设施维护管理的说法，正确的有（  ）。",
     ["每月至少检查一次", "可以临时挪用消防器材", "保持疏散通道畅通", "损坏后应及时报修"]),
]

for tag, stem, opts in QUESTIONS:
    d.text((40, y), tag, font=F_TAG, fill="#888888")
    y += 50
    # 题干自动折行
    line, lines = "", []
    for ch in stem:
        if d.textlength(line + ch, font=F_STEM) > W - 100:
            lines.append(line); line = ch
        else:
            line += ch
    lines.append(line)
    for ln in lines:
        d.text((40, y), ln, font=F_STEM, fill="#111111")
        y += 56
    y += 20
    for i, opt in enumerate(opts):
        letter = chr(65 + i)
        d.rectangle([40, y, W - 40, y + 96], outline="#7ED67E", width=2, fill="#F4FFF4")
        d.text((70, y + 26), letter, font=F_OPT, fill="#2E9E2E")
        d.text((130, y + 26), opt, font=F_OPT, fill="#2E9E2E")
        y += 116
    y += 34

# 底部导航
d.line([40, y + 20, W - 40, y + 20], fill="#EEEEEE", width=2)
d.text((40, y + 44), "< 上一题", font=F_OPT, fill="#333333")
d.text((500, y + 44), "8/50", font=F_OPT, fill="#1E88E5")
d.text((880, y + 44), "下一题 >", font=F_OPT, fill="#333333")

img.save(r"C:\Users\air\Documents\deepseek-harness\remote\research\cx-exam-helper\.cache\scroll.png")
print("OK", img.size)
