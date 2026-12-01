# PsychePass 写作逻辑拆解与 PsyAct 对照（2026-12-01）

来源：PsychePass（arXiv 2601.20330，NeurIPS 风格 preprint）vs PsyAct（sp_rubric 修订版，WWW'27 ACM 12pp）。引文均对照 PDF 核验；只谈写作逻辑。

## 1. PsychePass 写作骨架

**总手法：给缺陷命名，全文成为处方。** 病名 unanchored defect → 症状 process drift / standard drift → 处方 anchor the interaction/battle trajectory → 药名 PSYCHEPASS（含 anchor/trajectory/tournaments）。同一套术语在摘要、Intro、RW、§3 节名、Conclusion 五处复现，批评前人也用自造症状名（"prone to process and standard drift"）。

**摘要（8 句功能序列）**：①背景+挑战（评估因 unstructured/longitudinal 而难）→②立论句 "We argue that current evaluation paradigms suffer from an unanchored defect"（We argue 立论，非 However 抱怨）→③④两症状各带 where 定义从句→⑤药名句 "To address this, we introduce PSYCHEPASS …"→⑥⑦两组件各回应一个症状→⑧"Beyond ranking" 超基准价值（tournament→reward→RL）→⑨结果+与人一致。

**§1 Intro（5 段）**：¶1 希望+难点；¶2 识别 "a fundamental 'unanchored defect'"，两症状按"症状→机制→后果"展开（只测到 generic empathy / evaluation collapse）；¶3 "To overcome the unanchored defect, we introduce…"，两处方对两症状+RL 闭环+预告数字（κ>0.7、62:25）；¶4 贡献 3 条。Figure 1 是**诊断图**：把病画进首页图（Process Shift、Standard Shift 入图），先立病再卖药。

**§2 RW（4 段+表）**：¶1 领域扩张但 "rigorous evaluation … lags significantly behind"；¶2¶3 两类前人各以缺陷句收尾；¶4 "In contrast, PSYCHEPASS … to eliminate process and standard drift"。Table 1 三轴对比（Simulation Paradigm / Judgement Paradigm / Optimization Loop）——三轴恰是三个贡献，末行 Ours 全占。

**§3 方法**：开头 3 步 roadmap（Simulation→Judgment→Optimization，见 Figure 2）；§3.1/§3.2 先给可引用定义（"we define 'interaction trajectory' as …"）再分小节；小节首句问题化（To eliminate / To resolve…）；借用成熟方法论三件套：引用+为何适用+效率论证（Swiss：O(N²)→(N/2)log₂N，BT-Elo 配 Algorithm 1）；§3.3 先替审稿人说出 memorization 风险再给 held-out 解法。

**§4 实验**：Setup 按三步分段（与方法节同构）；Main Results 用粗体 claim 段（Landscape of LLM Competence 等 3 段）；4.5 大胜后紧跟诚实回退段（三维下降+解释）。

**§5 Analysis（3 小节）**：逐一验证方法节设计决策（Swiss≈round-robin 且省半；stage-slicing 把 56.8:37.5 修到 47.4:46.0；one-sided<10% 证维度独立）——每个方法选择都有对应证据小节。

**§6 Conclusion（1 段）**：重述病名（"addresses the fundamental unanchored defect"）→两 anchor→RL→愿景句（trustworthy and continuously evolving counseling systems）。

**Limitations（4 段带小标题）**每段=承认+原因+future work；**Ethics（2 段）**用 NOT 句式划边界（"LLMs Are NOT Therapists"）。附录 A–F+G AI 写作声明。

## 2. PsyAct 逐节对照

| 维度 | PsychePass | PsyAct 现状 | 判定 |
|---|---|---|---|
| 摘要功能序列 | 病名→症状→药名→组件→beyond→结果 | two gaps→Dial/Align→7/8+56.7→80.0→诚实句 | 基本对齐，缺总病名 |
| Intro 缺陷组织 | 单一总病名+两症状，We argue 立论 | 两平行 gap，无总病名 | 部分对齐 |
| 图 1 | 诊断图（画病） | 疗效对比图（画药） | 取向不同，不动 |
| 术语入节名/RW | trajectory 对=节名；三轴表 | Dial/Align 对；4 段+总结句 | 已对齐（RW 无表） |
| roadmap/定义/借力 | 3 步概览；名词定义；Swiss/Elo 三件套 | two-stage 概览；一次性定义；GRPO+直觉句 | 已对齐 |
| Setup/结果段式 | 按三步；粗体观察句 | 四段式；claim 段+at-a-glance 表 | 已对齐 |
| 超基准段 | "Beyond ranking"×3 处 | Align 是主线，无 beyond 框架 | 部分对齐 |
| 设计→证据映射 | 独立 §5 Analysis | 散在 §4.2/§4.3 | 功能在，结构散 |
| Limitations/Ethics | 小标题段+NOT 句式 | 四段小标题+边界句 | 已对齐 |
| Conclusion | 病名回收+愿景句 | 方法+数字+假设+future work | 部分对齐 |

## 3. 差距清单（按杠杆排序）

1. **总病名+回收（最高杠杆）**：给两 gap 提总名（如 expression-blind supervision），摘要改 "We argue that current patient simulators suffer from X, leading to two gaps…"（1 句），RW 末句与 Conclusion 首句各回收 1 次。动 §Abstract/§1/§2/§6，约 5–7 行。值得：**高**——boss 最核心手法、当前最明显缺口。
2. **Conclusion 愿景句**：补 1 句场景愿景（如 dependable standardized patients for counseling education at scale）。动 §6，1–2 行。值得：**高**，近零成本。
3. **RW 段末缺陷语言统一**：各段末句统一用缺陷语言点名前人（已部分做到）。动 §2，约 3 行。值得：中。
4. **"Beyond X" 超基准句**：PsyAct 的 Align 本是主线，强行加反而降格；最多 Intro key-idea 段补 1 句。动 §1，≤2 行。值得：低–中，可不做。
5. **设计→证据映射句**：§4.2 首句加一行 "This subsection validates the bank-maintenance design in §3.2"。值得：中（页数允许时）。
6. **Intro 预告数字**：已对齐，不动。

## 4. 不要改的东西

- **venue/格式**：NeurIPS 单栏 preprint vs ACM 双栏 WWW，版面密度与惯例不同，不照搬。
- **页数预算**：12pp 已满（main 止 p8）；新增以删等量文字为代价，RW 对比表无空间即放弃。
- **PsyAct 已更好/已对齐**：frozen-bank、w-o-checking 对照；dagger 诚实语义；Affect 诚实叙事贯穿摘要-结论；"a test for criteria, not a text to copy" 直觉句；术语统一——均不动。
- **科学内容**：本分析只关乎写作逻辑，不评价方法优劣。
