package com.mindbase.pay.service;

import com.mindbase.pay.dto.PayDtos.AiQuotaPlanCatalog;
import com.mindbase.pay.dto.PayDtos.AiQuotaPlanView;
import com.mindbase.pay.dto.PayDtos.ComparisonRow;
import com.mindbase.pay.dto.PayDtos.TierView;
import com.mindbase.pay.dto.PayDtos.TierResourceQuotaView;
import jakarta.annotation.PostConstruct;
import lombok.RequiredArgsConstructor;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.io.InputStream;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.text.DecimalFormat;
import java.text.DecimalFormatSymbols;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Membership tier introduction and benefit comparison.
 *
 * <p>Static copy lives here / in {@code classpath:tiers/*.md}. All quota
 * numbers are NOT written here: they come from {@link AiQuotaPlanService}
 * (admin-editable rows in app_pay), so changing a tier allowance in the console
 * updates the comparison table, the tier benefits and the quota summary together.
 */
@Service
@RequiredArgsConstructor
public class TierCatalogService {

    private static final Logger log = LoggerFactory.getLogger(TierCatalogService.class);

    private final AiQuotaPlanService aiQuotaPlanService;

    /** Static, non-quota copy per tier. Quota/value/coding-plan lines are generated. */
    private record Def(String tier, String name, String tagline, List<String> benefits, String mdPath) {
    }

    private final List<Def> defs = new ArrayList<>();
    private final Map<String, String> markdownByTier = new HashMap<>();

    @PostConstruct
    void load() {
        defs.add(new Def("FREE", "免费用户", "基础能力全部可用",
                List.of("标准对话队列"), "tiers/FREE.md"));
        defs.add(new Def("VIP", "VIP 会员", "更高额度，会员队列",
                List.of("会员加权队列", "专属 VIP 标识"), "tiers/VIP.md"));
        defs.add(new Def("SVIP", "SVIP 超级会员", "高用量与最高优先级",
                List.of("最高优先级队列", "专属 SVIP 标识 + 新功能优先体验"), "tiers/SVIP.md"));
        defs.add(new Def("PROMAX", "ProMax 会员", "重度使用，ProMax 最高优先级",
                List.of("最高优先级加权队列（ProMax）", "专属 ProMax 标识 + 新功能优先体验"),
                "tiers/PROMAX.md"));
        for (Def d : defs) {
            markdownByTier.put(d.tier(), readClasspathText(d.mdPath()));
        }
        log.info("[PAY] tier catalog loaded: {} tiers", defs.size());
    }

    /** 全部档位简介（顺序即展示顺序：FREE → VIP → SVIP → PROMAX）。 */
    public List<TierView> list() {
        AiQuotaPlanCatalog catalog = aiQuotaPlanService.catalog();
        Map<String, AiQuotaPlanView> plans = plansByTier(catalog);
        Map<String, TierResourceQuotaView> resources = resourcesByTier(catalog);
        double reference = catalog.referencePricePerMTok();
        List<TierView> out = new ArrayList<>(defs.size());
        for (Def d : defs) {
            AiQuotaPlanView plan = plans.get(d.tier());
            TierResourceQuotaView resource = resources.get(d.tier());
            List<String> benefits = new ArrayList<>();
            benefits.add(quotaLine(plan));
            benefits.add(valueLine(plan, reference));
            if (plan != null && plan.codingPlanDailyTurns() > 0) {
                benefits.add("Coding Plan 每日 " + plan.codingPlanDailyTurns() + " 轮（用户自带套餐，不占 Credits）");
            }
            benefits.add(cloudLine(resource));
            benefits.addAll(d.benefits());
            out.add(new TierView(d.tier(), d.name(), d.tagline(), benefits,
                    renderMarkdown(markdownByTier.getOrDefault(d.tier(), ""), plan, resource, reference)));
        }
        return List.copyOf(out);
    }

    /** 权益对照表（行 = 能力，列 = 四档）；额度数字实时取自后台方案。 */
    public List<ComparisonRow> comparison() {
        AiQuotaPlanCatalog catalog = aiQuotaPlanService.catalog();
        Map<String, AiQuotaPlanView> plans = plansByTier(catalog);
        Map<String, TierResourceQuotaView> resources = resourcesByTier(catalog);
        double reference = catalog.referencePricePerMTok();
        AiQuotaPlanView free = plans.get("FREE");
        AiQuotaPlanView vip = plans.get("VIP");
        AiQuotaPlanView svip = plans.get("SVIP");
        AiQuotaPlanView promax = plans.get("PROMAX");
        long vipMonthly = vip == null ? 0 : vip.monthlyTokens();

        List<ComparisonRow> rows = new ArrayList<>();
        rows.add(new ComparisonRow("AI 全能力共享 Credits 池", "✓", "✓", "✓", "✓"));
        rows.add(new ComparisonRow("Credits / 5 小时",
                fmtTokens(tokens(free, true)), fmtTokens(tokens(vip, true)),
                fmtTokens(tokens(svip, true)), fmtTokens(tokens(promax, true))));
        rows.add(new ComparisonRow("Credits / 每日",
                fmtTokens(tokens(free, false)), fmtTokens(tokens(vip, false)),
                fmtTokens(tokens(svip, false)), fmtTokens(tokens(promax, false))));
        rows.add(new ComparisonRow("Credits / 每月",
                fmtTokens(monthly(free)), fmtTokens(monthly(vip)),
                fmtTokens(monthly(svip)), fmtTokens(monthly(promax))));
        rows.add(new ComparisonRow("年卡累计 Credits（12 个月）",
                fmtTokens(monthly(free) * 12), fmtTokens(monthly(vip) * 12),
                fmtTokens(monthly(svip) * 12), fmtTokens(monthly(promax) * 12)));
        rows.add(new ComparisonRow("用量倍率（相对 VIP）",
                "—", vipMonthly > 0 ? ratio(monthly(vip), vipMonthly) : "—",
                vipMonthly > 0 ? ratio(monthly(svip), vipMonthly) : "—",
                vipMonthly > 0 ? ratio(monthly(promax), vipMonthly) : "—"));
        rows.add(new ComparisonRow("Credits 价值（按 ¥" + fmtPlain(reference) + "/百万 Credits）",
                valueYuanText(free, reference), valueYuanText(vip, reference),
                valueYuanText(svip, reference), valueYuanText(promax, reference)));
        rows.add(new ComparisonRow("模型抵扣", "按单价折算", "按单价折算", "按单价折算", "按单价折算"));
        rows.add(new ComparisonRow("AI 对话调度队列", "标准队列", "会员加权队列", "最高优先级队列", "最高优先级加权队列"));
        rows.add(new ComparisonRow("出题 / 批改", "共享 Credits 池", "共享 Credits 池", "共享 Credits 池", "共享 Credits 池"));
        rows.add(new ComparisonRow("知识库构建 / 向量化 / OCR", "共享 Credits 池", "共享 Credits 池", "共享 Credits 池", "共享 Credits 池"));
        rows.add(new ComparisonRow("云盘存储容量",
                cloudValue(resources.get("FREE")), cloudValue(resources.get("VIP")),
                cloudValue(resources.get("SVIP")), cloudValue(resources.get("PROMAX"))));
        rows.add(new ComparisonRow("会员标识", "—", "✓", "✓", "✓"));
        rows.add(new ComparisonRow("新功能优先体验", "—", "—", "✓", "✓"));
        return List.copyOf(rows);
    }

    private Map<String, AiQuotaPlanView> plansByTier(AiQuotaPlanCatalog catalog) {
        Map<String, AiQuotaPlanView> out = new LinkedHashMap<>();
        for (AiQuotaPlanView p : catalog.plans()) {
            out.put(p.tier().toUpperCase(Locale.ROOT), p);
        }
        return out;
    }

    private Map<String, TierResourceQuotaView> resourcesByTier(AiQuotaPlanCatalog catalog) {
        Map<String, TierResourceQuotaView> out = new LinkedHashMap<>();
        if (catalog.resources() != null) {
            for (TierResourceQuotaView r : catalog.resources()) {
                out.put(r.tier().toUpperCase(Locale.ROOT), r);
            }
        }
        return out;
    }

    private String cloudLine(TierResourceQuotaView resource) {
        return "云盘存储：" + cloudValue(resource);
    }

    private String cloudValue(TierResourceQuotaView resource) {
        if (resource == null) {
            return "—";
        }
        long bytes = resource.cloudStorageBytes();
        long tib = 1L << 40;
        long gib = 1L << 30;
        if (bytes >= tib) {
            return fmtPlain((double) bytes / tib) + "TiB";
        }
        return fmtPlain((double) bytes / gib) + "GiB";
    }

    private String quotaLine(AiQuotaPlanView plan) {
        if (plan == null) {
            return "AI 全能力共享 Credits：额度方案暂不可用";
        }
        return "AI 全能力共享 Credits：5 小时 " + fmtTokens(plan.fiveHourTokens())
                + " / 每日 " + fmtTokens(plan.dailyTokens())
                + " / 每月 " + fmtTokens(plan.monthlyTokens());
    }

    private String valueLine(AiQuotaPlanView plan, double reference) {
        if (plan == null) {
            return "约 ¥0 等值用量";
        }
        String value = fmtYuan(valueYuan(plan, reference));
        if (plan.priceYuan() > 0) {
            return "¥" + fmtPlain(plan.priceYuan()) + "/月按 " + fmtPlain(valueYuan(plan, reference) / plan.priceYuan())
                    + "× 权益配置，约 " + value + " 等值用量；贵模型扣得更快";
        }
        return "约 " + value + " 等值用量；不同模型按单价折算抵扣";
    }

    private String renderMarkdown(String md, AiQuotaPlanView plan, TierResourceQuotaView resource, double reference) {
        String quota = "- " + quotaLine(plan) + "\n- " + valueLine(plan, reference);
        if (plan != null && plan.codingPlanDailyTurns() > 0) {
            quota += "\n- Coding Plan 每日 " + plan.codingPlanDailyTurns() + " 轮（用户自带套餐，不占 Credits）";
        }
        long five = tokens(plan, true);
        long day = tokens(plan, false);
        long month = monthly(plan);
        return md
                .replace("{{quota}}", quota)
                .replace("{{cloud}}", "- " + cloudLine(resource))
                .replace("{{priceYuan}}", plan == null ? "—" : fmtPlain(plan.priceYuan()))
                .replace("{{valueYuan}}", plan == null ? "—" : fmtYuan(valueYuan(plan, reference)))
                .replace("{{valueYuanNumber}}", plan == null ? "—" : fmtPlain(valueYuan(plan, reference)))
                .replace("{{bonus}}", plan == null || plan.priceYuan() <= 0
                        ? "—" : fmtPlain(valueYuan(plan, reference) / plan.priceYuan()))
                .replace("{{fiveHourTokens}}", fmtTokens(five))
                .replace("{{dailyTokens}}", fmtTokens(day))
                .replace("{{monthlyTokens}}", fmtTokens(month))
                .replace("{{yearlyTokens}}", fmtTokens(month * 12))
                .replace("{{codingPlanTurns}}", plan == null ? "0" : String.valueOf(plan.codingPlanDailyTurns()));
    }

    private static long tokens(AiQuotaPlanView plan, boolean fiveHour) {
        if (plan == null) {
            return 0;
        }
        return fiveHour ? plan.fiveHourTokens() : plan.dailyTokens();
    }

    private static long monthly(AiQuotaPlanView plan) {
        return plan == null ? 0 : plan.monthlyTokens();
    }

    private static double valueYuan(AiQuotaPlanView plan, double reference) {
        if (plan == null || reference <= 0) {
            return 0;
        }
        return plan.monthlyTokens() * reference / 1_000_000.0;
    }

    private static String valueYuanText(AiQuotaPlanView plan, double reference) {
        return fmtYuan(valueYuan(plan, reference));
    }

    private static String fmtTokens(long value) {
        if (value >= 100_000_000L) {
            return decimal("#,##0.##").format(BigDecimal.valueOf(value)
                    .divide(BigDecimal.valueOf(100_000_000L), 2, RoundingMode.HALF_UP)) + " 亿";
        }
        if (value >= 10_000L) {
            return decimal("#,##0.#").format(BigDecimal.valueOf(value)
                    .divide(BigDecimal.valueOf(10_000L), 1, RoundingMode.HALF_UP)) + " 万";
        }
        return String.format(Locale.ROOT, "%,d", value);
    }

    private static String fmtPlain(double value) {
        return decimal("#,##0.##").format(BigDecimal.valueOf(value));
    }

    private static String fmtYuan(double value) {
        return "¥" + fmtPlain(value);
    }

    private static String ratio(long value, long base) {
        if (base <= 0) {
            return "—";
        }
        return fmtPlain((double) value / base) + "×";
    }

    private static DecimalFormat decimal(String pattern) {
        DecimalFormat format = new DecimalFormat(pattern, DecimalFormatSymbols.getInstance(Locale.ROOT));
        format.setRoundingMode(RoundingMode.HALF_UP);
        return format;
    }

    private String readClasspathText(String path) {
        try (InputStream in = getClass().getClassLoader().getResourceAsStream(path)) {
            if (in == null) {
                throw new IllegalStateException("tier markdown missing on classpath: " + path);
            }
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            throw new IllegalStateException("tier markdown unreadable: " + path, e);
        }
    }
}
