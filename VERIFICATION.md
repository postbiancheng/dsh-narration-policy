# v1.7.2 兼容性验证

日期：2027-01-01（Asia/Shanghai）。

## 实测背景

- 本机 DSH Desktop 0.4.0-rc.2，当前 Desktop profile 的依赖中没有 narration-policy。不能据此推断所有 DSH 新版均存在插件 API 回归。
- 原始 v1.7.1 在 0.4.0-rc.2 与 pnpm 安装的 0.4.1-alpha.1 上均能注入系统提示及第 4 个沉默工具步骤之后的提醒（Native/PTC）。新版工作目录投影和取消边界需要适配；新增诊断命令便于区分未安装、未加载、工作区禁用和阈值未达到。
- 使用 npm 安装的独立 alpha 环境曾因宿主依赖解析导致基础 profile 启动失败；不安装目标插件也复现。改用 DSH 自带 pnpm 安装官方 alpha 后，实际宿主完整测试通过。不需要修改真实应用或降级。

## 验收

- `node --test`：45 项通过，包括原有 38 项。
- `scripts/host-smoke.sh`：两个真实宿主版本各六个场景通过；每次真实模型输入含静态段，状态命令可执行，工具请求实际成功，提醒用户角色消息采用插件自身的 source.kind 和 notice form。
- Native 与 PTC 各 16 个连续工具步骤：仅 3 次提醒；有正文的步骤清零后重新计数：8 个工具步骤，仅 1 次提醒；禁用工作区：6 个工具步骤，0 次提醒。
- 测试使用独立 DSH_HOME、确定性本地 fixture adapter、真实宿主执行器。未调用任何外部模型或触碰用户工作区。实际模型遵循指令效果、客户端 notice 视觉与其他宿主版本未作为本轮已通过项目。

## v1.7.3 npm 范围迁移（2027-01-01）

- 运行时代码与 v1.7.2 完全相同；Cordis 模块名与 scoped package manifest 对齐，保留组件 ID 和原用户配置。
- 51 项本地测试通过（45 原有 + 6 npm 发布策略）。新归档只含 5 个必要文件。
- 实际 Desktop 0.4.0-rc.2 隔离 profile 安装 scoped tgz，Native/PTC 各 3 个场景全部通过。未触碰真实 profile，无外部模型调用。
- 正式 npm 发布、OIDC 授权和真实注册表升级路径需单独验证。

## v1.7.4 诊断版本修复

- 修复状态命令硬编码 1.7.2 的问题，从本包 manifest 读取版本；测试和真实宿主 fixture 随包版本动态校验。
- 51 项测试通过；打包产物白名单 5 文件；macOS RC.2 Native/PTC 六场景全部通过。

## v1.7.5 插件展示名

- 保持 npm 包身份不变，添加 DSH locale/en.json、zh.json 的 meta 标题和描述，并将它们加入 npm 发布白名单。
- 52 项本地测试通过；真实 Desktop 0.4.0-rc.2 Native/PTC 六场景全通过。
- 从打包归档调用该宿主的 readPluginMeta 实测：中文标题「叙述策略」，英文标题「Narration Policy」。不改变技术包名或插件配置。
