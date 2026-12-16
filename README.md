# TrainerDeck

**简体中文** | [English](README_EN.md)

TrainerDeck 是一个面向 Steam Deck 游戏模式的 Decky Loader 插件。它可以识别当前游戏、搜索和下载独立 FLiNG 修改器、管理 Steam 启动项，并把受支持修改器的控制菜单同步到 Decky 快捷面板。

### 截图:

<img src="https://raw.githubusercontent.com/chen-coco/trainerdeck/main/docs/menu.jpeg" width="600">
<img src="https://raw.githubusercontent.com/chen-coco/trainerdeck/main/docs/menu.jpg" width="600">


## 主要功能

- 自动识别当前运行的 Steam 游戏或非 Steam 游戏并且搜索 FLiNG 修改器。
- 手动使用中文或英文搜索 FLiNG 修改器。
- 下载修改器绑定到对应的 Steam 库条目，添加 CheatDeck 启动参数。
- 对风灵月影新版本（19 年+）修改器提供 Decky 控制面板，支持开关、数值输入、下拉选择和一次性动作。
- 提供启动项一键恢复；恢复启动项不会删除已下载的修改器。
- 设置中的“我的修改器库”可查看已下载版本和绑定状态，复用本地文件绑定当前游戏，并清理未被使用的安装。
- 修改器面板支持收藏置顶、只看收藏、只看已开启、中英文关键词筛选和分组折叠。

## 工作方式

```text
Decky React 面板
        ⇅ Decky RPC / events
Python 插件后端
        ⇅ 127.0.0.1 + 随机会话令牌
TrainerDeck Bridge
        ⇅ 同进程菜单协议与核心回执
受支持的 FLiNG 修改器
```

Bridge 会在运行时准备修改器的缓存副本，不覆盖下载的原始 EXE。只有 Bridge 明确确认兼容的菜单项目才会在 Decky 中开放控制；未知控件或不支持的修改器仍可保留普通下载和绑定能力。

## 使用前须知

- 仅建议用于单机或离线游戏。不要在多人游戏、反作弊环境或可能影响其他玩家的场景中使用。
- TrainerDeck 不包含或再分发游戏修改器。修改器由用户操作后从第三方站点下载，使用风险由用户自行判断。
- FLiNG 没有为本项目提供稳定 API，网站结构或修改器实现发生变化时，搜索、下载或直接同步可能暂时失效。
- 直接同步主要面向受支持的托管 WPF/WinForms 修改器。纯原生 UI、未知协议以及部分旧修改器不会显示可操作面板。
- 首次完成绑定后，需要退出并重新启动游戏，修改器才会跟随新的 Steam 启动项运行。
- 当前支持 ZIP 和直接 EXE；RAR 不受支持。

## 安装

### 使用发布包

1. 安装 Decky Loader 3.0 或更高版本。
2. 从 [Releases](https://github.com/chen-coco/trainerdeck/releases) 下载 `TrainerDeck-<version>.zip`。
3. 把 ZIP 传到 Steam Deck，例如 `~/Downloads/`。
4. 打开 Decky 设置的“开发者”页面，选择“从 ZIP 安装插件”。
5. 选择 ZIP 后重新加载插件或重启 Decky Loader。

不要使用 GitHub 自动生成的“Source code”压缩包代替插件安装包。


## 基本使用

1. 打开 `…` → Decky → TrainerDeck，选择本机游戏或让插件识别正在运行的游戏。
2. 确认插件识别出的当前游戏名称，按“搜索”；也可以手动输入中文片段或英文游戏名。
3. 选择匹配结果并下载、绑定。没有当前游戏目标时只会下载，不会修改 Steam 启动项。
4. 首次绑定后启动游戏。如果游戏正在运行，先退出再重新启动。
5. 再次打开 TrainerDeck；兼容的修改器会显示“修改器面板”。
6. 完成操作后按 SteamOS 的正常方式关闭快捷菜单。原修改器窗口仍可通过 Steam 窗口切换打开。

0.8.1 将“我的修改器库”移到“打开设置 → 我的修改器库”，进入后直接显示下载记录、版本和绑定游戏。启动目标游戏后，可直接绑定已下载文件，无需再次搜索和下载；打开库本身不会触发自动搜索或下载。

点击“删除文件”后，会在对应条目内显示目录及确认操作。对仍有关联记录的修改器可执行“强制解绑并删除”，确认后清除相关绑定记录并删除本地修改器。适用于原游戏或非 Steam 快捷方式已经删除、旧启动项无法恢复的情况。文件已不存在时会清理经确认的残留条目；权限不足不会被当作文件缺失。仍有目标修改器进程运行时，需先退出游戏和修改器；确认后的删除不会因离开页面而静默取消，成功或失败都会显示通知。

修改器面板可将常用项收藏置顶，按名称或分组搜索，并只显示收藏或已开启的项目。收藏按游戏与修改器文件版本分别保存。换版本后可手动迁移匹配的收藏。筛选和折叠只改变列表显示，不会启用、关闭或执行任何修改项。

0.9.0 已绑定游戏打开面板时优先显示修改项，搜索收在下方。支持在同一会话记住焦点和数值微调，微调只改变草稿，确认后才写入。

0.9.1 支持游戏启动前从本机游戏库选择目标、单独设置自动添加和输入恢复。临时禁用只切换下次启动项，保留绑定和文件，不会终止本次游戏中的修改器。

0.9.2 增加本机命名方案。只保存已开启的可逆开关及配套数值，按游戏与修改器文件哈希隔离。应用时先预览，逐项确认，遇到冲突中止。暂停只恢复原会话内已确认关闭且未被手动更改的项目。

0.9.3 打开“设置 → 我的修改器库”手动查询 FLiNG 附件，下载指定版本不会覆盖原文件。绑定新版本即可切换，重新绑定旧版本可回退。连接新版本后可预览并追加同游戏、标识和类型均匹配的旧收藏。

0.9.4 在“故障恢复”中可检查后端、目录、绑定和当前菜单。兼容性标记描述本次同步状况。导出的 JSON 位于插件设置目录的 diagnostics 文件夹，只含版本、状态和汇总计数，不含路径、启动参数、输入内容或会话标识。

1.0.0 更新了同步组件。菜单状态无变化时不再重复传输与绘制整份菜单。单项命令设有独立超时，超时后只重新读取，不会自动重发。见 [SteamOS 实机验收单](docs/STEAMOS_ACCEPTANCE.zh-CN.md)。

从旧版升级时，请在面板选择“升级直接同步组件”，然后重启游戏。Bridge 1.0.0 会在执行前复核下拉选项，并丢弃排队时已过期的命令。可编辑下拉项支持手输数值或名称、切换已保存项、执行原生按钮。输入或选择只改变草稿。按右侧“保存”“传送”或“应用”才执行对应操作。候选列表部分可读或暂不可用时，面板会说明原因。仅对原生允许编辑的控件开放输入。自绘控件和未识别的布局需在原生窗口操作。

绑定先保留恢复记录，Steam 回读成功后才标记为已确认。中断时可用“重新核对启动项”做只读检查。如有冲突，请从故障恢复核对原始设置。

同一份已安装修改器一次只能绑定一个游戏条目；如需改绑，请先对原游戏执行解除绑定，
避免两个 AppID 共用并覆盖同一份启动 manifest。

设置页面可以修改下载目录，以及选择是否启用：

- 自动搜索并添加当前游戏；
- 关闭整个快捷菜单后恢复游戏输入。

这些自动功能默认关闭。检测到已有 CheatDeck 或其他受管启动配置时，自动绑定会跳过，避免静默改写现有设置。

## 网络与隐私

- 搜索和下载会访问 FLiNG 的公开页面或索引。
- 手动中文搜索可能把查询文字发送到 MyMemory 翻译服务，并使用 Wikimedia 和 Steam 信息验证英文名称。
- “自动搜索并添加当前游戏”默认关闭；关闭时，插件不会因为识别到当前游戏而自动联网搜索或下载。
- Bridge 通信只监听 `127.0.0.1`，并使用每次会话生成的随机令牌。

## 故障恢复

如果绑定后游戏无法启动，不必先启动目标游戏：打开 TrainerDeck 首页并选择“一键恢复启动项”。插件会恢复绑定前保存的 Steam 游戏或非 Steam 快捷方式启动参数，不删除修改器文件。

如果游戏或非 Steam 快捷方式已经删除，打开设置中的“管理与恢复启动项”，先对旧游戏选择“恢复”；正常恢复失败后，再选择“强制恢复”并确认。强制恢复仅删除旧绑定记录、保留修改器文件，不会恢复或修改 Steam 启动项；游戏仍存在时，需手动检查残留参数。之后启动重新安装的游戏，即可从“我的修改器库”重新绑定已有文件。如果还要清理修改器，可直接在库中确认“强制解绑并删除”。

其他常见检查：

- 插件未出现：确认没有形成 `TrainerDeck/TrainerDeck/plugin.json`。
- 后端加载失败：运行 `sudo journalctl -u plugin_loader.service -b --no-pager | grep -i TrainerDeck`。
- 面板提示 Bridge 版本过旧：升级或修复直接同步组件，然后重启游戏。
- 某个项目不可操作：这通常表示 Bridge 没有确认控件类型、调用方式或当前状态，插件不会回退为模拟按键。

## 从源码构建

### 环境要求

- Node.js 24.22.1 和 pnpm 11.25.0
- Python 3.12.14
- .NET SDK 8.0.423

### Windows PowerShell

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm run build
./bridge/build.ps1 -Configuration Release
pnpm test
pnpm run package
python scripts/package.py --verify
```

### Linux 或 macOS

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run check
pnpm run build
./bridge/build.sh Release
pnpm test
pnpm run package
python scripts/package.py --verify
```

`pnpm run package` 只负责收集和校验已有构建产物，不会自动重新编译前端或 Bridge。生成的安装包位于：

```text
release/TrainerDeck-<version>.zip
```

当前版本对应 `release/TrainerDeck-1.0.0.zip`。

### 校验发布包

从同一版本下载 ZIP 和 SHA-256 文件，在下载目录执行以下命令。第二条命令需要 GitHub CLI。

```bash
sha256sum --check TrainerDeck-1.0.0.zip.sha256
gh attestation verify TrainerDeck-1.0.0.zip --repo chen-coco/trainerdeck --source-ref refs/tags/v1.0.0
```

从 v0.8.5 起，推送与 `package.json` 版本一致的正式版本标签会触发 [GitHub Actions](https://github.com/chen-coco/trainerdeck/blob/main/.github/workflows/release.yml) 构建、测试和发布。工作流使用锁定的依赖，检查源码、前端输出、Launcher、内嵌组件和 Mono.Cecil，签发构建证明后发布 ZIP 和 SHA-256。构建证明可验证构建来源，无法保证程序运行安全。

`TrainerDeckBridgeLauncher.exe` 内嵌 CLR2 与 CLR4 两份 Bridge payload。运行时会按
修改器托管 UI 的元数据代际选择完全匹配的一份，并只在专用缓存目录写出规范名
`TrainerDeckBridge.dll`。安装包不单独发布任何 `TrainerDeckBridge*.dll` payload。

安装包的主要结构如下：

```text
TrainerDeck/
├── dist/index.js
├── main.py
├── py_modules/
│   ├── trainerdeck_core.py
│   ├── trainerdeck_runtime.py
│   ├── trainerdeck_versions.py
│   └── trainerdeck_diagnostics.py
├── bin/bridge/
│   ├── TrainerDeckBridgeLauncher.exe
│   └── Mono.Cecil.dll
├── package.json
├── plugin.json
├── README.md
├── README_EN.md
└── LICENSE
```

## 项目结构

| 路径 | 用途 |
| --- | --- |
| `src/` | Decky React/TypeScript 前端 |
| `main.py` | Decky Python 入口 |
| `py_modules/trainerdeck_core.py` | 搜索、下载、安装和绑定逻辑 |
| `py_modules/trainerdeck_runtime.py` | 修改器运行时与 Bridge 会话管理 |
| `py_modules/trainerdeck_versions.py` | 版本选择和来源校验 |
| `py_modules/trainerdeck_diagnostics.py` | 本机诊断与脱敏导出 |
| `bridge/` | .NET Bridge、Launcher 和构建脚本 |
| `scripts/package.py` | 安装包生成及内容校验 |
| `tests/` | Python、Node.js 和 Bridge 回归测试 |
| `docs/` | 架构、安全边界和同步协议说明 |

## 参与开发

更新版本时请一并提交[本版中文更新说明](https://github.com/chen-coco/trainerdeck/tree/main/docs/releases)。

欢迎提交 Issue 或 Pull Request。请不要把下载的修改器、游戏文件、分析样本、访问令牌或包含个人路径的日志提交到仓库；问题日志应先删除用户名、目录和其他敏感信息。

## 许可证

项目代码使用 [GPL-3.0-or-later](LICENSE) 许可证。`Mono.Cecil` 等第三方组件的归属和许可说明见 [bridge/THIRD_PARTY_NOTICES.txt](https://github.com/chen-coco/trainerdeck/blob/main/bridge/THIRD_PARTY_NOTICES.txt)。
