package com.mindbase.pay.config;

import com.zaxxer.hikari.HikariDataSource;
import org.springframework.boot.jdbc.DataSourceBuilder;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.TransactionDefinition;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;
import java.time.Clock;

/**
 * The data source is built from pay.rdbms (rather than spring.datasource), so the
 * PAY__RDBMS__URL contract stays independent from Spring's datasource auto-config.
 *
 * <p>⚠️ The DataSource is built manually, so yaml properties like spring.datasource.hikari.* have no
 * effect on this bean; connection pool parameters must be coded here; the fallback-job worker count
 * (pay.job.executor-workers) is anchored to this pool size and enforced below with a startup assertion
 * (configuration drift is better refused at startup).
 */
@Configuration
public class DataSourceConfig {

    /** 默认池大小已被 pay.rdbms.pool-size 取代（见 application.yaml）：Tomcat 200 线程共享 20 连接。 */
    private static final int DEFAULT_POOL_SIZE = 20;

    @Bean
    @Primary
    public DataSource dataSource(PayProperties props) {
        // Pool self-guard assertion: in-flight executor UPDATEs are always <= workers; workers exceeding the pool's safe
        // limit means queuing crowds out web/job connections. Same principle as EnvSummaryRunner: a fund system should fail to start rather than run unsafe.
        int poolSize = props.rdbms().poolSize() > 0 ? props.rdbms().poolSize() : DEFAULT_POOL_SIZE;
        int workers = props.job().executorWorkers();
        if (workers > poolSize - 2) {
            throw new IllegalStateException(("[PAY] unsafe_config: pay.job.executor-workers=%d "
                    + "exceeds the safe limit of connection pool %d (must be <= %d)")
                    .formatted(workers, poolSize, poolSize - 2));
        }

        PayProperties.Rdbms rdbms = props.rdbms();
        HikariDataSource ds = DataSourceBuilder.create()
                .type(HikariDataSource.class)
                .url(rdbms.url())
                .username(rdbms.username())
                .password(rdbms.password())
                .build();
        ds.setPoolName("pay-hikari");
        ds.setMaximumPoolSize(poolSize);
        ds.setMinimumIdle(Math.min(10, poolSize));
        // Fail fast when the pool is saturated (the default 30s turns transient overload into HTTP pile-up); callers already have retry semantics
        ds.setConnectionTimeout(5_000);
        // A fund service must have leak warnings (diagnostic only: connections not returned within the timeout log WARN, without affecting behavior)
        ds.setLeakDetectionThreshold(30_000);
        // Far below MySQL wait_timeout (default 8h), preventing half-open connections caused by network devices dropping them
        ds.setMaxLifetime(1_800_000);
        return ds;
    }

    /**
     * Programmatic transaction template for OrderService (explicitly declared, not relying on autoconfiguration).
     *
     * <p>READ_COMMITTED：与 DeliveryService 一致，避免 RR 的间隙锁（免费用户无会员行时
     * SELECT ... FOR UPDATE 会给唯一索引间隙加锁，与首购交付的 INSERT 相互阻塞），
     * 同时让“锁之后再 count”类检查读到最新已提交数据而不是事务开始时的旧快照。
     */
    @Bean
    public TransactionTemplate transactionTemplate(PlatformTransactionManager txManager) {
        TransactionTemplate template = new TransactionTemplate(txManager);
        template.setIsolationLevel(TransactionDefinition.ISOLATION_READ_COMMITTED);
        return template;
    }

    /**
     * Centralized clock injection: business time (order timeout/membership extension) is testable and the time zone is uniformly Asia/Shanghai.
     */
    @Bean
    public Clock clock() {
        return Clock.system(com.mindbase.pay.common.PayTime.ZONE);
    }
}
