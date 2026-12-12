# LLMnotBook 0.1.0 · 项目记忆

适用于 DeepSeek Harness Desktop 0.3.0-rc.1 的本地 Cordis 插件。第一版实现项目历史的归档、查找和原文核对。默认关闭自动归档，不调用模型，不添加模型工具，不改系统提示词，不会把历史自动发送到主聊天。

## 使用

1. 在项目会话标题旁点笔记本图标，或输入 `/notebook` 打开「项目记忆」。
2. 点击「预览历史会话」，按时间、条数、体量核对来源。默认勾选预览中所有可用会话，可取消全选后单独勾选。确认后才保存正文。预览 10 分钟有效；若历史变化，请重新预览。批量导入按会话提交，中断后重试会去重。
3. 搜索原话、代码标识符或故障现象。支持中文分词、字对和常见中英技术别名，例如用「偶发卡死」查找 `intermittent deadlock`。检索按相关性返回最多 40 条；别名并不等于语义推理。选择一个来源即可限制范围。
4. 点击结果查看命中行与邻近事件。星标仅提高相关结果的排序，不改变事实状态。复制按钮会把引用和脱敏原文写入系统剪贴板。将引用粘回本项目搜索框并回车，即可核对原文。
5. 需要持续记录时，在侧栏底部开启「自动归档新记录」。此开关按工作区生效，涵盖同工作区其他会话及子代理；不会自动补录过往消息。关闭后仍可搜索已有档案。新消息进入后可点刷新更新计数。

## 安装与回退

从源码安装时，在项目根目录使用 Node.js 24.14 或更高的 24.x 版本运行 `npm ci` 和 `npm pack`，生成 `dsh-llmnotbook-0.1.0.tgz`。已有安装包可跳过这一步。

Windows 本机请使用 Desktop 自带的 `dsh.cmd`，不要用 PATH 上的旧版全局 CLI。先完全退出 DSH，独立备份并核对 `$DSH_HOME/profiles/desktop` 的清单、补丁、锁文件和用户数据。安装及移除会变更该 Profile，如需恢复请优先用卸载命令，不要用旧备份覆盖新会话。

```powershell
# 在安装包所在目录执行。自定义安装时也可提前设置 $env:DSH_DESKTOP_DIR。
$desktop = $env:DSH_DESKTOP_DIR
if (-not $desktop) {
    $desktop = (Get-ItemProperty -LiteralPath 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\1bf39983-50d0-5fe0-9ef4-cece76f67c5e' -ErrorAction SilentlyContinue).InstallLocation
}
if (-not $desktop) { throw '请将 DSH_DESKTOP_DIR 设置为 DeepSeek Harness 安装目录。' }
$cli = Join-Path $desktop 'resources\runtime\cli\bin\dsh.cmd'
& $cli --version
& $cli plugin --profile desktop add (Resolve-Path '.\dsh-llmnotbook-0.1.0.tgz').Path
```

卸载插件：`& $cli plugin --profile desktop remove dsh-llmnotbook`。卸载不清空独立档案。安装后重启，若未出现入口，先检查包是否启用、会话是否属于本地工作区，以及 Profile 的版本兼容提示。不使用版本豁免。

## 隐私与数据

- 默认数据目录：`$DSH_HOME/llmnotbook/projects/<规范化路径的 SHA-256>/`。使用追加写入的 JSONL 证据文件和编号 JSON 操作日志，检索索引在内存构建。需使用支持硬链接的本地文件系统。不可将此目录当作授权共享目录。
- 按创建时的规范化工作目录隔离，工作树各自独立。拒绝非本地主机、缺少归属的会话；切换过工作区的会话不导入。子会话的继承前缀不重复保存。仅允许 DSH 身份为 `owner` 的请求；此检查并不区分本机用户与获授权的远程 owner。请勿将含敏感信息的宿主开放给他人。
- 保存用户消息、可见的助手文本、同工作区子代理的委派消息、工具调用和结果。排除推理块、系统提示、压缩替换、插件召回消息。附件只记占位，无法恢复 DSH 已丢弃的输出。行号针对脱敏后的事件文本，不一定是项目源文件行号。
- 采用规则遮盖常见密钥、密码及鉴权字段。**不是加密，不能保证识别所有私密信息**。不要导入含敏感信息的会话。校验散列可以发现常见损坏，不防持有本地写权限者重写整个库。
- 删除 DSH 原会话不会删除插件档案。先在「来源」移入隔离区，立即停止检索及新增归档，可在隔离区恢复。再次确认清除时先创建并校验临时备份，再移除该来源的插件正文与对应备份，保留无正文的操作记录阻止重新导入。不会删除 DSH 原件、外部副本或已复制的内容，不承诺介质级擦除。
- 若异常退出遗留 `writer.lock`，先完全退出所有使用这一目录的 DSH 进程，备份项目档案并确认锁记录的 PID 已退出，再将该锁移出目录。若原文校验失败，不要直接改写 JSONL。

## 开发与验证

在安装了 Node.js 24 和 npm 的工作区运行：

```powershell
npm ci
npm test
npm run test:host
npm pack
node scripts/host-smoke.mjs .\dsh-llmnotbook-0.1.0.tgz
```

`test:host` 用本机 Desktop 内置 CLI 启动临时 `DSH_HOME` 下的 Web Profile，通过无头 Edge 操作真实侧栏；使用合成会话，无需模型密钥。可用 `DSH_DESKTOP_DIR` 指定应用目录。脚本只加载临时 Profile 的测试夹具，不安装到日常环境。截图在 `test-results/`，临时会话与档案在系统临时目录。

此版本尚未接入模型自动召回、向量检索、全局记忆、文档版本管理、笔记晋升和独立资料问答。发布包不包含测试夹具、评测数据或个人档案。Lucide 图标的许可见 `lib/LICENSE.lucide`。
