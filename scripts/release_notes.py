"""Check the Chinese notes for the package being built and render the Release body."""

from __future__ import annotations

import argparse
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-rc\.[0-9]+)?")
PLACEHOLDER = re.compile(r"\b(?:TODO|TBD|FIXME)\b|待补充|待填写|待完善|占位符|^- (?:待定|待写)\s*$", re.I | re.M)


def release_tag(version: str, tag: str | None = None) -> str:
    if not isinstance(version, str) or not VERSION.fullmatch(version):
        raise ValueError(f"不支持的版本号 {version!r}")
    candidate = "-rc." in version
    expected = version if candidate else f"v{version}"
    if tag is None:
        return expected
    if tag != expected and not (candidate and tag == f"v{version}"):
        raise ValueError(f"标签 {tag!r} 与 package.json 不匹配，应为 {expected}")
    return tag


def read_changes(directory: Path, version: str) -> str:
    release_tag(version)
    path = directory / f"{version}.md"
    if not path.is_file():
        raise ValueError(f"缺少本版中文更新说明 {path}")
    body = path.read_text(encoding="utf-8-sig").strip()
    heading = f"## {version} 更新内容"
    if body.partition("\n")[0].strip() != heading:
        raise ValueError(f"{path} 首行应为 {heading}")
    visible = re.sub(r"<!--.*?(?:-->|\Z)", "", body, flags=re.S)
    visible = re.sub(r"^(`{3,}|~{3,}).*?(?:^\1[ \t]*$|\Z)", "", visible, flags=re.M | re.S)
    if PLACEHOLDER.search(visible):
        raise ValueError(f"{path} 含有未完成的占位文字")
    items = {
        line[2:].strip()
        for line in visible.splitlines()
        if line.startswith("- ") and len(re.findall(r"[\u3400-\u9fff]", line)) >= 4
        and line[2:].strip().rstrip("。") not in {"新增功能", "修复问题", "优化体验"}
    }
    if len(items) < 2:
        raise ValueError(f"{path} 请分条说明具体改动和使用影响，至少写两条不同的中文说明")
    return body


def render_notes(directory: Path, version: str, tag: str | None = None) -> str:
    tag = release_tag(version, tag)
    changes = read_changes(directory, version)
    archive = f"TrainerDeck-{version}.zip"
    url = f"https://github.com/chen-coco/trainerdeck/releases/download/{tag}/{archive}"
    notice = "这是供 SteamOS 实机测试的候选版。\n\n" if "-rc." in version else ""
    return f"""{notice}{changes}

## 安装与校验

[下载安装包 {archive}]({url}) · [下载 SHA-256 校验文件]({url}.sha256)

在 Decky 设置中打开“开发者”，选择“从 ZIP 安装插件”，直接选择下载的安装包。请跳过 GitHub 自动生成的 Source code 压缩包。

如需核对文件完整性和 GitHub 构建证明，请在下载目录执行以下命令。

```bash
sha256sum --check {archive}.sha256
gh attestation verify {archive} --repo chen-coco/trainerdeck --source-ref refs/tags/{tag}
```
"""


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, help="Write Markdown to this file instead of stdout")
    args = parser.parse_args()
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    tag = os.environ.get("GITHUB_REF_NAME", "") if os.environ.get("GITHUB_REF_TYPE") == "tag" else None
    try:
        notes = render_notes(ROOT / "docs" / "releases", version, tag)
    except (ValueError, OSError) as error:
        parser.error(str(error))
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(notes, encoding="utf-8", newline="\n")
    else:
        print(notes, end="")


if __name__ == "__main__":
    main()
