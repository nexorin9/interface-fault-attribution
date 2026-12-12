# 图标资源（assets/icons/）

图标一律用 **Lucide SVG**（24×24 网格、1.5px 线宽、圆头圆角），不使用 emoji、不缩放 PNG、不用图标库内置方块。

- 文件命名：Lucide 原始名的小写短横线形式，如 `alert-triangle.svg`、`file-search.svg`、`check-circle.svg`。
- 颜色：不写死颜色值，用 `currentColor`，由所在组件的令牌决定。
- 状态不得只靠颜色承载（WCAG 1.4.1）：状态图标必须与文字同时出现。

本目录由界面任务填充；在此之前保持为空，不放占位图。
