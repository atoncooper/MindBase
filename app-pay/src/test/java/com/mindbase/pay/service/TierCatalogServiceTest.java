package com.mindbase.pay.service;

import com.mindbase.pay.dto.PayDtos.AiQuotaPlanCatalog;
import com.mindbase.pay.dto.PayDtos.AiQuotaPlanView;
import com.mindbase.pay.dto.PayDtos.ComparisonRow;
import com.mindbase.pay.dto.PayDtos.TierView;
import com.mindbase.pay.dto.PayDtos.TierResourceQuotaView;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** Membership page copy must follow the backend quota rows, not hardcoded numbers. */
class TierCatalogServiceTest {

    private static AiQuotaPlanView view(String tier, double price, long five, long day, long month, int coding) {
        return new AiQuotaPlanView(tier, price, five, day, month, coding);
    }

    private static AiQuotaPlanCatalog catalog() {
        return new AiQuotaPlanCatalog(10.0, List.of(
                view("free", 0, 6000, 30000, 300000, 0),
                view("vip", 48, 320000, 1600000, 48000000, 100),
                view("svip", 148, 986667, 4933333, 148000000, 300),
                view("promax", 248, 1653333, 8266667, 248000000, 600)),
                new ObjectMapper().createObjectNode(),
                List.of(
                        resource("free", 10L << 30),
                        resource("vip", 100L << 30),
                        resource("svip", 1L << 40),
                        resource("promax", 2L << 40)));
    }

    private static TierResourceQuotaView resource(String tier, long cloudBytes) {
        return new TierResourceQuotaView(tier, cloudBytes, 20, 1, 300, 52428800, 209715200, 209715200, 604800);
    }

    private static TierCatalogService service(AiQuotaPlanCatalog catalog) {
        AiQuotaPlanService plans = mock(AiQuotaPlanService.class);
        when(plans.catalog()).thenReturn(catalog);
        TierCatalogService tiers = new TierCatalogService(plans);
        tiers.load();
        return tiers;
    }

    @Test
    void comparisonNumbersComeFromTheQuotaCatalog() {
        List<ComparisonRow> rows = service(catalog()).comparison();
        assertThat(rows).extracting(ComparisonRow::feature)
                .doesNotContain("收藏夹同步与知识库构建", "定时出题任务");
        assertThat(rows).filteredOn(r -> r.feature().equals("Credits / 每月"))
                .singleElement()
                .satisfies(r -> {
                    assertThat(r.free()).isEqualTo("30 万");
                    assertThat(r.vip()).isEqualTo("4,800 万");
                    assertThat(r.svip()).isEqualTo("1.48 亿");
                    assertThat(r.promax()).isEqualTo("2.48 亿");
                });
        assertThat(rows).filteredOn(r -> r.feature().equals("用量倍率（相对 VIP）"))
                .singleElement()
                .satisfies(r -> {
                    assertThat(r.vip()).isEqualTo("1×");
                    assertThat(r.svip()).isEqualTo("3.08×");
                });
        assertThat(rows).filteredOn(r -> r.feature().equals("云盘存储容量"))
                .singleElement()
                .satisfies(r -> {
                    assertThat(r.free()).isEqualTo("10GiB");
                    assertThat(r.svip()).isEqualTo("1TiB");
                });
    }

    @Test
    void tierBenefitsAndMarkdownUseTheBackendNumbers() {
        List<TierView> tiers = service(catalog()).list();
        TierView vip = tiers.stream().filter(t -> t.tier().equals("VIP")).findFirst().orElseThrow();
        assertThat(String.join("|", vip.benefits()))
                .contains("5 小时 32 万 / 每日 160 万 / 每月 4,800 万")
                .contains("¥48/月按 10× 权益配置")
                .contains("云盘存储：100GiB");
        assertThat(vip.markdown()).contains("4,800 万").contains("¥480").doesNotContain("{{quota}}");
    }
}
