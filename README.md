# 财务报销 Agent

本地差旅报销系统。填报人上传票据、核对识别结果，补齐材料后把预审报告交给财务。财务可以同意或退回申请，每次提交的版本和处理理由都会保留。

仓库收录了预审、制度问答、审批和模型微调的代码。规则测试可以单独跑。完整工作台依赖 macOS、Apple Vision 和 MLX，仓库里没有模型权重、业务数据库和服务启动入口。

![差旅预审中的补件提示](https://raw.githubusercontent.com/zhaobowen071-eng/finance-reimbursement-agent/main/finance-reimbursement-agent/docs/waiting.png)

## 预审流程

[示例行程](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/examples/trip.js)有两笔费用，车票 320 元，住宿 450 元。第一次提交的材料里有审批单和两张票，缺了支付凭据。核对完其余项目后，系统只能调用 `request_materials`。补交凭据并确认后，才允许生成报告。

这里有个容易漏掉的情况。同一张 320 元的票分两次报销，哪怕每笔都没超过票面金额，两笔合起来也可能超额。[规则引擎](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/policy/rules.js)按票据汇总申请金额，统一用整数分比较。[回归测试](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/tests/core.test.js)里特意多报了 1 分钱，预期结果是 `SHARED_FACE_AMOUNT`。

<details>
<summary>补件后的预审报告与财务审批页</summary>

![住宿限额与条款依据](https://raw.githubusercontent.com/zhaobowen071-eng/finance-reimbursement-agent/main/finance-reimbursement-agent/docs/complete.png)

![财务核对费用并填写审批意见](https://raw.githubusercontent.com/zhaobowen071-eng/finance-reimbursement-agent/main/finance-reimbursement-agent/docs/finance.png)

</details>

### 模型与业务代码的分工

[LangGraph](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/runner.js) 在规划和执行两个节点之间循环。Qwen3 根据任务进度选择工具，[服务端](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/decision.js)校验工具名和参数，再执行识别、检索、查重或金额计算。模型没有审批权限。

每一步的结果和任务版本一起写入 [SQLite](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/store.js)。如果用户在推理期间取消了任务，写入前的状态检查会丢弃旧结果。[提交和审批接口](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/service.js)还会检查操作人、申请版本和提交记录，避免同一份申请被重复处理。

### 制度问答

[检索模块](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/knowledge/index.js)先按制度范围和日期筛选条款，结合 BGE 向量相似度和字词匹配排序。模型从候选条款中选一条作答。找不到直接依据时提示信息不足，摘要复核失败时返回条款原文。[问答代码](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/knowledge-chat.js)

下图采用[模拟公司制度第 43 条](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/knowledge/company/06_%E4%BD%8F%E5%AE%BF%E8%A1%A5%E5%8A%A9%E4%B8%8E%E5%A4%96%E5%B8%81.md)。它和预审示例中的高校差旅制度分开检索。所有截图均使用模拟数据，问答内容为预设示例。

![餐补扣减规则与引用条款](https://raw.githubusercontent.com/zhaobowen071-eng/finance-reimbursement-agent/main/finance-reimbursement-agent/docs/knowledge.png)

## 测试

使用 Node.js 24 或更高版本，从仓库根目录进入项目子目录后运行，无需安装依赖。

```sh
cd finance-reimbursement-agent
node --test tests/core.test.js
```

在同一目录下生成合成训练样本并检查数据划分，输出目录为 `agent/training/data-v2/`。

```sh
node agent/training/build-data.mjs
node agent/training/check-splits.mjs
```

## 工具选择实验

用 4 位量化的 Qwen3-4B 做了两组对照，保持提示词和测试样本不变。LoRA 训练集有 800 条合成样本，验证集和测试集各 100 条。

| 本地测试 | 基础模型 | LoRA v2 |
| --- | ---: | ---: |
| 单步工具选择正确数 | 99 / 100 | 100 / 100 |
| 单步推理耗时中位数 | 1.65 秒 | 1.70 秒 |
| 完整流程通过数 | 12 / 12 | 12 / 12 |
| 完整流程中的工具重试次数 | 1 | 2 |

基础模型选错的那一步，正是在缺件时提前调用了 `finish_report`。服务端会拦截这个动作。微调后单步多答对一题，完整流程通过数没有变化。

这组数据取自本地完整版的历史测试。12 个合成场景各有预期结果，包括等待补件、转人工复核和拦截超额。样本量很小，不能用它估算实际报销的准确率。

[训练配置](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/training/lora-v2.yaml) · [评测脚本](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/agent/training/evaluate.py) · [场景与结果](https://github.com/zhaobowen071-eng/finance-reimbursement-agent/blob/main/finance-reimbursement-agent/docs/evaluation.json)
