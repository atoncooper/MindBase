package com.mindbase.pay.model;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Getter;
import lombok.Setter;

import java.time.LocalDateTime;

/**
 * Per-tier AI Credits allowance (membership policy; V13).
 *
 * <p>The tier is the uppercase entitlement name (FREE/VIP/SVIP/PROMAX); the
 * numbers are the normalized-token windows enforced by app-ts. This table is
 * the single source of truth — app-ts no longer carries a `quota.plans` block.
 */
@Getter
@Setter
@TableName("pay_ai_quota_plan")
public class PayAiQuotaPlan {

    @TableId(type = IdType.INPUT)
    private String tier;

    private long fiveHourTokens;

    private long dailyTokens;

    private long monthlyTokens;

    /** Daily turn cap for a user-supplied Coding Plan; 0 = no access. */
    private int codingPlanDailyTurns;

    private LocalDateTime updatedAt = com.mindbase.pay.common.PayTime.now();
}

