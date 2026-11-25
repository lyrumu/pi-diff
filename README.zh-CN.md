# pi-diff

[![English](https://img.shields.io/badge/README-English-lightgrey)](README.md) [![简体中文](https://img.shields.io/badge/README-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-blue)](README.zh-CN.md)

在 [pi](https://github.com/earendil-works/pi) 中用 `/diff` 全屏查看每轮、会话累计和 Git 改动。左侧选文件，右侧看差异，支持鼠标、自动换行和合并／拆分视图。

## 功能特性

- **按需查看改动**：查看最近一次任务、整个会话或 Git 改动，同时了解文件数和增删行数。
- **任务结束就能看到变更**：摘要卡片列出改动文件和增删行数。输入 `/diff last` 直接打开最近一次任务的差异。
- **快速定位改动**：用 `n`／`p` 跳转，按需展开折叠的上下文。在同一范围内切换文件时会记住阅读位置。
- **随时接着看**：已记录的任务改动随会话保存，重载 pi、恢复会话或切换会话分支后仍可查看。
- **中英双语**：按 `l`／`L` 切换英语与简体中文，记住你的语言选择。
- **只读审阅**：查看差异不会暂存、提交或回退文件；没有 Git 仓库也能看任务与会话改动。

### 合并与拆分视图

在同一列中阅读改动，或左右对照修改前后的内容。按 `v`／`V` 或点击顶部按钮切换。常见源码文件自动使用 pi 语法高亮，局部修改支持行内词级强调；长行自动换行，配色跟随 pi 主题；新增／删除文件和较窄的窗口使用合并视图。

<table>
  <tr>
    <th align="center">合并视图</th>
    <th align="center">拆分视图</th>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/lyrumu/pi-diff/blob/main/docs/images/diff-unified.png"><img src="https://raw.githubusercontent.com/lyrumu/pi-diff/main/docs/images/diff-unified.png" width="360" alt="合并视图：改动文件树与高亮显示的增删内容"></a></td>
    <td align="center"><a href="https://github.com/lyrumu/pi-diff/blob/main/docs/images/diff-split.png"><img src="https://raw.githubusercontent.com/lyrumu/pi-diff/main/docs/images/diff-split.png" width="360" alt="拆分视图：左右对照修改前后的内容"></a></td>
  </tr>
</table>

点击图片可查看完整尺寸截图。

### 文件树与可拖动分隔线

<table>
  <tr>
    <td valign="top"><a href="https://github.com/lyrumu/pi-diff/blob/main/docs/images/file-tree-resize.png"><img src="https://raw.githubusercontent.com/lyrumu/pi-diff/main/docs/images/file-tree-resize.png" width="220" alt="文件树、A/M/D 状态标记与高亮的可拖动分隔线"></a></td>
    <td valign="top">
      <p>通过可折叠目录快速找到改动文件。<code>A</code>、<code>M</code>、<code>D</code> 分别表示新增、修改和删除。</p>
      <p>左右拖动分隔线，为文件树或差异内容腾出空间，双击恢复默认宽度。拖到最左边缘可收起文件树，按 <code>[</code> 或点击 <code>[展开文件树]</code> 即可恢复。</p>
    </td>
  </tr>
</table>

### 任务变更摘要

支持记录渲染的 Pi 宿主会在任务结束后显示摘要卡片，包含中止和没有记录到改动的任务。卡片最多列出 12 个文件，超出时显示剩余数量。用 `/diff last` 查看完整文件列表和各文件的差异。

<a href="https://github.com/lyrumu/pi-diff/blob/main/docs/images/task-summary.png"><img src="https://raw.githubusercontent.com/lyrumu/pi-diff/main/docs/images/task-summary.png" width="720" alt="任务变更摘要：五个改动文件、增删行数和 /diff last 命令，文件名已打码。"></a>

### 灵感来自 opencode

参照 [opencode](https://github.com/anomalyco/opencode) 的终端差异审阅体验，通过 `/diff` 在 pi 中直接查看改动。

## 安装

项目开发环境：pi **1.2.0 及以上**、Node.js ≥ 22.19.0、npm 和系统 Git。

```bash
# 安装扩展
pi install npm:@lyrumu/pi-diff
```

也可以从 GitHub 安装：

```bash
# 从 GitHub 安装
pi install git:github.com/lyrumu/pi-diff
```

安装后重启 pi，或在运行中的 pi 输入 `/reload`。

更新或卸载：

```bash
# 更新扩展
pi update npm:@lyrumu/pi-diff

# 卸载扩展
pi remove npm:@lyrumu/pi-diff
```

若从 GitHub 安装，更新和卸载时均将来源替换为 `git:github.com/lyrumu/pi-diff`。

## 使用

在项目目录启动 pi，输入 `/diff`。Git 仓库默认显示 **Unstaged（未暂存）**，其他项目默认显示 **Last turn（最近一轮）**。按 `[` 进入文件树，用 `j`／`k` 选文件，再按 `]` 阅读和滚动差异。界面首次使用英语，按 `l`／`L` 可切换为简体中文。

按 `Tab`／`Shift+Tab` 向后／向前循环：

| 范围（英文／中文） | 含义 |
|---|---|
| Last turn／最近一轮 | 最近一次任务的改动 |
| Session total／会话累计 | 当前会话分支中已记录的累计改动 |
| Unstaged／未暂存 | 尚未暂存的改动 |
| Uncommitted／未提交 | 已暂存和未暂存的改动 |
| All branch changes／分支全部改动 | 相对基准分支的全部改动，包含已提交和未提交部分 |

Git 范围也包含未跟踪文件；没有 Git 仓库时只显示前两项。

### 快捷键与鼠标

<a href="https://github.com/lyrumu/pi-diff/blob/main/docs/images/keyboard-shortcuts.zh-CN.png"><img src="https://raw.githubusercontent.com/lyrumu/pi-diff/main/docs/images/keyboard-shortcuts.zh-CN.png" width="100%" alt="中文快捷键栏：l/L 切换语言，方括号切换焦点，n/p 跳转改动，Tab 切换范围，v/V 切换布局，j/k 滚动或切文件，Esc/q 关闭"></a>

底部快捷键提示随焦点变化：文件树聚焦时，`j`／`k` 选择文件；内容区聚焦时，`j`／`k` 滚动内容。

| 操作 | 按键／鼠标 |
|---|---|
| 选择文件、折叠目录 | 鼠标点击；文件树中用 `↑↓`，`Enter`／空格展开或折叠目录 |
| 下一个／上一个文件 | 文件树聚焦时按 `j`／`k` |
| 操作文件树／差异内容 | `[`／`]`，或点击对应区域 |
| 调整／收起文件树 | 拖动分隔线；拖到最左边缘收起，双击恢复默认宽度 |
| 展开已收起的文件树 | `[` 或点击顶部 `[展开文件树]` |
| 滚动内容 | 滚轮、`↑↓`、`j`／`k`、`PageUp`／`PageDown`；`Home`／`End` 到首尾 |
| 跳到同一文件的下一处／上一处改动 | 内容区聚焦时按 `n`／`p` |
| 展开／折叠同一文件的未修改上下文 | 点击单条折叠提示展开该块，或点击文件信息栏的 `[展开全部]`／`[折叠上下文]` |
| 切换合并／拆分视图 | `v`／`V`，或点击顶部“切换视图” |
| 切换英语／简体中文 | `l`／`L` |
| 退出 | `Esc`／`q` |

窗口较窄时，用 `[`／`]` 在文件树和内容页之间切换。

查看器默认折叠连续超过 12 行的未修改内容，在改动旁保留 3 行上下文。点击任意折叠提示条可单独展开该块，点击文件信息栏的 `[展开全部]`／`[折叠上下文]` 可切换当前文件的全部折叠块。文件信息栏按需显示改动和滚动进度，宽屏下还会显示滚动条。在同一范围内切换文件再切回时，会记住各文件的滚动位置与展开状态。

## 数据与限制

- 任务卡片复用已保存的差异，不进入模型上下文，沿用查看器的语言偏好。缺少记录渲染接口的宿主仍可使用查看器，并会显示升级提示。
- 任务和会话历史包含扩展启用后的记录。`edit`／`write` 明确目标及可识别的 shell 字面量文件目标支持项目外路径；外部文件使用绝对路径并归入“项目外文件”。Git 范围仍限制在当前仓库。
- 只记录 Pi 明确写入目标：edit/write 以及可识别的 shell 重定向、复制／移动／删除、touch／chmod／tee、简单 `sed -i` 与 `ln`。首次写入前捕获旧侧，在工具返回时冻结新侧；已确认恢复原样的变更会被排除。单纯读取不计为改动。
- 不再扫描整个工作目录并将期间变化归入任务；同时运行 Codex 或其他程序修改的非目标文件不会进入本轮与累计。无需 Git，明确目标也支持项目外路径；Git 三个范围依然展示仓库整体状态。
- 不执行 shell 代码来解析参数。无法识别目标的脚本、自定义工具和目录递归写入不自动收录。`popd` 等操作使工作目录无法确定时，跳过受影响的相对目标。两次 Pi 写入之间出现同文件干扰时不合成精确差异。任务间内容链中断时，会话累计退回最近自身一轮。若其他进程在同一次工具执行期间同时写入同一目标，无法可靠隔离写入来源。
- 卡片不显示通用追踪说明；无法确认的文件用 `?` 和 `—` 标记，原因在差异详情中展示。历史已经保存的记录不自动改写。
- 二进制文件和超过 10 MB 的差异仅显示提示。本轮追踪检查文件的前后版本是否含非 UTF-8 字节。Git 范围检查实际输出的补丁及其上下文。图片不提供可视预览，SVG 展示源码改动。
- 追踪符号链接目标与可执行位变化；文件模式变化在 diff 中显示。

## 许可

[MIT](LICENSE)。部分实现移植自 [opencode](https://github.com/anomalyco/opencode)，来源与版权说明见 [NOTICE.md](NOTICE.md) 和 [第三方许可](THIRD_PARTY_LICENSES.md)。
