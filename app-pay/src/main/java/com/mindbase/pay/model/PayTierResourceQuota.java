package com.mindbase.pay.model;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Getter;
import lombok.Setter;

import java.time.LocalDateTime;

/**
 * Per-tier non-AI quotas (V14): cloud storage bytes and sandbox daily/standing
 * limits. Admin-edited; app-cloud and app-sandbox load the catalog at runtime.
 */
@Getter
@Setter
@TableName("pay_tier_resource_quota")
public class PayTierResourceQuota {

    @TableId(type = IdType.INPUT)
    private String tier;

    private long cloudStorageBytes;

    private long sandboxAcademicRun;

    private long sandboxConcurrent;

    private long sandboxCpuSeconds;

    private long sandboxArtifactBytes;

    private long sandboxWorkspaceBytes;

    private long sandboxArtifactQuotaBytes;

    private long sandboxArtifactTtlSeconds;

    private LocalDateTime updatedAt = com.mindbase.pay.common.PayTime.now();
}

