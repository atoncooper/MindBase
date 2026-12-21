package com.mindbase.pay.service;

import com.baomidou.mybatisplus.core.conditions.Wrapper;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.mindbase.pay.common.TwoLevelCache;
import com.mindbase.pay.dto.PayDtos.AiQuotaPlanCatalog;
import com.mindbase.pay.mapper.PayAiQuotaPlanMapper;
import com.mindbase.pay.mapper.PayAiQuotaPolicyMapper;
import com.mindbase.pay.mapper.PayAiQuotaSettingMapper;
import com.mindbase.pay.mapper.PayTierResourceQuotaMapper;
import com.mindbase.pay.model.PayAiQuotaPlan;
import com.mindbase.pay.model.PayAiQuotaPolicy;
import com.mindbase.pay.model.PayAiQuotaSetting;
import com.mindbase.pay.model.PayProduct;
import com.mindbase.pay.model.PayTierResourceQuota;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.data.redis.core.StringRedisTemplate;

import java.math.BigDecimal;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Membership AI quota catalog (V13): tier rows are backend-owned, ordered
 * FREE..PROMAX, and monthly prices are derived from the authoritative active
 * SKU catalog (never from app-ts config).
 */
class AiQuotaPlanServiceTest {

    private PayAiQuotaPlanMapper planMapper;
    private PayAiQuotaSettingMapper settingMapper;
    private PayAiQuotaPolicyMapper policyMapper;
    private PayTierResourceQuotaMapper resourceMapper;
    private ProductService productService;
    private AiQuotaPlanService service;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        planMapper = mock(PayAiQuotaPlanMapper.class);
        settingMapper = mock(PayAiQuotaSettingMapper.class);
        policyMapper = mock(PayAiQuotaPolicyMapper.class);
        resourceMapper = mock(PayTierResourceQuotaMapper.class);
        productService = mock(ProductService.class);
        ObjectProvider<StringRedisTemplate> redisProvider = mock(ObjectProvider.class);
        ObjectMapper objectMapper = new ObjectMapper();
        TwoLevelCache cache = new TwoLevelCache(objectMapper, redisProvider);
        service = new AiQuotaPlanService(planMapper, settingMapper, policyMapper, resourceMapper,
                productService, cache, objectMapper);
    }

    private static PayAiQuotaPlan plan(String tier, long five, long day, long month, int coding) {
        PayAiQuotaPlan p = new PayAiQuotaPlan();
        p.setTier(tier);
        p.setFiveHourTokens(five);
        p.setDailyTokens(day);
        p.setMonthlyTokens(month);
        p.setCodingPlanDailyTurns(coding);
        return p;
    }

    private static PayProduct product(String tier, int days, long cents) {
        PayProduct p = new PayProduct();
        p.setCode(tier + "_" + days);
        p.setTitle(tier);
        p.setTier(tier);
        p.setDurationDays(days);
        p.setPriceCents(cents);
        p.setStatus(PayProduct.ProductStatus.ACTIVE);
        return p;
    }

    private static PayTierResourceQuota resource(String tier, long cloud) {
        PayTierResourceQuota r = new PayTierResourceQuota();
        r.setTier(tier);
        r.setCloudStorageBytes(cloud);
        r.setSandboxAcademicRun(20);
        r.setSandboxConcurrent(1);
        r.setSandboxCpuSeconds(300);
        r.setSandboxArtifactBytes(52428800);
        r.setSandboxWorkspaceBytes(209715200);
        r.setSandboxArtifactQuotaBytes(209715200);
        r.setSandboxArtifactTtlSeconds(604800);
        return r;
    }

    @Test
    @SuppressWarnings("unchecked")
    void listPlansReturnsFixedTierOrderAndCachesIt() {
        when(planMapper.selectList(any(Wrapper.class))).thenReturn(List.of(
                plan("PROMAX", 3, 3, 3, 3),
                plan("VIP", 2, 2, 2, 2),
                plan("FREE", 1, 1, 1, 1),
                plan("SVIP", 4, 4, 4, 4)));

        assertThat(service.listPlans()).extracting(PayAiQuotaPlan::getTier)
                .containsExactly("FREE", "VIP", "SVIP", "PROMAX");
        // Second read comes from the level-1 cache, not the DB.
        service.listPlans();
        org.mockito.Mockito.verify(planMapper, org.mockito.Mockito.times(1)).selectList(any(Wrapper.class));
    }

    @Test
    @SuppressWarnings("unchecked")
    void catalogDerivesMonthlyPriceFromActiveSkuAndCarriesReferencePrice() {
        when(planMapper.selectList(any(Wrapper.class))).thenReturn(List.of(
                plan("FREE", 6000, 30000, 300000, 0),
                plan("VIP", 320000, 1600000, 48000000, 100),
                plan("SVIP", 986667, 4933333, 148000000, 300),
                plan("PROMAX", 1653333, 8266667, 248000000, 600)));
        PayAiQuotaSetting setting = new PayAiQuotaSetting();
        setting.setId(1);
        setting.setReferencePricePerMtok(new BigDecimal("12.5"));
        when(settingMapper.selectById(1)).thenReturn(setting);
        when(productService.listActive()).thenReturn(List.of(
                product("VIP", 30, 4800),
                product("VIP", 365, 42000),
                product("SVIP", 30, 14800),
                product("PROMAX", 365, 217800)));

        AiQuotaPlanCatalog catalog = service.catalog();

        assertThat(catalog.referencePricePerMTok()).isEqualTo(12.5);
        assertThat(catalog.plans()).extracting(p -> p.tier())
                .containsExactly("free", "vip", "svip", "promax");
        // 30-day SKU wins over the yearly SKU for the monthly display price.
        assertThat(catalog.plans().get(1).priceYuan()).isEqualTo(48.0);
        assertThat(catalog.plans().get(2).priceYuan()).isEqualTo(148.0);
        // No 30-day ProMax SKU seeded in this fixture: yearly price is prorated.
        assertThat(catalog.plans().get(3).priceYuan()).isCloseTo(217800 * 30.0 / 365 / 100.0,
                org.assertj.core.data.Offset.offset(0.0001));
        assertThat(catalog.plans().get(1).monthlyTokens()).isEqualTo(48000000L);
        assertThat(catalog.plans().get(1).codingPlanDailyTurns()).isEqualTo(100);
    }

    @Test
    void referencePriceDefaultsToTenWhenSettingMissing() {
        when(settingMapper.selectById(1)).thenReturn(null);
        assertThat(service.referencePricePerMTok()).isEqualByComparingTo("10");
    }

    @Test
    @SuppressWarnings("unchecked")
    void catalogCarriesPolicyJsonAndOrderedTierResources() {
        when(planMapper.selectList(any(Wrapper.class))).thenReturn(List.of());
        when(settingMapper.selectById(1)).thenReturn(null);
        PayAiQuotaPolicy policy = new PayAiQuotaPolicy();
        policy.setId(1);
        policy.setPolicyJson("{\"enabled\":false,\"fiveHourMinutes\":300,\"bucketMinutes\":5,"
                + "\"degradeAtPercent\":{\"free\":50,\"vip\":80,\"svip\":90,\"promax\":95},"
                + "\"l1MaxOutputTokens\":2048,\"costSoftMicroYuan\":{\"free\":0,\"vip\":0,\"svip\":0,\"promax\":0},"
                + "\"costGuardEnabled\":false,\"costGuardMicroYuan\":{\"free\":0,\"vip\":0,\"svip\":0,\"promax\":0},"
                + "\"prices\":{},\"modelWeights\":{},\"kindTokenCost\":{},\"externalModels\":[]}");
        when(policyMapper.selectById(1)).thenReturn(policy);
        when(resourceMapper.selectList(any(Wrapper.class))).thenReturn(List.of(
                resource("SVIP", 1L << 40),
                resource("FREE", 10L << 30)));

        AiQuotaPlanCatalog catalog = service.catalog();

        assertThat(catalog.policy().path("enabled").asBoolean()).isFalse();
        assertThat(catalog.policy().path("fiveHourMinutes").asInt()).isEqualTo(300);
        assertThat(catalog.resources()).extracting(r -> r.tier()).containsExactly("free", "svip");
        assertThat(catalog.resources().get(0).cloudStorageBytes()).isEqualTo(10L << 30);
        assertThat(catalog.resources().get(1).sandboxArtifactTtlSeconds()).isEqualTo(604800);
    }
}
