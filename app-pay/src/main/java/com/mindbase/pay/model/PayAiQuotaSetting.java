package com.mindbase.pay.model;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Getter;
import lombok.Setter;

import java.math.BigDecimal;
import java.time.LocalDateTime;

/**
 * Singleton AI quota policy row (id=1; V13).
 *
 * <p>`referencePricePerMTok` is the reference price (yuan per million
 * normalized tokens) used to express a tier's allowance as a yuan value. It
 * lives in app-pay with the plan rows so the membership catalog and app-ts
 * quota summary are computed from the same number.
 */
@Getter
@Setter
@TableName("pay_ai_quota_setting")
public class PayAiQuotaSetting {

    @TableId(type = IdType.INPUT)
    private Integer id;

    private BigDecimal referencePricePerMtok;

    private LocalDateTime updatedAt = com.mindbase.pay.common.PayTime.now();
}

