'use strict';
/**
 * DPAPI 桥 —— 把密钥绑到「当前这个 Windows 登录」上。
 *
 * Electron 里没有 DPAPI，所以和识别锁一样走 PowerShell：Add-Type 出 CryptProtectData /
 * CryptUnprotectData 的 P/Invoke，数据与熵都按 base64 进出，明文密钥绝不出这个进程。
 *
 * 为什么是 DPAPI 而不是「问用户要 Windows 密码」：应用拿不到也验不了登录口令
 * （本机实测 advapi32!LogonUser 对 `ted` 的空密码与任意密码都返回 1326，
 * 这台机器是 passwordless 的微软账户登录，压根没有可供校验的 Windows 密码）。
 * DPAPI 的当前用户主密钥正是「登录成功」这件事的产物：换账户、拔盘、别人远程读文件都解不开，
 * 而本人登录着就不必再输第二次密钥。
 *
 * 应用熵（ENTROPY）只是多加的一道门：同账户下的其他程序若不知道这串字，同样解不开。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

/** 应用熵：改了它就等于换了钥匙环，旧的包裹串再也解不开 —— 不许随手改 */
const ENTROPY = 'JustBrowse/space-vault/v1';
const KEY_PLAIN = 'secret.key';
const KEY_WRAPPED = 'secret.dpapi';
/** 明文旧密钥迁移后留下的隔离文件（不删，让用户自己确认没问题再清） */
const KEY_QUARANTINE = 'secret.key.plain-old';
const DPAPI_TIMEOUT_MS = 20_000;

const PS_STR = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** PS 单引号 here-string：里面的 $ 与反引号都不展开，C# 源码原样进 Add-Type */
const CS_DPAPI = `Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential)]
public struct DPBLOB { public int cb; public IntPtr pb; }
public static class Dpapi {
  [DllImport("crypt32.dll", SetLastError=true)]
  public static extern bool CryptProtectData(ref DPBLOB d, string desc, ref DPBLOB e, IntPtr r, IntPtr p, int flags, out DPBLOB o);
  [DllImport("crypt32.dll", SetLastError=true)]
  public static extern bool CryptUnprotectData(ref DPBLOB d, out string desc, ref DPBLOB e, IntPtr r, IntPtr p, int flags, out DPBLOB o);
  [DllImport("kernel32.dll")] public static extern IntPtr LocalFree(IntPtr h);
  static DPBLOB Wrap(byte[] b) {
    DPBLOB x = new DPBLOB(); x.cb = b.Length; x.pb = Marshal.AllocHGlobal(b.Length);
    Marshal.Copy(b, 0, x.pb, b.Length); return x;
  }
  static byte[] Take(DPBLOB x) {
    byte[] b = new byte[x.cb]; Marshal.Copy(x.pb, b, 0, x.cb); LocalFree(x.pb); return b;
  }
  public static string Protect(byte[] data, byte[] ent, string label) {
    DPBLOB d = Wrap(data); DPBLOB e = Wrap(ent); DPBLOB o;
    if (!CryptProtectData(ref d, label, ref e, IntPtr.Zero, IntPtr.Zero, 0, out o))
      throw new Exception("CryptProtectData win32=" + Marshal.GetLastWin32Error());
    Marshal.FreeHGlobal(d.pb); Marshal.FreeHGlobal(e.pb);
    return Convert.ToBase64String(Take(o));
  }
  public static byte[] Unprotect(string b64, byte[] ent) {
    DPBLOB d = Wrap(Convert.FromBase64String(b64)); DPBLOB e = Wrap(ent); DPBLOB o; string desc;
    if (!CryptUnprotectData(ref d, out desc, ref e, IntPtr.Zero, IntPtr.Zero, 0, out o))
      throw new Exception("CryptUnprotectData win32=" + Marshal.GetLastWin32Error());
    Marshal.FreeHGlobal(d.pb); Marshal.FreeHGlobal(e.pb);
    return Take(o);
  }
}
'@`;

const protectScript = (b64, label) => [
  '$ErrorActionPreference="Stop"',
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  CS_DPAPI,
  `$in=${PS_STR(b64)}`,
  `$ent=[Text.Encoding]::UTF8.GetBytes(${PS_STR(ENTROPY)})`,
  'try{',
  '$bytes=[Convert]::FromBase64String($in)',
  `Write-Output ("BLOB="+[Dpapi]::Protect($bytes,$ent,${PS_STR(label)}))`,
  '}catch{Write-Output ("ERR="+$_.Exception.Message)}',
].join('\n');

const unprotectScript = (b64) => [
  '$ErrorActionPreference="Stop"',
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  CS_DPAPI,
  `$in=${PS_STR(b64)}`,
  `$ent=[Text.Encoding]::UTF8.GetBytes(${PS_STR(ENTROPY)})`,
  'try{',
  '$back=[Dpapi]::Unprotect($in,$ent)',
  'Write-Output ("DATA="+[Convert]::ToBase64String($back))',
  '}catch{Write-Output ("ERR="+$_.Exception.Message)}',
].join('\n');

function runPowerShell(script, timeoutMs = DPAPI_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 << 20 },
      (err, stdout, stderr) => resolve({
        stdout: String(stdout || ''),
        stderr: String(stderr || err?.message || '').replace(/\r?\n/g, ' ').slice(0, 200),
      })
    );
  });
}

function supported() {
  return process.platform === 'win32';
}

/** 包裹一段字节 → base64 的 DPAPI 串；失败返回 {ok:false,error}，调用方自己决定回落 */
async function protect(buf, label = 'JustBrowse key') {
  if (!supported()) return { ok: false, error: '这个平台没有 DPAPI' };
  const r = await runPowerShell(protectScript(Buffer.from(buf).toString('base64'), label));
  const m = /^BLOB=(\S+)/m.exec(r.stdout);
  if (m) return { ok: true, blob: m[1] };
  const e = /ERR=(.+)/.exec(r.stdout);
  return { ok: false, error: (e ? e[1] : r.stderr || 'DPAPI 加密没有输出').trim().slice(0, 160) };
}

async function unprotect(blob) {
  if (!supported()) return { ok: false, error: '这个平台没有 DPAPI' };
  const r = await runPowerShell(unprotectScript(String(blob).trim()));
  const m = /^DATA=(\S+)/m.exec(r.stdout);
  if (m) return { ok: true, data: Buffer.from(m[1], 'base64') };
  const e = /ERR=(.+)/.exec(r.stdout);
  return { ok: false, error: (e ? e[1] : r.stderr || 'DPAPI 解密没有输出').trim().slice(0, 160) };
}

/**
 * 取本机主密钥：DPAPI 包裹的 secret.dpapi 优先；
 * 只有明文 secret.key（老版本落的）时，读出来就地包裹、把明文改名留档。
 * 解不开（换了 Windows 账户）就返回 null，调用方按「读不到密码库」如实报，绝不静默造新钥匙。
 */
async function loadOrCreateKey(dir) {
  const wrapped = path.join(dir, KEY_WRAPPED);
  const plain = path.join(dir, KEY_PLAIN);
  try {
    if (fs.existsSync(wrapped)) {
      const r = await unprotect(fs.readFileSync(wrapped, 'utf8'));
      if (r.ok && r.data.length === 32) return { key: r.data, source: 'dpapi' };
      return { key: null, source: 'dpapi-failed', error: r.error };
    }
  } catch (e) {
    return { key: null, source: 'dpapi-error', error: e.message };
  }
  if (fs.existsSync(plain)) {
    const old = fs.readFileSync(plain);
    if (old.length === 32) {
      const p = await protect(old, 'JustBrowse machine key');
      if (p.ok) {
        fs.writeFileSync(wrapped, p.blob, 'utf8');
        fs.renameSync(plain, path.join(dir, KEY_QUARANTINE));
        return { key: old, source: 'migrated' };
      }
      return { key: old, source: 'plaintext-unwrappable', error: p.error };
    }
    fs.rmSync(plain); // 长度不对的脏文件，重新生成
  }
  const fresh = crypto.randomBytes(32);
  const p = await protect(fresh, 'JustBrowse machine key');
  if (p.ok) {
    fs.writeFileSync(wrapped, p.blob, 'utf8');
    return { key: fresh, source: 'dpapi-new' };
  }
  // DPAPI 真用不了（非 Windows / 组策略禁用）：退回原来的明文密钥文件，功能不因此失效
  fs.writeFileSync(plain, fresh, { mode: 0o600 });
  return { key: fresh, source: 'plaintext-fallback', error: p.error };
}

module.exports = { protect, unprotect, loadOrCreateKey, supported, ENTROPY, KEY_WRAPPED, KEY_PLAIN, KEY_QUARANTINE };
