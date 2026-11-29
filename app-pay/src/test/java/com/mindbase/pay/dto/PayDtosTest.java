package com.mindbase.pay.dto;

import com.mindbase.pay.model.PayProduct;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * ProductView 是会员页商品介绍的出口：description/highlights/badge 来自
 * pay_product（管理台编辑，DB 权威）。highlights 是 JSON 字符串，任何脏数据
 * 都必须降级为空列表而不是让公开商品列表 500。
 */
class PayDtosTest {

    private static PayProduct product(String description, String highlights, String badge) {
        PayProduct p = new PayProduct();
        p.setCode("VIP_MONTHLY");
        p.setTitle("会员 · 月度");
        p.setDurationDays(30);
        p.setPriceCents(4800);
        p.setStatus(PayProduct.ProductStatus.ACTIVE);
        p.setDescription(description);
        p.setHighlights(highlights);
        p.setBadge(badge);
        return p;
    }

    @Test
    void productViewCarriesIntroFields() {
        PayDtos.ProductView view = PayDtos.ProductView.from(
                product("开通即享全部会员权益", "[\"每月 10× Credits\",\"优先排队\"]", "最划算"));

        assertThat(view.code()).isEqualTo("VIP_MONTHLY");
        assertThat(view.description()).isEqualTo("开通即享全部会员权益");
        assertThat(view.highlights()).containsExactly("每月 10× Credits", "优先排队");
        assertThat(view.badge()).isEqualTo("最划算");
    }

    @Test
    void highlightsDefensivelyDegradeToEmptyList() {
        assertThat(PayDtos.ProductView.from(product("", "[]", "")).highlights()).isEmpty();
        assertThat(PayDtos.ProductView.from(product("", null, "")).highlights()).isEmpty();
        assertThat(PayDtos.ProductView.from(product("", "   ", "")).highlights()).isEmpty();
        assertThat(PayDtos.ProductView.from(product("", "not-json", "")).highlights()).isEmpty();
        assertThat(PayDtos.ProductView.from(product("", "{\"a\":1}", "")).highlights()).isEmpty();
        assertThat(PayDtos.ProductView.from(product("", "[1,2]", "")).highlights()).isEmpty();
        // null model fields (legacy Redis cache payload before V12) stay safe.
        PayDtos.ProductView nulls = PayDtos.ProductView.from(product(null, null, null));
        assertThat(nulls.description()).isEmpty();
        assertThat(nulls.badge()).isEmpty();
        assertThat(nulls.highlights()).isEmpty();
    }

    @Test
    void highlightsAreImmutableAndOrdered() {
        List<String> highlights = PayDtos.ProductView.from(
                product("", "[\"a\",\"b\",\"c\"]", "")).highlights();
        assertThat(highlights).containsExactly("a", "b", "c");
        assertThat(highlights).isUnmodifiable();
    }
}
