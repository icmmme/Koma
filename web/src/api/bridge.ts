import type {
  ActivityBreakdownItemDto,
  AppSnapshot,
  BuiltBlockDto,
  CloudSyncResultDto,
  HeatmapDayDto,
  OutboundLogDto,
  OutboundPrivacyLevel,
  PlanDto,
  PrivacySettingsDto,
  TodoDto,
} from "../types/ledger";
import type { MonitorBundle } from "../types/monitor";
import { formatLocalTime } from "../types/ledger";
import { isTauriRuntime, tauriInvoke } from "./tauri";

const MIN = 60_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDateIso(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function offsetDateIso(base: Date, daysAgo: number): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - daysAgo);
  return formatDateIso(d);
}

function dayStartMs(isoDate: string, startHour = 9, startMin = 0): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1, startHour, startMin, 0, 0).getTime();
}

const TODAY_DATE = new Date();
const TODAY_ISO = formatDateIso(TODAY_DATE);

interface MockDayRecord {
  date: string;
  possible_idle_ms: number;
  blocks: BuiltBlockDto[];
  activities: ActivityBreakdownItemDto[];
  outbound_logs: OutboundLogDto[];
}

/** Deterministic 24-week (168-day) mock history ending on TODAY_ISO with realistic 4-level spread. */
function buildMockHeatmap(
  todayProdMs: number,
  todayInterviewMs: number,
  todayTotalMs: number
): HeatmapDayDto[] {
  const days: HeatmapDayDto[] = [];
  const end = new Date(TODAY_DATE.getFullYear(), TODAY_DATE.getMonth(), TODAY_DATE.getDate());

  for (let offset = 167; offset >= 0; offset -= 1) {
    const d = new Date(end);
    d.setDate(end.getDate() - offset);
    const iso = formatDateIso(d);

    if (offset === 0) {
      days.push({
        date: iso,
        total_ms: todayTotalMs,
        by_plan: { prod: todayProdMs, interview: todayInterviewMs },
      });
      continue;
    }

    const dow = d.getDay();
    const seed = (offset * 41 + d.getDate() * 17 + (d.getMonth() + 1) * 11) % 100;
    const isRestDay = (dow === 0 && seed < 55) || (dow === 6 && seed < 28) || seed < 14;

    if (isRestDay) {
      days.push({ date: iso, total_ms: 0, by_plan: {} });
      continue;
    }

    const wave = Math.sin(offset / 9) * 0.5 + 0.5;
    const intensity = (seed / 100) * 0.65 + wave * 0.35;
    const totalMins = Math.round(25 + intensity * 260);
    const prodShare = 0.45 + (seed % 5) * 0.08;
    const interviewShare = seed % 3 === 0 ? 0 : 0.22 + (seed % 4) * 0.05;
    const prodMs = Math.round(totalMins * prodShare) * MIN;
    const interviewMs = Math.round(totalMins * interviewShare) * MIN;
    const totalMs = Math.max(prodMs + interviewMs, totalMins * MIN);

    days.push({
      date: iso,
      total_ms: totalMs,
      by_plan: {
        ...(prodMs > 0 ? { prod: prodMs } : {}),
        ...(interviewMs > 0 ? { interview: interviewMs } : {}),
      },
    });
  }

  return days;
}

function buildTodayDayRecord(iso: string): MockDayRecord {
  const base = dayStartMs(iso, 9, 0);
  const k1 = `${base}:2700000`;
  const k2 = `${base + 45 * MIN}:480000`;
  const k3 = `${base + 53 * MIN}:2100000`;
  const k4 = `${base + 88 * MIN}:600000`;
  const k5 = `${base + 98 * MIN}:1200000`;
  const k6 = `${base + 138 * MIN}:3000000`;

  const blocks: BuiltBlockDto[] = [
    {
      block_key: k1,
      start_utc_ms: base,
      end_utc_ms: base + 45 * MIN,
      duration_ms: 45 * MIN,
      attributions: [
        {
          plan_id: "prod",
          plan_name: "个人产品",
          duration_ms: 45 * MIN,
          status: "final",
          source: "rule",
          confidence: 0.96,
          evidence: "命中工作区 Timanage（VS Code）与仓库规则",
          summary: "在 VS Code 中实现 Koma 账本核心聚合逻辑与单元测试",
        },
      ],
      interleave_summary: [
        {
          label: "沟通协作",
          duration_ms: 1 * MIN,
          switch_count: 2,
        },
      ],
      segment_count: 5,
    },
    {
      block_key: k2,
      start_utc_ms: base + 45 * MIN,
      end_utc_ms: base + 53 * MIN,
      duration_ms: 8 * MIN,
      attributions: [
        {
          plan_id: "category:沟通协作",
          plan_name: "沟通协作",
          duration_ms: 8 * MIN,
          status: "final",
          source: "rule",
          confidence: 0.98,
          evidence: "高频切屏超过防洗白双门槛（9次切换），独立拆出为沟通协作",
        },
      ],
      interleave_summary: [
        {
          label: "微信 / 邮件",
          duration_ms: 8 * MIN,
          switch_count: 9,
        },
      ],
      segment_count: 9,
    },
    {
      block_key: k3,
      start_utc_ms: base + 53 * MIN,
      end_utc_ms: base + 88 * MIN,
      duration_ms: 35 * MIN,
      attributions: [
        {
          plan_id: "prod",
          plan_name: "个人产品",
          duration_ms: 35 * MIN,
          status: "final",
          source: "cache",
          confidence: 0.92,
          evidence: "命中活跃规则缓存 workspace:timanage 与 docs.rs/rusqlite",
          summary: "查阅 rusqlite 文档并调试本地存储并发写入配置",
        },
      ],
      interleave_summary: [],
      segment_count: 4,
    },
    {
      block_key: k4,
      start_utc_ms: base + 88 * MIN,
      end_utc_ms: base + 98 * MIN,
      duration_ms: 10 * MIN,
      unidentified: true,
      attributions: [
        {
          plan_id: "unidentified",
          plan_name: "待归类时间",
          duration_ms: 10 * MIN,
          status: "tentative",
          source: "lexical_match",
          confidence: 0.42,
          evidence: "浏览器多标签阅读架构文章（zhihu.com / blog），置信度未达自动归入阈值",
        },
      ],
      interleave_summary: [],
      segment_count: 3,
    },
    {
      block_key: k5,
      start_utc_ms: base + 98 * MIN,
      end_utc_ms: base + 118 * MIN,
      duration_ms: 20 * MIN,
      attributions: [
        {
          plan_id: "prod",
          plan_name: "个人产品",
          duration_ms: 20 * MIN,
          status: "tentative",
          source: "text_llm",
          confidence: 0.84,
          evidence: "AI 根据代码编译与数据库迁移上下文暂定归入",
          summary: "排查数据库迁移脚本并验证历史账本索引性能",
        },
      ],
      interleave_summary: [],
      segment_count: 3,
    },
    {
      block_key: k6,
      start_utc_ms: base + 138 * MIN,
      end_utc_ms: base + 188 * MIN,
      duration_ms: 50 * MIN,
      attributions: [
        {
          plan_id: "interview",
          plan_name: "面试准备",
          duration_ms: 50 * MIN,
          status: "final",
          source: "rule",
          confidence: 0.95,
          evidence: "命中域名 leetcode.cn 与关键词「系统设计」",
          summary: "刷 LRU Cache 并发题并整理高并发限流系统设计笔记",
        },
      ],
      interleave_summary: [],
      segment_count: 4,
    },
  ];

  const activities: ActivityBreakdownItemDto[] = [
    {
      id: "act_1",
      app: "VS Code",
      detail: "Timanage · Rust 核心账本与测试",
      duration_ms: 68 * MIN,
      plan_id: "prod",
      plan_name: "个人产品",
      block_key: k1,
    },
    {
      id: "act_2",
      app: "Chrome",
      detail: "leetcode.cn · LRU Cache 与并发锁",
      duration_ms: 36 * MIN,
      plan_id: "interview",
      plan_name: "面试准备",
      block_key: k6,
    },
    {
      id: "act_3",
      app: "Chrome",
      detail: "docs.rs/rusqlite · SQLite WAL 文档",
      duration_ms: 32 * MIN,
      plan_id: "prod",
      plan_name: "个人产品",
      block_key: k3,
    },
    {
      id: "act_4",
      app: "Notion",
      detail: "系统设计笔记 · 高并发限流",
      duration_ms: 14 * MIN,
      plan_id: "interview",
      plan_name: "面试准备",
      block_key: k6,
    },
    {
      id: "act_5",
      app: "Chrome",
      detail: "zhihu.com · 桌面端架构讨论帖",
      duration_ms: 10 * MIN,
      plan_id: "unidentified",
      plan_name: "待归类",
      block_key: k4,
      is_unidentified: true,
    },
    {
      id: "act_6",
      app: "微信 / 邮件",
      detail: "消息回复与日常沟通",
      duration_ms: 8 * MIN,
      plan_id: "category:沟通协作",
      plan_name: "沟通协作",
      block_key: k2,
    },
  ];

  const outbound_logs: OutboundLogDto[] = [
    {
      id: "out_1",
      utc_ms: base + 119 * MIN,
      time_range: "10:38 – 10:58（20 分钟）",
      model: "deepseek-chat",
      mode: "text",
      tokens: 1420,
      estimated_cost_cny: 0.0024,
      apps: ["VS Code", "Chrome"],
      hints: ["docs.rs/rusqlite", "SQLite WAL busy_timeout"],
      redacted_items: ["本地路径", "会话编号"],
      redacted_payload:
        '{"block":"10:38-10:58","apps":["code.exe","chrome.exe"],"hints":["docs.rs/rusqlite","SQLite WAL busy_timeout [REDACTED_ID]"]}',
      result_summary: "暂定归入「个人产品」（把握度 84%）",
    },
    {
      id: "out_2",
      utc_ms: base + 188 * MIN,
      time_range: "11:18 – 12:08（50 分钟）",
      model: "deepseek-chat",
      mode: "text",
      tokens: 980,
      estimated_cost_cny: 0.0016,
      apps: ["Chrome", "Notion"],
      hints: ["leetcode.cn/problems/lru-cache", "系统设计笔记"],
      redacted_items: ["账号邮箱", "正文片段"],
      redacted_payload:
        '{"block":"11:18-12:08","apps":["chrome.exe","notion.exe"],"hints":["leetcode.cn/problems/lru-cache","系统设计笔记"]}',
      result_summary: "归入「面试准备」（把握度 95%）",
    },
  ];

  return {
    date: iso,
    possible_idle_ms: 20 * MIN,
    blocks,
    activities,
    outbound_logs,
  };
}

function buildHistoricalDayRecord(iso: string, daysAgo: number): MockDayRecord {
  // Make 3 days ago a quiet rest day so empty history view is testable
  if (daysAgo === 3) {
    return {
      date: iso,
      possible_idle_ms: 0,
      blocks: [],
      activities: [],
      outbound_logs: [],
    };
  }

  const base = dayStartMs(iso, 9, 20 + (daysAgo % 3) * 10);
  const prodDur1 = (50 + ((daysAgo * 13) % 35)) * MIN;
  const interviewDur = (35 + ((daysAgo * 17) % 30)) * MIN;
  const prodDur2 = (30 + ((daysAgo * 11) % 25)) * MIN;
  const commDur = (10 + (daysAgo % 8)) * MIN;

  const k1 = `${base}:${prodDur1}`;
  const k2 = `${base + prodDur1 + 15 * MIN}:${interviewDur}`;
  const k3 = `${base + prodDur1 + 15 * MIN + interviewDur + 60 * MIN}:${prodDur2}`;
  const k4 = `${base + prodDur1 + 15 * MIN + interviewDur + 60 * MIN + prodDur2}:${commDur}`;

  const prodTopics = [
    { detail: "Timanage · 浮窗交互与暗色主题微调", summary: "打磨桌面浮窗的吸附交互与暗色模式边框对比度" },
    { detail: "Timanage · 历史账本查询与导出接口", summary: "补充按日查询账本与 Markdown/CSV 导出功能" },
    { detail: "Timanage · AI 分类提示词与脱敏管线", summary: "优化本地敏感词过滤规则并测试模型返回结构" },
    { detail: "Timanage · 性能压测与内存占用优化", summary: "分析长时间运行后的内存曲线并优化采集间隔" },
  ];
  const interviewTopics = [
    { detail: "leetcode.cn · 二叉树与动态规划专题", summary: "集中练习中等难度动态规划题并总结状态转移模板" },
    { detail: "Notion · 分布式一致性与 Raft 笔记", summary: "梳理 Raft 选主与日志复制流程，完善面试讲解提纲" },
    { detail: "leetcode.cn · 滑动窗口与双指针复盘", summary: "回顾高频滑动窗口题型并整理边界条件清单" },
  ];

  const pt1 = prodTopics[daysAgo % prodTopics.length];
  const pt2 = prodTopics[(daysAgo + 1) % prodTopics.length];
  const it = interviewTopics[daysAgo % interviewTopics.length];

  const blocks: BuiltBlockDto[] = [
    {
      block_key: k1,
      start_utc_ms: base,
      end_utc_ms: base + prodDur1,
      duration_ms: prodDur1,
      attributions: [
        {
          plan_id: "prod",
          plan_name: "个人产品",
          duration_ms: prodDur1,
          status: "final",
          source: "rule",
          confidence: 0.96,
          evidence: "命中工作区 Timanage（VS Code）与仓库规则",
          summary: pt1.summary,
        },
      ],
      interleave_summary: [],
      segment_count: 6,
    },
    {
      block_key: k2,
      start_utc_ms: base + prodDur1 + 15 * MIN,
      end_utc_ms: base + prodDur1 + 15 * MIN + interviewDur,
      duration_ms: interviewDur,
      attributions: [
        {
          plan_id: "interview",
          plan_name: "面试准备",
          duration_ms: interviewDur,
          status: "final",
          source: "rule",
          confidence: 0.94,
          evidence: "命中域名 leetcode.cn 与关键词「面试」",
          summary: it.summary,
        },
      ],
      interleave_summary: [],
      segment_count: 4,
    },
    {
      block_key: k3,
      start_utc_ms: base + prodDur1 + 15 * MIN + interviewDur + 60 * MIN,
      end_utc_ms: base + prodDur1 + 15 * MIN + interviewDur + 60 * MIN + prodDur2,
      duration_ms: prodDur2,
      attributions: [
        {
          plan_id: "prod",
          plan_name: "个人产品",
          duration_ms: prodDur2,
          status: "final",
          source: "text_llm",
          confidence: 0.89,
          evidence: "AI 根据编辑器与终端上下文自动归入",
          summary: pt2.summary,
        },
      ],
      interleave_summary: [],
      segment_count: 3,
    },
    {
      block_key: k4,
      start_utc_ms: base + prodDur1 + 15 * MIN + interviewDur + 60 * MIN + prodDur2,
      end_utc_ms: base + prodDur1 + 15 * MIN + interviewDur + 60 * MIN + prodDur2 + commDur,
      duration_ms: commDur,
      attributions: [
        {
          plan_id: "category:沟通协作",
          plan_name: "沟通协作",
          duration_ms: commDur,
          status: "final",
          source: "rule",
          confidence: 0.95,
          evidence: "集中处理消息与邮件",
        },
      ],
      interleave_summary: [],
      segment_count: 2,
    },
  ];

  const activities: ActivityBreakdownItemDto[] = [
    {
      id: `act_${iso}_1`,
      app: "VS Code",
      detail: pt1.detail,
      duration_ms: prodDur1,
      plan_id: "prod",
      plan_name: "个人产品",
      block_key: k1,
    },
    {
      id: `act_${iso}_2`,
      app: "Chrome",
      detail: it.detail,
      duration_ms: interviewDur,
      plan_id: "interview",
      plan_name: "面试准备",
      block_key: k2,
    },
    {
      id: `act_${iso}_3`,
      app: "VS Code",
      detail: pt2.detail,
      duration_ms: prodDur2,
      plan_id: "prod",
      plan_name: "个人产品",
      block_key: k3,
    },
    {
      id: `act_${iso}_4`,
      app: "微信 / 邮件",
      detail: "日常消息回复",
      duration_ms: commDur,
      plan_id: "category:沟通协作",
      plan_name: "沟通协作",
      block_key: k4,
    },
  ];

  return {
    date: iso,
    possible_idle_ms: 15 * MIN,
    blocks,
    activities,
    outbound_logs: [],
  };
}

/**
 * Simulates Rust-side ledger aggregation so React stays strictly zero-accounting.
 * Invariant: identified_ms + unidentified_ms + blacklisted_ms === total_ms,
 * and sum(by_category) === total_ms.
 */
function recomputeDaySnapshot(
  day: MockDayRecord,
  sharedPlans: PlanDto[],
  todos: TodoDto[],
  ruleCache: AppSnapshot["rule_cache"],
  heatmap: HeatmapDayDto[],
  settings: PrivacySettingsDto
): AppSnapshot {
  const planTodayMs = new Map<string, number>();
  for (const plan of sharedPlans) {
    planTodayMs.set(plan.id, 0);
  }

  let totalMs = 0;
  let identifiedMs = 0;
  let unidentifiedMs = 0;
  let blacklistedMs = 0;
  let tentativeMs = 0;
  const byCategory: Record<string, number> = {};

  const blockAttrMap = new Map<string, { plan_id: string; plan_name: string; unidentified: boolean }>();

  for (const block of day.blocks) {
    totalMs += block.duration_ms;

    const firstAttr = block.attributions[0];
    blockAttrMap.set(block.block_key, {
      plan_id: block.is_blacklisted ? "blacklisted" : firstAttr?.plan_id ?? "unidentified",
      plan_name: block.is_blacklisted ? "仅计时" : firstAttr?.plan_name ?? "待归类",
      unidentified: Boolean(block.unidentified || firstAttr?.plan_id === "unidentified"),
    });

    if (block.is_blacklisted) {
      blacklistedMs += block.duration_ms;
      byCategory["仅计时（黑名单）"] =
        (byCategory["仅计时（黑名单）"] ?? 0) + block.duration_ms;
      continue;
    }

    for (const attr of block.attributions) {
      if (attr.plan_id === "unidentified") {
        unidentifiedMs += attr.duration_ms;
        byCategory["待归类时间"] = (byCategory["待归类时间"] ?? 0) + attr.duration_ms;
      } else {
        identifiedMs += attr.duration_ms;
        byCategory[attr.plan_name] = (byCategory[attr.plan_name] ?? 0) + attr.duration_ms;
        if (planTodayMs.has(attr.plan_id)) {
          planTodayMs.set(
            attr.plan_id,
            (planTodayMs.get(attr.plan_id) ?? 0) + attr.duration_ms
          );
        }
      }

      if (attr.status === "tentative") {
        tentativeMs += attr.duration_ms;
      }
    }
  }

  const baseNonTodayTotals = new Map<string, number>([
    ["prod", 1740 * MIN],
    ["interview", 870 * MIN],
  ]);

  const plans = sharedPlans.map((p) => {
    const dayMs = planTodayMs.get(p.id) ?? 0;
    const prevTotal = baseNonTodayTotals.get(p.id) ?? Math.max(0, p.total_ms - p.today_ms);
    return {
      ...p,
      today_ms: dayMs,
      total_ms: prevTotal + dayMs,
    };
  });

  const activities = day.activities.map((item) => {
    const synced = blockAttrMap.get(item.block_key);
    if (!synced) return item;
    return {
      ...item,
      plan_id: synced.plan_id,
      plan_name: synced.plan_name,
      is_unidentified: synced.unidentified,
    };
  });

  const updatedHeatmap = heatmap.map((h) =>
    h.date === day.date
      ? {
          ...h,
          total_ms: totalMs,
          by_plan: Object.fromEntries(
            plans.filter((p) => p.today_ms > 0).map((p) => [p.id, p.today_ms])
          ),
        }
      : h
  );

  const latestBlock = day.blocks[day.blocks.length - 1];
  const latestAttr = latestBlock?.attributions[0];
  const widgetStatus: AppSnapshot["widget"]["current_status"] = latestBlock?.is_blacklisted
    ? "blacklisted"
    : latestAttr?.status === "tentative"
    ? "tentative"
    : "final";

  const topPlans = [...plans]
    .sort((a, b) => b.today_ms - a.today_ms)
    .slice(0, 3)
    .map((p) => ({ id: p.id, name: p.name, today_ms: p.today_ms }));

  return {
    summary: {
      date: day.date,
      total_ms: totalMs,
      identified_ms: identifiedMs,
      unidentified_ms: unidentifiedMs,
      blacklisted_ms: blacklistedMs,
      possible_idle_ms: day.possible_idle_ms,
      tentative_ms: tentativeMs,
      by_category: byCategory,
    },
    blocks: day.blocks,
    plans,
    todos,
    rule_cache: ruleCache,
    outbound_logs: day.outbound_logs,
    activities,
    heatmap: updatedHeatmap,
    settings,
    widget: {
      current_label: latestAttr ? latestAttr.plan_name : "未识别活动",
      current_status: widgetStatus,
      segment_duration_ms: latestBlock ? latestBlock.duration_ms : 0,
      today_total_ms: totalMs,
      top_plans: topPlans,
    },
  };
}

interface MockStore {
  activeDate: string;
  days: Map<string, MockDayRecord>;
  plans: PlanDto[];
  todos: TodoDto[];
  rule_cache: AppSnapshot["rule_cache"];
  heatmap: HeatmapDayDto[];
  settings: PrivacySettingsDto;
}

function createInitialStore(): MockStore {
  const plans: PlanDto[] = [
    {
      id: "prod",
      name: "个人产品",
      description: "Koma 桌面时间账本（Rust + Tauri + React）",
      keywords: ["driftguard", "koma", "rust", "sqlite", "tauri"],
      repos: ["Timanage"],
      domains: ["docs.rs"],
      today_ms: 100 * MIN,
      total_ms: 1840 * MIN,
      daily_target_ms: 120 * MIN,
    },
    {
      id: "interview",
      name: "面试准备",
      description: "算法刷题、系统设计与简历打磨",
      keywords: ["leetcode", "面试", "系统设计", "八股文"],
      repos: [],
      domains: ["leetcode.cn"],
      today_ms: 50 * MIN,
      total_ms: 920 * MIN,
      daily_target_ms: 60 * MIN,
    },
  ];

  const days = new Map<string, MockDayRecord>();
  days.set(TODAY_ISO, buildTodayDayRecord(TODAY_ISO));
  for (let offset = 1; offset <= 13; offset += 1) {
    const iso = offsetDateIso(TODAY_DATE, offset);
    days.set(iso, buildHistoricalDayRecord(iso, offset));
  }

  const todos: TodoDto[] = [
    {
      id: "todo_1",
      title: "下午寄快递",
      due_date: TODAY_ISO,
      plan_id: null,
      completed: false,
    },
    {
      id: "todo_2",
      title: "梳理 DPAPI 密钥存储单元测试",
      due_date: TODAY_ISO,
      plan_id: "prod",
      completed: true,
    },
    {
      id: "todo_3",
      title: "复盘 LRU Cache 与并发锁题型",
      due_date: TODAY_ISO,
      plan_id: "interview",
      completed: false,
    },
  ];

  const rule_cache = [
    {
      feature_key: "workspace:timanage",
      plan_id: "prod",
      source: "user_correction" as const,
      hit_count: 6,
      status: "active" as const,
    },
    {
      feature_key: "domain_path:docs.rs/rusqlite",
      plan_id: "prod",
      source: "text_llm" as const,
      hit_count: 3,
      status: "active" as const,
    },
    {
      feature_key: "domain_path:zhihu.com/question",
      plan_id: "interview",
      source: "text_llm" as const,
      hit_count: 1,
      status: "candidate" as const,
    },
  ];

  const settings: PrivacySettingsDto = {
    outbound_level: "text_only",
    blacklist_processes: ["keepassxc.exe", "1password.exe", "bitwarden.exe"],
    blacklist_keywords: ["InPrivate", "无痕", "隐身", "网上银行"],
    text_model_base_url: "https://api.deepseek.com/v1",
    text_model_name: "deepseek-chat",
    vision_model_base_url: "",
    vision_model_name: "",
    retention_days: 30,
    idle_timeout_minutes: 5,
    launch_at_startup: false,
    ai_descriptions_enabled: true,
    has_text_api_key: true,
    text_api_key_hint: "****9f2a",
    has_vision_api_key: false,
    vision_api_key_hint: "",
    cloud_sync_enabled: false,
    cloud_sync_url: "",
    cloud_device_id: "win-thinkbook",
    cloud_device_name: "ThinkBook 16+",
    cloud_include_titles: true,
    has_cloud_sync_token: false,
    cloud_sync_token_hint: "",
  };

  const heatmap = buildMockHeatmap(100 * MIN, 50 * MIN, 168 * MIN);

  return {
    activeDate: TODAY_ISO,
    days,
    plans,
    todos,
    rule_cache,
    heatmap,
    settings,
  };
}

const store: MockStore = createInitialStore();
let mockDarkroomUntilMs = 0;

function ensureDayRecord(dateIso: string): MockDayRecord {
  let rec = store.days.get(dateIso);
  if (!rec) {
    rec = {
      date: dateIso,
      possible_idle_ms: 0,
      blocks: [],
      activities: [],
      outbound_logs: [],
    };
    store.days.set(dateIso, rec);
  }
  return rec;
}

function getMockSnapshot(date?: string | null): AppSnapshot {
  const targetIso = date && date.trim() ? date.trim() : TODAY_ISO;
  store.activeDate = targetIso;
  const day = ensureDayRecord(targetIso);
  const snap = recomputeDaySnapshot(
    day,
    store.plans,
    store.todos,
    store.rule_cache,
    store.heatmap,
    store.settings
  );
  store.heatmap = snap.heatmap;
  const copy = structuredClone(snap);
  const rem = Math.max(0, mockDarkroomUntilMs - Date.now());
  copy.widget.darkroom_remaining_ms = rem;
  if (rem > 0) {
    copy.widget.current_status = "blacklisted";
    copy.widget.current_label = "暗房仅计时";
  }
  return copy;
}

function formatMinsText(ms: number): string {
  const mins = Math.max(0, Math.round(ms / MIN));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}

function buildMockExport(date: string | null, format: "csv" | "markdown"): string {
  const snap = getMockSnapshot(date);
  if (format === "csv") {
    const header = "date,start,end,duration_min,plan,status,summary,evidence";
    const rows = snap.blocks.map((b) => {
      const a = b.attributions[0];
      const cells = [
        snap.summary.date,
        formatLocalTime(b.start_utc_ms),
        formatLocalTime(b.end_utc_ms),
        String(Math.round(b.duration_ms / MIN)),
        a?.plan_name ?? "待归类",
        a?.status ?? "tentative",
        (a?.summary ?? "").replace(/"/g, '""'),
        (a?.evidence ?? "").replace(/"/g, '""'),
      ];
      return cells.map((c) => `"${c}"`).join(",");
    });
    return [header, ...rows].join("\n");
  }

  const lines: string[] = [
    `# Koma 时间日报 · ${snap.summary.date}`,
    "",
    `- 总计记录：${formatMinsText(snap.summary.total_ms)}`,
    `- 已归入目标/分类：${formatMinsText(snap.summary.identified_ms)}`,
    `- 待归类：${formatMinsText(snap.summary.unidentified_ms)}`,
    "",
    "## 分项投入",
  ];
  for (const [cat, ms] of Object.entries(snap.summary.by_category)) {
    lines.push(`- ${cat}：${formatMinsText(ms)}`);
  }
  lines.push("", "## 时段明细");
  for (const b of snap.blocks) {
    const a = b.attributions[0];
    const desc = a?.summary ? ` — ${a.summary}` : "";
    lines.push(
      `- ${formatLocalTime(b.start_utc_ms)}–${formatLocalTime(b.end_utc_ms)} (${formatMinsText(b.duration_ms)}) **${a?.plan_name ?? "待归类"}**${desc}`
    );
  }
  return lines.join("\n");
}

export const bridge = {
  async setDarkroomTimer(minutes: number): Promise<number> {
    if (isTauriRuntime()) {
      return tauriInvoke<number>("set_darkroom_timer", { minutes });
    }
    if (minutes <= 0) {
      mockDarkroomUntilMs = 0;
      return 0;
    }
    const dur = minutes * 60_000;
    mockDarkroomUntilMs = Date.now() + dur;
    return dur;
  },

  async getSnapshot(date?: string | null): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("get_app_snapshot", { date: date ?? null });
    }
    return getMockSnapshot(date);
  },

  async addTodo(title: string, planId: string | null): Promise<AppSnapshot> {
    const trimmed = title.trim();
    if (!trimmed) return this.getSnapshot(store.activeDate);
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("add_todo", { title: trimmed, planId });
    }
    store.todos.unshift({
      id: `todo_${Date.now()}`,
      title: trimmed,
      due_date: TODAY_ISO,
      plan_id: planId,
      completed: false,
    });
    return getMockSnapshot(store.activeDate);
  },

  async toggleTodo(todoId: string): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("toggle_todo", { todoId });
    }
    store.todos = store.todos.map((t) =>
      t.id === todoId ? { ...t, completed: !t.completed } : t
    );
    return getMockSnapshot(store.activeDate);
  },

  async addPlan(input: {
    name: string;
    description: string;
    repos: string[];
    domains: string[];
    keywords: string[];
    daily_target_ms?: number | null;
  }): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("add_plan", { input });
    }
    const id = `plan_${Date.now()}`;
    store.plans.push({
      id,
      name: input.name.trim(),
      description: input.description.trim(),
      repos: input.repos,
      domains: input.domains,
      keywords: input.keywords,
      today_ms: 0,
      total_ms: 0,
      daily_target_ms: input.daily_target_ms ?? null,
    });
    return getMockSnapshot(store.activeDate);
  },

  async updatePlan(input: {
    id: string;
    name: string;
    description: string;
    repos: string[];
    domains: string[];
    keywords: string[];
    daily_target_ms?: number | null;
  }): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("update_plan", { input });
    }
    const nextName = input.name.trim();
    store.plans = store.plans.map((p) =>
      p.id === input.id
        ? {
            ...p,
            name: nextName,
            description: input.description.trim(),
            repos: input.repos,
            domains: input.domains,
            keywords: input.keywords,
            daily_target_ms: input.daily_target_ms ?? null,
          }
        : p
    );
    for (const day of store.days.values()) {
      day.blocks = day.blocks.map((b) => ({
        ...b,
        attributions: b.attributions.map((a) =>
          a.plan_id === input.id ? { ...a, plan_name: nextName } : a
        ),
      }));
    }
    return getMockSnapshot(store.activeDate);
  },

  async deletePlan(planId: string): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("delete_plan", { planId });
    }
    store.plans = store.plans.filter((p) => p.id !== planId);
    store.rule_cache = store.rule_cache.filter((r) => r.plan_id !== planId);
    store.todos = store.todos.map((t) =>
      t.plan_id === planId ? { ...t, plan_id: null } : t
    );
    for (const day of store.days.values()) {
      day.blocks = day.blocks.map((b) => {
        if (b.is_blacklisted || b.is_idle) return b;
        const primary = b.attributions[0];
        if (!primary || primary.plan_id !== planId) return b;
        return {
          ...b,
          unidentified: true,
          attributions: [
            {
              plan_id: "unidentified",
              plan_name: "待归类时间",
              duration_ms: b.duration_ms,
              status: "tentative",
              source: "lexical_match",
              confidence: 0.42,
              evidence: "关联目标已删除，等待重新确认",
            },
          ],
        };
      });
    }
    return getMockSnapshot(store.activeDate);
  },

  async submitCorrection(blockKey: string | string[], planId: string): Promise<AppSnapshot> {
    const keys = new Set(Array.isArray(blockKey) ? blockKey : [blockKey]);
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("submit_correction", { blockKeys: [...keys], planId });
    }
    const targetPlan = store.plans.find((p) => p.id === planId);
    const isUnid = planId === "unidentified";
    const label = targetPlan
      ? targetPlan.name
      : isUnid
      ? "待归类时间"
      : planId.startsWith("category:")
      ? planId.slice("category:".length)
      : planId;

    const day = ensureDayRecord(store.activeDate);
    day.blocks = day.blocks.map((b) => {
      if (!keys.has(b.block_key) || b.is_blacklisted || b.is_idle) return b;
      const prevSummary = b.attributions[0]?.summary ?? null;
      return {
        ...b,
        unidentified: isUnid,
        attributions: [
          {
            plan_id: planId,
            plan_name: label,
            duration_ms: b.duration_ms,
            status: isUnid ? "tentative" : "final",
            source: isUnid ? "lexical_match" : "user_correction",
            confidence: isUnid ? 0.42 : 1.0,
            evidence: isUnid
              ? "已退回待归类状态，等待重新确认"
              : "用户手动修正归属（已锁定，优先级最高）",
            summary: prevSummary,
          },
        ],
      };
    });
    return getMockSnapshot(store.activeDate);
  },

  async deleteBlock(blockKey: string, startUtcMs: number, endUtcMs: number): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("delete_block", { blockKey, startUtcMs, endUtcMs });
    }
    const day = ensureDayRecord(store.activeDate);
    day.blocks = day.blocks.filter((b) => b.block_key !== blockKey);
    day.activities = day.activities.filter((a) => a.block_key !== blockKey);
    return getMockSnapshot(store.activeDate);
  },

  async blacklistRuleCache(featureKey: string): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("blacklist_rule_cache", { featureKey });
    }
    store.rule_cache = store.rule_cache.map((r) =>
      r.feature_key === featureKey ? { ...r, status: "blacklisted" } : r
    );
    return getMockSnapshot(store.activeDate);
  },

  async savePrivacySettings(
    partial: Partial<PrivacySettingsDto> & { outbound_level?: OutboundPrivacyLevel }
  ): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("save_privacy_settings", { partial });
    }
    store.settings = { ...store.settings, ...partial };
    return getMockSnapshot(store.activeDate);
  },

  async saveModelApiKey(
    kind: "text" | "vision" | "cloud_sync",
    apiKey: string
  ): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("save_model_api_key", { kind, apiKey });
    }
    const trimmed = apiKey.trim();
    const hint = trimmed ? `****${trimmed.slice(-4)}` : "";
    if (kind === "text") {
      store.settings = {
        ...store.settings,
        has_text_api_key: Boolean(trimmed),
        text_api_key_hint: hint,
      };
    } else if (kind === "cloud_sync") {
      store.settings = {
        ...store.settings,
        has_cloud_sync_token: Boolean(trimmed),
        cloud_sync_token_hint: hint,
      };
    } else {
      store.settings = {
        ...store.settings,
        has_vision_api_key: Boolean(trimmed),
        vision_api_key_hint: hint,
      };
    }
    return getMockSnapshot(store.activeDate);
  },

  async triggerCloudSyncNow(): Promise<CloudSyncResultDto> {
    if (isTauriRuntime()) {
      return tauriInvoke<CloudSyncResultDto>("trigger_cloud_sync_now");
    }
    if (!store.settings.cloud_sync_url?.trim()) {
      throw new Error("请先配置云端服务地址");
    }
    return {
      ok: true,
      synced_segments: 12,
      message: "已同步设备心跳与今日 12 条时段记录（预览模式）",
    };
  },

  async fetchCloudMonitorBundle(date?: string | null): Promise<MonitorBundle | null> {
    if (isTauriRuntime()) {
      return tauriInvoke<MonitorBundle>("fetch_cloud_monitor_bundle", { date: date ?? null });
    }
    return null;
  },

  async exportDayLedger(date: string | null, format: "csv" | "markdown"): Promise<string> {
    if (isTauriRuntime()) {
      return tauriInvoke<string>("export_day_ledger", { date: date ?? null, format });
    }
    return buildMockExport(date, format);
  },

  async openDataFolder(): Promise<void> {
    if (isTauriRuntime()) {
      await tauriInvoke<void>("open_data_folder");
    }
  },

  async purgeHistoryDetailsNow(): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("purge_history_details_now");
    }
    return getMockSnapshot(store.activeDate);
  },

  async runAiClassifyNow(date?: string | null): Promise<AppSnapshot> {
    if (isTauriRuntime()) {
      return tauriInvoke<AppSnapshot>("run_ai_classify_now", { date: date ?? null });
    }
    const targetIso = date && date.trim() ? date.trim() : store.activeDate;
    const day = ensureDayRecord(targetIso);
    const fallbackPlan = store.plans[0];
    if (fallbackPlan && store.settings.outbound_level !== "local_only") {
      day.blocks = day.blocks.map((b) => {
        const primary = b.attributions[0];
        if (b.is_blacklisted || b.is_idle) return b;
        if (!b.unidentified && primary && primary.plan_id !== "unidentified") return b;
        return {
          ...b,
          unidentified: false,
          attributions: [
            {
              plan_id: fallbackPlan.id,
              plan_name: fallbackPlan.name,
              duration_ms: b.duration_ms,
              status: "tentative",
              source: "text_llm",
              confidence: 0.82,
              evidence: "AI 结合窗口标题与上下文完成补充归类",
              summary: store.settings.ai_descriptions_enabled
                ? "阅读桌面端架构相关资料与技术讨论"
                : null,
            },
          ],
        };
      });
    }
    return getMockSnapshot(targetIso);
  },
};
