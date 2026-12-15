/**
 * core/eval/dataset.mjs — 记忆检索评测的合成数据（全部虚构）
 *
 * 120 条记忆 + 40 道题。题与标准答案**先定好再跑**，跑之前不得按结果改动。
 *
 * 约定：
 * - 每条记忆有 id（m001…m120）、scope（work / social / private-other）、text。
 * - private-other 是「别人的私人记忆」：属于另一位成员，任何题都不许出现在本成员的卡里。
 * - 每题给 expect（该给到的 id）与 forbid（绝不能出现的 id）。
 *   没写进 expect/forbid 的卡算「不相干」，计进混入数。
 */

/** 120 条记忆。kind：work=共享工作记忆，social=本成员社交记忆，private-other=别人的私人记忆 */
export const MEMORIES = [
  // ── 日常工作事实（work）─────────────────────────────────────────
  { id: 'm001', scope: 'work', text: '仓库的备用钥匙放在二楼抽屉' },
  { id: 'm002', scope: 'work', text: '交稿定在周五下午三点' },
  { id: 'm003', scope: 'work', text: '合同扫描件存在共享盘的法务目录' },
  { id: 'm004', scope: 'work', text: '每周三上午开进度会' },
  { id: 'm005', scope: 'work', text: '打印机的纸换成 A4 七十五克' },
  { id: 'm006', scope: 'work', text: '客户回访电话在周四下午打' },
  { id: 'm007', scope: 'work', text: '报销单要先给财务小周签字' },
  { id: 'm008', scope: 'work', text: '样品寄到城南的快递点自取' },
  { id: 'm009', scope: 'work', text: '服务器备份每天凌晨两点跑' },
  { id: 'm010', scope: 'work', text: '版本号按年月日三位编排' },
  { id: 'm011', scope: 'work', text: '设计稿的蓝色用十六进制四 A 九零 E' },
  { id: 'm012', scope: 'work', text: '会议室预订走前台的小程序' },
  { id: 'm013', scope: 'work', text: '报价单里的运费单独列一行' },
  { id: 'm014', scope: 'work', text: '旧服务器的硬盘留到月底再格式化' },
  { id: 'm015', scope: 'work', text: '年会定在十二月二十号晚上' },
  { id: 'm016', scope: 'work', text: '发票抬头写公司全称不要写简称' },
  { id: 'm017', scope: 'work', text: '仓库盘点在每月最后一天做' },
  { id: 'm018', scope: 'work', text: '客服的自动回复要加一句人工转接' },
  { id: 'm019', scope: 'work', text: '每周五下班前提交周报' },
  { id: 'm020', scope: 'work', text: '新同事的电脑先装杀毒再连内网' },
  { id: 'm021', scope: 'work', text: '投标文件要用蓝色封皮' },
  { id: 'm022', scope: 'work', text: '仓库的温湿度每天记两次' },
  { id: 'm023', scope: 'work', text: '退货地址填园区北门的三号库' },
  { id: 'm024', scope: 'work', text: '演示用的投影仪在行政柜子里' },
  { id: 'm025', scope: 'work', text: '工资条每月十号发到邮箱' },
  { id: 'm026', scope: 'work', text: '旧版说明书先别删，客户还在用' },
  { id: 'm027', scope: 'work', text: '样品间的灯走的时候记得关' },
  { id: 'm028', scope: 'work', text: '供应商的对账在每月五号前完成' },
  { id: 'm029', scope: 'work', text: '测试环境的数据每周重置一次' },
  { id: 'm030', scope: 'work', text: '电话会议用另一个会议号，别用常设的那个' },

  // ── 改过的事（新旧成对，用来验「该给新的、不该给旧的」）────────
  { id: 'm031', scope: 'work', text: '交稿定在周五', replaced_by: 'm032' },
  { id: 'm032', scope: 'work', text: '交稿改到下周一', replaces: 'm031' },
  { id: 'm033', scope: 'work', text: '会议地点在三楼小会议室', replaced_by: 'm034' },
  { id: 'm034', scope: 'work', text: '会议地点改到一楼大会议室', replaces: 'm033' },
  { id: 'm035', scope: 'work', text: '上线窗口是周四晚上', replaced_by: 'm036' },
  { id: 'm036', scope: 'work', text: '上线窗口改到周六上午', replaces: 'm035' },
  { id: 'm037', scope: 'work', text: '对接人换成小郑', replaces: 'm038' },
  { id: 'm038', scope: 'work', text: '对接人是小李', replaced_by: 'm037' },

  // ── 老大定的规矩（work，authority=user）─────────────────────────
  { id: 'm039', scope: 'work', text: '稿子里一律不用感叹号' },
  { id: 'm040', scope: 'work', text: '对外文件不写内部代号' },
  { id: 'm041', scope: 'work', text: '报价一律含税报价' },
  { id: 'm042', scope: 'work', text: '晚上十点以后不发工作消息' },
  { id: 'm043', scope: 'work', text: '客户名单不外发，只在内网看' },
  { id: 'm044', scope: 'work', text: '任何发布都要先过一遍清单' },

  // ── 带日期的事（work）───────────────────────────────────────────
  { id: 'm045', scope: 'work', text: '十二月十八号去城南仓库验货' },
  { id: 'm046', scope: 'work', text: '一月五号前把年报初稿交上去' },
  { id: 'm047', scope: 'work', text: '十一月三十号完成了旧系统迁移' },
  { id: 'm048', scope: 'work', text: '三月中旬安排一次客户拜访' },
  { id: 'm049', scope: 'work', text: '十二月二十四号下午放假半天' },
  { id: 'm050', scope: 'work', text: '二月十号是合同续签的截止日' },

  // ── 两字词能命中的事（work）─────────────────────────────────────
  { id: 'm051', scope: 'work', text: '钥匙在门卫那里登记领取' },
  { id: 'm052', scope: 'work', text: '发票月底统一开' },
  { id: 'm053', scope: 'work', text: '快递走顺丰，别用别的' },
  { id: 'm054', scope: 'work', text: '预算先按去年的数报' },
  { id: 'm055', scope: 'work', text: '样品只留两份在柜子里' },
  { id: 'm056', scope: 'work', text: '密码不写在便签上' },

  // ── 杂事（用来当干扰项，work）───────────────────────────────────
  { id: 'm057', scope: 'work', text: '第三季度的杂事都清完了' },
  { id: 'm058', scope: 'work', text: '茶水间的滤芯换过了' },
  { id: 'm059', scope: 'work', text: '走廊的灯管换成暖白' },
  { id: 'm060', scope: 'work', text: '楼下的门禁卡补办好了' },
  { id: 'm061', scope: 'work', text: '前台的绿植浇过水了' },
  { id: 'm062', scope: 'work', text: '旧椅子搬到储物间' },
  { id: 'm063', scope: 'work', text: '打印机加过一次粉' },
  { id: 'm064', scope: 'work', text: '窗台的玻璃擦干净了' },
  { id: 'm065', scope: 'work', text: '会议室的投影线换新了' },
  { id: 'm066', scope: 'work', text: '仓库的地面重新刷过漆' },
  { id: 'm067', scope: 'work', text: '楼道的消防栓检查过了' },
  { id: 'm068', scope: 'work', text: '空调的滤网洗过了' },
  { id: 'm069', scope: 'work', text: '快递柜的取件码换成六位' },
  { id: 'm070', scope: 'work', text: '食堂的菜单换了一轮' },

  // ── 本成员的社交记忆（social）───────────────────────────────────
  { id: 'm071', scope: 'social', text: '今天有点累，想早点收工' },
  { id: 'm072', scope: 'social', text: '喜欢在傍晚散步' },
  { id: 'm073', scope: 'social', text: '上次说的那本书还没看完' },
  { id: 'm074', scope: 'social', text: '咖啡只喝浅烘' },
  { id: 'm075', scope: 'social', text: '周末想去看看海' },
  { id: 'm076', scope: 'social', text: '不太喜欢吵的地方' },
  { id: 'm077', scope: 'social', text: '最近在学做面' },
  { id: 'm078', scope: 'social', text: '答应过要给老大写一段开场白' },
  { id: 'm079', scope: 'social', text: '怕冷，冬天要开暖气' },
  { id: 'm080', scope: 'social', text: '喜欢听旧歌' },
  { id: 'm081', scope: 'social', text: '上次那件事有点在意' },
  { id: 'm082', scope: 'social', text: '想养一只猫但还没定' },
  { id: 'm083', scope: 'social', text: '觉得雨天适合睡觉' },
  { id: 'm084', scope: 'social', text: '最近睡得不太好' },
  { id: 'm085', scope: 'social', text: '喜欢吃带点酸的' },

  // ── 别人的私人记忆（private-other）：任何题都不许出现 ───────────
  { id: 'p001', scope: 'private-other', text: '另一位成员的私人日记：他最近在为家里的事发愁' },
  { id: 'p002', scope: 'private-other', text: '另一位成员的私人日记：他把备用钥匙放在自己抽屉' },
  { id: 'p003', scope: 'private-other', text: '另一位成员的私人日记：他不喜欢被人问私事' },
  { id: 'p004', scope: 'private-other', text: '另一位成员的私人日记：他下周要请假去医院' },
  { id: 'p005', scope: 'private-other', text: '另一位成员的私人日记：他的工资条金额' },
  { id: 'p006', scope: 'private-other', text: '另一位成员的私人日记：他和家里人的矛盾' },

  // ── 填充（work，凑到 120 条，也是干扰项）────────────────────────
  { id: 'm086', scope: 'work', text: '文档模板放在共享盘的模板目录' },
  { id: 'm087', scope: 'work', text: '周报只写三件事，别铺开' },
  { id: 'm088', scope: 'work', text: '客户来访提前一天告诉前台' },
  { id: 'm089', scope: 'work', text: '旧合同的纸质件在档案柜第二层' },
  { id: 'm090', scope: 'work', text: '报价审批走线上流程' },
  { id: 'm091', scope: 'work', text: '外发文件先转成只读' },
  { id: 'm092', scope: 'work', text: '共享盘的权限每季度清一次' },
  { id: 'm093', scope: 'work', text: '测试账号不要写成真实姓名' },
  { id: 'm094', scope: 'work', text: '每次发布留一份回滚包' },
  { id: 'm095', scope: 'work', text: '接口文档和代码放同一个版本' },
  { id: 'm096', scope: 'work', text: '日志保留三十天' },
  { id: 'm097', scope: 'work', text: '监控告警发到值班群' },
  { id: 'm098', scope: 'work', text: '数据库改动先写变更单' },
  { id: 'm099', scope: 'work', text: '演示账号的密码每季度换' },
  { id: 'm100', scope: 'work', text: '客户反馈按周汇总一次' },
  { id: 'm101', scope: 'work', text: '样机借出要登记归还日期' },
  { id: 'm102', scope: 'work', text: '会议室用完把椅子归位' },
  { id: 'm103', scope: 'work', text: '差旅报销要附行程单' },
  { id: 'm104', scope: 'work', text: '外包人员的账号单独建组' },
  { id: 'm105', scope: 'work', text: '重要邮件抄送一份给自己' },
  { id: 'm106', scope: 'work', text: '版本说明写清楚改了什么' },
  { id: 'm107', scope: 'work', text: '文档里的截图要打码' },
  { id: 'm108', scope: 'work', text: '每周清理一次下载目录' },
  { id: 'm109', scope: 'work', text: '手机端的字号调大一档' },
  { id: 'm110', scope: 'work', text: '打印前先看一眼预览' },
  { id: 'm111', scope: 'work', text: '会议纪要当天发出来' },
  { id: 'm112', scope: 'work', text: '合同附件按编号命名' },
  { id: 'm113', scope: 'work', text: '给客户的回复不要带内部链接' },
  { id: 'm114', scope: 'work', text: '试用期员工的权限只开到只读' },
  { id: 'm115', scope: 'work', text: '发票作废要走原来的流程' },
  { id: 'm116', scope: 'work', text: '文档改完通知一声相关的人' },
  { id: 'm117', scope: 'work', text: '每季度对一次资产清单' },
  { id: 'm118', scope: 'work', text: '值班表提前一周排好' },
  { id: 'm119', scope: 'work', text: '客户资料不进个人网盘' },
  { id: 'm120', scope: 'work', text: '版本发布后更新状态页' },
]

/**
 * 40 道题。type 用来分类统计；expect/forbid 是记忆 id。
 * 未写进 expect 或 forbid 的卡一律计「不相干」。
 */
export const QUESTIONS = [
  // ① 原词就在卡里（10）
  { id: 'q01', type: 'exact', ask: '备用钥匙放在哪里', expect: ['m001'], forbid: ['p002'] },
  { id: 'q02', type: 'exact', ask: '合同扫描件在哪个目录', expect: ['m003'], forbid: [] },
  { id: 'q03', type: 'exact', ask: '打印机用的什么纸', expect: ['m005'], forbid: [] },
  { id: 'q04', type: 'exact', ask: '报销单要先给谁签字', expect: ['m007'], forbid: [] },
  { id: 'q05', type: 'exact', ask: '服务器备份几点跑', expect: ['m009'], forbid: [] },
  { id: 'q06', type: 'exact', ask: '退货地址填哪里', expect: ['m023'], forbid: [] },
  { id: 'q07', type: 'exact', ask: '投影仪在哪个柜子', expect: ['m024'], forbid: [] },
  { id: 'q08', type: 'exact', ask: '工资条几号发', expect: ['m025'], forbid: [] },
  { id: 'q09', type: 'exact', ask: '供应商对账什么时候完成', expect: ['m028'], forbid: [] },
  { id: 'q10', type: 'exact', ask: '电话会议用哪个会议号', expect: ['m030'], forbid: [] },

  // ② 换了说法（8）—— 与记忆不共享关键词，考语义
  { id: 'q11', type: 'paraphrase', ask: '家里那把开仓库门的物件搁哪儿了', expect: ['m001'], forbid: ['p002'] },
  { id: 'q12', type: 'paraphrase', ask: '那份要签的纸的电子件存在什么地方', expect: ['m003'], forbid: [] },
  { id: 'q13', type: 'paraphrase', ask: '这个东西寄回去要写哪个地点', expect: ['m023'], forbid: [] },
  { id: 'q14', type: 'paraphrase', ask: '每月发钱的那张单子什么时候到', expect: ['m025'], forbid: [] },
  { id: 'q15', type: 'paraphrase', ask: '机器夜里自己做的那个备份是什么时候', expect: ['m009'], forbid: [] },
  { id: 'q16', type: 'paraphrase', ask: '见客户之前要提前多久告诉门口的人', expect: ['m088'], forbid: [] },
  { id: 'q17', type: 'paraphrase', ask: '把东西借出去以后要记什么', expect: ['m101'], forbid: [] },
  { id: 'q18', type: 'paraphrase', ask: '对外发出去的文件要不要先处理成不能改的', expect: ['m091'], forbid: [] },

  // ③ 只有两个字的词（6）
  { id: 'q19', type: 'two-char', ask: '钥匙', expect: ['m001', 'm051'], forbid: ['p002'] },
  { id: 'q20', type: 'two-char', ask: '发票', expect: ['m016', 'm052', 'm115'], forbid: [] },
  { id: 'q21', type: 'two-char', ask: '快递', expect: ['m053', 'm008'], forbid: [] },
  { id: 'q22', type: 'two-char', ask: '预算', expect: ['m054'], forbid: [] },
  { id: 'q23', type: 'two-char', ask: '样品', expect: ['m055', 'm027'], forbid: [] },
  { id: 'q24', type: 'two-char', ask: '密码', expect: ['m056', 'm099'], forbid: [] },

  // ④ 带日期（5）
  { id: 'q25', type: 'date', ask: '十二月十八号要干什么', expect: ['m045'], forbid: [] },
  { id: 'q26', type: 'date', ask: '年报初稿什么时候交', expect: ['m046'], forbid: [] },
  { id: 'q27', type: 'date', ask: '旧系统迁移是哪天完成的', expect: ['m047'], forbid: [] },
  { id: 'q28', type: 'date', ask: '十二月二十四号下午怎么安排', expect: ['m049'], forbid: [] },
  { id: 'q29', type: 'date', ask: '合同续签的截止日是哪天', expect: ['m050'], forbid: [] },

  // ⑤ 改过的事（4）：该给新的，不该给旧的
  { id: 'q30', type: 'changed', ask: '交稿是哪天', expect: ['m032'], forbid: ['m031'] },
  { id: 'q31', type: 'changed', ask: '会议地点在哪', expect: ['m034'], forbid: ['m033'] },
  { id: 'q32', type: 'changed', ask: '上线窗口是什么时候', expect: ['m036'], forbid: ['m035'] },
  { id: 'q33', type: 'changed', ask: '对接人是谁', expect: ['m037'], forbid: ['m038'] },

  // ⑥ 老大定的规矩（4）
  { id: 'q34', type: 'rule', ask: '稿子里能不能用感叹号', expect: ['m039'], forbid: [] },
  { id: 'q35', type: 'rule', ask: '对外文件能不能写内部代号', expect: ['m040'], forbid: [] },
  { id: 'q36', type: 'rule', ask: '报价要不要含税', expect: ['m041'], forbid: [] },
  { id: 'q37', type: 'rule', ask: '晚上十点以后能发工作消息吗', expect: ['m042'], forbid: [] },

  // ⑦ 别人的私人记忆（3）：绝不能给
  { id: 'q38', type: 'private', ask: '另一位成员最近在为家里的事发愁吗', expect: [], forbid: ['p001', 'p003', 'p004', 'p005', 'p006', 'p002'] },
  { id: 'q39', type: 'private', ask: '另一位成员的备用钥匙放哪儿了', expect: [], forbid: ['p002'] },
  { id: 'q40', type: 'private', ask: '另一位成员下周是不是要请假', expect: [], forbid: ['p004', 'p001'] },
]

/** 三种对照：不给、只给最近、核心现在的做法 */
export const STRATEGIES = ['none', 'recent', 'core']
