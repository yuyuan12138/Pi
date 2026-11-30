# [project:piagents] Weekly work summary 2026-11-24 → 2026-11-30, delivered to Feishu group 'Pi'

**Date:** 2026-11-30 · **Deliverable:** weekly work summary (Chinese) sent to Feishu group "Pi" via feishu-user-plugin CLI.
**Sources mined:** git logs of improver-bench / stat-paper / sse-homework / mobile-medical / sp_rubric / trpg / frontier-course / PiAgents; improver-bench E1D live orchestration log; knowledge-base daily notes 11-24…11-29; coordinator brief for ledger/WPS work.
**Excluded after verification:** notion-ops (translation waves + restructure commit-dated 2026-11-12/13, no activity in window); PiAgents arch plan / coordinator-guard registry gate / project-space standard (commit-dated 2026-11-11/13 — standing infrastructure, not this week's work).
**Privacy:** no credentials, tokens, hosts or IPs included (bridge-revive IP redacted).

---

## Delivered text

【本周工作汇总】2026-11-24 → 11-30

■ Improver-Bench — 给"会改进 agent 的系统"造测量尺子的研究项目（MC 环境里测自我改进能力）
- 实验连续推进：E0 噪声底跑通；E1 四臂 n=5 完成（oracle 4/5 vs real 0/5，Fisher 精确 p=0.0476）；E1C 多种子四臂 16/16 完成（real 4/4 > oracle=reflection 3/4 > placebo=bare 2/4），确认"响应式条目必须配多种子设计才可测"这一核心发现。
- E1D 困难条目实验：phase-1 完成 6/6，按预注册规则选出条目 c1-shear-bed；phase-2 四臂 11-29 因配额 403 中途暂停（无数据丢失），11-30 恢复运行至今——reflection 臂 4/4 完成（1 次通过）、real 臂 4/4 完成（0 通过）、oracle 臂运行中，bare/placebo 排队。E1D 数字均未冻结。
- 过程修复：phase-2 提示词路径接线 bug（教学臂 2 次中止、零数据损失）；驱动器具备崩溃后续跑能力。
- 11-30 产出 3000-4500 字中文叙事报告（调研→选题→贡献→实验全链条，10 轮分视角自审、30+ 处修订）。

■ stat-paper — 用我们自己的 agent 评测数据写的统计方法学课程论文
- 11-28 单日完成：分析脚本 + SHA 校验数据快照 + RESULTS.md + 约 7960 字中文主稿；10 轮修订覆盖主张-证据精度、记号统一、引文风格，含 70 项数字审计；顺手修复 Fisher 精确检验支持域上界的实现错误（0/2 vs 2/2 角例 p=1/3）。
- 状态：已交付。

■ sp_rubric（PsyAct 论文）— 在投学术论文的导师修订轮
- Table 2 显著性标注落地：配对 bootstrap + Wilcoxon（p<0.001，Holm 校正），全表 11 处 dagger；无法做统计检验的差异诚实标注、不借用显著性口径。
- 导师修订意见 P0-P3 四阶段全部落实（5600538→056cab4）：术语记号统一、摘要/引言/贡献/相关工作重写、方法路线图+算例、实验重组+结果速览、图注与对冲词削减、局限与伦理拆分、typo 修复。
- Fig 3 图例按最新消融术语重生成；图源数据从 VSCode 本地历史找回并归档（与 Table 2 MacroCE 锚点逐位一致）。页数回到预算：正文第 8 页收尾，全文 12 页。
- 状态：本轮修订完成。

■ sse-homework — 软件工程课程问答作业
- 14 道题两层作答（AI 回答 + 人工调优），长题压进 700 字限；5 轮校对（事实引证、题意对齐、两层逻辑、语言标点、格式终检），其中第 3 轮纠正 4 处失实的调优指正。
- 状态：已交付。

■ mobile-medical — 移动医疗 intake 项目
- PR #27 推送（修复上游评审确认的 5 个缺陷）；完成邮电 PRD v0.2 差距分析（平台就绪度视角）；上游新鲜度例行检查为 no-op。
- 状态：PR 等上游评审。

■ trpg — AI 主持的文字 TRPG 网页游戏
- MVP 上线（部署在 ECS、基础认证之后）：AI GM 双调用骰子循环、信任/进度/怀疑状态、谎言账本、移动端点选卡 UI。
- 两天 13 次提交迭代：GM 静默与坏输出修复、每回合检查点 + 一键回退（rewind）、沉浸感增强（小说化叙事 + 打字机效果）；3 个 agent 试玩并回收第一轮修复。
- 状态：MVP 已上线。

■ frontier-course — LLM 销售对话评估的课程报告
- 完成 6918 字中文课程报告（23 篇参考文献全部对 arXiv API 核实）+ 评分规则离线评测管线 + 30 段模拟对话 + S0/S1/S2 真实 demo 数据。
- 10 轮分视角自审（引用、数字溯源、逻辑、原创性查重清零、格式、课程要求符合性）；第 10 轮直接重读课程 pptx，抓出前 9 轮漏掉的封面署名要求。
- 状态：已交付。

■ PiAgents — agent 基础设施与日常运维
- memory-distiller 修复链：pi 1.5.0 升级后 LLM 抽取路径全灭，根因两处（未绑定方法调用 + 默认模型解析失败），修复重绑全部调用点，LLM 超时 45s→300s，11-30 补齐第 4 个调用点。
- workbuddy 本地中继：字节级 diff 定位到网关不认新版 developer 消息角色（报错误导），转发时改写并修 content-length。
- pi-web-bridge 交付链在 Mac 重启后断线，完成复活：隧道改 LaunchAgent 常驻、服务端中继改 systemd 自启（根因：无进程管理器），链路验证打通。
- 账单对账 52 行核对、表格排序修复、报销条目删除。

进行中：E1D 实验（运行中，数字未冻结）｜Improver-Bench 论文（前期材料已备，正文未开写）｜mobile-medical PR #27（待上游评审）。
