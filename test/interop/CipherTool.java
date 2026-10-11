import javax.crypto.Cipher;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Base64;

/**
 * VaultCipher 互操作测试工具（与 core/sync/VaultCipher.kt 同算法）。
 *
 * 用法：
 *   java CipherTool enc <passphrase> <saltB64> <ivB64> <iterations>   < 明文
 *   java CipherTool dec <passphrase> <saltB64> <ivB64> <iterations>   < 密文B64
 * 输出到 stdout：enc → 密文B64（含 tag 追加，同 Java GCM doFinal）；dec → 明文。
 */
public class CipherTool {
    public static void main(String[] args) throws Exception {
        String op = args[0];
        char[] passphrase = args[1].toCharArray();
        byte[] salt = Base64.getDecoder().decode(args[2]);
        byte[] iv = Base64.getDecoder().decode(args[3]);
        int iterations = Integer.parseInt(args[4]);

        byte[] input = readAll(System.in);
        SecretKeySpec key = deriveKey(passphrase, salt, iterations);

        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        if (op.equals("enc")) {
            cipher.init(Cipher.ENCRYPT_MODE, key, new GCMParameterSpec(128, iv));
            byte[] out = cipher.doFinal(input);
            System.out.print(Base64.getEncoder().encodeToString(out));
        } else {
            byte[] cipherBytes = Base64.getDecoder().decode(new String(input, StandardCharsets.UTF_8).trim());
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
            byte[] out = cipher.doFinal(cipherBytes);
            System.out.print(new String(out, StandardCharsets.UTF_8));
        }
    }

    private static SecretKeySpec deriveKey(char[] passphrase, byte[] salt, int iterations) throws Exception {
        SecretKeyFactory factory = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256");
        PBEKeySpec spec = new PBEKeySpec(passphrase, salt, iterations, 256);
        byte[] keyBytes = factory.generateSecret(spec).getEncoded();
        spec.clearPassword();
        return new SecretKeySpec(keyBytes, "AES");
    }

    private static byte[] readAll(InputStream in) throws Exception {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int n;
        while ((n = in.read(chunk)) > 0) buf.write(chunk, 0, n);
        return buf.toByteArray();
    }
}
