# dsh-narration-policy

让 DeepSeek Harness 的 agent 在长任务里按**里程碑**说人话：换方向、开始改代码、卡住或完成阶段时用一两句中文说明，而不是每一步读取/搜索都解说，也不是全程只调工具、一个字都没有。

本仓库是基于 MIT 许可上游 [hentai-joshu/dsh-narration-policy](https://github.com/hentai-joshu/dsh-narration-policy) 的优化版本。`LICENSE` 保留原版权声明，并注明本仓库的修改。

## 相对上游的优化

1. **补上「只有工具调用」的沉默计数**  
   上游只在消息带 `reasoning` 时给 `silentSteps + 1`，`hasToolCall` 写了却没用。没有思考块、只发出 tool-call 的步骤会被漏计。现在的口径是：没有非空 `text`，并且（有 reasoning **或** 有 tool-call），就算一步沉默。

2. **收紧静态提示，改成里程碑汇报**  
   去掉与过程汇报无关的「### 回答本身」，避免和用户/系统自己的文风要求打架，也少占静态 token。把「每条消息都要有人话 / 没有就是不合格」换成更短的规则：只在开始新方向、从阅读排查转到编辑、遇到错误或卡住、完成阶段时说 1–2 句中文；连续重复的读取和搜索不必逐步解说。压缩后的提醒与 nudge 文案保持一致。

3. **回合对账更稳，压缩后重置提醒冷却**  
   `session/event` 与 `agent/pre-step` 一样，只在 `turn !== undefined` 时更新回合。缺 `turn` 不会把 `turnIndex` 加飞，也不会误清 `silentSteps`。检测到上下文压缩后，重置 `lastReminderTurnIndex` 和 `reminders`，避免压缩后还被跨回合冷却挡住。识别 `compaction/start|summary|end|prune`，以及 `user/message` 里的 `This is an automatically generated checkpoint` / `compacted-summary` 标记；整段包在 try/catch 里，宿主没有这些事件也不影响会话。

4. **工作区过滤，默认更安静**  
   `~/.dsh/narration-policy.json` 可写 `disabledWorkspaces` / `enabledWorkspaces`，按路径前缀匹配 `session` 或 `session.meta` / `session.header` 上的 cwd/workspace。拿不到工作区路径时不过滤。默认 `reasoningSteps` 从 `3` 调到 `4`（配置键名保持兼容），常规连续读取不容易被打断。

其余行为与上游一致：零运行时依赖（只用 Node 内置模块）、按 mtime 热加载配置、环境变量覆盖、所有钩子 try/catch 失败放行。

## 两层，都只做加法

1. **静态提示层**（常开）：往系统提示追加 `## 过程汇报（Preamble）`，order `9000`，逐字节恒定，不破坏前缀缓存。静态提示是进程级的，工作区过滤只作用于计数和提醒。
2. **沉默提醒**（默认开，可关）：连续 `reasoningSteps` 步没有正文后，把一条提醒作为 **context 消息** 放进下一步输入。触发点：工具执行完（`tools/post-execute`），以及每步开始前（`agent/pre-step`，覆盖只思考、不调工具的步）。两者共用额度，先到先得。

提醒消息带 `source: { kind: 'narration-policy', form: 'notice', summary: '过程汇报提醒' }`，因此：

- 前端按 `notice` 渲染，不会变成用户气泡；
- 走 `additionalContexts`，不打断工具、不产生 `Error:`；
- 只追加在对话尾部，不改系统提示前缀。

需要强约束时可设 `mode: "deny"`：在 `tools/pre-execute` 拒绝工具调用。框架会加上 `Error:` 前缀，默认不要开。

## 配置

可选文件 `~/.dsh/narration-policy.json`：

```json
{
  "reasoningSteps": 4,
  "maxPerTurn": 1,
  "minTurnsBetweenReminders": 3,
  "mode": "context",
  "reminder": true,
  "disabledWorkspaces": ["/Users/me/unattended-bots"],
  "enabledWorkspaces": []
}
```

- `reasoningSteps`：连续多少步「没有正文」提醒一次，默认 `4`。
- `maxPerTurn`：同一回合最多提醒几次，默认 `1`；`0` 表示不限制。
- `minTurnsBetweenReminders`：两次提醒至少隔几个回合，默认 `3`；`1` 等于取消跨回合限制。上下文压缩后冷却会清零。
- `mode`：`context`（默认，注入提醒）/ `deny`（拒绝工具调用）。
- `reminder`：`false` 时只保留静态提示。
- `disabledWorkspaces`：这些路径及其子目录不计数、不提醒。适合后台/无人值守工作区。
- `enabledWorkspaces`：非空时，只有匹配的工作区启用提醒；空数组表示不限制。若同时命中禁用列表，以禁用为准。

环境变量优先：`DSH_NARRATION_REASONING_STEPS`、`DSH_NARRATION_REMINDER=0`。测试可用 `DSH_NARRATION_CONFIG` 指定配置文件路径。

配置按 mtime 自动重读，改完即生效；删掉配置文件立即回落到默认值。

## 计数口径

- **一步 = 一条 assistant 消息**。
- 「说了话」= 消息里有非空 `text` 块；`reasoning` 不算说话。
- 没有非空 text，且有 reasoning 或 tool-call，计数 +1。带 text 的消息把计数清零。
- 子代理（`session.meta.origin === 'subagent'` 或 `delegationDepth > 0`）不参与。
- 缺 `turn` 的 assistant 事件仍可计数，但不会切换回合。

## 安装（macOS）

包名是 `dsh-narration-policy`，`cordis.patch.yml` 按这个名字加载，因此 GitHub 安装和本地 `link:` 都能对上。

### Web

先安装 CLI（需要 Node.js）：

```bash
npm install -g @deepseek-ai/dsh
```

从 GitHub 装进 Web profile：

```bash
dsh plugin --profile web add github:postbiancheng/dsh-narration-policy
```

本地开发可用路径或 `link:`：

```bash
dsh plugin --profile web add /absolute/path/to/dsh-narration-policy
```

然后启动或重启 Web：

```bash
dsh web
```

也可在 Web UI 的 **Settings → Plugins** 里安装同一来源。装好后可确认：

```bash
dsh --profile web --dump-config | grep narration-policy
```

### Desktop

官方 Desktop 使用独立 profile `~/.dsh/profiles/desktop`，插件走应用内 **Plugins** 页（自带 pnpm，不必先装 Node）。在 Plugins 页添加：

```text
github:postbiancheng/dsh-narration-policy
```

或选择本地目录。装完后重启 Desktop。若你的 Desktop 构建允许 CLI 管理 desktop profile，也可以：

```bash
dsh plugin --profile desktop add github:postbiancheng/dsh-narration-policy
```

配置文件始终是 `~/.dsh/narration-policy.json`，Web 与 Desktop 共用。

## 卸载

```bash
dsh plugin --profile web remove dsh-narration-policy
```

Desktop 在 Plugins 页移除后重启即可。只想关掉提醒、保留静态提示时，把配置写成 `{ "reminder": false }`。

## 测试

```bash
node --test
```

覆盖沉默计数、回合守卫、冷却与压缩重置、工作区过滤，以及 `context` / `deny`、`maxPerTurn`、`minTurnsBetweenReminders`。

## 许可

MIT。上游版权归原作者；本仓库在其基础上修改。详见 [LICENSE](./LICENSE)。
