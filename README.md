# dsh-narration-policy

让 DeepSeek Harness 的 agent 像一个协作伙伴，**边工作边主动沟通**：开工、有效发现、行动转换、验证结果、阻塞时自然输出简短的用户可见文字；不需要等待阶段完成或被提醒，也不必逐步读工具日志。动态提醒只是避免长时间沉默的兜底。

本仓库是基于 MIT 许可上游 [hentai-joshu/dsh-narration-policy](https://github.com/hentai-joshu/dsh-narration-policy) 的优化版本。`LICENSE` 保留原版权声明，并注明本仓库的修改。

当前版本：**1.8.1**。运行时零依赖，只用 Node 内置模块；不引入额外模型调用。

## 相对上游的优化

1. **补上「只有工具调用」的沉默计数**  
   上游只在消息带 `reasoning` 时给 `silentSteps + 1`，`hasToolCall` 写了却没用。没有思考块、只发出 tool-call 的步骤会被漏计。现在的口径是：没有非空 `text`，并且（有 reasoning **或** 有 tool-call），就算一步沉默。

2. **收紧静态提示，改成里程碑汇报**  
   去掉与过程汇报无关的「### 回答本身」，避免和用户/系统自己的文风要求打架，也少占静态 token。把「每条消息都要有人话 / 没有就是不合格」换成更短的规则：只在开始新方向、从阅读排查转到编辑、遇到错误或卡住、完成阶段时说 1–2 句；连续重复的读取和搜索不必逐步解说。过程汇报规则不覆盖用户确认、安全规则、明确的任务要求和用户的语言偏好。

3. **回合对账更稳，旧回合策略下压缩完成后只重置一次**
   `session/event` 与 `agent/pre-step` 一样，只在 `turn !== undefined` 时更新回合。缺 `turn` 不会把 `turnIndex` 加飞，也不会误清 `silentSteps`。只在宿主明确的压缩完成事件上重置提醒额度，同一次压缩按 ID 去重（1.8 滚动模式保留窗口预算及未响应退避）；`compaction/start` 和普通用户正文（包括碰巧写了 `compacted-summary` 的消息）都不会触发重置。

4. **工作区过滤，默认更安静**  
   `~/.dsh/narration-policy.json` 可写 `disabledWorkspaces` / `enabledWorkspaces`，按路径前缀匹配 `session` 或 `session.meta` / `session.header` 上的 cwd/workspace。`enabledWorkspaces` 非空且拿不到工作区路径时，由 `unknownWorkspacePolicy` 决定是否启用。默认 `reasoningSteps` 为 `4`。

5. **v1.7.0：长任务不再一次提醒后永久沉默**  
   同时跟踪沉默步数和距上次可见正文的时间。发出提醒不会被当成模型已经汇报。首次提醒之后，若仍无可见正文，按 `repeatAfterSteps` / `minReminderIntervalMs` 限频补提醒，直到 `maxPerTurn`。跨回合冷却不会饿死一个自身已经持续沉默的新长回合。

6. **v1.7.1：空闲时间不计入任务沉默，提醒间隔全局生效**  
   每个会话记录 `turnStartedAt`。按时长判断沉默时，以 `turnStartedAt` 与 `lastVisibleTextAt` 的较晚值为起点，回合之间的空闲不会让新回合第 1 步立刻触发提醒。`minReminderIntervalMs` 在 `lastReminderAt` 已设置时对步数触发和时长触发都生效，不再只限制 `awaitingFollowUp` 期间的补提醒。

7. **v1.7.2：新版 DSH 0.4 工作区及生命周期兼容**
   优先读取宿主 `workingDirectory` 投影中的实际目录（包含执行主机路径），避免迁移工作区或 worktree 后仍使用旧目录匹配；继续兼容旧版 Session 字段。进入禁用目录后清空旧沉默计数；取消中的工具或步骤不消耗提醒额度；turn/start 记录真实轮次开始。配置优先读取 `DSH_NARRATION_CONFIG`，其次是 `DSH_HOME/narration-policy.json`，未设置 DSH_HOME 时保持原位置。新增 `/narration-policy status`，不调用模型即可检查插件是否加载、当前有效目录、动态提醒开关及本轮计数。

8. **v1.8.0：真实长任务改用滚动预算与退避**
   实际长任务会话已确认提醒能改善过程可见性，但固定 3 次额度耗尽后仍有约 10–15 分钟沉默。默认 context 模式改为每个会话任意连续 300 秒最多提醒 3 次；持续没有可见正文时按 90 / 180 秒退避（上限 180 秒），而不是永久停发。出现可见正文重置退避，但不会立即重置窗口额度，压缩与换回合也不会补满窗口。长工具结束后的新沉默步骤可按时间触发补提醒；同一步内不会重复提醒。不新建定时器、不增加模型调用、不干扰工具执行。静态提示同步强化主动叙述：开工、有效发现、行动、验证、阻塞；长阶段内也及时说明实质进展。简短任务或用户明确只要最终结果时尊重其要求。实验性 deny 保持旧回合上限；明确设置旧 `maxPerTurn` 且没有配置窗口的用户也保留原行为。

9. **v1.8.1：减少提醒依赖，补齐有正文的长工具边界**
   - 主动约定明确：长构建/浏览器验收/等待并行任务先说明目的和验收点，结果返回后先同步真实结果；即使连续短工具也在自然节点沟通，用可见 text 而非工具描述。
   - 已提醒仍无正文时，下一次提醒改为针对未响应的具体输出约定，不增加提醒频率或额度；主动汇报仍不会消耗额度。
   - 默认滚动 context 模式：带正文的工具批次在全部已知调用 ID 对应结果返回时，若有效沉默达到 maxSilentMs，下一步也可恢复汇报。未完成、取消、短批次、未知/重复 ID、旧回合结果不触发该恢复。等待权限时间扣除，多请求重叠不重复计时。没有新定时器、模型请求或强制工具拒绝；旧回合上限和 deny 不启用新增长批次规则。

其余行为：按 mtime 热加载配置、环境变量覆盖、所有钩子 try/catch 失败放行。配置文件热更新失败时保留上一次有效配置；只有文件被删除才回落到默认值。

## 两层，都只做加法

1. **静态提示层**（常开，核心）：往系统提示追加 `## 过程汇报（Preamble）`，order `9000`，逐字节恒定，不破坏前缀缓存。静态提示是进程级的，工作区过滤只作用于计数和提醒。
2. **沉默提醒**（默认开，可关，兜底）：连续 `reasoningSteps` 步没有正文，或距本轮开始 / 上次可见正文（取较晚者）超过 `maxSilentMs` 且至少已有 1 步沉默后，把一条提醒作为 **context 消息** 放进下一步输入。触发点：工具执行完（`tools/post-execute`），以及每步开始前（`agent/pre-step`，覆盖只思考、不调工具的步）。两者共用额度，先到先得。

滚动 context 同样检查带正文且已全部返回的长工具批次。提醒只在步骤/工具边界检查，不会为单个仍在运行的长工具调用另开定时器，也不会强迫模型编造进展。此时使用宿主自己的工具运行状态；实际超过 90 秒不代表插件必然可以立即插话。

提醒消息带 `source: { kind: 'narration-policy', form: 'notice', summary: '过程汇报提醒' }`，因此：

- 前端按 `notice` 渲染，不会变成用户气泡；
- 走 `additionalContexts`，不打断工具、不产生 `Error:`；
- 只追加在对话尾部，不改系统提示前缀。

`mode: "deny"` 是**实验性**功能：在 `tools/pre-execute` 拒绝工具调用，框架会加上 `Error:` 前缀。默认不要开。一旦某一步/某一工具批次触发提醒，同一批次里剩下的并行工具也会一并拒绝，而不是只拦第一个。

## 配置

可选文件 `$DSH_HOME/narration-policy.json`（未设置 DSH_HOME 时为 `~/.dsh/narration-policy.json`）：

```json
{
  "reasoningSteps": 4,
  "maxPerTurn": 3,
  "reminderWindowMs": 300000,
  "reminderBackoffMs": 90000,
  "maxReminderBackoffMs": 180000,
  "minTurnsBetweenReminders": 3,
  "maxSilentMs": 90000,
  "repeatAfterSteps": 4,
  "minReminderIntervalMs": 0,
  "mode": "context",
  "reminder": true,
  "disabledWorkspaces": ["/Users/me/unattended-bots"],
  "enabledWorkspaces": [],
  "unknownWorkspacePolicy": "allow"
}
```

- `reasoningSteps`：连续多少步「没有正文」提醒一次，默认 `4`。必须是 `>= 1` 的整数。
- `maxPerTurn`：默认滚动窗口内最多提醒次数，默认 `3`；`0` 表示不限制次数（退避仍有效）。旧配置显式设置此字段但未提供 `reminderWindowMs` 时，继续使用旧的回合上限。必须是 `>= 0` 的整数。`null`、空字符串、布尔值都无效。
- `reminderWindowMs`：默认 `300000`（5 分钟），仅 context 生效。`0` 恢复旧回合额度；已有明确回合额度的配置须显式设置正值以启用滚动策略。
- `reminderBackoffMs` / `maxReminderBackoffMs`：滚动模式最低提醒间隔与退避上限，默认 90000 / 180000。未见正文时依次增长；正文重置退避但保留最低间隔和窗口限制。上限不得低于基准，较小值按基准处理；基准为 0 时关闭自适应退避。
- `minTurnsBetweenReminders`：两次提醒至少隔几个回合，默认 `3`；`1` 等于取消跨回合限制。若新回合自身沉默达到 `reasoningSteps + repeatAfterSteps`，或已超过 `maxSilentMs`，仍会提醒，避免长任务被冷却饿死。上下文压缩完成后冷却会清零。
- `maxSilentMs`：距本轮开始或上次用户可见正文（取较晚值）超过该毫秒数、且至少已有 1 步沉默时，也可触发首次提醒。默认 `90000`。`0` 关闭按时长触发。回合之间的空闲时间及已识别的权限等待不计入任务沉默，也不会单独触发。滚动 context 模式下已完成的带正文工具批次同样使用该阈值。
- `repeatAfterSteps`：发出提醒后若仍无可见正文，至少再沉默这么多步才允许补提醒。默认 `4`。
- `minReminderIntervalMs`：同一会话里两次提醒之间的最短间隔，默认 `0`（关闭该间隔）。只要已经发过提醒，步数触发和时长触发都要等满这个间隔；模型中途输出可见正文也不会提前解除。
- `mode`：`context`（默认，注入提醒）/ `deny`（实验性，拒绝同一工具批次）。
- `reminder`：`false` 时只保留静态提示。
- `disabledWorkspaces`：这些路径及其子目录不计数、不提醒。适合后台/无人值守工作区。
- `enabledWorkspaces`：非空时，只有匹配的工作区启用提醒；空数组表示不限制。若同时命中禁用列表，以禁用为准。
- `unknownWorkspacePolicy`：`'allow'` 或 `'deny'`。仅在 `enabledWorkspaces` 非空且会话拿不到工作区路径时生效；默认 `'allow'`。无人值守任务可设 `'deny'`，避免未知目录意外产生提醒。`enabledWorkspaces` 为空时，未知工作区始终启用。

数值字段必须是 JSON 整数，不接受 `null`、`""`、布尔值、浮点数或数字字符串。环境变量 `DSH_NARRATION_REASONING_STEPS` 必须匹配 `/^\d+$/` 且 `>= 1`，因此 `0.5` 会被忽略。`DSH_NARRATION_REMINDER=0` 关闭提醒。测试可用 `DSH_NARRATION_CONFIG` 指定配置文件路径。

配置按 mtime 自动重读。编辑过程中如果 JSON 暂时非法，会保留上一次有效配置，并按该 mtime 警告一次；删掉配置文件立即回落到默认值。

## 计数口径

- **一步 = 一条 assistant 消息**。同一 message ID 的重复投递只计一次。
- 「说了话」= 消息里有非空 `text` 块；`reasoning` 不算说话。可见正文会清零 `silentSteps`，并刷新 `lastVisibleTextAt`。新回合开始时刷新 `turnStartedAt`。按时长计算的沉默从这两者的较晚值起算。
- 没有非空 text，且有 reasoning 或 tool-call，计数 +1。
- **发出提醒 ≠ 完成汇报**。提醒只增加 `reminders`，不会把 `silentSteps` 清零。
- 子代理（`session.meta.origin === 'subagent'` 或 `delegationDepth > 0`）不参与。
- 缺 `turn` 的 assistant 事件仍可计数，但不会切换回合。

## 支持的版本

- Node.js **22+**（使用 `node:test`；CI 在 Node 22 上执行 `node --test`）。
- DeepSeek Harness 宿主需提供 `systemPrompt.section`，以及 `session/event`、`agent/pre-step`、`tools/pre-execute`、`tools/post-execute`。DSH **0.4.0-rc.2、0.4.1-alpha.1** 已分别在官方 Desktop 内置 CLI 和使用 pnpm 安装的官方 alpha CLI 真实 Headless 宿主中验证 Native 与 PTC 两种工具模式，不调用外部模型。版本要求从本轮实际验证的 0.4 系列起，旧宿主可继续使用 v1.7.1。真实客户端的视觉渲染及实际模型是否遵从汇报指令仍需目标会话确认。

### 新版宿主不生效时

1. 在 DSH 插件管理中检查是否仍安装并启用了 `dsh-narration-policy`；升级、更换 profile 或重新安装宿主可能导致插件不在当前 profile。不要仅凭 GitHub 仓库存在判断已经生效。
2. 在会话中执行 `/narration-policy status`，确认显示当前版本、实际工作目录以及动态提醒是否启用。命令不存在表示当前宿主尚未挂载此插件，或宿主没有命令服务；先确认加载及 profile。
3. 使用长任务测试，至少经过 4 个没有可见正文的工具步骤。提醒只影响模型的下一步上下文，不会强制出现在普通用户消息或单独启动模型调用；如果模型主动汇报，沉默计数会正常清零。

### 运行真实宿主回归

```bash
npm test
bash scripts/host-smoke.sh
```

后者需要本机官方 macOS Desktop 内置 DSH CLI；也可传入 CLI 和其对应 `dsh-llm/lib/index.js` 绝对路径。测试使用独立临时 DSH_HOME、确定性假模型和只读命令，不读取或修改实际 Desktop profile，不使用 API Key。

## 安装（macOS）

显示名为「叙述策略」（Narration Policy），正式包名为 `@postbiancheng/dsh-narration-policy`。从 npm 安装后，DSH「我的插件」可以检查并更新版本。旧版无 scope 包使用同一组件 ID；从旧 Git 或本地包迁移时，先停用并卸载旧包，再安装 scoped 包，避免重复加载。原配置 `~/.dsh/narration-policy.json` 保持不变。安装后运行 `/narration-policy status` 可核对运行时实际版本；从「我的插件」刷新后，详情页可直接更新 npm 新版。

### Web

先安装 CLI（需要 Node.js）：

```bash
npm install -g @deepseek-ai/dsh
```

从 npm 装进 Web profile：

```bash
dsh plugin --profile web add @postbiancheng/dsh-narration-policy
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
@postbiancheng/dsh-narration-policy
```

或选择本地目录。装完后重启 Desktop。若你的 Desktop 构建允许 CLI 管理 desktop profile，也可以：

```bash
dsh plugin --profile desktop add @postbiancheng/dsh-narration-policy
```

配置文件始终是 `~/.dsh/narration-policy.json`，Web 与 Desktop 共用。

## 卸载

```bash
dsh plugin --profile web remove @postbiancheng/dsh-narration-policy
```

Desktop 在 Plugins 页移除后重启即可。只想关掉提醒、保留静态提示时，把配置写成 `{ "reminder": false }`。

## 测试

```bash
node --test
```

覆盖沉默计数、回合守卫、冷却与压缩去重、工作区过滤、`context` / `deny`、长任务补提醒、按时长触发、空闲回合基线、全局提醒间隔、消息 ID 去重、并行 deny 批次、钩子协同，以及严格配置校验。GitHub Actions 会在 push 和 pull request 时用 Node 22 跑同一套测试。

## 自动发布

GitHub Actions 在 main push、正式发布 Release 或手动触发时运行测试并检查 npm 已有版本。仅在显式提升版本且校验通过后发布；已存在版本不覆盖。通过 npm Trusted Publishing (OIDC) 绑定本仓库的 `publish.yml`，无需长期发布 Token。首次发布由维护者交互授权。

## 许可

MIT。上游版权归原作者；本仓库在其基础上修改。详见 [LICENSE](./LICENSE)。
