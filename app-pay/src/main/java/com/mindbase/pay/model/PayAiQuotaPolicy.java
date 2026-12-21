package com.mindbase.pay.model;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Getter;
import lombok.Setter;

import java.time.LocalDateTime;

/**
 * Singleton AI quota policy JSON (V14): switch, windows, model prices/weights,
 * per-operation token costs and degrade/cost thresholds. Admin-edited; app-ts
 * parses it at runtime.
 */
@Getter
@Setter
@TableName("pay_ai_quota_policy")
public class PayAiQuotaPolicy {

    @TableId(type = IdType.INPUT)
    private Integer id;

    private String policyJson;

    private LocalDateTime updatedAt = com.mindbase.pay.common.PayTime.now();
}

