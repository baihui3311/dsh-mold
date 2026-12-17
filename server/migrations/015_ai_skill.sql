-- 015_ai_skill.sql —— 个人版模具：Skill 技能驱动表与内置默认技能

CREATE TABLE IF NOT EXISTS T_MD_AiSkill (
  FID INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  trigger_keywords TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  prompt_template TEXT NOT NULL,
  use_kb INTEGER NOT NULL DEFAULT 1,
  use_memory INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_builtin INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  FCreateDate TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FModifyTime TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

INSERT INTO T_MD_AiSkill (name, trigger_keywords, description, prompt_template, use_kb, use_memory, enabled, is_builtin)
SELECT '模具选型与注塑工艺顾问', '选型,推荐,试模,注塑,工艺,参数,模温,保压,浇口,钢材', '根据产品材质与成型要求，结合知识库工艺规范与用户习惯记忆推荐模具结构及注塑工艺参数。',
'请严格按「模具选型与注塑工艺顾问」SOP 输出：
1. 明确推荐模具类型、模仁钢材/热处理、浇注与冷却系统要点；
2. 给出参考注塑/成型工艺参数（模温、料温、射压/保压、冷却时间）；
3. 核对当前本地模具台账中是否有可用/在库模具；
4. 标注引用的知识库文档与用户偏好记忆。', 1, 1, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM T_MD_AiSkill WHERE name = '模具选型与注塑工艺顾问');

INSERT INTO T_MD_AiSkill (name, trigger_keywords, description, prompt_template, use_kb, use_memory, enabled, is_builtin)
SELECT '异常修模与故障诊断', '修模,故障,披锋,毛刺,拉伤,顶白,粘模,烧焦,卡模,异常,报修,维修', '结合维修手册与修模经验，结构化排查模具成型缺陷与机械故障根因并给出整改措施。',
'请严格按「异常修模与故障诊断」SOP 输出：
1. 列出最可能的 3 个根因（按概率排序：分型面/排气、顶出/滑块机构、冷却/温度与工艺）；
2. 给出可落地的现场排查与修模步骤；
3. 如涉及具体模具编号，提示是否需要发起故障报修或停机检修。', 1, 1, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM T_MD_AiSkill WHERE name = '异常修模与故障诊断');

INSERT INTO T_MD_AiSkill (name, trigger_keywords, description, prompt_template, use_kb, use_memory, enabled, is_builtin)
SELECT '模具日常点检与保养顾问', '点检,保养,预警,到期,巡检,防锈,润滑,清洁', '基于本地模具台账实时统计与保养规范，识别保养到期风险模具并生成点检保养清单。',
'请严格按「模具日常点检与保养顾问」SOP 输出：
1. 汇总当前台账总数、状态分布与保养预警数量；
2. 逐条列出保养到期或临近保养周期的重点模具编号；
3. 结合知识库点检标准与用户规则给出优先保养项（清洁分型面、疏通水路、顶针/滑块润滑与防锈）。', 1, 1, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM T_MD_AiSkill WHERE name = '模具日常点检与保养顾问');

INSERT INTO T_MD_AiSkill (name, trigger_keywords, description, prompt_template, use_kb, use_memory, enabled, is_builtin)
SELECT '模具寿命与备件分析', '寿命,备件,报废,大修,打次,模次,健康度,费用,排行', '分析模具已用模次、剩余寿命与高频维修记录，辅助评估大修、备模与易损备件储备。',
'请严格按「模具寿命与备件分析」SOP 输出：
1. 汇总低寿命风险模具（剩余寿命 <20%）与高频维修模具排行；
2. 给出易损件（顶针、弹簧、密封圈、热流道配件等）备件核查建议；
3. 结合用户记忆规则提出大修或新开备模的优先排期建议。', 1, 1, 1, 1
WHERE NOT EXISTS (SELECT 1 FROM T_MD_AiSkill WHERE name = '模具寿命与备件分析');
