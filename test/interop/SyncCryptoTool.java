import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;

/**
 * 同步信封互操作测试工具（与 core/sync/SyncCrypto.kt、PC src/main/sync/crypto.js 同算法）。
 * 混淆级设计：密钥 = SHA-256(内嵌常量 seed)，两端 App 自带，无配对。
 *
 * 用法：
 *   java SyncCryptoTool sha256 <text>     → Base64(SHA-256(text))（校验两端 seed 派生一致）
 *   java SyncCryptoTool seal   <from>     < 明文JSON → stdout 信封JSON
 *   java SyncCryptoTool open              < 信封JSON → stdout 明文JSON
 *
 * 信封 = {v:2, from, ts, iv:b64(12B), data:b64(密文||tag)}；AAD = UTF-8(`${from}|${ts}`)。
 * 注意：SEED 必须与 PC crypto.js 的 KEY_SEED、Android SyncCrypto.kt 的 KEY_SEED 逐字节一致。
 */
public class SyncCryptoTool {
    private static final String SEED = "JustBrowse LAN sync v2 / obfuscation key / 防明文混淆级，非严格保密";

    public static void main(String[] args) throws Exception {
        String op = args[0];

        if (op.equals("sha256")) {
            byte[] d = MessageDigest.getInstance("SHA-256").digest(args[1].getBytes(StandardCharsets.UTF_8));
            System.out.print(Base64.getEncoder().encodeToString(d));
            return;
        }

        SecretKeySpec key = new SecretKeySpec(
            MessageDigest.getInstance("SHA-256").digest(SEED.getBytes(StandardCharsets.UTF_8)), "AES");

        if (op.equals("seal")) {
            String from = args[1];
            long ts = System.currentTimeMillis();
            byte[] iv = new byte[12];
            new SecureRandom().nextBytes(iv);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, iv));
            cipher.updateAAD((from + "|" + ts).getBytes(StandardCharsets.UTF_8));
            byte[] body = cipher.doFinal(readAll(System.in));
            String json = "{\"v\":2,\"from\":\"" + from + "\",\"ts\":" + ts
                + ",\"iv\":\"" + Base64.getEncoder().encodeToString(iv)
                + "\",\"data\":\"" + Base64.getEncoder().encodeToString(body) + "\"}";
            System.out.print(json);
            return;
        }

        // open
        String envelopeJson = new String(readAll(System.in), StandardCharsets.UTF_8).trim();
        String from = extract(envelopeJson, "from");
        long ts = Long.parseLong(extract(envelopeJson, "ts"));
        byte[] iv = Base64.getDecoder().decode(extract(envelopeJson, "iv"));
        byte[] data = Base64.getDecoder().decode(extract(envelopeJson, "data"));
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
        cipher.updateAAD((from + "|" + ts).getBytes(StandardCharsets.UTF_8));
        byte[] plain = cipher.doFinal(data);
        System.out.print(new String(plain, StandardCharsets.UTF_8));
    }

    /** 极简 JSON 字段提取（测试工具，字段顺序固定、值不含引号转义） */
    private static String extract(String json, String field) {
        String needle = "\"" + field + "\":\"";
        int i = json.indexOf(needle);
        if (i < 0) {
            // ts 是数字字段
            String n = "\"" + field + "\":";
            i = json.indexOf(n);
            int j = json.indexOf(',', i);
            int k = json.indexOf('}', i);
            int end = (j < 0 ? k : Math.min(j, k));
            return json.substring(i + n.length(), end);
        }
        int start = i + needle.length();
        int end = json.indexOf('"', start);
        return json.substring(start, end);
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int n;
        while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
        return buf.toByteArray();
    }
}
