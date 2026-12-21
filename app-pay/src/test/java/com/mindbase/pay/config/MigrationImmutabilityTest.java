package com.mindbase.pay.config;

import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.fail;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

/**
 * Flyway 已发布迁移不可变守护。
 *
 * <p>修改已应用过的 V*.sql（即使只是改注释）会改变 Flyway checksum，使已有
 * {@code pay_schema_history} 的部署在启动时因 checksum mismatch 拒绝启动。
 * 结构变更只能新增 V13+；新迁移发布时把它的 SHA-256 补进 {@link #RELEASED}。
 * 行尾统一为 LF，避免 Windows/Linux 检出差异导致误报。
 */
class MigrationImmutabilityTest {

    /** version -> 归一化（LF）文件内容的 SHA-256。 */
    private static final Map<String, String> RELEASED = Map.ofEntries(
            Map.entry("1", "ccbb571c127f6b16d0ab7ec2b41cf28ee17c286af734fb732fca374e0dd2d96f"),
            Map.entry("2", "5760fc7c8c3d7380a9e0323bb4acd9fbf40ec98a3c19553f716fd8bb9dbca90e"),
            Map.entry("3", "35f3c37d218b7b15598b5f30a0b3aa069a1d717c2067ef05c7178bee1a956ea0"),
            Map.entry("4", "13121742073190a59b5bef855db82b3a9567160022ec1b72483f391279a18e49"),
            Map.entry("5", "28012ce5a1da3726c8f8dbbcacf250f7c98e90051e144acc6da6049f06d871b4"),
            Map.entry("6", "0b19535bd58fbe5935c53266f6a078c4a770ae2ea483beefbda1a114b0165833"),
            Map.entry("7", "5a07bc665499b0a6a0d312390ee38d3b2a1758eafafe4fabb6f070efa77bbc39"),
            Map.entry("8", "5cc54c06af6176946a732e7805742d0845ca91921f2d3b48643681f31e2d22ff"),
            Map.entry("9", "c2e6dbb90fc97bfeb9ccb24172807fc8e367f635d66f75e723f76ce4380d33e1"),
            Map.entry("10", "62f13f366c9e46e5e40bb8a851dd8e6c0266ce21ef31273e281892914a4669b2"),
            Map.entry("11", "b8deb242bb76ac6fdf2267c0f915c0f58caaf271503c59f1c8993a4cc43be552"),
            Map.entry("12", "1f1766bfc8fa77fe148e36bd8512e7f604a8ef6599a391a53714642c22f6b838"),
            Map.entry("13", "134dd0c2faf0452d3e3ab39f852db34fcab4dd2045baa320a336ee2420812766"),
            Map.entry("14", "6b5c7d1dec6cfc3f01742d5c9e8af4c635fc2f76ec3204482108329dff26a26b"));

    @Test
    void releasedMigrationsAreImmutable() throws IOException {
        Path dir = Path.of("src/main/resources/db/migration").toAbsolutePath();
        assumeTrue(Files.isDirectory(dir), "run from the app-pay module; skipping migration guard");

        Map<String, String> actual = new LinkedHashMap<>();
        List<String> problems = new ArrayList<>();
        try (Stream<Path> files = Files.list(dir)) {
            for (Path file : files.filter(p -> p.getFileName().toString().endsWith(".sql")).sorted().toList()) {
                String name = file.getFileName().toString();
                String version = name.substring(1, name.indexOf("__"));
                String digest = sha256(Files.readString(file, StandardCharsets.UTF_8));
                actual.put(version, digest);
                String expected = RELEASED.get(version);
                if (expected == null) {
                    problems.add(name + ": 新迁移尚未登记，发布时请把 " + digest + " 加入 MigrationImmutabilityTest.RELEASED");
                } else if (!expected.equals(digest)) {
                    problems.add(name + ": 已发布迁移被修改（expected " + expected + ", actual " + digest
                            + "）；请恢复原文件，结构变更改为新增 V(n+1)");
                }
            }
        }
        for (String version : RELEASED.keySet()) {
            if (!actual.containsKey(version)) {
                problems.add("V" + version + " 已登记但文件缺失");
            }
        }
        if (!problems.isEmpty()) {
            fail("Flyway 迁移校验失败:\n - " + String.join("\n - ", problems));
        }
        assertThat(actual).containsAllEntriesOf(RELEASED);
        assertEquals(RELEASED.size(), actual.size(), "unexpected extra migration files");
    }

    private static String sha256(String content) {
        String lf = content.replace("\r\n", "\n").replace('\r', '\n');
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(lf.getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(digest);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
